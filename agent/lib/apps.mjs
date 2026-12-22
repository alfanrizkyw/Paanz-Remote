import path from 'node:path';
import { runPs, ICON_DIR } from './core.mjs';

const TTL_MS = 150000;

export class AppCatalog {
  constructor() {
    this.apps = [];
    this.at = 0;
    this.byKey = new Map();
    this.inflight = null;
    this.lastError = null;
    this.lastMs = 0;
  }

  async list(force = false) {
    if (!force && this.apps.length && Date.now() - this.at < TTL_MS) {
      return { apps: this.apps, cached: true, ms: 0, error: this.lastError };
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.scan(force).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async scan(force) {
    const res = await runPs('apps.ps1', { IconDir: ICON_DIR, Rebuild: force ? 1 : 0 }, { timeout: 150000 });
    this.lastMs = res.ms || 0;
    if (!res.ok || !res.data || !Array.isArray(res.data.apps)) {
      this.lastError = res.error || 'gagal memindai aplikasi';
      return { apps: this.apps, cached: true, ms: this.lastMs, error: this.lastError };
    }
    this.apps = res.data.apps;
    this.at = Date.now();
    this.byKey = new Map(this.apps.map((a) => [a.id, a]));
    this.lastError = null;
    return { apps: this.apps, cached: false, ms: this.lastMs, warnings: res.data.warnings || [], error: null };
  }

  get(id) {
    return this.byKey.get(id) || null;
  }

  iconPath(id) {
    if (!/^[0-9a-f]{12}$/.test(String(id || ''))) return null;
    return path.join(ICON_DIR, `${id}.png`);
  }

  describe(id) {
    const app = this.get(id);
    if (!app) return null;
    return { id: app.id, name: app.name, kind: app.kind, target: app.target, args: app.args };
  }
}

export function matchQuery(apps, q) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return apps;
  const words = needle.split(/\s+/).filter(Boolean);
  return apps.filter((a) => {
    const hay = `${a.name} ${a.target || ''} ${a.kind}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
