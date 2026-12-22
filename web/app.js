import { sha256Hex } from './sha256.js';

const LS = 'paanzRemote.v2';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
};
const icon = (name, extra = '') => `<svg class="ic ${extra}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  account: '', user: '', password: '',
  devices: [], tokens: new Map(), active: null,
  apps: [], appIndex: new Map(), info: null,
  tab: 'apps',
  mirror: { on: false, seq: 0, loop: null, w: 1280, q: 55, fps: 5, lat: 0, err: null, clickMode: true },
  phone: { stream: null, timer: null, track: null },
  busy: new Set()
};

/* ---------------------------------------------------------------- storage */
// Only the session token is stored — never the password. Tokens last 30 days on the agent
// and are renewed on use, so the phone stays connected without logging in again.
function persist() {
  const devices = state.devices.map((d) => ({ ...d, token: state.tokens.get(d.url) || '' }));
  try { localStorage.setItem(LS, JSON.stringify({ account: state.account, user: state.user, devices })); } catch { /* private mode */ }
}

function restore() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(LS) || 'null'); } catch { raw = null; }
  if (!raw) return false;
  state.account = String(raw.account || '');
  state.user = String(raw.user || '');
  state.devices = Array.isArray(raw.devices) ? raw.devices.filter((d) => d && d.url).map((d) => {
    const dev = { ...d };
    const token = String(dev.token || '');
    delete dev.token;
    if (token) state.tokens.set(dev.url, token);
    return dev;
  }) : [];
  $('in-account').value = state.account;
  $('in-user').value = state.user;
  return state.devices.some((d) => state.tokens.has(d.url));
}

function normUrl(v) {
  let s = String(v || '').trim();
  if (!s) return '';
  if (!/^[a-z]+:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!u.port && u.protocol === 'https:') return `https://${u.hostname}`;
    if (!u.port && u.protocol === 'http:') return `http://${u.hostname}`;
    return `${u.protocol}//${u.hostname}:${u.port}`;
  } catch { return ''; }
}

/* ------------------------------------------------------------------ toast */
let toastN = 0;
function toast(msg, kind = 'info', ms = 3400) {
  const box = el('div', `toast ${kind}`, `${icon(kind === 'ok' ? 'check' : kind === 'err' ? 'alert' : 'help')}<span>${esc(msg)}</span>`);
  $('toasts').append(box);
  const id = ++toastN;
  setTimeout(() => { box.style.opacity = '0'; box.style.transform = 'translateY(6px)'; box.style.transition = 'opacity .25s, transform .25s'; }, ms - 260);
  setTimeout(() => { if (box.isConnected) box.remove(); }, ms);
  return id;
}

function confirmBox(title, text) {
  return new Promise((resolve) => {
    const m = $('modal');
    $('modal-title').textContent = title;
    $('modal-text').textContent = text;
    m.hidden = false;
    const done = (v) => { m.hidden = true; $('modal-ok').onclick = null; $('modal-cancel').onclick = null; resolve(v); };
    $('modal-ok').onclick = () => done(true);
    $('modal-cancel').onclick = () => done(false);
  });
}

/* ------------------------------------------------------------------- api */
function friendlyError(err, url) {
  const msg = String(err && err.message ? err.message : err);
  if (msg === 'mixed-content') {
    return `Browser menolak HTTPS → HTTP. Untuk ${url}: pakai wifi sama dan buka http://IP-device:8712 langsung, atau https lewat "tailscale serve".`;
  }
  if (/AbortError|timeout/i.test(msg)) return 'Device tidak menjawab tepat waktu (tidur, firewall, atau alamat salah).';
  if (/Failed to fetch|NetworkError|ERR_/i.test(msg)) return `Tidak bisa menghubungi ${url}. Cek agent jalan, port benar, wifi/tailnet sama, dan firewall port diizinkan.`;
  return msg;
}

async function api(url, path, opts = {}) {
  const full = `${url}${path}`;
  if (window.location.protocol === 'https:' && full.startsWith('http://')) throw new Error('mixed-content');
  const token = state.tokens.get(url);
  const headers = { ...(opts.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.json !== undefined) { headers['content-type'] = 'application/json'; }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeout || 15000);
  let res;
  try {
    res = await fetch(full, {
      method: opts.method || (opts.json !== undefined ? 'POST' : 'GET'),
      headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
      signal: ac.signal, cache: 'no-store'
    });
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401) { state.tokens.delete(url); persist(); }
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.includes('json')) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    const e = new Error(data.error || `HTTP ${res.status}`);
    e.status = res.status;
    e.data = data.data;
    throw e;
  }
  return data;
}

/* ------------------------------------------------------------ pairing link */
// `node cli.mjs pair` prints a one-time link (?d=&a=&u=&k=). Opening it logs this phone in
// without a password; the secret is single-use and scrubbed from the address bar.
function takePairLink() {
  const q = new URLSearchParams(location.search);
  if (!q.get('d') && !q.get('k')) return null;
  const link = {
    url: normUrl(q.get('d') || ''),
    secret: String(q.get('k') || '').trim().toLowerCase(),
    account: String(q.get('a') || ''),
    user: String(q.get('u') || '')
  };
  history.replaceState({}, '', location.pathname);
  return link;
}

function upsertDevice(url, extra = {}) {
  let d = state.devices.find((x) => x.url === url);
  if (!d) {
    d = { url, name: url, ok: false, state: 'off', platform: '' };
    state.devices.push(d);
  }
  Object.assign(d, extra);
  return d;
}

async function usePairLink(link) {
  if (!link.url) throw new Error('link pairing tidak memuat alamat device');
  if (link.account) state.account = link.account;
  if (link.user) state.user = link.user;
  $('in-account').value = state.account;
  $('in-user').value = state.user;
  upsertDevice(link.url);
  if (link.secret) {
    const out = await api(link.url, '/api/pair', { json: { secret: link.secret }, timeout: 12000 });
    state.tokens.set(link.url, out.data.token);
  } else {
    await ensureSession(link.url);
  }
  try {
    const hello = await api(link.url, '/api/hello', { timeout: 8000 });
    if (hello.data && hello.data.name) upsertDevice(link.url, { name: hello.data.name, ok: true, state: 'on', platform: hello.data.platform || '' });
  } catch { /* nama hanya kosmetik */ }
  persist();
  return link.url;
}

async function loginDevice(url) {
  const hello = await api(url, '/api/hello', { timeout: 9000 });
  const d = hello.data || {};
  if (!d.configured) throw new Error('device belum di-setup (node cli.mjs setup)');
  if (!d.salt) throw new Error('device tidak mengembalikan salt');
  const proof = sha256Hex(`${d.salt}|${state.account}|${state.user}|${state.password}`);
  const out = await api(url, '/api/login', { json: { account: state.account, user: state.user, proof }, timeout: 9000 });
  state.tokens.set(url, out.data.token);
  persist();
  return { device: d, token: out.data.token };
}

async function ensureSession(url) {
  if (state.tokens.has(url)) {
    try { await api(url, '/api/info', { timeout: 6000 }); return true; } catch (e) {
      if (e.status !== 401) throw e;
      state.tokens.delete(url);
    }
  }
  await loginDevice(url);
  return true;
}

/* ----------------------------------------------------------------- screens */
function show(name) {
  for (const s of ['login', 'devices', 'device']) {
    $(`screen-${s}`).hidden = s !== name;
  }
  const loggedIn = name !== 'login';
  $('appbar').hidden = !loggedIn;
  $('bottom-tabs').hidden = name !== 'device';
  if (name !== 'device') stopMirror();
  if (name === 'device') setTab(state.tab, true);
  window.scrollTo({ top: 0 });
}

function setBar(title, sub, cls) {
  $('bar-title').textContent = title;
  $('bar-sub').textContent = sub;
  $('bar-dot').className = `dot ${cls || ''}`;
}

/* ------------------------------------------------------------- device list */
function deviceCard(dev) {
  const card = el('button', 'device');
  card.type = 'button';
  card.innerHTML = `
    <span class="dot ${dev.state || ''}"></span>
    <span class="device-body">
      <span class="device-name">${esc(dev.name || 'device')}</span>
      <span class="device-url">${esc(dev.url)}</span>
      <span class="device-tags">
        <span class="tag ${dev.ok ? 'ok' : dev.err ? 'bad' : ''}">${dev.ok ? 'terhubung' : dev.err ? 'gagal' : 'belum dicek'}</span>
        ${dev.platform ? `<span class="tag">${esc(dev.platform)}</span>` : ''}
        ${dev.locked ? '<span class="tag warn">terkunci</span>' : ''}
        ${dev.appCount ? `<span class="tag">${dev.appCount} app</span>` : ''}
      </span>
    </span>
    ${icon('chev', 'chev')}`;
  card.onclick = () => openDevice(dev.url);
  const del = el('button', 'icon-btn', icon('trash'));
  del.setAttribute('aria-label', `Hapus ${dev.name || dev.url}`);
  del.onclick = async (ev) => {
    ev.stopPropagation();
    if (!(await confirmBox('Hapus device?', `${dev.url} dihapus dari daftar. Agent di device tetap jalan.`))) return;
    state.devices = state.devices.filter((d) => d.url !== dev.url);
    state.tokens.delete(dev.url);
    persist(); renderDevices();
  };
  const row = el('div', 'btn-row');
  row.append(card, del);
  row.style.alignItems = 'stretch';
  const wrap = el('div');
  wrap.append(row);
  return wrap;
}

function renderDevices() {
  const list = $('device-list');
  list.textContent = '';
  if (!state.devices.length) {
    list.append(el('div', 'card', `<p class="hint">Belum ada device. Tekan <b>Tambah</b> lalu tempel alamat dari terminal agent.</p>`));
    return;
  }
  for (const d of state.devices) list.append(deviceCard(d));
}

async function probeAll(quiet = false) {
  setBar('Paanz Remote', 'mengecek device…', 'wait');
  const results = await Promise.allSettled(state.devices.map(async (d) => {
    const t0 = Date.now();
    await ensureSession(d.url);
    let info = null;
    try { info = (await api(d.url, '/api/info', { timeout: 12000 })).data; } catch { /* info optional */ }
    Object.assign(d, {
      ok: true, state: 'on', err: null, name: (info && info.device && info.device.name) || d.name || 'device',
      platform: info ? info.device.platform : d.platform, locked: info ? info.locked : false,
      lastMs: Date.now() - t0
    });
    return d;
  }));
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      const d = state.devices[i];
      d.ok = false;
      d.state = 'off';
      d.err = friendlyError(r.reason, d.url);
      if (!quiet) toast(`${d.name || d.url}: ${d.err}`, 'err', 5200);
    }
  });
  renderDevices();
  persist();
  const online = state.devices.filter((d) => d.ok).length;
  setBar('Paanz Remote', `${online}/${state.devices.length} device aktif`, online ? 'on' : 'off');
  return online;
}

/* ------------------------------------------------------------------ login */
async function doLogin() {
  const btn = $('btn-login');
  btn.setAttribute('aria-busy', 'true');
  btn.innerHTML = `<span class="spin"></span><span>Masuk…</span>`;
  $('login-error').hidden = true;
  state.account = $('in-account').value.trim();
  state.user = $('in-user').value.trim();
  state.password = $('in-pass').value;
  if (!state.account || !state.user || !state.password) {
    showLoginError('Isi akun, user, dan password.');
    return finishLogin();
  }
  if (!state.devices.length) {
    persist();
    show('devices');
    setBar('Paanz Remote', 'belum ada device', '');
    toast('Tambahkan device dulu, akun akan dicocokkan saat menghubungkan.', 'info');
    return finishLogin();
  }
  try {
    const online = await probeAll(true);
    if (!online) {
      const first = state.devices[0];
      await ensureSession(first.url);
      renderDevices();
      openDevice(first.url);
      return finishLogin();
    }
    persist();
    if (online === 1) {
      const dev = state.devices.find((d) => d.ok);
      if (dev) { openDevice(dev.url); return finishLogin(); }
    }
    show('devices');
  } catch (e) {
    showLoginError(friendlyError(e, state.devices[0].url));
  }
  return finishLogin();
}

function showLoginError(msg) {
  const box = $('login-error');
  box.textContent = msg;
  box.hidden = false;
}

function finishLogin() {
  const btn = $('btn-login');
  btn.removeAttribute('aria-busy');
  btn.innerHTML = `${icon('power')}<span>Masuk</span>`;
}

/* -------------------------------------------------------------- device tab */
function setTab(name, force = false) {
  if (!force && state.tab === name) return;
  state.tab = name;
  for (const t of ['apps', 'screen', 'system', 'help']) {
    const panel = $(`tab-${t}`);
    if (panel) panel.hidden = t !== name;
  }
  document.querySelectorAll('[data-tab]').forEach((b) => {
    const on = b.dataset.tab === name;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (name === 'screen') startMirror(); else stopMirror();
  if (name === 'system') refreshInfo();
}

async function openDevice(url) {
  state.active = url;
  const dev = state.devices.find((d) => d.url === url) || { url };
  setBar(dev.name || 'device', 'menyiapkan…', 'wait');
  show('device');
  $('app-grid').textContent = '';
  $('apps-meta').textContent = 'memuat daftar aplikasi…';
  try {
    await ensureSession(url);
  } catch (e) {
    dev.ok = false; dev.state = 'off'; dev.err = friendlyError(e, url);
    toast(dev.err, 'err', 6000);
    setBar(dev.name || 'device', 'gagal terhubung', 'off');
    return;
  }
  dev.ok = true; dev.state = 'on';
  persist();
  loadApps(true);
  refreshInfo();
}

/* -------------------------------------------------------------------- apps */
async function loadApps(force = false) {
  const url = state.active;
  if (!url) return;
  $('apps-meta').textContent = force ? 'memindai aplikasi di device…' : 'memuat…';
  try {
    const out = await api(url, `/api/apps${force ? '?refresh=1' : ''}`, { timeout: 150000 });
    state.apps = out.data.apps || [];
    state.appIndex = new Map(state.apps.map((a) => [a.id, a]));
    const dev = state.devices.find((d) => d.url === url);
    if (dev) { dev.appCount = out.data.total || state.apps.length; }
    renderApps();
    if (out.data.error) toast(`Sebagian data gagal: ${out.data.error}`, 'err', 5000);
  } catch (e) {
    $('apps-meta').textContent = 'gagal memuat aplikasi';
    $('apps-empty').hidden = false;
    $('apps-empty-text').textContent = friendlyError(e, url);
  }
}

function renderApps() {
  const grid = $('app-grid');
  grid.textContent = '';
  const q = $('in-search').value.trim().toLowerCase();
  const list = q
    ? state.apps.filter((a) => `${a.name} ${a.kind}`.toLowerCase().includes(q))
    : state.apps;
  const running = state.apps.filter((a) => a.running && a.running.length).length;
  $('apps-meta').textContent = `${list.length} dari ${state.apps.length} aplikasi · ${running} sedang berjalan`;
  $('apps-empty').hidden = list.length > 0;
  if (!list.length && state.apps.length) $('apps-empty-text').textContent = `Tidak ada yang cocok dengan "${q}".`;
  const frag = document.createDocumentFragment();
  for (const a of list.slice(0, 400)) frag.append(appCard(a));
  grid.append(frag);
}

function appCard(a) {
  const running = a.running && a.running.length;
  const card = el('article', 'app-card');
  card.dataset.id = a.id;
  const img = el('img', 'app-ic');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.src = a.icon || '';
  img.onerror = () => { img.style.visibility = 'hidden'; };
  const head = el('div', 'app-head');
  head.append(img, el('div', '', `<div class="app-name">${esc(a.name)}</div><div class="app-kind">${a.kind === 'uwp' ? 'Store app' : 'Desktop'}${running ? '<span class="running-pill" style="margin-left:6px"><i></i>berjalan</span>' : ''}</div>`));
  const actions = el('div', 'app-actions');
  const mk = (kind, ic, label, action, disabled) => {
    const tiny = kind === 'stop' || kind === '';
    const b = el('button', `mini-btn ${kind}${tiny ? ' tiny' : ''}`, tiny ? icon(ic) : `${icon(ic)}<span>${label}</span>`);
    b.type = 'button';
    b.setAttribute('aria-label', `${label} ${a.name}`);
    b.title = label;
    if (disabled) b.disabled = true;
    b.onclick = () => runAppAction(a, action, b);
    return b;
  };
  actions.append(
    mk('go', 'play', 'Buka', 'start', false),
    mk('stop', 'stop', 'Matikan', 'stop', !running),
    mk('', 'rotate', 'Restart', 'restart', !running)
  );
  card.append(head, actions);
  return card;
}

async function runAppAction(a, action, btn) {
  const url = state.active;
  if (!url || state.busy.has(a.id)) return;
  state.busy.add(a.id);
  const card = btn.closest('.app-card');
  card.classList.add('busy');
  const old = btn.innerHTML;
  btn.innerHTML = `<span class="spin"></span>`;
  try {
    const out = await api(url, '/api/app', { json: { action, id: a.id }, timeout: 60000 });
    const d = out.data || {};
    const msg = {
      start: `${a.name} dibuka${d.pid ? ` (pid ${d.pid})` : ''}`,
      stop: `${a.name} dimatikan (pid ${((d.killed || []).join(',')) || '—'})`,
      restart: d.stopped && d.stopped.length ? `${a.name} direstart (stop ${d.stopped.length}, pid ${d.pid})` : `${a.name} dijalankan ulang`
    }[action];
    toast(msg, 'ok');
    setTimeout(() => loadApps(false), 1200);
  } catch (e) {
    toast(`${a.name}: ${friendlyError(e, url)}`, 'err', 5200);
  } finally {
    btn.innerHTML = old;
    card.classList.remove('busy');
    state.busy.delete(a.id);
  }
}

/* ------------------------------------------------------------------- info */
async function refreshInfo() {
  const url = state.active;
  if (!url) return;
  try {
    const out = await api(url, '/api/info', { timeout: 25000 });
    state.info = out.data;
    renderInfo(out.data);
    setBar((out.data.device && out.data.device.name) || 'device', `online · ${out.data.cpuLoad || 0}% CPU · ${out.data.memPercent || 0}% RAM`, out.data.locked ? 'wait' : 'on');
  } catch (e) {
    setBar('device', 'tak merespons', 'off');
  }
}

function renderInfo(i) {
  const g = $('stat-grid');
  g.textContent = '';
  const scr = i.screen || {};
  const bat = i.battery || {};
  const cell = (label, value, sub, pct, cls) => el('div', 'stat', `<span>${label}</span><b>${esc(value)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}${pct !== undefined ? `<div class="bar ${cls || ''}"><i style="width:${Math.max(2, Math.min(100, pct))}%"></i></div>` : ''}`);
  g.append(
    cell('CPU', `${i.cpuLoad ?? 0}%`, i.cpu ? String(i.cpu).slice(0, 34) : '', i.cpuLoad),
    cell('RAM', `${i.memUsedGb ?? 0}/${i.memTotalGb ?? 0} GB`, '', i.memPercent, i.memPercent > 85 ? 'bad' : i.memPercent > 70 ? 'warn' : 'ok'),
    cell('Layar', `${scr.width || 0}×${scr.height || 0}`, `${scr.count || 1} monitor · ${i.desktop || '?'}`),
    bat.hasBattery
      ? cell('Baterai', `${bat.percent}%`, `${bat.status}${bat.minutesLeft ? ` · ~${bat.minutesLeft}m` : ''}`, bat.percent, bat.percent < 20 ? 'bad' : bat.percent < 45 ? 'warn' : 'ok')
      : cell('Baterai', 'AC', 'desktop / tanpa baterai'),
    cell('Status', i.locked ? 'TERKUNCI' : 'Aktif', `uptime ${fmtUp(i.uptimeSec)}`),
    cell('User', i.user || '—', i.host || '')
  );
  $('sw-awake').setAttribute('aria-checked', i.awake && i.awake.on ? 'true' : 'false');
}

function fmtUp(sec) {
  const s = Number(sec) || 0;
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}h ${h}j` : h ? `${h}j ${m}i` : `${m}i`;
}

/* ----------------------------------------------------------------- mirror */
function imageRect() {
  const img = $('mirror-img');
  const frame = $('mirror-frame');
  if (!img.naturalWidth || !img.naturalHeight) return { x: 0, y: 0, w: 1, h: 1 };
  const cw = frame.clientWidth, ch = frame.clientHeight;
  const scale = Math.min(cw / img.naturalWidth, ch / img.naturalHeight);
  const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

async function startMirror() {
  const url = state.active;
  if (!url || state.mirror.on) return;
  state.mirror.on = true;
  state.mirror.err = null;
  state.mirror.seq = 0;
  $('mirror-off').hidden = true;
  $('mirror-off-note').hidden = true;
  $('btn-share-here').hidden = true;
  const dev = state.devices.find((d) => d.url === url);
  setBar(dev ? (dev.name || 'device') : 'device', 'mirror aktif', 'on');
  try { await api(url, '/api/mirror/start', { json: { w: state.mirror.w, q: state.mirror.q, fps: state.mirror.fps }, timeout: 15000 }); } catch { /* may already run */ }
  loopFrames();
}

function stopMirror() {
  state.mirror.on = false;
  if (state.mirror.loop) { clearTimeout(state.mirror.loop); state.mirror.loop = null; }
  const url = state.active;
  if (url) api(url, '/api/mirror/stop', { json: {}, timeout: 4000 }).catch(() => {});
  $('mirror-off').hidden = false;
}

async function loopFrames() {
  if (!state.mirror.on) return;
  const url = state.active;
  if (!url) return;
  const t0 = performance.now();
  try {
    const res = await api(url, `/api/mirror/frame?since=${state.mirror.seq}&wait=2600`, { timeout: 9000 });
    const blob = await res.blob();
    const seq = Number(res.headers.get('X-Frame-Seq') || 0);
    const locked = res.headers.get('X-Frame-Locked') === '1';
    if (seq && seq <= state.mirror.seq) { state.mirror.loop = setTimeout(loopFrames, 120); return; }
    if (seq) state.mirror.seq = seq;
    const img = $('mirror-img');
    if (img.dataset.src) URL.revokeObjectURL(img.dataset.src);
    const objUrl = URL.createObjectURL(blob);
    img.dataset.src = objUrl;
    img.src = objUrl;
    state.mirror.lat = Math.round(performance.now() - t0);
    $('mirror-stat').textContent = `${res.headers.get('X-Frame-Size') || '—'} · seq ${seq || '—'} · ${Math.round(blob.size / 1024)} KB${res.headers.get('X-Frame-Pushed') === '1' ? ' · dari HP' : ''}`;
    $('mirror-latency').textContent = `${state.mirror.lat} ms`;
    $('lock-banner').hidden = !locked;
    $('mirror-off').hidden = true;
    state.mirror.err = null;
    $('mirror-off-note').hidden = true;
    $('btn-share-here').hidden = true;
    const gap = Math.max(40, 1000 / Math.max(1, state.mirror.fps) - state.mirror.lat);
    state.mirror.loop = setTimeout(loopFrames, gap);
  } catch (e) {
    state.mirror.err = friendlyError(e, url);
    $('lock-banner').hidden = true;
    $('mirror-stat').textContent = 'mirror berhenti';
    $('mirror-latency').textContent = '';
    $('mirror-off').hidden = false;
    toast(state.mirror.err, 'err', 5000);
    state.mirror.on = false;
    showMirrorTrouble(state.mirror.err);
  }
}

function showMirrorTrouble(reason) {
  const url = state.active;
  if (!url) return;
  let note = reason || 'Mirror belum jalan.';
  api(url, '/api/mirror/state', { timeout: 6000 }).then((s) => {
    if (s && s.data && s.data.error) note = s.data.error;
    $('mirror-off-note').textContent = note;
  }).catch(() => { $('mirror-off-note').textContent = note; });
  // Antivirus blocking the recorder is the one case a second attempt cannot fix.
  const blocked = /diblokir|antivirus|AMSI/i.test(note);
  $('btn-mirror-allow').hidden = !blocked;
  $('mirror-off-note').hidden = false;
  $('btn-share-here').hidden = false;
  $('mirror-off').hidden = false;
}

async function allowMirrorOnce() {
  const url = state.active;
  if (!url) return;
  const okGo = await confirmBox('Izin sekali untuk selamanya?',
    'Agent akan minta satu izin Windows (UAC) di device untuk mengecualikan folder agent dari antivirus. Setelah itu mirror layar jalan otomatis tanpa izin lagi.');
  if (!okGo) return;
  try {
    const out = await api(url, '/api/mirror/allow', { json: { confirm: 'allow-mirror' }, timeout: 190000 });
    const d = out.data || {};
    toast(d.pesan || 'Izin mirror diberikan', 'ok', 6000);
    $('btn-mirror-allow').hidden = true;
    startMirror();
  } catch (e) {
    toast(friendlyError(e, url), 'err', 6000);
  }
}

async function tuneMirror() {
  state.mirror.q = Number($('in-quality').value);
  state.mirror.fps = Number($('in-fps').value);
  state.mirror.w = state.mirror.fps >= 7 ? 1024 : 1280;
  const url = state.active;
  if (!url) return;
  try { await api(url, '/api/mirror/tune', { json: { q: state.mirror.q, fps: state.mirror.fps, w: state.mirror.w }, timeout: 8000 }); } catch { /* cosmetic */ }
}

async function sendInput(payload) {
  const url = state.active;
  if (!url) return;
  try {
    await api(url, '/api/input', { json: payload, timeout: 20000 });
  } catch (e) {
    toast(friendlyError(e, url), 'err', 4600);
  }
}

const QUICK_KEYS = [
  ['Esc', 'esc'], ['Win', 'win'], ['Alt+Tab', 'alt+tab'], ['Ctrl+Alt+Del', 'ctrl+alt+delete'],
  ['Enter', 'enter'], ['Tab', 'tab'], ['Space', 'space'], ['Backspace', 'backspace'],
  ['←', 'left'], ['↑', 'up'], ['↓', 'down'], ['→', 'right'],
  ['F11', 'f11'], ['PrtSc', 'printscreen'], ['Vol −', 'volumedown'], ['Vol +', 'volumeup'],
  ['Mute', 'mute'], ['Play', 'playpause']
];

/* --------------------------------------------------------------- power etc */
async function power(action) {
  const url = state.active;
  if (!url) return;
  if (action === 'reboot' || action === 'shutdown') {
    const label = action === 'reboot' ? 'Restart device ini?' : 'Matikan device ini?';
    if (!(await confirmBox(label, 'Koneksi akan putus dan agent baru bisa dipakai lagi setelah device nyala kembali.'))) return;
    try { await api(url, '/api/power', { json: { action, confirm: action }, timeout: 20000 }); } catch (e) { toast(friendlyError(e, url), 'err'); return; }
    toast(`Perintah ${action} dikirim ke ${url}`, 'ok');
    return;
  }
  try {
    await api(url, '/api/power', { json: { action }, timeout: 20000 });
    toast({ lock: 'Layar dikunci', sleep: 'Device masuk tidur (mirror berhenti)', 'wake-display': 'Layar dibangunkan' }[action] || 'OK', 'ok');
    setTimeout(refreshInfo, 1500);
  } catch (e) { toast(friendlyError(e, url), 'err', 5000); }
}

async function toggleAwake() {
  const url = state.active;
  if (!url) return;
  const sw = $('sw-awake');
  const on = sw.getAttribute('aria-checked') !== 'true';
  sw.setAttribute('aria-checked', on ? 'true' : 'false');
  try {
    await api(url, '/api/awake', { json: { on, reason: 'dashboard' }, timeout: 15000 });
    toast(on ? 'Device ditahan tetap terjaga' : 'Mode terjaga dilepas', 'ok');
  } catch (e) { sw.setAttribute('aria-checked', on ? 'false' : 'true'); toast(friendlyError(e, url), 'err'); }
}

async function toggleNoLock() {
  const url = state.active;
  if (!url) return;
  const sw = $('sw-nolock');
  const on = sw.getAttribute('aria-checked') !== 'true';
  try {
    const out = await api(url, '/api/settings/lock', { json: { on }, timeout: 25000 });
    sw.setAttribute('aria-checked', on ? 'true' : 'false');
    const applied = (out.data && out.data.applied) || [];
    toast(`${on ? 'Auto-lock dimatikan' : 'Auto-lock dinyalakan'} · ${applied.join(', ')}`, 'ok', 4200);
  } catch (e) { toast(friendlyError(e, url), 'err', 5000); }
}

async function unlock() {
  const url = state.active;
  if (!url) return;
  const btn = $('btn-unlock');
  btn.setAttribute('aria-busy', 'true');
  const pw = $('in-os-pass').value;
  try {
    const out = await api(url, '/api/unlock', { json: pw ? { password: pw } : {}, timeout: 40000 });
    $('unlock-note').textContent = `Hasil: ${(out.data && out.data.state) || 'ok'} · desktop ${(out.data && out.data.after) || '?'}`;
    $('unlock-note').className = 'hint';
    toast('Layar kunci terbuka', 'ok');
    $('lock-banner').hidden = true;
    $('in-os-pass').value = '';
  } catch (e) {
    $('unlock-note').textContent = `${friendlyError(e, url)}\n${(e.data && e.data.attach) ? `Detail: ${e.data.attach}` : ''}\nSolusi: matikan auto-lock (tab Sistem) supaya device tidak pernah masuk Secure Desktop, atau jalankan agent sebagai service SYSTEM (README).`;
    $('unlock-note').className = 'error-text';
    toast('Buka layar diblok Windows', 'err', 5200);
  } finally {
    btn.removeAttribute('aria-busy');
    btn.innerHTML = `${icon('unlock')}<span>Buka</span>`;
  }
}

async function clipRead() {
  const url = state.active;
  try {
    const out = await api(url, '/api/clip', { timeout: 20000 });
    $('in-clip').value = (out.data && out.data.text) || '';
    toast('Clipboard device diambil', 'ok');
  } catch (e) { toast(friendlyError(e, url), 'err'); }
}

async function clipWrite() {
  const url = state.active;
  const text = $('in-clip').value;
  if (!text) return toast('Tidak ada isi untuk dikirim', 'err');
  try {
    await api(url, '/api/clip', { json: { text }, timeout: 20000 });
    toast('Clipboard device terisi', 'ok');
  } catch (e) { toast(friendlyError(e, url), 'err'); }
}

async function loadProcesses() {
  const url = state.active;
  const box = $('proc-list');
  box.textContent = 'memuat…';
  try {
    const out = await api(url, '/api/process/list', { timeout: 25000 });
    box.textContent = '';
    for (const p of (out.data.processes || [])) {
      const row = el('div', 'proc');
      row.append(el('b', '', esc(p.name)), el('span', '', `${p.memMb} MB · ${p.pid}`));
      const kill = el('button', '', icon('trash'));
      kill.setAttribute('aria-label', `Matikan ${p.name}`);
      kill.onclick = async () => {
        if (!(await confirmBox(`Matikan ${p.name}?`, `pid ${p.pid}, ${p.memMb} MB.`))) return;
        try { await api(url, '/api/process/kill', { json: { pids: String(p.pid) }, timeout: 20000 }); toast(`${p.name} dimatikan`, 'ok'); loadProcesses(); } catch (e) { toast(friendlyError(e, url), 'err'); }
      };
      row.append(kill);
      box.append(row);
    }
    if (!box.children.length) box.textContent = 'tidak ada proses (agent perlu izin admin untuk beberapa proses)';
  } catch (e) { box.textContent = friendlyError(e, url); }
}

/* -------------------------------------------------------- phone screen push */
async function startPhoneMirror() {
  const note = $('phone-mirror-note');
  note.hidden = false;
  note.className = 'error-text';
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    note.textContent = 'Browser ini tidak mendukung berbagi layar. Android: pakai Chrome. iPhone/iPad: tidak bisa (kebijakan Safari) — jadikan iPhone sebagai pengendali saja.';
    return;
  }
  const target = state.active || (state.devices.find((d) => d.ok) || {}).url;
  if (!target) { note.textContent = 'Hubungkan ke satu device dulu sebagai tujuan cermin.'; return; }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    state.phone.stream = stream;
    state.phone.track = stream.getVideoTracks()[0];
    $('btn-phone-mirror').hidden = true;
    $('btn-phone-stop').hidden = false;
    note.className = 'hint';
    note.textContent = `Mengirim layar HP ke ${target}. Tekan Stop untuk berhenti.`;
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await video.play().catch(() => {});
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: false });
    const send = async () => {
      if (!state.phone.stream) return;
      const vw = video.videoWidth || 0;
      if (vw > 0) {
        const w = Math.min(960, vw);
        canvas.width = w;
        canvas.height = Math.round((video.videoHeight / vw) * w);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.5));
        if (blob) {
          try { await api(target, '/api/mirror/push', { method: 'POST', body: blob, headers: { 'content-type': 'image/jpeg', 'x-paanz-meta': encodeURIComponent(JSON.stringify({ w: canvas.width, h: canvas.height, from: 'phone' })) }, timeout: 9000 }); } catch { /* drop frame */ }
        }
      }
      state.phone.timer = setTimeout(send, 900);
    };
    state.phone.track.onended = () => stopPhoneMirror();
    send();
  } catch (e) {
    note.textContent = `Izin berbagi layar ditolak atau gagal: ${e.message}`;
  }
}

function stopPhoneMirror() {
  if (state.phone.timer) clearTimeout(state.phone.timer);
  if (state.phone.stream) for (const t of state.phone.stream.getTracks()) t.stop();
  state.phone = { stream: null, timer: null, track: null };
  $('btn-phone-mirror').hidden = false;
  $('btn-phone-stop').hidden = true;
  const note = $('phone-mirror-note');
  note.className = 'hint';
  note.textContent = 'Cermin HP dihentikan.';
}

/* ------------------------------------------------------------- diagnostics */
async function runDiag() {
  const url = state.active;
  const out = $('diag-out');
  if (!url) { out.textContent = 'Buka satu device dulu.'; return; }
  out.textContent = 'menjalankan cek…';
  const lines = [];
  const push = (ok, label, detail) => lines.push(`${ok ? 'OK  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  try {
    const h = await api(url, '/api/hello', { timeout: 6000 });
    push(true, 'hello', `${h.data.name} / ${h.data.platform} v${h.data.version}`);
    const s = await api(url, '/api/info', { timeout: 20000 });
    const i = s.data;
    push(true, 'login + info', `desktop=${i.desktop} locked=${i.locked} native=${i.native} layar=${i.screen && i.screen.width}x${i.screen && i.screen.height}`);
    if (i.native === false) push(false, 'native helper', i.nativeError || 'Add-Type gagal');
    const a = await api(url, '/api/apps', { timeout: 120000 });
    const withIcon = (a.data.apps || []).filter((x) => x.hasIcon !== false).length;
    push((a.data.apps || []).length > 0, 'aplikasi', `${a.data.count} tampil, ${a.data.total} total, ikon ${withIcon}`);
    const m = await api(url, '/api/mirror/start', { json: { fps: 2, q: 40 }, timeout: 20000 });
    push(m.ok, 'capture', JSON.stringify(m.data && { frames: m.data.frames, width: m.data.width }));
    const f = await api(url, `/api/mirror/frame?since=${Date.now() - 4000}&wait=4000`, { timeout: 12000 });
    const blob = await f.blob();
    push(blob.size > 800, 'frame jpeg', `${Math.round(blob.size / 1024)} KB`);
    const g = await api(url, '/api/diag', { timeout: 60000 });
    push(g.data.configured, 'config', g.data.configPath);
    push(g.data.windows, 'windows helper', `node ${g.data.node}`);
    lines.push('', 'alamat device: ' + (g.data.addresses || []).map((x) => `${x.address} (${x.name})`).join(', '));
    lines.push('catatan: HTTPS → HTTP selalu diblok browser; pakai tailscale serve untuk akses luar rumah.');
  } catch (e) {
    push(false, 'error', friendlyError(e, url));
  }
  out.textContent = lines.join('\n');
}

/* -------------------------------------------------------------------- wire */
function wire() {
  $('form-login').addEventListener('submit', (ev) => { ev.preventDefault(); doLogin(); });
  $('btn-add-device').onclick = () => { $('form-add-device').hidden = !$('form-add-device').hidden; $('in-device-url').focus(); };
  $('btn-cancel-add').onclick = () => { $('form-add-device').hidden = true; };
  $('form-add-device').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const url = normUrl($('in-device-url').value);
    const err = $('add-error');
    err.hidden = true;
    if (!url) { err.textContent = 'alamat tidak valid'; err.hidden = false; return; }
    if (!state.account || !state.user || !state.password) { err.textContent = 'masuk dulu dengan akun & password yang sama'; err.hidden = false; return; }
    if (state.devices.some((d) => d.url === url)) { openDevice(url); return; }
    $('form-add-device').querySelector('button[type=submit]').setAttribute('aria-busy', 'true');
    try {
      await ensureSession(url);
      let info = null;
      try { info = (await api(url, '/api/info', { timeout: 15000 })).data; } catch { /* ok */ }
      state.devices.push({ url, name: info ? (info.device.name || url) : url, ok: true, state: 'on', platform: info ? info.device.platform : '' });
      persist();
      $('form-add-device').hidden = true;
      $('in-device-url').value = '';
      renderDevices();
      toast('Device tersambung', 'ok');
      openDevice(url);
    } catch (e) {
      err.textContent = friendlyError(e, url);
      err.hidden = false;
    } finally {
      $('form-add-device').querySelector('button[type=submit]').removeAttribute('aria-busy');
    }
  });

  $('btn-back').onclick = () => { stopMirror(); show('devices'); setBar('Paanz Remote', `${state.devices.filter((d) => d.ok).length}/${state.devices.length} device aktif`, 'on'); probeAll(true); };
  $('btn-reconnect').onclick = () => (state.active ? openDevice(state.active) : probeAll());

  document.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
  $('btn-refresh-apps').onclick = () => loadApps(true);
  let searchTimer = null;
  $('in-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderApps, 140); });

  $('btn-mirror-on').onclick = startMirror;
  $('btn-mirror-allow').onclick = allowMirrorOnce;
  $('btn-share-here').onclick = startPhoneMirror;
  $('btn-mirror-stop').onclick = () => { stopMirror(); toast('Mirror dihentikan', 'info'); };
  $('btn-wake').onclick = () => power('wake-display');
  ['in-quality', 'in-fps'].forEach((id) => $(id).addEventListener('change', tuneMirror));
  $('in-clickmode').addEventListener('change', (ev) => { state.mirror.clickMode = ev.target.checked; });
  $('mirror-frame').addEventListener('click', (ev) => {
    if (!state.mirror.clickMode || !state.mirror.on) return;
    const r = imageRect();
    const box = $('mirror-frame').getBoundingClientRect();
    const x = (ev.clientX - box.left - r.x) / r.w;
    const y = (ev.clientY - box.top - r.y) / r.h;
    if (x < 0 || y < 0 || x > 1 || y > 1) return;
    sendInput({ kind: 'mouse', x: +x.toFixed(4), y: +y.toFixed(4), button: 'left' });
    ev.currentTarget.animate([{ opacity: .75 }, { opacity: 1 }], { duration: 140 });
  });
  const kg = $('key-grid');
  for (const [label, keys] of QUICK_KEYS) {
    const b = el('button', 'mini-btn', esc(label));
    b.type = 'button';
    b.onclick = () => sendInput({ kind: 'keys', keys });
    kg.append(b);
  }
  $('btn-send-text').onclick = () => {
    const t = $('in-text').value;
    if (!t) return;
    sendInput({ kind: 'text', text: t });
    toast(`${t.length} karakter dikirim`, 'ok');
    $('in-text').value = '';
  };
  $('in-text').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); $('btn-send-text').click(); } });
  $('btn-unlock').onclick = unlock;

  document.querySelectorAll('[data-power]').forEach((b) => { b.onclick = () => power(b.dataset.power); });
  $('sw-awake').onclick = toggleAwake;
  $('sw-nolock').onclick = toggleNoLock;
  $('btn-clip-read').onclick = clipRead;
  $('btn-clip-write').onclick = clipWrite;
  $('btn-proc-refresh').onclick = loadProcesses;
  $('btn-diag').onclick = runDiag;
  $('btn-phone-mirror').onclick = startPhoneMirror;
  $('btn-phone-stop').onclick = stopPhoneMirror;

  document.addEventListener('keydown', (ev) => {
    if (ev.target.matches('input, textarea')) return;
    if (!state.active) return;
    const map = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'enter', Escape: 'esc' };
    if (map[ev.key] && state.tab === 'screen') { ev.preventDefault(); sendInput({ kind: 'keys', keys: map[ev.key] }); }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopMirror(); });
  setInterval(() => { if (state.active && !document.hidden && state.tab === 'apps') loadApps(false); }, 30000);
}

function boot() {
  wire();
  const has = restore();
  renderDevices();
  const link = takePairLink();
  if (link) {
    show('login');
    setBar('Paanz Remote', 'menyambung lewat link pairing…', 'wait');
    usePairLink(link).then((url) => {
      toast('Device tersambung — sekali ini saja', 'ok');
      openDevice(url);
    }).catch((e) => {
      setBar('Paanz Remote', 'link pairing gagal', 'off');
      showLoginError(friendlyError(e, link.url || 'device'));
    });
    return;
  }
  if (has && state.devices.length) {
    show('devices');
    probeAll(true).then((n) => {
      if (!n) { show('login'); return; }
      if (n === 1) {
        const dev = state.devices.find((d) => d.ok);
        if (dev) openDevice(dev.url);
      }
    });
    return;
  }
  show('login');
}

boot();
