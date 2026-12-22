#!/usr/bin/env node
import readline from 'node:readline';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  AGENT_VERSION, CONFIG_PATH, ICON_DIR, PS_DIR, WEB_DIR, ensureDirs, isConfigured, isWindows,
  lanAddresses, loadConfig, newId, powershell, proofOf, runPs, saveConfig
} from './lib/core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, 'server.mjs');

function ask(rl, q, mask = false) {
  return new Promise((resolve) => {
    if (mask && typeof rl._writeToOutput === 'function') {
      const orig = rl._writeToOutput.bind(rl);
      rl.stdoutMuted = true;
      rl._writeToOutput = (s) => {
        if (rl.stdoutMuted) {
          // echo only the keystrokes readline re-emits, as asterisks
          if (s.endsWith('\n') || s === '') orig(s); else rl.output.write('*');
        } else orig(s);
      };
      rl.question(q, (a) => { rl.stdoutMuted = false; rl._writeToOutput = orig; resolve(a); });
      return;
    }
    rl.question(q, resolve);
  });
}

function hello(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/api/hello', timeout: 2500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve({ ok: false, error: body.slice(0, 120) }); } });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

async function setup() {
  ensureDirs();
  const cur = loadConfig();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('\nPaanz Remote — setup perangkat');
  console.log(`config: ${CONFIG_PATH}\n`);
  if (isConfigured()) console.log(`sudah ada: akun "${cur.account}" / user "${cur.user}". Timpa dengan isi baru.\n`);

  const deviceName = (await ask(rl, `Nama device [${cur.deviceName}]: `)).trim() || cur.deviceName;
  const account = (await ask(rl, `Nama akun (sama di semua device) [${cur.account || 'keluarga'}]: `)).trim() || 'keluarga';
  const user = (await ask(rl, `User login (sama di semua device) [${cur.user || osUser()}]: `)).trim() || osUser();
  const password = await ask(rl, 'Password (tidak pernah dikirim apa adanya): ', true);
  if (!password || password.length < 4) {
    console.log('\npassword minimal 4 karakter.');
    rl.close();
    process.exitCode = 1;
    return;
  }
  const osPassword = await ask(rl, 'Password Windows untuk buka layar kunci (kosongkan untuk lewati): ', true);
  const portRaw = (await ask(rl, `Port [${cur.port}]: `)).trim();
  const port = /^\d+$/.test(portRaw) ? Number(portRaw) : cur.port;
  rl.close();

  const salt = cur.salt && cur.account === account && cur.user === user ? cur.salt : newId(16);
  const proof = proofOf({ salt, account, user, password });
  saveConfig({ deviceName, account, user, salt, proof, osPassword, port });
  console.log('\nAkun device tersimpan. Langkah berikutnya:');
  console.log(`  node cli.mjs start      # agent jalan`);
  console.log(`  node cli.mjs pair       # link sambung untuk HP, buka sekali langsung masuk\n`);
}

function osUser() {
  return String(process.env.USERNAME || process.env.USER || process.env.LOGNAME || 'paanz');
}

const DASHBOARD_URL = process.env.PAANZ_REMOTE_DASH || 'https://paanz-remoteee-device.vercel.app';

function postJson(port, path, body, headers = {}) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body || {});
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'POST', timeout: 200000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers }
    }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { out += d; });
      res.on('end', () => { try { resolve(JSON.parse(out)); } catch { resolve({ ok: false, error: out.slice(0, 160) }); } });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.code === 'ECONNREFUSED' ? 'agent belum jalan — jalankan: node cli.mjs start' : (e.code || e.message) }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end(data);
  });
}

async function pair() {
  const c = loadConfig();
  if (!isConfigured()) { console.log('\ndaftar akun dulu: node cli.mjs setup'); process.exitCode = 1; return; }
  const addrs = lanAddresses().filter((a) => !a.address.startsWith('192.168.56.'));
  if (!addrs.length) { console.log('\ntidak ada alamat IPv4 yang bisa dipakai HP.'); process.exitCode = 1; return; }
  const res = await postJson(c.port, '/api/pair-init', {});
  if (!res || !res.ok) { console.log(`\ngagal: ${res && res.error}`); process.exitCode = 1; return; }
  const secret = res.data.secret;
  const q = (deviceUrl) => `?d=${encodeURIComponent(deviceUrl)}&a=${encodeURIComponent(c.account)}&u=${encodeURIComponent(c.user)}&k=${secret}`;
  console.log('\nPaanz Remote — link sambung (sekali pakai, 10 menit)');
  console.log('\nKirim SATU link ini ke HP lewat WA/Telegram, buka di HP — langsung masuk tanpa password:');
  for (const a of addrs) {
    const deviceUrl = `http://${a.address}:${c.port}`;
    console.log(`  [${a.name}] ${deviceUrl}/${q(deviceUrl)}`);
  }
  const tailscale = lanAddresses().find((a) => a.address.startsWith('100.'));
  if (tailscale) {
    const deviceUrl = `http://${tailscale.address}:${c.port}`;
    console.log(`\nLewat internet (Tailscale aktif di HP), pakai link ini:`);
    console.log(`  ${DASHBOARD_URL}${q(deviceUrl)}`);
  } else {
    console.log('\nLewat internet: jalankan Tailscale di device & HP (tailscale serve --https=443 ' + c.port + '),');
    console.log(`lalu jalankan ulang perintah ini untuk link internet.`);
  }
  console.log('\nLink cuma sekali pakai; kalau salah klik, jalankan ulang `node cli.mjs pair`.\n');
}

async function allowMirror() {
  const c = loadConfig();
  const res = await postJson(c.port, '/api/mirror/allow', { confirm: 'allow-mirror' });
  if (!res || !res.ok) { console.log(`\ngagal: ${res && res.error}`); process.exitCode = 1; return; }
  const d = res.data || {};
  console.log(`\nizin mirror: ${d.status} — ${d.pesan || ''}`);
  if (d.av && d.av.length) console.log(`antivirus terdaftar: ${d.av.join(', ')}`);
  console.log('Setelah ini, rekaman layar device jalan otomatis selamanya tanpa izin lagi.\n');
}

async function showUrl() {
  const c = loadConfig();
  const addrs = lanAddresses();
  console.log(`\nPaanz Remote ${AGENT_VERSION} — alamat device (port ${c.port})`);
  if (!addrs.length) console.log('  (tidak ada IPv4 non-loopback terdeteksi)');
  for (const a of addrs) console.log(`  http://${a.address}:${c.port}   <- ${a.name}`);
  console.log(`  file: ${WEB_DIR}`);
  console.log('\nPakai di HP: buka salah satu alamat di atas (wifi sama) atau pasang Tailscale lalu');
  console.log('jalankan:  tailscale serve --https=443 ' + c.port);
  console.log('Lalu buka dashboard Vercel dan tempel https://<nama>.<tailnet>.ts.net\n');
}

async function status() {
  const c = loadConfig();
  const res = await hello(c.port);
  console.log(`\nconfig: ${CONFIG_PATH} ${isConfigured() ? '(siap)' : '(BELUM SETUP)'}`);
  console.log(`icons : ${ICON_DIR}`);
  if (res && res.ok) {
    console.log(`agent : jalan — ${res.data.name} (${res.data.platform})`);
    console.log(`fitur : ${JSON.stringify(res.data.features)}`);
  } else {
    console.log(`agent : TIDAK jalan (${res && res.error ? res.error : 'no reply'})`);
    console.log('jalankan: node cli.mjs start');
  }
  await showUrl();
}

async function install(remove) {
  if (!isWindows) { console.log('autostart terjadwal hanya dibuat untuk Windows.'); return; }
  const c = loadConfig();
  const nodeExe = process.execPath;
  const res = await runPs('install.ps1', {
    NodeExe: nodeExe,
    AgentDir: here,
    Port: c.port,
    Remove: remove ? 1 : 0
  }, { timeout: 90000 });
  console.log(res.ok ? `\n${(res.data && res.data.pesan) || 'selesai'}` : `\ngagal: ${res.error}`);
  if (res.data && res.data.langkah) {
    console.log('\nLangkah manual yang masih perlu:');
    for (const s of res.data.langkah) console.log(`  - ${s}`);
  }
}

async function main() {
  const cmd = (process.argv[2] || 'start').toLowerCase();
  const args = process.argv.slice(3);
  if (cmd === 'setup') return setup();
  if (cmd === 'pair') return pair();
  if (cmd === 'allow-mirror') return allowMirror();
  if (cmd === 'url') return showUrl();
  if (cmd === 'status') return status();
  if (cmd === 'install') return install(false);
  if (cmd === 'uninstall') return install(true);
  if (cmd === 'start') {
    const { startServer } = await import('./server.mjs');
    const portFlag = args.find((a) => a.startsWith('--port='));
    const hostFlag = args.find((a) => a.startsWith('--host='));
    startServer({
      port: portFlag ? Number(portFlag.split('=')[1]) : undefined,
      host: hostFlag ? hostFlag.split('=')[1] : undefined
    });
    process.on('SIGINT', () => { console.log('\nagent dihentikan'); process.exit(0); });
    return undefined;
  }
  console.log('pakai: node cli.mjs <setup|pair|start|status|url|allow-mirror|install|uninstall>');
  return undefined;
}

main().catch((e) => { console.error(e); process.exit(1); });
