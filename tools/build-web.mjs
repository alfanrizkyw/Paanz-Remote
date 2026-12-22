// Copies the no-build dashboard into dist/ so Vercel can deploy it as static output.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'web');
const out = path.join(root, 'dist');

if (!fs.existsSync(src)) {
  console.error('folder web/ tidak ada');
  process.exit(1);
}
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });

const files = fs.readdirSync(out, { recursive: true, encoding: 'utf8' })
  .filter((f) => fs.statSync(path.join(out, f)).isFile());
const needed = ['index.html', 'app.js', 'styles.css', 'sha256.js', 'manifest.webmanifest'];
const missing = needed.filter((f) => !files.includes(f));
if (missing.length) {
  console.error(`dist/ kurang file: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`dist/ siap: ${files.length} file, ${requiredSize(out)} KB`);

function requiredSize(dir) {
  return Math.round(files.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0) / 1024);
}
