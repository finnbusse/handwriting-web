#!/usr/bin/env node
// Copies the capture modules from the handwriting-ml-fable repository into public/hw/.
// These files are never edited here: change them upstream, then run
//   node tools/sync-capture.mjs ../handwriting-ml-fable
// The manifest records the upstream commit and a SHA-256 per file; `--check` verifies it.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEST = join(ROOT, 'public', 'hw');
const MANIFEST = join(DEST, 'MANIFEST.json');
const FILES = [
  'js/capture/recorder.js', 'js/capture/hwline.js', 'js/capture/qa.js', 'js/capture/ink.js',
  'js/capture/look.js', 'js/capture/view.js', 'js/prompts.js', 'js/store.js',
  'styles.css', 'prompts/de-core.json',
  'fonts/instrument-sans-latin-wght.woff2', 'fonts/OFL.txt',
];
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

if (process.argv[2] === '--check') {
  const m = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const bad = Object.entries(m.files).filter(([f, h]) => !existsSync(join(DEST, f)) || sha(join(DEST, f)) !== h);
  if (bad.length) { console.error('changed or missing:', bad.map((b) => b[0]).join(', ')); process.exit(1); }
  console.log(`ok: ${Object.keys(m.files).length} files match ${m.commit.slice(0, 7)}`);
  process.exit(0);
}

const src = resolve(process.argv[2] || '../handwriting-ml-fable');
const git = (...a) => execFileSync('git', ['-C', src, ...a], { encoding: 'utf8' }).trim();
const dirty = git('status', '--porcelain', '--', 'web/index.html', ...FILES.map((f) => `web/${f}`));
if (dirty) { console.error('upstream files have uncommitted changes:\n' + dirty); process.exit(1); }
const files = {};
for (const f of FILES) {
  const to = join(DEST, f);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(join(src, 'web', f), to);
  files[f] = sha(to);
}
// The capture markup (icon sprite and the capture section) is cut out of the upstream page,
// so it always matches the element ids view.js expects.
const page = readFileSync(join(src, 'web', 'index.html'), 'utf8');
const cut = (from, to) => {
  const a = page.indexOf(from);
  const b = page.indexOf(to, a);
  if (a < 0 || b < 0) { console.error(`marker not found in index.html: ${from}`); process.exit(1); }
  return page.slice(a, b + to.length);
};
const sprite = cut('<svg width="0" height="0"', '</svg>');
const section = cut('<section class="view view-capture" id="v-erfassen"', '</dialog>\n  </section>');
writeFileSync(join(DEST, 'capture.html'), `${sprite}\n${section}\n`);
files['capture.html'] = sha(join(DEST, 'capture.html'));
writeFileSync(MANIFEST, JSON.stringify({
  source: 'https://github.com/finnbusse/handwriting-ml-fable', path: 'web/',
  commit: git('rev-parse', 'HEAD'), files,
}, null, 2) + '\n');
console.log(`copied ${FILES.length} files and the capture markup from ${git('rev-parse', '--short', 'HEAD')}`);
