#!/usr/bin/env node
// Copies the writing engine and the page modules from the handwriting-ml-fable repository
// into mcp/vendor/. These files are never edited here: change them upstream, then run
//   node tools/sync-engine.mjs ../handwriting-ml-fable              (its checked-out HEAD, clean)
//   node tools/sync-engine.mjs ../handwriting-ml-fable --commit <rev> (any commit, read with git show;
//                                                                       the working tree may be dirty)
// The manifest records the upstream commit and a SHA-256 per file; `--check` verifies it.
// A sync is refused when a vendored module imports a file that is not in FILES below.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEST = join(ROOT, 'mcp', 'vendor');
const MANIFEST = join(DEST, 'MANIFEST.json');
// What the server runs: the engine (worker.js runs unmodified in worker_threads), the
// page mode's text -> plan -> layout -> PDF modules, and their imports. Paths below web/js/.
const FILES = [
  'engine/engine.js', 'engine/kernel.js', 'engine/kernel.wasm', 'engine/worker.js',
  'generate/document.js', 'generate/layout.js', 'generate/decor.js', 'generate/markup.js',
  'generate/unwrap.js', 'generate/render.js', 'generate/pdf.js', 'generate/ai-prompt.js',
  'capture/ink.js',
];
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

if (process.argv[2] === '--check') {
  if (!existsSync(MANIFEST)) { console.error('no manifest: run the sync first'); process.exit(1); }
  const m = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const listed = Object.keys(m.files);
  const missing = FILES.filter((f) => !listed.includes(f));
  const bad = Object.entries(m.files).filter(([f, h]) => !existsSync(join(DEST, f)) || sha(join(DEST, f)) !== h);
  if (bad.length || missing.length) {
    console.error('changed or missing:', [...bad.map((b) => b[0]), ...missing].join(', '));
    process.exit(1);
  }
  console.log(`ok: ${listed.length} files match ${m.commit.slice(0, 7)}`);
  process.exit(0);
}

const args = process.argv.slice(2);
const at = args.indexOf('--commit');
const rev = at >= 0 ? args[at + 1] : null;
if (at >= 0 && !rev) { console.error('--commit needs a revision'); process.exit(1); }
const src = resolve(args.find((a, i) => !a.startsWith('--') && i !== at + 1) || '../handwriting-ml-fable');
const git = (...a) => execFileSync('git', ['-C', src, ...a], { encoding: 'utf8' }).trim();
let commit;
const content = {};
if (rev) {
  commit = git('rev-parse', '--verify', `${rev}^{commit}`);
  for (const f of FILES) {
    content[f] = execFileSync('git', ['-C', src, 'show', `${commit}:web/js/${f}`], { maxBuffer: 64 << 20 });
  }
} else {
  const dirty = git('status', '--porcelain', '--', ...FILES.map((f) => `web/js/${f}`));
  if (dirty) { console.error('upstream files have uncommitted changes (or use --commit <rev>):\n' + dirty); process.exit(1); }
  commit = git('rev-parse', 'HEAD');
  for (const f of FILES) content[f] = readFileSync(join(src, 'web', 'js', f));
}
// every relative import of a vendored module must be vendored too
const missing = new Set();
for (const f of FILES.filter((x) => x.endsWith('.js'))) {
  const text = content[f].toString('utf8');
  for (const m of text.matchAll(/(?:from\s*|import\s*\(\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const target = join(dirname(f), m[1]).replace(/\\/g, '/');
    if (!FILES.includes(target)) missing.add(`${target} (imported by ${f})`);
  }
}
if (missing.size) {
  console.error(`not synced: these imports are not in FILES of tools/sync-engine.mjs:\n  ${[...missing].join('\n  ')}`);
  process.exit(1);
}
rmSync(DEST, { recursive: true, force: true });
const files = {};
for (const f of FILES) {
  const to = join(DEST, f);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, content[f]);
  files[f] = sha(to);
}
writeFileSync(MANIFEST, JSON.stringify({ source: 'handwriting-ml-fable', path: 'web/js/', commit, files }, null, 2) + '\n');
console.log(`copied ${FILES.length} files from ${commit.slice(0, 7)}`);
