#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AGENT_DIR, AGENT_VERSION, CONFIG_PATH, ICON_DIR, PS_DIR, WEB_DIR, ensureDirs, isConfigured, isTrustedOrigin, isWindows,
  lanAddresses, loadConfig, newId, platformLabel, powershell, proofOf, publicInfo, reloadConfig, runPs, timingSafeEqualHex
} from './lib/core.mjs';
import { Mirror } from './lib/mirror.mjs';
import { AppCatalog, matchQuery } from './lib/apps.mjs';

const mirror = new Mirror();
const catalog = new AppCatalog();
const logs = [];
const tokens = new Map();
const attempts = new Map();
const pairings = new Map();

function log(level, msg) {
  const row = { t: Date.now(), level, msg: String(msg).slice(0, 300) };
  logs.push(row);
  if (logs.length > 250) logs.shift();
  const line = `[${new Date(row.t).toLocaleTimeString()}] ${level.toUpperCase()} ${row.msg}`;
  if (level === 'err') console.error(line); else console.log(line);
}

class AwakeKeeper {
  constructor() {
    this.child = null;
    this.on = false;
    this.since = 0;
  }

  set(on, reason = 'manual') {
    if (on) {
      if (this.child) return { ok: true, data: this.status() };
      if (!isWindows) return { ok: false, error: 'keep-awake hanya tersedia di Windows' };
      try {
        this.child = spawn(powershell(), [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', path.join(PS_DIR, 'awake.ps1'),
          '-Reason', String(reason).slice(0, 40)
        ], { windowsHide: true, stdio: 'ignore' });
      } catch (e) {
        this.child = null;
        return { ok: false, error: String(e?.message || e) };
      }
      this.child.on('close', () => { this.child = null; this.on = false; });
      this.on = true;
      this.since = Date.now();
      log('ok', `keep-awake ON (${reason})`);
      return { ok: true, data: this.status() };
    }
    if (this.child) { try { this.child.kill(); } catch { /* gone */ } }
    this.child = null;
    this.on = false;
    log('ok', 'keep-awake OFF');
    return { ok: true, data: this.status() };
  }

  status() {
    return { on: this.on, since: this.since, sinceAge: this.since ? Date.now() - this.since : 0 };
  }
}
const awake = new AwakeKeeper();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};

function send(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extra
  });
  res.end(body);
}

function fail(res, code, error, extra = {}) {
  send(res, code, { ok: false, error, ...extra });
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error(`body terlalu besar (>${limit} byte)`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 1 << 20) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new Error('body bukan JSON valid');
  }
}

function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || '?';
}

function getToken(req, url) {
  const hdr = req.headers.authorization || '';
  if (hdr.toLowerCase().startsWith('bearer ')) return hdr.slice(7).trim();
  return url.searchParams.get('t') || '';
}

function issueToken() {
  const c = loadConfig();
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, { exp: Date.now() + c.tokenTtlDays * 86400 * 1000, at: Date.now(), ip: '' });
  for (const [k, v] of tokens) if (v.exp < Date.now()) tokens.delete(k);
  return token;
}

function tokenTtlMs() {
  return loadConfig().tokenTtlDays * 86400 * 1000;
}

// One-time pairing links: `node cli.mjs pair` prints a URL, opening it logs the phone in
// without ever typing the password, and the secret dies on first use (or after 10 minutes).
function createPairing() {
  const secret = crypto.randomBytes(16).toString('hex');
  pairings.set(secret, { exp: Date.now() + 10 * 60 * 1000 });
  for (const [k, v] of pairings) if (v.exp < Date.now()) pairings.delete(k);
  return secret;
}

function consumePairing(secret) {
  const rec = pairings.get(secret);
  if (!rec) return false;
  pairings.delete(secret);
  return rec.exp > Date.now();
}

function checkToken(req, url) {
  const t = getToken(req, url);
  if (!t) return null;
  const rec = tokens.get(t);
  if (!rec) return null;
  if (rec.exp < Date.now()) { tokens.delete(t); return null; }
  if (rec.exp - Date.now() < tokenTtlMs() / 2) rec.exp = Date.now() + tokenTtlMs();
  rec.ip = clientIp(req);
  return t;
}

function lockedOut(ip) {
  const rec = attempts.get(ip);
  if (!rec) return 0;
  if (rec.until && rec.until > Date.now()) return Math.ceil((rec.until - Date.now()) / 1000);
  if (rec.until && rec.until <= Date.now()) attempts.delete(ip);
  return 0;
}

function noteFailure(ip) {
  const rec = attempts.get(ip) || { n: 0, until: 0 };
  rec.n += 1;
  if (rec.n >= 10) rec.until = Date.now() + 10 * 60 * 1000;
  else if (rec.n >= 5) rec.until = Date.now() + 60 * 1000;
  attempts.set(ip, rec);
  return rec;
}

async function callAct(action, params = {}, timeout = 25000) {
  const res = await runPs('act.ps1', { Action: action, ...params }, { timeout });
  if (!res || typeof res !== 'object') return { ok: false, error: 'helper tidak merespons', ms: 0 };
  return { ok: Boolean(res.ok), data: res.data ?? null, error: res.error || null, ms: res.ms || 0 };
}

function serveStatic(res, url) {
  if (!fs.existsSync(WEB_DIR)) {
    return send(res, 404, { ok: false, error: 'folder web/ tidak ada di samping agent/' });
  }
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.normalize(path.join(WEB_DIR, rel));
  if (!abs.startsWith(WEB_DIR)) return send(res, 403, { ok: false, error: 'path ditolak' });
  let file = abs;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(abs, 'index.html');
    if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: 'file tidak ditemukan' });
  }
  const ext = path.extname(file).toLowerCase();
  const buf = fs.readFileSync(file);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
  });
  res.end(buf);
}

function serveIcon(res, id) {
  if (!/^[0-9a-f]{12}$/.test(id)) return send(res, 400, { ok: false, error: 'id ikon tidak valid' });
  const file = path.join(ICON_DIR, `${id}.png`);
  if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: 'ikon belum dibuat, refresh daftar aplikasi' });
  const buf = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=3600' });
  res.end(buf);
}

const POWER_ACTIONS = new Set(['lock', 'sleep', 'reboot', 'shutdown', 'wake-display', 'kill-explorer']);

const SECURITY_HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; connect-src 'self' blob:; font-src 'self'; object-src 'none'; " +
    "base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
};

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = `${req.method} ${url.pathname}`;
  const c = loadConfig();
  const origin = req.headers.origin || '';

  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);

  if (origin && isTrustedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-paanz-meta');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.headers['access-control-request-private-network']) {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (url.pathname === '/api/hello') {
    reloadConfig();
    return send(res, 200, {
      ok: true,
      data: {
        ...publicInfo(),
        needsSetup: !isConfigured(),
        features: { apps: isWindows, mirror: isWindows, input: isWindows && c.allowInput, power: isWindows && c.allowPower, push: true },
        salt: c.salt || '',
        serverTime: Date.now()
      }
    });
  }

  if (route === 'POST /api/pair-init') {
    reloadConfig();
    if (!isConfigured()) return fail(res, 409, 'device belum di-setup');
    const ip = clientIp(req);
    const local = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip);
    if (!local && !checkToken(req, url)) return fail(res, 401, 'hanya dari perangkat ini atau sesi yang sudah login');
    const secret = createPairing();
    log('ok', 'link pairing dibuat (sekali pakai, 10 menit)');
    return send(res, 200, { ok: true, data: { secret, expiresInSeconds: 600 } });
  }

  if (route === 'POST /api/pair') {
    const ip = clientIp(req);
    const wait = lockedOut(ip);
    if (wait) return fail(res, 429, `terlalu banyak percobaan, tunggu ${wait}s`, { retryIn: wait });
    if (!isConfigured()) return fail(res, 409, 'device belum di-setup: jalankan `node cli.mjs setup` di perangkat ini');
    const body = await readJson(req);
    const secret = String(body.secret || '').trim().toLowerCase();
    const cfg = loadConfig();
    if (!/^[0-9a-f]{32}$/.test(secret) || !consumePairing(secret)) {
      noteFailure(ip);
      log('err', `pairing ditolak dari ${ip}`);
      return fail(res, 401, 'link pairing tidak valid atau sudah dipakai');
    }
    const token = issueToken();
    log('ok', `pairing OK ${cfg.user}@${cfg.account} dari ${ip}`);
    return send(res, 200, { ok: true, data: { token, ttl: tokenTtlMs(), device: publicInfo() } });
  }

  if (route === 'POST /api/login') {
    reloadConfig();
    const ip = clientIp(req);
    const wait = lockedOut(ip);
    if (wait) return fail(res, 429, `terlalu banyak percobaan, tunggu ${wait}s`, { retryIn: wait });
    if (!isConfigured()) return fail(res, 409, 'device belum di-setup: jalankan `node cli.mjs setup` di perangkat ini');
    const body = await readJson(req);
    const account = String(body.account || '').trim();
    const user = String(body.user || '').trim();
    const proof = String(body.proof || '').trim().toLowerCase();
    const cfg = loadConfig();
    if (!/^[0-9a-f]{64}$/.test(proof)) { noteFailure(ip); return fail(res, 400, 'bukti login tidak valid'); }
    if (user.toLowerCase() !== String(cfg.user).toLowerCase() || account.toLowerCase() !== String(cfg.account).toLowerCase()) {
      noteFailure(ip);
      log('err', `login ditolak: user/account tidak sama (${ip})`);
      return fail(res, 401, 'user atau akun tidak sama dengan perangkat ini');
    }
    const expected = String(cfg.proof || '').toLowerCase();
    if (!timingSafeEqualHex(proof, expected)) {
      const rec = noteFailure(ip);
      log('err', `login gagal dari ${ip} (percobaan ${rec.n})`);
      return fail(res, 401, 'password salah');
    }
    attempts.delete(ip);
    const token = issueToken();
    log('ok', `login OK ${user}@${account} dari ${ip}`);
    return send(res, 200, { ok: true, data: { token, ttl: tokenTtlMs(), device: publicInfo() } });
  }

  // The dashboard itself must load before login, otherwise a phone can never reach the form.
  if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/icons/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method tidak didukung');
    return serveStatic(res, url);
  }

  // ---- everything below needs a token -------------------------------------
  // Exception: allow-mirror from the device itself (loopback) so `node cli.mjs allow-mirror`
  // works without a token; the route still validates method and confirm.
  const token = checkToken(req, url);
  const localIp = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(clientIp(req));
  if (!token && !(url.pathname === '/api/mirror/allow' && localIp)) {
    return fail(res, 401, 'belum login atau sesi habis');
  }

  if (route === 'POST /api/logout') {
    tokens.delete(token);
    return send(res, 200, { ok: true });
  }

  if (url.pathname === '/api/info') {
    const info = await callAct('info', {}, 20000);
    return send(res, info.ok ? 200 : 500, {
      ok: info.ok,
      error: info.error,
      data: {
        ...(info.data || {}),
        device: publicInfo(),
        mirror: mirror.status(),
        awake: awake.status(),
        apps: { count: catalog.apps.length, age: Date.now() - catalog.at, error: catalog.lastError },
        ms: info.ms
      }
    });
  }

  if (url.pathname === '/api/log') {
    return send(res, 200, { ok: true, data: logs.slice(-120).reverse() });
  }

  if (url.pathname === '/api/apps') {
    const force = url.searchParams.get('refresh') === '1';
    const out = await catalog.list(force);
    const list = matchQuery(out.apps, url.searchParams.get('q'));
    return send(res, out.error && !out.apps.length ? 500 : 200, {
      ok: !out.error || out.apps.length > 0,
      error: out.error,
      data: {
        count: list.length,
        total: out.apps.length,
        cached: out.cached,
        ms: out.ms,
        warnings: out.warnings || [],
        apps: list.map((a) => ({ ...a, icon: `/icons/${a.id}.png?t=${encodeURIComponent(token)}` }))
      }
    });
  }

  if (url.pathname.startsWith('/icons/')) {
    return serveIcon(res, path.basename(url.pathname, '.png'));
  }

  if (route === 'POST /api/app') {
    const body = await readJson(req);
    const action = String(body.action || '');
    const app = catalog.get(String(body.id || ''));
    if (!['start', 'stop', 'restart'].includes(action)) return fail(res, 400, 'aksi aplikasi tidak dikenal');
    if (!app) return fail(res, 404, 'aplikasi tidak ditemukan, refresh daftar dulu');
    const res2 = await callAct(action === 'start' ? 'open' : action === 'stop' ? 'stop' : 'restart', {
      Target: app.target, LaunchArgs: app.args || '', Kind: app.kind, Name: app.name, Pids: (app.running || []).join(',')
    }, 40000);
    log(res2.ok ? 'ok' : 'err', `${action} ${app.name} -> ${res2.ok ? 'berhasil' : res2.error}`);
    catalog.at = 0;
    return send(res, res2.ok ? 200 : 500, { ok: res2.ok, error: res2.error, data: res2.data, ms: res2.ms });
  }

  if (route === 'POST /api/process/kill') {
    const body = await readJson(req);
    const out = await callAct('kill', { Pids: String(body.pids || '') }, 20000);
    return send(res, out.ok ? 200 : 500, out);
  }

  if (url.pathname === '/api/process/list') {
    const out = await callAct('processes', {}, 20000);
    return send(res, out.ok ? 200 : 500, out);
  }

  if (route === 'POST /api/input') {
    if (!c.allowInput) return fail(res, 403, 'input dikunci di konfigurasi device');
    const body = await readJson(req);
    const kind = String(body.kind || '');
    const params = { Kind: kind };
    if (kind === 'text') params.Text = String(body.text || '').slice(0, 4000);
    if (kind === 'keys') params.Keys = String(body.keys || '').slice(0, 80);
    if (kind === 'mouse') {
      params.X = String(body.x ?? 0.5);
      params.Y = String(body.y ?? 0.5);
      params.Button = String(body.button || 'left');
      params.Double = body.double ? '1' : '0';
    }
    if (kind === 'wheel') params.Amount = String(body.amount || 3);
    if (!['text', 'keys', 'mouse', 'wheel'].includes(kind)) return fail(res, 400, 'jenis input tidak dikenal');
    const out = await callAct('input', params, 25000);
    return send(res, out.ok ? 200 : 422, out);
  }

  if (route === 'POST /api/power') {
    if (!c.allowPower) return fail(res, 403, 'power dikunci di konfigurasi device');
    const body = await readJson(req);
    const action = String(body.action || '');
    if (!POWER_ACTIONS.has(action)) return fail(res, 400, 'aksi power tidak dikenal');
    if (action === 'reboot' || action === 'shutdown') {
      if (String(body.confirm || '') !== action) return fail(res, 400, `butuh confirm="${action}"`);
    }
    const out = await callAct('power', { Opt: action }, 20000);
    log('warn', `power ${action} -> ${out.ok ? 'ok' : out.error}`);
    return send(res, out.ok ? 200 : 500, out);
  }

  if (route === 'POST /api/unlock') {
    const body = await readJson(req);
    const pw = String(body.password || c.osPassword || '');
    if (!pw) return fail(res, 409, 'password device belum tersimpan di perangkat ini (isi saat setup atau ketik sekali di sini)');
    const out = await callAct('unlock', { Password: pw }, 30000);
    log(out.ok ? 'ok' : 'warn', `unlock -> ${out.ok ? 'ok' : out.error}`);
    return send(res, out.ok ? 200 : 422, out);
  }

  if (route === 'POST /api/awake') {
    const body = await readJson(req);
    const out = await awake.set(Boolean(body.on), body.reason || 'manual');
    return send(res, out.ok ? 200 : 500, out);
  }

  if (url.pathname === '/api/clip') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      return send(res, 200, await callAct('clip', { Text: String(body.text || '').slice(0, 200000) }, 20000));
    }
    return send(res, 200, await callAct('clip', { Get: '1' }, 20000));
  }

  if (route === 'POST /api/settings/lock') {
    const body = await readJson(req);
    return send(res, 200, await callAct('nolock', { On: body.on ? '1' : '0' }, 25000));
  }

  if (route === 'POST /api/wake') {
    return send(res, 200, await callAct('power', { Opt: 'wake-display' }, 20000));
  }

  if (url.pathname === '/api/mirror/state') {
    return send(res, 200, { ok: true, data: mirror.status() });
  }

  if (route === 'POST /api/mirror/start') {
    const body = await readJson(req);
    const out = mirror.start(body);
    return send(res, out.ok ? 200 : 500, out);
  }

  if (route === 'POST /api/mirror/stop') {
    return send(res, 200, mirror.stop());
  }

  if (route === 'POST /api/mirror/tune') {
    const body = await readJson(req);
    mirror.tune(body);
    return send(res, 200, { ok: true, data: mirror.status() });
  }

  if (route === 'POST /api/mirror/push') {
    const buf = await readBody(req, 6 << 20);
    let meta = {};
    try { meta = JSON.parse(decodeURIComponent(req.headers['x-paanz-meta'] || '{}')); } catch { meta = {}; }
    const out = mirror.push(buf, meta);
    return send(res, out.ok ? 200 : 400, out);
  }

  // One-time Windows Defender exemption so the screen recorder is never blocked again.
  // Runs an elevated PowerShell (UAC prompt on the device) scoped to this agent folder only.
  if (url.pathname === '/api/mirror/allow') {
    const ip = clientIp(req);
    const local = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip);
    if (!local && !checkToken(req, url)) return fail(res, 401, 'hanya dari perangkat ini atau sesi yang sudah login');
    if (req.method === 'GET') {
      const out = await runPs('allow.ps1', { Check: '1' }, { timeout: 30000 });
      return send(res, out.ok ? 200 : 500, { ok: Boolean(out.ok), data: out.data ?? null, error: out.error || null });
    }
    const body = await readJson(req);
    if (String(body.confirm || '') !== 'allow-mirror') return fail(res, 400, 'butuh confirm="allow-mirror"');
    const out = await runPs('allow.ps1', { Apply: '1', Dir: AGENT_DIR }, { timeout: 180000 });
    log(out.ok ? 'ok' : 'warn', `defender exemption -> ${out.ok ? (out.data && out.data.status) : out.error}`);
    return send(res, out.ok ? 200 : 422, { ok: Boolean(out.ok), data: out.data ?? null, error: out.error || null });
  }

  if (url.pathname === '/api/mirror/frame') {
    const since = Number(url.searchParams.get('since') || 0);
    if (url.searchParams.get('probe') === '1') {
      const f = await mirror.frame({ since, waitMs: 1, source: url.searchParams.get('src') || 'auto' });
      return send(res, 200, { ok: true, data: f ? { seq: f.seq, t: f.t, w: f.w, h: f.h, bytes: f.jpg.length, pushed: !!f.pushed } : null });
    }
    if (!mirror.child) mirror.start({});
    const f = await mirror.frame({ since, waitMs: Number(url.searchParams.get('wait') || 2500), source: url.searchParams.get('src') || 'auto' });
    if (!f) return fail(res, 408, 'belum ada bingkai layar — layar mungkin mati/terkunci, coba wake display');
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': f.jpg.length,
      'Cache-Control': 'no-store',
      'X-Frame-Seq': String(f.seq),
      'X-Frame-Size': `${f.w}x${f.h}`,
      'X-Frame-Locked': String(f.flags & 1),
      'X-Frame-Pushed': String(f.pushed ? 1 : 0)
    });
    return res.end(f.jpg);
  }

  if (url.pathname === '/api/diag') {
    const info = await callAct('info', {}, 20000);
    if (!mirror.child) mirror.start({});
    const f = await mirror.frame({ since: 0, waitMs: 3000 });
    const iconProbe = catalog.apps.length ? fs.existsSync(catalog.iconPath(catalog.apps[0].id)) : null;
    return send(res, 200, {
      ok: true,
      data: {
        node: process.version, platform: platformLabel(), windows: isWindows,
        configPath: CONFIG_PATH, configured: isConfigured(),
        infoOk: info.ok, infoError: info.error, infoMs: info.ms,
        captureOk: Boolean(f), frameBytes: f ? f.jpg.length : 0, frameSize: f ? `${f.w}x${f.h}` : null,
        locked: f ? Boolean(f.flags & 1) : null, inputDesktop: info.data ? info.data.desktop : null,
        iconDir: ICON_DIR, iconProbe, addresses: lanAddresses(),
        tokenCount: tokens.size, uptime: Math.round(process.uptime())
      }
    });
  }

  return fail(res, 404, 'endpoint tidak ada');
}

export function startServer(opts = {}) {
  ensureDirs();
  const c = loadConfig();
  const port = Number(opts.port || c.port || 8712);
  const host = opts.host || c.host || '0.0.0.0';
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('err', `${req.method} ${req.url} -> ${err.message}`);
      if (!res.headersSent) fail(res, 500, err.message);
      else { try { res.end(); } catch { /* closed */ } }
    });
  });
  server.headersTimeout = 65000;
  server.requestTimeout = 0;
  server.keepAliveTimeout = 20000;
  server.listen(port, host, () => {
    const addrs = lanAddresses();
    log('ok', `Paanz Remote agent v${AGENT_VERSION} jalan di http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    if (!isConfigured()) log('warn', 'belum ada akun/password -> jalankan: node cli.mjs setup');
    for (const a of addrs.slice(0, 4)) log('ok', `alamat device: http://${a.address}:${port}  (${a.name})`);
    log('ok', 'buka lewat HP di wifi/tailnet yang sama, atau deploy web/ ke Vercel');
    if (isWindows && c.mirrorAutoStart) {
      const out = mirror.start({});
      log(out.ok ? 'ok' : 'warn', out.ok ? 'mirror native aktif otomatis' : `mirror otomatis gagal: ${out.error}`);
    }
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') log('err', `port ${port} sudah dipakai — mungkin agent lain jalan. Matikan dulu atau pakai --port.`);
    else log('err', `server error: ${err.message}`);
    process.exitCode = 1;
  });
  return server;
}

const isMain = process.argv[1]
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;
if (isMain) {
  const args = process.argv.slice(2);
  const portFlag = args.find((a) => a.startsWith('--port='));
  const hostFlag = args.find((a) => a.startsWith('--host='));
  startServer({
    port: portFlag ? Number(portFlag.split('=')[1]) : undefined,
    host: hostFlag ? hostFlag.split('=')[1] : undefined
  });
}
