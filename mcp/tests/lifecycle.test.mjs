// The server as a whole over time: the waiting page, the queue and the hourly budget
// with real documents, and a shutdown (SIGTERM to `node src/main.js`) that answers the
// waiting call, stops quickly and leaves a meaningful link after the restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start, connect, textOf, pdfPages, waitFor, needsModel, dataDir, modelLink, SECRET_WORD } from './helpers.mjs';

const MCP_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LONG = Array.from({ length: 10 }, (_, i) => `Zeile ${i + 1} mit ${SECRET_WORD} und noch ein paar Wörtern dazu.`).join('\n\n');

test('waiting page, a full queue and the hourly budget, each answered in one line', needsModel, async () => {
  const s = await start({ HANDSCHRIFT_WAIT_SECONDS: '0', HANDSCHRIFT_QUEUE: '1', HANDSCHRIFT_BUDGET: '3' });
  try {
    const c = await connect(s.url, s.key);
    const r1 = await c.callTool({ name: 'handschrift_pdf', arguments: { text: LONG } });
    assert.match(textOf(r1), /Wird noch geschrieben/);
    const page = await fetch(r1.structuredContent.link);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /http-equiv="refresh"/);
    assert.match(html, /Stücken|Wartet|Setzt|neu geschrieben/);
    assert.ok(!html.includes(SECRET_WORD), 'the waiting page never shows the text');
    const r2 = await c.callTool({ name: 'handschrift_pdf', arguments: { text: 'Ein zweiter kurzer Text.' } });
    assert.ok(!r2.isError, textOf(r2));
    const st2 = await c.callTool({ name: 'handschrift_status', arguments: { document_id: r2.structuredContent.document_id } });
    assert.ok(['wartet', 'schreibt', 'fertig'].includes(st2.structuredContent.status));
    const r3 = await c.callTool({ name: 'handschrift_pdf', arguments: { text: 'Ein dritter kurzer Text.' } });
    assert.equal(r3.isError, true);
    assert.match(textOf(r3), /warten/);
    assert.ok(!textOf(r3).includes('\n'));
    for (const r of [r1, r2]) {
      await waitFor(async () => (await fetch(r.structuredContent.link, { method: 'HEAD' })).headers.get('content-type') === 'application/pdf', { every: 500 });
    }
    assert.ok(pdfPages(Buffer.from(await (await fetch(r1.structuredContent.link)).arrayBuffer())) >= 1);
    const r4 = await c.callTool({ name: 'handschrift_pdf', arguments: { text: 'Der dritte zählt.' } });
    assert.ok(!r4.isError, textOf(r4));
    const r5 = await c.callTool({ name: 'handschrift_pdf', arguments: { text: 'Der vierte nicht mehr.' } });
    assert.equal(r5.isError, true);
    assert.match(textOf(r5), /in der letzten Stunde/);
    await c.close();
    assert.ok(!s.logs().includes(s.key) && !s.logs().includes(SECRET_WORD));
  } finally { await s.close(); }
});

const freePort = () => new Promise((resolve) => {
  const srv = createServer().listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

async function runMain(dir, modelDir, env = {}) {
  const port = await freePort();
  const out = [];
  const child = spawn(process.execPath, ['src/main.js'], {
    cwd: MCP_DIR,
    env: { PATH: process.env.PATH, HANDSCHRIFT_DATA: dir, HANDSCHRIFT_MODEL_DIR: modelDir, PORT: String(port), HANDSCHRIFT_HOST: '127.0.0.1', HANDSCHRIFT_WORKERS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => out.push(String(d)));
  child.stderr.on('data', (d) => out.push(String(d)));
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => { try { return (await fetch(`${url}/healthz`)).ok; } catch { return false; } }, { timeout: 30_000, every: 100 });
  return { child, url, output: () => out.join('') };
}

test('shutdown answers the waiting call, stops fast, and the link says "interrupted" after a restart', needsModel, async () => {
  const { dir, keys: [key] } = dataDir();
  const modelDir = modelLink(dir);
  try {
    const first = await runMain(dir, modelDir, { HANDSCHRIFT_WAIT_SECONDS: '120' });
    const c = await connect(first.url, key);
    const answer = c.callTool({ name: 'handschrift_pdf', arguments: { text: `${LONG}\n\n${LONG}\n\n${LONG}` } }, { timeout: 300_000 });
    const files = path.join(dir, 'files');
    await waitFor(() => { try { return readdirSync(files).some((f) => f.endsWith('.json')); } catch { return false; } }, { timeout: 30_000, every: 100 });
    await new Promise((r) => setTimeout(r, 1000));
    const t0 = Date.now();
    first.child.kill('SIGTERM');
    const r = await answer;
    assert.equal(r.isError, true);
    assert.match(textOf(r), /neu/);
    assert.ok(!textOf(r).includes('\n'));
    await new Promise((resolve) => first.child.once('exit', resolve));
    const stopMs = Date.now() - t0;
    assert.ok(stopMs < 20_000, `stopped after ${stopMs} ms`);
    console.log(`stopped ${stopMs} ms after SIGTERM`);
    assert.ok(!first.output().includes(key) && !first.output().includes(SECRET_WORD));
    await c.close().catch(() => {});

    const id = readdirSync(files).find((f) => f.endsWith('.json')).slice(0, -5);
    const again = await runMain(dir, modelDir);
    try {
      const page = await fetch(`${again.url}/d/${id}`);
      assert.equal(page.status, 410);
      const html = await page.text();
      assert.match(html, /unterbrochen/);
      assert.ok(!html.includes(SECRET_WORD));
    } finally {
      again.child.kill('SIGTERM');
      await new Promise((resolve) => again.child.once('exit', resolve));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
