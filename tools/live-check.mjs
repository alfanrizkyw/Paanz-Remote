// End-to-end check against a running agent. Reads secrets from env so nothing is logged:
//   PR_URL=http://127.0.0.1:8799 PR_ACCOUNT=... PR_USER=... PR_PASS=... node tools/live-check.mjs [--nolock]
import process from 'node:process';
import fs from 'node:fs';

const base = (process.env.PR_URL || 'http://127.0.0.1:8712').replace(/\/$/, '');
const account = process.env.PR_ACCOUNT || '';
const user = process.env.PR_USER || '';
const pass = process.env.PR_PASS || '';
const saltOf = async (s) => { const { createHash } = await import('node:crypto'); return createHash('sha256').update(s, 'utf8').digest('hex'); };

let token = '';
let fails = 0;
const results = [];
function rec(name, ok, detail = '') {
  const line = `${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`;
  results.push(line);
  console.log(line);
  if (!ok) fails += 1;
}
async function call(path, opts = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.json !== undefined) headers['content-type'] = 'application/json';
  Object.assign(headers, opts.headers || {});
  const t0 = Date.now();
  const res = await fetch(base + path, {
    method: opts.method || (opts.json !== undefined ? 'POST' : 'GET'),
    headers,
    body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
    signal: AbortSignal.timeout(opts.timeout || 25000)
  }).catch((e) => ({ __err: e.name === 'TimeoutError' ? 'timeout' : String(e.cause?.message || e.message) }));
  return { res, ms: Date.now() - t0 };
}
async function getJson(path, opts = {}) {
  const { res, ms } = await call(path, opts);
  if (res.__err) return { status: 0, err: res.__err, ms };
  const data = String(res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
  return { status: res.status, data, ms, headers: res.headers };
}

// wait for the agent to answer
let hello = null;
for (let i = 0; i < 40; i++) {
  hello = await getJson('/api/hello', { timeout: 3000 });
  if (hello.status === 200) break;
  await new Promise((r) => setTimeout(r, 500));
}
rec('GET /api/hello', hello.status === 200 && hello.data?.ok === true,
  hello.status === 200 ? `${hello.data?.data?.name} configured=${hello.data?.data?.configured} salt=${String(hello.data?.data?.salt).length}ch` : JSON.stringify(hello).slice(0, 120));
const salt = hello.data?.data?.salt || '';

const bad = await getJson('/api/login', { json: { account, user, proof: await saltOf('wrong-password-inti') } });
rec('login password salah ditolak', bad.status === 401, `http ${bad.status} ${String(bad.data?.error).slice(0, 40)}`);

const proof = await saltOf(`${salt}|${account}|${user}|${pass}`);
const good = await getJson('/api/login', { json: { account, user, proof } });
token = good.data?.data?.token || '';
rec('login password benar', good.status === 200 && token.length > 20, `http ${good.status} token ${token.length}ch ttl=${good.data?.data?.ttl || '?'}ms ${String(good.data?.error || '').slice(0, 60)}`);

const keep = token;
token = '';
const unauth = await getJson('/api/info');
token = keep;
rec('tanpa token ditolak', unauth.status === 401, `http ${unauth.status}`);

const pi = await getJson('/api/pair-init', { json: {} });
const psecret = pi.data?.data?.secret || '';
const paired = await getJson('/api/pair', { json: { secret: psecret } });
rec('pairing link sekali pakai', pi.status === 200 && paired.status === 200 && String(paired.data?.data?.token || '').length > 20,
  `init=${pi.status} pair=${paired.status} ttl=${paired.data?.data?.ttl || '?'}ms`);
const reuse = await getJson('/api/pair', { json: { secret: psecret } });
rec('link pairing tak bisa dipakai ulang', reuse.status === 401, `http ${reuse.status}`);

const info = await getJson('/api/info');
const d = info.data?.data || {};
rec('GET /api/info', info.status === 200 && !!d.host, `host=${d.host} cpu=${d.cpuLoad}% mem=${d.memPercent}% screen=${d.screen?.width}x${d.screen?.height} locked=${d.locked}`);

const apps = await getJson('/api/apps', { timeout: 90000 });
const list = apps.data?.data?.apps || [];
rec('GET /api/apps', apps.status === 200 && list.length > 10,
  `${list.length} app (win32=${list.filter((a) => a.kind === 'win32').length} uwp=${list.filter((a) => a.kind === 'uwp').length}) icons=${list.filter((a) => a.hasIcon).length} fallback=${list.filter((a) => a.iconFallback).length} running=${list.filter((a) => a.canStop).length}`);

const first = list[0];
if (first) {
  const { res } = await call(`${first.icon}`);
  const buf = res.__err ? null : Buffer.from(await res.arrayBuffer());
  rec('GET icon png', Boolean(buf) && buf.slice(1, 4).toString('ascii') === 'PNG', buf ? `${buf.length} bytes` : 'no reply');
}
const trav = await getJson('/icons/..%2F..%2Fconfig.json');
rec('route icon menolak traversal', trav.status === 400 || trav.status === 404, `http ${trav.status}`);
const raw = await fetch(`${base}/..%2Fagent%2Fserver.mjs`).then((r) => ({ s: r.status })).catch(() => ({ s: 0 }));
const rawTxt = raw.s === 200 ? 'FILE LEAK' : 'blocked';
rec('static tidak bocor keluar web/', raw.s !== 200, `http ${raw.s} -> ${rawTxt}`);

const badTok = await fetch(`${base}/api/info`, { headers: { authorization: 'Bearer tokenpalsu123' } }).then((r) => r.status);
rec('token palsu ditolak', badTok === 401, `http ${badTok}`);

// mirror: native capture may be blocked by AV; the push+frame transport must still work
const mStart = await getJson('/api/mirror/start', { json: { w: 900, fps: 5 } });
const mState = await getJson('/api/mirror/state');
rec('POST /api/mirror/start', mStart.status === 200, `running=${mState.data?.data?.running} error=${String(mState.data?.data?.error || 'none').slice(0, 90)}`);

const jpgPath = process.env.PR_JPG || '';
if (jpgPath && fs.existsSync(jpgPath)) {
  const jpg = fs.readFileSync(jpgPath);
  const push = await call('/api/mirror/push', {
    body: new Uint8Array(jpg),
    method: 'POST',
    headers: { 'content-type': 'image/jpeg', 'x-paanz-meta': encodeURIComponent(JSON.stringify({ w: 1280, h: 720, from: 'test' })) }
  });
  const pr = push.res;
  rec('POST /api/mirror/push', !pr.__err && pr.status === 200, `http ${pr.status} (${(jpg.length / 1024) | 0} KB)`);
  const fr = await call('/api/mirror/frame?since=0&wait=3000', { timeout: 9000 });
  const fres = fr.res;
  const fbytes = (fres.__err || fres.status !== 200) ? null : Buffer.from(await fres.arrayBuffer());
  rec('GET /api/mirror/frame', !fres.__err && fres.status === 200,
    `http ${fres.status} type=${fres.headers?.get('content-type')} seq=${fres.headers?.get('X-Frame-Seq')} pushed=${fres.headers?.get('X-Frame-Pushed')} size=${fres.headers?.get('X-Frame-Size')} bytes=${fbytes ? fbytes.length : 0} jpeg=${fbytes ? fbytes.slice(0, 2).toString('hex') === 'ffd8' : false}`);
}

const clip = await getJson('/api/clip');
rec('GET /api/clip', clip.status === 200 && clip.data?.ok === true, `panjang ${String(clip.data?.data?.text || '').length} char`);

const keys = await getJson('/api/input', { json: { kind: 'keys', keys: 'shift' } });
rec('POST /api/input keys (shift)', keys.status === 200 && keys.data?.ok === true, keys.data?.ok ? '' : String(keys.data?.error).slice(0, 90));
const whl = await getJson('/api/input', { json: { kind: 'wheel', amount: 1 } });
const whl2 = await getJson('/api/input', { json: { kind: 'wheel', amount: -1 } });
rec('POST /api/input wheel maju+mundur', whl.data?.ok === true && whl2.data?.ok === true, `${whl.status}/${whl2.status}`);

const wake = await getJson('/api/wake', { json: {} });
rec('POST /api/wake', wake.status === 200, String(wake.data?.ok));

const diag = await getJson('/api/diag');
rec('GET /api/diag', diag.status === 200 && diag.data?.ok === true, String(JSON.stringify(diag.data ?? null)).slice(0, 220));

const log = await getJson('/api/log');
rec('GET /api/log', log.status === 200, `${(log.data?.data || []).length} entri`);

const notFound = await getJson('/api/tidak-ada');
rec('route tidak dikenal 404', notFound.status === 404, `http ${notFound.status}`);

console.log(fails ? `\n${fails} GAGAL` : '\nsemua cek live lolos');
process.exit(fails ? 1 : 0);
