// "Meine Schrift": who may use the page, which models they get, and that nobody reaches a
// model that was not given to them. Real local PostgreSQL, a stand-in for Hugging Face.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, startHub, client } from './helpers.mjs';

let pgx; let hub; let env;
const ctxOf = () => ({ env, db: pgx.db });
const REPO = 'owner/usermodels';
const BIN = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9]);
let admin; let anna; let ben;          // { c, key }
let release; let trial;               // model ids

async function signIn(who, first) {
  const c = client(ctxOf);
  const start = await c.get('/api/auth/hf/start', { raw: true });
  const to = new URL(start.headers.get('Location'));
  const code = `code-${who}-${Math.random()}`;
  hub.state.codes.set(code, who);
  await c.get(`/auth/callback?code=${encodeURIComponent(code)}&state=${to.searchParams.get('state')}`, { raw: true });
  await c.settle();
  if (first) assert.equal((await c.post('/api/onboard', { first_name: first, consent: true })).status, 200);
  await c.settle();
  const me = await c.get('/api/me');
  return { c, key: me.data.user.key, me: me.data.user };
}

function publish(models) {
  hub.state.models.set(`${REPO}/index.json`, JSON.stringify({ format: 1, models }));
  for (const m of models) {
    hub.state.models.set(`${REPO}/${m.path}/model.json`, JSON.stringify({ format: 1, of: m.id }));
    hub.state.models.set(`${REPO}/${m.path}/model.bin`, BIN);
  }
}
const entry = (owner, version, stamp, over = {}) => {
  const id = `${owner}-v${version}-${stamp.replace(/[-:TZ]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2')}`;
  return { id, path: `models/${id}`, owner, version, created: stamp, kind: 'lora', stage: 'release', tag: '', lines: 50,
    files: { 'model.json': { bytes: 10, sha256: 'a'.repeat(64) }, 'model.bin': { bytes: BIN.length, sha256: 'b'.repeat(64) } }, ...over };
};

before(async () => {
  pgx = await startDb();
  hub = await startHub();
  hub.state.tokens.set('owner-token', 'owner');
  hub.state.repos.set('owner/collection', new Map());
  env = {
    HF_BASE: hub.base, HF_DATASET: 'owner/collection', HF_DATASET_TOKEN: 'owner-token', TOKEN_KEY: 'test-key',
    HF_OAUTH_CLIENT_ID: 'cid', HF_OAUTH_CLIENT_SECRET: 'csecret', ADMIN_HF_USERS: 'finn',
    HF_MODELS: REPO, MODELS_INDEX_TTL_MS: '0',
  };
  admin = await signIn('finn', 'Finn');
  anna = await signIn('anna-hf', 'Anna');
  ben = await signIn('ben-hf', 'Ben');
  const r = entry(anna.key, '1.0', '2026-12-14T18:08:01Z');
  const t = entry(anna.key, '0.3', '2026-12-14T18:12:15Z', { stage: 'trial', tag: 'r16-mixb' });
  release = r.id; trial = t.id;
  publish([t, r, { id: 'not a model', path: 'models/x', owner: anna.key, files: {} }]);
});
after(async () => { await hub.stop(); await pgx.stop(); });

test('the page is off for everyone but the person who runs the app', async () => {
  assert.equal(anna.me.write, false);
  assert.equal(admin.me.write, true);
  assert.equal((await client(ctxOf).get('/api/write/repo/models/index.json')).status, 401);
  const idx = await anna.c.get('/api/write/repo/models/index.json');
  assert.equal(idx.status, 403);
  assert.equal(idx.data.error, 'write_off');
  assert.equal((await anna.c.get(`/api/write/repo/models/${release}/model.bin`)).status, 403);
  assert.equal((await anna.c.post('/api/write/log', { text: 'Hallo' })).status, 403);
  assert.equal((await anna.c.get('/api/admin/write')).status, 403);
  assert.equal((await anna.c.patch(`/api/admin/writers/${anna.key}`, { write_enabled: true })).status, 403);
});

test('the person who runs the app sees every model, named after its owner', async () => {
  const idx = await admin.c.get('/api/write/repo/models/index.json');
  assert.equal(idx.status, 200);
  assert.equal(idx.data.format, 1);
  assert.deepEqual(idx.data.models.map((m) => m.id), ['anna-v0.3-20261214-1812', 'anna-v1.0-20261214-1808']);
  const [t, r] = idx.data.models;
  assert.equal(t.research, true, 'a trial is only chosen by hand');
  assert.equal(t.note, 'Probe r16-mixb');
  assert.equal(r.research, undefined);
  assert.equal(r.writer, admin.key, 'the released model is what "Neuestes" stands for');
  assert.equal(r.path, `models/${release}`);
  const bin = await admin.c.get(`/api/write/repo/models/${trial}/model.bin`, { raw: true });
  assert.equal(bin.status, 200);
  assert.deepEqual(Buffer.from(await bin.arrayBuffer()), BIN);
  assert.equal((await admin.c.get(`/api/write/repo/models/${release}/model.json`)).data.of, release);
  assert.equal((await admin.c.get(`/api/write/repo/models/${release}/adapter.pt`)).status, 404);
  assert.equal((await admin.c.get('/api/write/repo/models/nobody-v1.0-20260101-000000/model.bin')).status, 404);
  assert.equal((await admin.c.get('/api/write/repo/model.json')).status, 404);
});

test('turning the page on for one person, with a user name, models and one default', async () => {
  const bad = (b) => admin.c.patch(`/api/admin/writers/${anna.key}`, b);
  assert.equal((await bad({ handle: 'A B' })).data.error, 'handle');
  assert.equal((await bad({ models: ['nope'] })).data.error, 'models');
  assert.equal((await bad({ models: [release], default_model: trial })).data.error, 'default_model');
  assert.equal((await admin.c.patch('/api/admin/writers/doesnotexist', { write_enabled: true })).status, 404);

  const ok = await admin.c.patch(`/api/admin/writers/${anna.key}`, { write_enabled: true, handle: 'Anni', models: [release, trial] });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data.writer, { key: anna.key, first_name: 'Anna', handle: 'anni', write_enabled: true, default_model: release, models: [release, trial] });
  assert.equal((await admin.c.patch(`/api/admin/writers/${ben.key}`, { handle: 'anni' })).data.error, 'handle_taken');

  assert.equal((await anna.c.get('/api/me')).data.user.write, true);
  const idx = await anna.c.get('/api/write/repo/models/index.json');
  assert.deepEqual(idx.data.models.map((m) => [m.id, m.writer === anna.key, m.research === true]),
    [['anni-v0.3-20261214-1812', false, false], ['anni-v1.0-20261214-1808', true, false]]);

  // the default follows the choice, and there is always exactly one while there are models
  let w = (await admin.c.patch(`/api/admin/writers/${anna.key}`, { default_model: trial })).data.writer;
  assert.equal(w.default_model, trial);
  w = (await admin.c.patch(`/api/admin/writers/${anna.key}`, { models: [release] })).data.writer;
  assert.deepEqual([w.models, w.default_model], [[release], release]);
  assert.equal((await anna.c.get(`/api/write/repo/models/${release}/model.bin`)).status, 200);
  assert.equal((await anna.c.get(`/api/write/repo/models/${trial}/model.bin`)).status, 404, 'a model that was not given stays out of reach');
});

test('a person only ever gets the models given to them', async () => {
  await admin.c.patch(`/api/admin/writers/${ben.key}`, { write_enabled: true });
  const idx = await ben.c.get('/api/write/repo/models/index.json');
  assert.equal(idx.status, 200);
  assert.deepEqual(idx.data.models, []);
  assert.equal((await ben.c.get(`/api/write/repo/models/${release}/model.bin`)).status, 404);
  assert.equal((await ben.c.get(`/api/write/repo/models/${release}/model.json`)).status, 404);
});

test('what a person had written is kept for the person who runs the app', async () => {
  assert.equal((await anna.c.post('/api/write/log', { mode: 'seite', text: 'Liebe Oma, danke!', model: 'newest', options: { paper: 'liniert' } })).status, 200);
  assert.equal((await anna.c.post('/api/write/log', { mode: 'seite', text: 'Liebe Oma, danke!' })).status, 200);
  assert.equal((await anna.c.post('/api/write/log', { text: '   ' })).status, 200);
  const log = await admin.c.get(`/api/admin/writers/${anna.key}/log`);
  assert.equal(log.status, 200);
  assert.deepEqual(log.data.entries.map((e) => [e.mode, e.text, e.options]), [['seite', 'Liebe Oma, danke!', '{"paper":"liniert"}']]);
  assert.equal((await anna.c.get(`/api/admin/writers/${anna.key}/log`)).status, 403);
});

test('the overview for the person who runs the app, and switching the page off again', async () => {
  const all = await admin.c.get('/api/admin/write');
  assert.equal(all.status, 200);
  assert.deepEqual(all.data.models.map((m) => [m.id, m.name, m.stage]), [[trial, 'anni-v0.3-20261214-1812', 'trial'], [release, 'anni-v1.0-20261214-1808', 'release']]);
  const a = all.data.writers.find((w) => w.key === anna.key);
  assert.deepEqual([a.write_enabled, a.handle, a.default_model, a.models], [true, 'anni', release, [release]]);

  const off = await admin.c.patch(`/api/admin/writers/${anna.key}`, { write_enabled: false, models: [] });
  assert.deepEqual([off.data.writer.write_enabled, off.data.writer.models, off.data.writer.default_model], [false, [], null]);
  assert.equal((await anna.c.get('/api/write/repo/models/index.json')).status, 403);
  assert.equal((await anna.c.get(`/api/write/repo/models/${release}/model.bin`)).status, 403);
});

test('deleting the account takes the models given and the texts with it', async () => {
  await admin.c.patch(`/api/admin/writers/${ben.key}`, { write_enabled: true, models: [release] });
  await ben.c.post('/api/write/log', { text: 'Hallo Welt' });
  assert.equal((await ben.c.del('/api/me')).status, 200);
  await ben.c.settle();
  assert.deepEqual(await pgx.db.query('SELECT 1 FROM model_grants WHERE user_id = $1', [ben.key]), []);
  assert.deepEqual(await pgx.db.query('SELECT 1 FROM write_log WHERE user_id = $1', [ben.key]), []);
});
