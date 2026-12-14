// Parts without HTTP: keys, authentication, options, links, the store, budgets and the
// queue, the engine pool's environment, the model source. None needs a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, existsSync, mkdirSync, utimesSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { newKey, wellFormed, keyHash, keyId, KeyStore, crc32, parseKeysFile, STALE_MS } from '../src/keys.js';
import { credentialOf, authenticate, FailureThrottle } from '../src/auth.js';
import { readArguments, todayIn, DEFAULTS } from '../src/options.js';
import { Store, Writer, Job, Refused, newId, ID_RE, metaOf } from '../src/jobs.js';
import { Service, fileName } from '../src/service.js';
import { loadConfig } from '../src/config.js';
import { EnginePool } from '../src/engine/pool.js';
import { ModelSource, FolderReader, HubReader } from '../src/models.js';
import { titleOf, source } from '../src/pipeline.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'hw-mcp-unit-'));

// ------------------------------------------------------------------ keys

test('keys have the ink_ layout with a checksum, and legacy keys stay valid', () => {
  const k = newKey();
  assert.match(k, /^ink_[0-9A-Za-z]{36}$/);
  assert.ok(wellFormed(k));
  const typo = k.slice(0, 10) + (k[10] === 'a' ? 'b' : 'a') + k.slice(11);
  assert.equal(wellFormed(typo), false, 'one wrong character fails the checksum');
  assert.ok(wellFormed('A'.repeat(43)), 'a 43-character base64url key of the earlier server');
  assert.equal(wellFormed('kurz'), false);
  assert.equal(wellFormed(undefined), false);
  assert.equal(crc32('123456789'), 0xCBF43926, 'CRC-32 check value');
  assert.equal(keyId(keyHash(k)).length, 8);
  assert.notEqual(newKey(), newKey());
});

test('the key store maps keys to accounts and honours revoked and expired entries', () => {
  const dir = tmp();
  const [a, b, c, d] = [newKey(), newKey(), newKey(), newKey()];
  const file = path.join(dir, 'keys.json');
  writeFileSync(file, JSON.stringify({
    keys: [
      { sha256: keyHash(a), account: 'schule', label: 'Laptop' },
      { sha256: keyHash(b), revoked: true },
      { sha256: keyHash(c), expires: '2000-01-01T00:00:00Z' },
      { sha256: 'kein hash' },
    ],
    accounts: { schule: { model: 'neuest' } },
  }));
  const store = new KeyStore({ envHashes: [keyHash(d)], file });
  store.refreshLocal(true);
  assert.deepEqual(store.check(a), { keyId: keyId(keyHash(a)), account: 'schule', settings: { model: 'neuest' } });
  assert.equal(store.check(b), null, 'revoked');
  assert.equal(store.check(c), null, 'expired');
  assert.equal(store.check(d).account, 'standard', 'from the environment');
  assert.equal(store.check(newKey()), null, 'unknown');
  assert.equal(store.check('not a key'), null);
  assert.equal(parseKeysFile(readFileSync(file)).keys.length, 3, 'the broken entry is skipped');
  rmSync(dir, { recursive: true });
});

test('the key file is read again when it changes; a broken file keeps the last keys', () => {
  const dir = tmp();
  const file = path.join(dir, 'keys.json');
  const k = newKey();
  let t = 0;
  const store = new KeyStore({ file, now: () => t });
  store.refreshLocal(true);
  assert.equal(store.check(k), null);
  writeFileSync(file, JSON.stringify({ keys: [{ sha256: keyHash(k) }] }));
  t += 5_000;
  assert.ok(store.check(k), 'picked up without a restart');
  writeFileSync(file, '{ broken');
  utimesSync(file, new Date(), new Date(Date.now() + 10_000));
  t += 5_000;
  assert.ok(store.check(k), 'kept after a broken write');
  rmSync(dir, { recursive: true });
});

test('remote keys: a revocation anywhere wins, and unreadable keys go after an hour', async () => {
  const k = newKey();
  let t = 0;
  let remote = JSON.stringify({ keys: [{ sha256: keyHash(k), account: 'fern' }] });
  const store = new KeyStore({ fetchRemote: async () => { if (remote === null) throw new Error('offline'); return Buffer.from(remote); }, now: () => t });
  await store.refreshRemote();
  assert.equal(store.check(k).account, 'fern');
  remote = null;
  t += 61_000;
  await store.refreshRemote();
  assert.ok(store.check(k), 'kept while the source is briefly unreadable');
  t += STALE_MS + 61_000;
  await store.refreshRemote();
  assert.equal(store.check(k), null, 'dropped after an hour without a good read');

  const dir = tmp();
  const file = path.join(dir, 'keys.json');
  writeFileSync(file, JSON.stringify({ keys: [{ sha256: keyHash(k) }] }));
  remote = JSON.stringify({ keys: [{ sha256: keyHash(k), revoked: true }] });
  const both = new KeyStore({ file, fetchRemote: async () => Buffer.from(remote) });
  both.refreshLocal(true);
  await both.refreshRemote();
  assert.equal(both.check(k), null);
  rmSync(dir, { recursive: true });
});

// ------------------------------------------------------------------ authentication

test('credentials come only from headers; conflicting ones are invalid', () => {
  assert.deepEqual(credentialOf({ authorization: 'Bearer abc' }), { key: 'abc' });
  assert.deepEqual(credentialOf({ 'x-api-key': ' abc ' }), { key: 'abc' });
  assert.deepEqual(credentialOf({ 'x-auth-token': 'abc', authorization: 'bearer abc' }), { key: 'abc' });
  assert.deepEqual(credentialOf({}), { key: null });
  assert.equal(credentialOf({ authorization: 'Basic abc' }).key, '', 'another scheme is a wrong key');
  assert.ok(credentialOf({ authorization: 'Bearer a', 'x-api-key': 'b' }).conflict);
});

test('failed authentications are throttled per address, valid keys always pass', () => {
  const k = newKey();
  let t = 0;
  const keys = new KeyStore({ envHashes: [keyHash(k)] });
  const throttle = new FailureThrottle(3, 60_000, () => t);
  for (let i = 0; i < 3; i++) assert.equal(authenticate({ authorization: `Bearer ${newKey()}` }, '1.2.3.4', keys, throttle).status, 401);
  assert.equal(authenticate({ authorization: `Bearer ${newKey()}` }, '1.2.3.4', keys, throttle).status, 429);
  assert.ok(authenticate({ authorization: `Bearer ${k}` }, '1.2.3.4', keys, throttle).ok);
  assert.equal(authenticate({ authorization: `Bearer ${newKey()}` }, '5.6.7.8', keys, throttle).status, 401, 'other addresses are not affected');
  assert.equal(authenticate({}, '1.2.3.4', keys, throttle).reason, 'missing');
  t += 61_000;
  assert.equal(authenticate({ authorization: `Bearer ${newKey()}` }, '1.2.3.4', keys, throttle).status, 401, 'the window passes');
});

// ------------------------------------------------------------------ options

test('options: synonyms, umlauts, notes for unknown values, rounding, seeds', () => {
  const r = readArguments({ text: 'Hallo', farbe: 'dark', groesse: 'Groß', stift: 'Füller', papier: 'grid', tinte: 'schwarz', format: 'md' });
  assert.deepEqual(r.options, { ...DEFAULTS, farbe: 'dunkel', groesse: 'gross', stift: 'fueller', papier: 'kariert', tinte: 'black', format: 'markdown' });
  assert.deepEqual(r.notes, []);
  assert.ok(Number.isInteger(r.seed));

  const n = readArguments({ text: 'Hallo', papier: 'rot', farbe: 7, strichstaerke: 0.3, lesbarkeit: 5, seed: -1, schrift: 'x' });
  assert.equal(n.options.papier, 'liniert');
  assert.equal(n.options.farbe, 'hell');
  assert.equal(n.options.strichstaerke, 0.32);
  assert.equal(n.options.lesbarkeit, 1.2);
  assert.deepEqual(n.notes, [
    'Unbekannte Angabe „schrift“ ignoriert',
    'papier „rot“ unbekannt, liniert verwendet',
    'farbe „7“ unbekannt, hell verwendet',
    'strichstaerke 0.3 auf 0.32 gerundet',
    'lesbarkeit 5 liegt außerhalb von 0 bis 1.2, 1.2 verwendet',
    'seed ungültig (ganze Zahl von 0 bis 4294967295), zufällig gewählt',
  ]);
  assert.equal(readArguments({ text: 'x', seed: 42 }).seed, 42);
  assert.deepEqual(readArguments({ text: 'x', farbe: 'dunkel', tinte: 'blue', stift: 'bleistift', strichstaerke: 0.14 }).look,
    { pen: 'bleistift', width: 0.14, scheme: 'light_on_dark', ink: 'blue' });
});

test('a missing or oversized text is refused with one German sentence', () => {
  assert.throws(() => readArguments({}, { Refused }), (e) => e instanceof Refused && /Es fehlt der Text/.test(e.message));
  assert.throws(() => readArguments({ text: '   ' }, { Refused }), Refused);
  assert.throws(() => readArguments({ text: 'ab'.repeat(30) }, { maxChars: 50, Refused }), (e) => /zu lang \(60 Zeichen, höchstens 50\)/.test(e.message));
  assert.ok(readArguments({ text: '€'.repeat(50) }, { maxChars: 50 }), 'counted in characters, not bytes');
});

test('{datum} follows the time zone', () => {
  const now = new Date('2026-03-01T23:30:00Z');
  assert.equal(todayIn('Europe/Berlin', now).getDate(), 2);
  assert.equal(todayIn('America/New_York', now).getDate(), 1);
  assert.equal(todayIn('Not/AZone', now), now);
});

test('titles and sources follow the app', () => {
  assert.equal(titleOf(source('# {datum} {mitte} Fotosynthese {rechts} Bio\n\nText', { today: new Date(2026, 0, 2) })), 'Fotosynthese');
  assert.equal(titleOf(source('Nur ein Satz.\nZweite Zeile')), 'Nur ein Satz.');
  assert.equal(source('Ganz normaler Text.').format, 'text');
  assert.equal(source('# Titel\n\n- eins\n- zwei').format, 'markdown');
  assert.equal(fileName('Brief: an/die "Oma"?'), 'Brief an die Oma.pdf');
  assert.equal(fileName(''), 'Handschrift.pdf');
});

// ------------------------------------------------------------------ links

test('links use the public address; forged host headers fall back to a safe value', () => {
  const svc = Object.create(Service.prototype);
  svc.cfg = { publicUrl: null };
  assert.equal(svc.baseUrl({ host: 'example.test:8080' }), 'http://example.test:8080');
  assert.equal(svc.baseUrl({ host: 'a.test', 'x-forwarded-host': 'b.test', 'x-forwarded-proto': 'https' }), 'https://b.test');
  assert.equal(svc.baseUrl({ host: 'evil.test/"><script>' }), 'http://localhost');
  assert.equal(svc.baseUrl({ host: 'a.test', 'x-forwarded-proto': 'javascript' }), 'http://a.test');
  svc.cfg = { publicUrl: 'https://handschrift.example' };
  assert.equal(svc.baseUrl({ host: 'evil.test', 'x-forwarded-host': 'evil.test' }), 'https://handschrift.example');
});

test('config: defaults and the public address without a trailing slash', () => {
  const c = loadConfig({ HANDSCHRIFT_PUBLIC_URL: 'https://handschrift.example/', HANDSCHRIFT_BUDGET: '5' });
  assert.equal(c.publicUrl, 'https://handschrift.example');
  assert.equal(c.budget, 5);
  assert.equal(c.calls, 10);
  assert.equal(c.port, 8080);
  assert.equal(c.maxChars, 40000);
});

// ------------------------------------------------------------------ store

test('ids are 128-bit base64url; bad ids never touch the file system', () => {
  const dir = tmp();
  const store = new Store({ data: dir });
  const id = newId();
  assert.match(id, ID_RE);
  for (const bad of ['../keys', '..%2Fkeys', 'a'.repeat(21), 'a'.repeat(23), '', null, 42, 'abc/def', `${'a'.repeat(21)}.`]) {
    assert.equal(store.base(bad), null, String(bad));
    assert.equal(store.meta(bad), null);
    assert.equal(store.pdfPath(bad), null);
    assert.equal(store.text(bad), null);
  }
  assert.equal(store.pagePath(id, 0), null);
  assert.equal(store.pagePath(id, 1.5), null);
  rmSync(dir, { recursive: true });
});

test('the stored description never holds the text', () => {
  const job = new Job({ keyId: 'k', account: 'a', prepared: { plan: { pieces: [1, 2] } }, title: 'T', options: { papier: 'liniert' } });
  job.seed = 1; job.unsupported = []; job.notes = [];
  const meta = JSON.stringify(metaOf(job));
  assert.ok(!meta.includes('prepared') && !meta.includes('"text"'));
  assert.equal(metaOf(job).state, 'writing');
});

test('cleanup: by age, then the oldest until the size fits; running documents stay', () => {
  const dir = tmp();
  const store = new Store({ data: dir, keepDays: 1, maxMb: 0.003 });
  const ids = [newId(), newId(), newId(), newId()];
  const old = new Date(Date.now() - 2 * 86_400_000);
  ids.forEach((id, i) => {
    writeFileSync(path.join(store.dir, `${id}.pdf`), Buffer.alloc(1000));
    writeFileSync(path.join(store.dir, `${id}.json`), JSON.stringify({ created: Date.now(), account: 'a' }));
    const t = i === 0 ? old : new Date(Date.now() - (10 - i) * 1000);
    for (const f of [`${id}.pdf`, `${id}.json`]) utimesSync(path.join(store.dir, f), t, t);
  });
  const running = new Job({ id: ids[1], keyId: 'k', account: 'a', prepared: null });
  store.jobs.set(ids[1], running);
  writeFileSync(path.join(store.dir, 'stray.tmp'), 'x');
  utimesSync(path.join(store.dir, 'stray.tmp'), old, old);
  store.cleanup();
  const left = new Set(readdirSync(store.dir).map((f) => f.split('.')[0]));
  assert.ok(!left.has(ids[0]), 'too old');
  assert.ok(left.has(ids[1]), 'being written');
  assert.ok(!left.has(ids[2]), 'oldest of the rest, over the size cap');
  assert.ok(left.has(ids[3]), 'newest');
  assert.ok(!left.has('stray'), 'stale temporary file');
  rmSync(dir, { recursive: true });
});

test('documents are listed per account, newest first', () => {
  const dir = tmp();
  const store = new Store({ data: dir });
  const [a, b, c] = [newId(), newId(), newId()];
  store.writeMeta(a, { created: Date.now() - 2000, account: 'x', title: 'A' });
  store.writeMeta(b, { created: Date.now() - 1000, account: 'x', title: 'B' });
  store.writeMeta(c, { created: Date.now(), account: 'y', title: 'C' });
  assert.deepEqual(store.list('x').map((m) => m.title), ['B', 'A']);
  assert.deepEqual(store.list('y').map((m) => m.id), [c]);
  rmSync(dir, { recursive: true });
});

// ------------------------------------------------------------------ budgets and the queue

function writerWith(cfg, run) {
  const dir = tmp();
  const store = new Store({ data: dir });
  return { writer: new Writer({ calls: 100, budget: 100, queue: 3, maxMinutes: 20, ...cfg }, store, run), store, dir };
}
const jobFor = (keyId = 'k') => Object.assign(new Job({ keyId, account: 'a', prepared: { plan: { pieces: [1] } }, title: 't', options: {} }), { seed: 1, unsupported: [], notes: [] });

test('calls and documents per key and hour, refused calls counting too', () => {
  const { writer, dir } = writerWith({ calls: 3, budget: 2 }, async () => {});
  writer.countCall('k'); writer.countCall('k'); writer.countCall('k');
  assert.throws(() => writer.countCall('k'), /zu viele Aufrufe/);
  writer.countCall('other');
  const t1 = writer.reserve('k2');
  writer.release('k2', t1);
  writer.reserve('k2'); writer.reserve('k2');
  assert.throws(() => writer.reserve('k2'), /schon 2 PDFs/);
  rmSync(dir, { recursive: true });
});

test('one document at a time, a short queue, refusals before any work', async () => {
  const gates = [];
  const { writer, dir } = writerWith({ queue: 2 }, (job) => new Promise((resolve) => gates.push(resolve)));
  const jobs = [jobFor(), jobFor(), jobFor()];
  for (const j of jobs) { writer.reserve('k'); writer.submit(j); }
  await new Promise((r) => setImmediate(r));
  assert.equal(writer.current, jobs[0]);
  assert.equal(writer.position(jobs[1]), 1);
  assert.equal(writer.position(jobs[2]), 2);
  assert.throws(() => writer.reserve('k'), /zu viele Texte/);
  gates.shift()();
  await jobs[0].finished;
  assert.equal(jobs[0].state, 'done');
  await new Promise((r) => setImmediate(r));
  assert.equal(writer.current, jobs[1]);
  gates.shift()(); await jobs[1].finished;
  await new Promise((r) => setImmediate(r));
  gates.shift()(); await jobs[2].finished;
  assert.ok(!writer.busy);
  rmSync(dir, { recursive: true });
});

test('a document stops at the deadline and on shutdown; waiting ones never start', async () => {
  let ran = 0;
  const { writer, store, dir } = writerWith({ maxMinutes: 0.002 }, async (job) => {
    ran++;
    while (!job.stopped()) await new Promise((r) => setTimeout(r, 10));
    throw Object.assign(new Error('stop'), { stop: job.stopped() });
  });
  const a = jobFor();
  writer.reserve('k'); writer.submit(a);
  await a.finished;
  assert.equal(a.state, 'failed');
  assert.match(a.error, /länger als/);
  assert.equal(store.meta(a.id).state, 'failed');

  const b = jobFor(); const c = jobFor();
  writer.reserve('k'); writer.submit(b);
  writer.reserve('k'); writer.submit(c);
  writer.cfg.maxMinutes = 20;
  await new Promise((r) => setTimeout(r, 30));
  writer.stopAll();
  await Promise.all([b.finished, c.finished]);
  assert.match(b.error, /neu gestartet/);
  assert.match(c.error, /neu gestartet/);
  assert.equal(store.meta(b.id).state, 'writing', 'on disk: interrupted, for the link after a restart');
  assert.equal(ran, 2, 'the waiting document never started');
  rmSync(dir, { recursive: true });
});

// ------------------------------------------------------------------ engine and models

test('engine workers get no environment (no tokens)', async () => {
  const dir = tmp();
  const script = path.join(dir, 'fake-worker.mjs');
  writeFileSync(script, `import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'load') parentPort.postMessage({ type: 'ready', kernel: 'wasm' });
  if (m.type === 'write') parentPort.postMessage({ type: 'done', id: m.id, result: { ...process.env } });
});`);
  process.env.HF_TOKEN = 'hf_test_value_that_must_not_reach_a_worker';
  try {
    const pool = new EnginePool({ size: 1, script: new URL(`file://${script}`) });
    await pool.load('v', {}, Buffer.alloc(1));
    const env = await pool.write('a', 0.4, 1);
    assert.deepEqual(Object.keys(env), []);
    await pool.close();
  } finally {
    delete process.env.HF_TOKEN;
    rmSync(dir, { recursive: true });
  }
});

test('the newest model from the repository index, checked and cached; offline keeps it', async () => {
  const dir = tmp();
  const repo = path.join(dir, 'repo');
  const bin = Buffer.from('synthetic weights, not a model');
  const manifest = { format: 1, bytes: bin.length, sha256: createHash('sha256').update(bin).digest('hex') };
  for (const id of ['hw-rnn-model-x-20260101-000000', 'hw-rnn-model-x-20260201-000000']) {
    mkdirSync(path.join(repo, 'models', id), { recursive: true });
    writeFileSync(path.join(repo, 'models', id, 'model.json'), JSON.stringify(manifest));
    writeFileSync(path.join(repo, 'models', id, 'model.bin'), bin);
  }
  writeFileSync(path.join(repo, 'models', 'index.json'), JSON.stringify({ models: [{ id: 'hw-rnn-model-x-20260201-000000' }, { id: 'hw-rnn-model-x-20260101-000000' }] }));
  const reader = new FolderReader(repo);
  let t = 0;
  const src = new ModelSource({ data: path.join(dir, 'data'), reader, now: () => t });
  const m = await src.get(null);
  assert.equal(m.version, 'hw-rnn-model-x-20260201-000000');
  assert.deepEqual(readdirSync(path.join(dir, 'data', 'models')), [m.version]);
  const older = await src.get('hw-rnn-model-x-20260101-000000');
  assert.equal(older.version, 'hw-rnn-model-x-20260101-000000', 'an account may pin a version');

  reader.read = async () => { throw new Error('offline'); };
  t += 3_600_000;
  assert.equal((await src.get(null)).version, m.version, 'offline: the known one stays');

  const fresh = new ModelSource({ data: path.join(dir, 'data'), reader });
  assert.equal((await fresh.get(null)).version, m.version, 'offline at start: the cached one');

  writeFileSync(path.join(repo, 'models', 'hw-rnn-model-x-20260201-000000', 'model.bin'), Buffer.from('tampered'));
  const strict = new ModelSource({ data: path.join(dir, 'data2'), reader: new FolderReader(repo) });
  assert.equal(await strict.get(null), null, 'a checksum mismatch is refused');
  rmSync(dir, { recursive: true });
});

test('the repository reader sends the token only as a header', async () => {
  const seen = [];
  const reader = new HubReader('owner/repo', 'hf_secret_value', async (url, init) => { seen.push({ url, init }); return new Response('x', { status: 200 }); });
  await reader.read('models/index.json');
  assert.ok(!seen[0].url.includes('hf_secret_value'));
  assert.equal(seen[0].init.headers.authorization, 'Bearer hf_secret_value');
  assert.ok(existsSync(tmpdir()));
});
