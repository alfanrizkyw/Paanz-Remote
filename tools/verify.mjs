// Sanity checks that catch the boring-but-fatal bugs: hash parity, module load, DOM wiring.
// Run: node tools/verify.mjs   (from the repo root)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let fails = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fails += 1;
};

// 1. sha256 parity: the browser proof must equal the agent proof.
// Loaded as a data URL because web/*.js is browser ESM (no package.json type=module there).
const shaSrc = read('web/sha256.js');
const { sha256Hex } = await import(`data:text/javascript;base64,${Buffer.from(shaSrc, 'utf8').toString('base64')}`);
check('dashboard imports sha256.js', /from '\.\/sha256\.js'/.test(read('web/app.js')) && shaSrc.includes('export function sha256Hex'));
const vectors = ['a', 'abc', 'keluarga|paanz|rahasia123', 'x'.repeat(55), 'y'.repeat(56), 'z'.repeat(64), 'kunci|akun|user|päss🔒'];
for (let n = 0; n < 300; n++) vectors.push(Buffer.from(Array.from({ length: n }, (_, i) => 48 + ((i * 7 + n) % 74))).toString());
let bad = 0; let firstBad = '';
for (const v of vectors) {
  const mine = sha256Hex(v);
  const ref = crypto.createHash('sha256').update(Buffer.from(v, 'utf8')).digest('hex');
  if (mine !== ref) { bad += 1; if (!firstBad) firstBad = `len=${v.length}: ${mine} != ${ref}`; }
}
check(`sha256 browser == node:crypto (${vectors.length} vektor)`, bad === 0, bad ? `${bad} beda; ${firstBad}` : 'semua cocok');

// 2. every agent module parses and loads (cli.mjs runs main() on import, so it only gets a syntax check)
const { execFileSync } = await import('node:child_process');
for (const m of ['agent/lib/core.mjs', 'agent/lib/apps.mjs', 'agent/lib/mirror.mjs', 'agent/server.mjs']) {
  try { await import(pathToFileURL(path.join(root, m)).href); check(`import ${m}`, true); }
  catch (e) { check(`import ${m}`, false, e.message); }
}
try {
  execFileSync(process.execPath, ['--check', path.join(root, 'agent/cli.mjs')], { stdio: 'pipe' });
  check('syntax agent/cli.mjs', true);
} catch (e) { check('syntax agent/cli.mjs', false, String(e.stderr || e.message).slice(0, 200)); }

// 2b. PowerShell helpers must parse (they are the parts that touch the OS)
const psParse = `
$bad = @()
Get-ChildItem -Path (Join-Path '${root.replace(/'/g, "''")}' 'agent/win/*.ps1') | ForEach-Object {
  $t = $null; $e = $null
  [System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$t, [ref]$e) | Out-Null
  if ($e.Count) { $bad += ($_.Name + ':' + $e[0].Extent.StartLineNumber + ' ' + $e[0].Message) }
}
if ($bad.Count) { $bad -join '; ' } else { 'ps-parse-ok' }
`;
try {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psParse],
    { encoding: 'utf8', timeout: 60000 }).trim();
  check('powershell helpers parse', out === 'ps-parse-ok', out);
} catch (e) { check('powershell helpers parse', false, String(e.message).slice(0, 200)); }

// 3. dashboard script parses as an ES module (copied to .mjs so node checks it as ESM)
const html = read('web/index.html');
const js = read('web/app.js');
const os = await import('node:os');
const tmp = path.join(os.tmpdir(), `paanz-app-${Date.now()}.mjs`);
fs.writeFileSync(tmp, js);
try { execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); check('syntax web/app.js', true); }
catch (e) { check('syntax web/app.js', false, String(e.stderr || e.message).split('\n').slice(0, 4).join(' / ')); }
finally { fs.rmSync(tmp, { force: true }); }

// 4. every $('id') used by the dashboard exists in the markup
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const used = [...js.matchAll(/\$\('([a-z0-9-]+)'\)/gi)].map((m) => m[1]);
const missing = [...new Set(used)].filter((id) => !htmlIds.has(id));
check('DOM ids exist', missing.length === 0, missing.join(', '));

// 5. every icon reference resolves to a sprite symbol
const symbols = new Set([...html.matchAll(/<symbol id="([^"]+)"/g)].map((m) => m[1]));
const refs = new Set([...html.matchAll(/href="#(i-[a-z-]+)"/g)].map((m) => m[1]));
const badIcons = [...refs].filter((r) => !symbols.has(r));
check('icon symbols defined', badIcons.length === 0, badIcons.join(', '));

// 6. static assets referenced by the page exist on disk
const assets = [...html.matchAll(/(?:href|src)="\/([A-Za-z0-9._/-]+)"/g)].map((m) => m[1]);
const badFiles = [...new Set(assets)].filter((a) => !fs.existsSync(path.join(root, 'web', a)));
check('static assets present', badFiles.length === 0, badFiles.join(', '));

console.log(fails ? `\n${fails} problem(s)` : '\nsemua cek lolos');
process.exit(fails ? 1 : 0);
