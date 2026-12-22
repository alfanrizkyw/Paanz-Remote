import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PS_DIR, powershell, isWindows, loadConfig, TMP_DIR, ensureDirs } from './core.mjs';

/**
 * One long-lived PowerShell process captures the screen and writes framed JPEGs
 * to stdout. Spawning a process per frame costs ~1s, so the child stays alive and
 * is retuned through a small side file instead of being restarted.
 */
export class Mirror {
  constructor() {
    this.child = null;
    this.buf = Buffer.alloc(0);
    this.latest = null;
    this.waiters = [];
    this.seq = 0;
    this.frames = 0;
    this.error = null;
    this.stopping = false;
    this.msgFile = path.join(TMP_DIR, 'mirror.ctl');
    this.cfg = { w: null, q: null, fps: null, mode: 'live' };
    this.startedAt = 0;
    this.pushed = null;
  }

  status() {
    return {
      running: Boolean(this.child),
      native: isWindows,
      frames: this.frames,
      seq: this.seq,
      error: this.error,
      blockedByAmsi: Boolean(this.blockedByAmsi),
      age: this.latest ? Date.now() - this.latest.t : null,
      pushedAge: this.pushed ? Date.now() - this.pushed.t : null,
      width: this.latest ? this.latest.w : null,
      height: this.latest ? this.latest.h : null,
      locked: this.latest ? Boolean(this.latest.flags & 1) : null,
      cfg: this.cfg,
      up: this.startedAt ? Date.now() - this.startedAt : 0
    };
  }

  start(opts = {}) {
    if (!isWindows) return { ok: false, error: 'mirror bawaan hanya tersedia di Windows; pakai kirim-bingkai dari perangkat lain' };
    if (this.child) { this.tune(opts); return { ok: true, data: this.status() }; }
    ensureDirs();
    const c = loadConfig();
    this.cfg = {
      w: Math.min(1920, Math.max(320, Number(opts.w) || c.mirrorMaxWidth)),
      q: Math.min(95, Math.max(20, Number(opts.q) || c.mirrorQuality)),
      fps: Math.min(15, Math.max(1, Number(opts.fps) || c.mirrorFps)),
      mode: opts.mode === 'pause' ? 'pause' : 'live'
    };
    const delay = Math.max(60, Math.round(1000 / this.cfg.fps));
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(PS_DIR, 'capture.ps1'),
      '-Width', String(this.cfg.w), '-Quality', String(this.cfg.q),
      '-MinDelay', String(delay), '-MsgFile', this.msgFile
    ];
    this.stopping = false;
    this.error = null;
    try {
      this.child = spawn(powershell(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      this.error = String(e?.message || e);
      return { ok: false, error: this.error };
    }
    this.startedAt = Date.now();
    this.child.stdout.on('data', (d) => this.consume(d));
    let errTail = '';
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-400); });
    this.child.on('error', (e) => { this.error = String(e?.message || e); this.child = null; });
    this.child.on('close', (code) => {
      this.child = null;
      this.buf = Buffer.alloc(0);
      if (this.stopping) return;
      const tail = errTail.slice(-160);
      this.error = `capture berhenti (exit ${code}) ${tail}`.trim();
      const diedFast = Date.now() - this.startedAt < 8000;
      this.fastExits = diedFast ? (this.fastExits || 0) + 1 : 0;
      if (/malicious|blocked by your antivirus|AMSI/i.test(tail)) {
        this.error = 'capture layar diblokir antivirus/AMSI di device ini — tambahkan folder agent ke pengecualian, atau pakai "Bagikan layar ini" dari browser device';
        this.blockedByAmsi = true;
      }
      if (this.fastExits >= 3) {
        this.error = `${this.error} (percobaan ulang dihentikan)`;
        return;
      }
      setTimeout(() => { if (!this.stopping && !this.child) this.start({}); }, 2500);
    });
    return { ok: true, data: this.status() };
  }

  tune(opts = {}) {
    let changed = false;
    if (opts.w) { this.cfg.w = Math.min(1920, Math.max(320, Number(opts.w) || this.cfg.w)); changed = true; }
    if (opts.q) { this.cfg.q = Math.min(95, Math.max(20, Number(opts.q) || this.cfg.q)); changed = true; }
    if (opts.fps) { this.cfg.fps = Math.min(15, Math.max(1, Number(opts.fps) || this.cfg.fps)); changed = true; }
    if (opts.mode === 'pause' || opts.mode === 'live') { this.cfg.mode = opts.mode; changed = true; }
    if (!changed) return;
    const delay = Math.max(60, Math.round(1000 / this.cfg.fps));
    try {
      fs.writeFileSync(this.msgFile, `${this.cfg.w}|${this.cfg.q}|${delay}|${this.cfg.mode}`);
    } catch { /* the capture loop just keeps its last settings */ }
  }

  stop() {
    this.stopping = true;
    if (this.child) { try { this.child.kill(); } catch { /* gone */ } }
    this.child = null;
    this.buf = Buffer.alloc(0);
    return { ok: true, data: this.status() };
  }

  consume(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) {
        if (this.buf.length > 200) { this.buf = Buffer.alloc(0); this.error = 'header frame rusak'; }
        return;
      }
      const parts = this.buf.slice(0, nl).toString('ascii').trim().split(' ');
      if (parts[0] !== 'PRF1' || parts.length < 6) { this.buf = this.buf.slice(nl + 1); continue; }
      const len = Number(parts[1]) || 0;
      if (len <= 0 || len > 8_000_000) { this.buf = Buffer.alloc(0); this.error = 'ukuran frame tidak valid'; return; }
      if (this.buf.length < nl + 1 + len) return;
      const jpg = this.buf.slice(nl + 1, nl + 1 + len);
      this.buf = this.buf.slice(nl + 1 + len);
      this.publish({
        jpg,
        w: Number(parts[2]) || 0,
        h: Number(parts[3]) || 0,
        flags: Number(parts[4]) || 0,
        native: true
      });
    }
  }

  publish(frame) {
    this.latest = { ...frame, t: Date.now(), pushed: false, seq: ++this.seq };
    this.frames += 1;
    this.fastExits = 0;
    this.blockedByAmsi = false;
    this.error = null;
    this.flushWaiters();
  }

  push(jpegBuf, meta = {}) {
    if (!jpegBuf || jpegBuf.length < 100) return { ok: false, error: 'bingkai kosong' };
    this.pushed = { jpg: jpegBuf, w: Number(meta.w) || 0, h: Number(meta.h) || 0, flags: 0, t: Date.now(), pushed: true, seq: ++this.seq };
    this.frames += 1;
    this.flushWaiters();
    return { ok: true, data: { bytes: jpegBuf.length } };
  }

  flushWaiters() {
    if (!this.waiters.length) return;
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) w.resolve(this.bestFrame(w.since));
  }

  bestFrame(sinceSeq = 0) {
    const cands = [this.latest, this.pushed].filter((f) => f && f.seq > sinceSeq);
    if (!cands.length) return null;
    return cands.reduce((a, b) => (b.seq > a.seq ? b : a));
  }

  /** Waits for a frame with a sequence newer than `since`, or returns the freshest one on timeout. */
  frame({ since = 0, waitMs = 2200, source = 'auto' } = {}) {
    const pick = () => {
      if (source === 'push') return this.pushed;
      if (source === 'native') return this.latest;
      const a = this.latest;
      const b = this.pushed;
      if (!a) return b;
      if (!b) return a;
      return b.seq > a.seq ? b : a;
    };
    const now = pick();
    if (now && now.seq > since) return Promise.resolve(now);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        resolve(pick());
      }, waitMs);
      this.waiters.push({ since, resolve, timer });
    });
  }
}
