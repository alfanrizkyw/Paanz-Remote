import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const AGENT_VERSION = '1.0.0';

const here = path.dirname(fileURLToPath(import.meta.url));
export const AGENT_DIR = path.resolve(here, '..');
export const REPO_DIR = path.resolve(AGENT_DIR, '..');
export const WEB_DIR = path.join(REPO_DIR, 'web');
export const PS_DIR = path.join(AGENT_DIR, 'win');

export const STATE_DIR = process.env.PAANZ_REMOTE_HOME
  ? path.resolve(process.env.PAANZ_REMOTE_HOME)
  : path.join(os.homedir(), '.paanz-remote');
export const ICON_DIR = path.join(STATE_DIR, 'icons');
export const CONFIG_PATH = path.join(STATE_DIR, 'config.json');
export const TMP_DIR = path.join(STATE_DIR, 'tmp');

export function ensureDirs() {
  for (const d of [STATE_DIR, ICON_DIR, TMP_DIR]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

// Must stay byte-identical with web/sha256.js -> proofOf()
export function proofOf({ salt, account, user, password }) {
  return sha256Hex(`${salt}|${account}|${user}|${password}`);
}

export function newId(len = 12) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

export function timingSafeEqualHex(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length || !/^[0-9a-f]*$/i.test(x) || !/^[0-9a-f]*$/i.test(y)) return false;
  return crypto.timingSafeEqual(Buffer.from(x.toLowerCase()), Buffer.from(y.toLowerCase()));
}

const DEFAULTS = {
  deviceName: os.hostname().slice(0, 40) || 'Device',
  account: '',
  user: '',
  salt: '',
  proof: '',
  osPassword: '',
  port: 8712,
  host: '0.0.0.0',
  tokenTtlDays: 30,
  allowPower: true,
  allowInput: true,
  mirrorMaxWidth: 1280,
  mirrorQuality: 55,
  mirrorFps: 6,
  mirrorAutoStart: true,
  requireTokenForWrite: true
};

// Only these page origins may call the agent cross-origin. Anything else gets no CORS headers.
export const TRUSTED_ORIGINS = [
  'https://paanz-remoteee-device.vercel.app',
  'https://paanz-remote.vercel.app',
  'http://localhost:8712',
  'http://127.0.0.1:8712'
];

export function isTrustedOrigin(origin) {
  if (!origin) return true; // same-origin, native clients, curl
  if (TRUSTED_ORIGINS.includes(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin);
}

let cachedConfig = null;

export function loadConfig() {
  if (cachedConfig) return cachedConfig;
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    file = {};
  }
  cachedConfig = { ...DEFAULTS, ...file };
  if (!Number.isInteger(cachedConfig.port) || cachedConfig.port < 1) cachedConfig.port = DEFAULTS.port;
  cachedConfig.tokenTtlDays = Math.min(365, Math.max(1, Number(cachedConfig.tokenTtlDays) || 30));
  cachedConfig.mirrorFps = Math.min(15, Math.max(1, Number(cachedConfig.mirrorFps) || 6));
  cachedConfig.mirrorMaxWidth = Math.min(1920, Math.max(320, Number(cachedConfig.mirrorMaxWidth) || 1280));
  cachedConfig.mirrorQuality = Math.min(95, Math.max(20, Number(cachedConfig.mirrorQuality) || 55));
  return cachedConfig;
}

export function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  ensureDirs();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  cachedConfig = next;
  return next;
}

// Re-read config.json so `node cli.mjs setup` takes effect on an already-running agent.
export function reloadConfig() {
  cachedConfig = null;
  return loadConfig();
}

export function isConfigured() {
  const c = loadConfig();
  return Boolean(c.account && c.user && c.salt && c.proof);
}

export function powershell() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const p = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(p) ? p : 'powershell.exe';
}

export const isWindows = process.platform === 'win32';

/**
 * Run one of the bundled PowerShell helpers. The script writes a single JSON
 * document to -OutFile (UTF-8, no BOM) so console code pages can never mangle
 * app names or typed text; stdout stays free for binary frame data.
 */
export async function runPs(script, params = {}, opts = {}) {
  const file = path.isAbsolute(script) ? script : path.join(PS_DIR, script);
  if (!fs.existsSync(file)) return { ok: false, error: `skrip tidak ditemukan: ${script}`, data: null, ms: 0 };
  if (!isWindows) return { ok: false, error: 'helper Windows hanya tersedia di Windows', data: null, ms: 0 };

  const outFile = path.join(TMP_DIR, `${path.basename(script, '.ps1')}-${newId(8)}.json`);
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-OutFile', outFile];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    args.push(`-${k}`, String(v));
  }

  const t0 = Date.now();
  const result = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(powershell(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String(e?.message || e) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, code: -1, stdout, stderr: `${stderr}\ntimeout ${opts.timeout || 0}ms` }), opts.timeout || 90000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish({ ok: false, code: -1, stdout, stderr: String(e?.message || e) }));
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }));
  });

  let payload = null;
  try {
    if (fs.existsSync(outFile)) {
      payload = JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^\uFEFF/, ''));
    }
  } catch (e) {
    payload = { ok: false, error: `JSON tidak valid: ${e.message}`, data: null };
  } finally {
    try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch { /* keep for nothing */ }
  }

  const ms = Date.now() - t0;
  if (!payload) {
    const trimmed = (result.stderr || '').trim().split('\n').slice(-3).join(' | ');
    return { ok: false, error: trimmed || `powershell exit ${result.code}`, data: null, ms };
  }
  return { ...payload, ms, stderr: result.stderr || '' };
}

export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const it of list || []) {
      if (it.family !== 'IPv4' || it.internal) continue;
      out.push({ name, address: it.address, netmask: it.netmask });
    }
  }
  const score = (a) => {
    if (a.startsWith('100.64.') || a.startsWith('100.6')) return 3; // tailnet
    if (a.startsWith('192.168.')) return 2;
    if (a.startsWith('10.')) return 2;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(a)) return 1;
    return 0;
  };
  return out.sort((x, y) => score(y.address) - score(x.address));
}

export function platformLabel() {
  if (isWindows) return 'windows';
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'linux') return 'linux';
  return process.platform;
}

export function publicInfo() {
  const c = loadConfig();
  return {
    name: c.deviceName,
    platform: platformLabel(),
    configured: isConfigured(),
    port: c.port
  };
}
