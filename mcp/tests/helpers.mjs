// Shared test helpers: a server in this process on a free port, a real MCP client over
// Streamable HTTP, and PDF checks.
//
// Tests that write need a model: HANDSCHRIFT_TEST_MODEL names a folder with model.json
// and model.bin (the app's export). Without it those tests are skipped with a message.
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { Service } from '../src/service.js';
import { createHttpServer } from '../src/http.js';
import { newKey, keyHash } from '../src/keys.js';

const given = process.env.HANDSCHRIFT_TEST_MODEL ? path.resolve(process.env.HANDSCHRIFT_TEST_MODEL) : null;
export const MODEL = given && existsSync(path.join(given, 'model.json')) && existsSync(path.join(given, 'model.bin')) ? given : null;
export const NO_MODEL = 'no model: set HANDSCHRIFT_TEST_MODEL to a folder with model.json and model.bin to run this test';
export const needsModel = MODEL ? {} : { skip: NO_MODEL };

export const SECRET_WORD = 'Zebrafinkenkonfitüre';    // in test texts; must never reach a log

/** A temporary data folder with a keys.json holding the hashes of fresh keys. */
export function dataDir(accounts = { standard: {} }, keys = [{ account: 'standard' }]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hw-mcp-test-'));
  const made = keys.map((k) => ({ ...k, key: newKey() }));
  writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    keys: made.map((k) => ({ sha256: keyHash(k.key), account: k.account, ...(k.revoked ? { revoked: true } : {}), ...(k.expires ? { expires: k.expires } : {}) })),
    accounts,
  }));
  return { dir, keys: made.map((k) => k.key) };
}

/** The test model under a neutral folder name (the name is the model version). */
export function modelLink(dir) {
  if (!MODEL) return null;
  const m = path.join(dir, 'test-model');
  mkdirSync(m, { recursive: true });
  for (const f of ['model.json', 'model.bin']) symlinkSync(path.join(MODEL, f), path.join(m, f));
  return m;
}

/**
 * Starts the service and its HTTP server on 127.0.0.1 and a free port.
 * env: extra environment (strings); options.model: false to start without a model.
 */
export async function start(env = {}, { model = true, keys } = {}) {
  const { dir, keys: made } = dataDir(undefined, keys);
  const modelDir = model ? modelLink(dir) : null;
  const cfg = loadConfig({
    HANDSCHRIFT_DATA: dir, HANDSCHRIFT_WORKERS: '2', HANDSCHRIFT_LOG_LEVEL: 'debug',
    ...(modelDir ? { HANDSCHRIFT_MODEL_DIR: modelDir } : {}),
    ...env,
  });
  const lines = [];
  const log = createLogger('debug', (line) => lines.push(line));
  const service = new Service(cfg, log, { reader: null });
  await service.start();
  const server = createHttpServer(service, log);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const responses = [];
  return {
    dir, cfg, service, server, url, key: made[0], keys: made, responses,
    logs: () => lines.join('\n'),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await service.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A real MCP client over Streamable HTTP. era: 'legacy' (initialize) or 'auto'
 * (server/discover first). Every response body is recorded in `record` when given.
 */
export async function connect(url, key, { path: p = '/mcp', era = 'legacy', record = null, header = 'authorization' } = {}) {
  const headers = !key ? {} : header === 'authorization' ? { authorization: `Bearer ${key}` } : { [header]: key };
  const recordingFetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!record) return res;
    const copy = res.clone();
    copy.text().then((t) => record.push(t), () => {});
    return res;
  };
  const client = new Client({ name: 'handschrift-test', version: '1.0.0' }, { versionNegotiation: { mode: era } });
  const transport = new StreamableHTTPClientTransport(new URL(url + p), { requestInit: { headers }, fetch: recordingFetch });
  await client.connect(transport);
  return client;
}

/** Page count of a PDF, after basic validity checks (header, trailer, xref). */
export function pdfPages(bytes) {
  const buf = Buffer.from(bytes);
  const head = buf.subarray(0, 8).toString('latin1');
  const tail = buf.subarray(-1024).toString('latin1');
  if (!head.startsWith('%PDF-')) throw new Error('no PDF header');
  if (!tail.includes('%%EOF') || !tail.includes('startxref')) throw new Error('no PDF trailer');
  const text = buf.toString('latin1');
  return (text.match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
}

/** The link in a tool result's text. */
export const linkOf = (text) => {
  const m = /(https?:\/\/\S+\/files\/[A-Za-z0-9_-]{22})/.exec(text);
  return m ? m[1] : null;
};

export const textOf = (result) => (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

export async function waitFor(fn, { timeout = 240_000, every = 250 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, every));
  }
}
