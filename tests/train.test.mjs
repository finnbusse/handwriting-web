// Starting a training run for one person from the overview: only the person who runs the
// app may, only with enough lines, and nothing but the person's key and the two choices
// leaves for GitHub. Real local PostgreSQL, stand-ins for Hugging Face and GitHub.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, startHub, startGitHub, client } from './helpers.mjs';
import { forgetStarts } from '../server/train.js';

let pgx; let hub; let gh; let env;
const ctxOf = () => ({ env, db: pgx.db });
let admin; let anna; let ben;

async function signIn(who, first) {
  const c = client(ctxOf);
  const start = await c.get('/api/auth/hf/start', { raw: true });
  const to = new URL(start.headers.get('Location'));
  const code = `code-${who}-${Math.random()}`;
  hub.state.codes.set(code, who);
  await c.get(`/auth/callback?code=${encodeURIComponent(code)}&state=${to.searchParams.get('state')}`, { raw: true });
  await c.settle();
  assert.equal((await c.post('/api/onboard', { first_name: first, consent: true })).status, 200);
  await c.settle();
  return { c, key: (await c.get('/api/me')).data.user.key };
}

/** `n` lines of this person, `synced` of them already in the collection dataset. */
async function giveLines(key, n, synced) {
  await pgx.db.query('DELETE FROM lines WHERE user_id = $1', [key]);
  for (let i = 0; i < n; i++) {
    await pgx.db.query(
      `INSERT INTO lines (id, user_id, path, prompt_id, text, status, n_strokes, n_points, record, written_at, owner_synced_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 'Ein Satz.', 'ok', 3, 40, '{}', now(), ${i < synced ? 'now()' : 'NULL'})`,
      [key, `raw/v1/x/s/p${i}.json`, `de-start-${String(i + 1).padStart(4, '0')}`]);
  }
}
const train = (who, key, body) => who.c.post(`/api/admin/writers/${key}/train`, body);
const state = (who, key) => who.c.get(`/api/admin/writers/${key}/train`);

before(async () => {
  pgx = await startDb();
  hub = await startHub();
  gh = await startGitHub();
  hub.state.tokens.set('owner-token', 'owner');
  hub.state.repos.set('owner/collection', new Map());
  env = {
    HF_BASE: hub.base, HF_DATASET: 'owner/collection', HF_DATASET_TOKEN: 'owner-token', TOKEN_KEY: 'test-key',
    HF_OAUTH_CLIENT_ID: 'cid', HF_OAUTH_CLIENT_SECRET: 'csecret', ADMIN_HF_USERS: 'finn',
    GH_API: gh.base, TRAIN_REPO: 'owner/research',
  };
  admin = await signIn('finn', 'Finn');
  anna = await signIn('anna-hf', 'Anna');
  ben = await signIn('ben-hf', 'Ben');
});
after(async () => { await gh.stop(); await hub.stop(); await pgx.stop(); });

test('only the person who runs the app sees or starts a training', async () => {
  assert.equal((await state(anna, anna.key)).status, 403);
  assert.equal((await train(anna, anna.key, { kind: 'lora', stage: 'trial' })).status, 403);
  assert.equal((await client(ctxOf).get(`/api/admin/writers/${anna.key}/train`)).status, 401);
  assert.equal((await state(admin, 'nobody0000')).status, 404);
  assert.equal(gh.state.dispatches.length, 0);
});

test('without a key for GitHub the app says so and names the page where it can be started by hand', async () => {
  await giveLines(anna.key, 25, 25);
  const s = await state(admin, anna.key);
  assert.equal(s.status, 200);
  assert.equal(s.data.ready, false);
  assert.equal(s.data.page, 'https://github.com/owner/research/actions/workflows/train-writer.yml');
  assert.deepEqual([s.data.lines, s.data.in_dataset, s.data.min_lines], [25, 25, 20]);
  assert.deepEqual(s.data.runs, []);
  const r = await train(admin, anna.key, { kind: 'lora', stage: 'trial' });
  assert.deepEqual([r.status, r.data.error], [409, 'train_token']);
  assert.equal(gh.state.dispatches.length, 0);
});

test('a training needs enough lines in the dataset and a clear choice', async () => {
  env.GH_TRAIN_TOKEN = 'gh-token';
  await giveLines(ben.key, 30, 19);                    // written, but not all of them in the dataset yet
  let r = await train(admin, ben.key, { kind: 'lora', stage: 'trial' });
  assert.deepEqual([r.status, r.data.error], [409, 'train_lines']);
  for (const bad of [{}, { kind: 'lora' }, { kind: 'big', stage: 'trial' }, { kind: 'lora', stage: 'now' }]) {
    r = await train(admin, anna.key, bad);
    assert.deepEqual([r.status, r.data.error], [400, 'train_choice']);
  }
  assert.equal(gh.state.dispatches.length, 0);
});

test('starting sends the key and the two choices, nothing about the person', async () => {
  const r = await train(admin, anna.key, { kind: 'full', stage: 'release', note: 'Anna', writer: 'someone-else' });
  assert.equal(r.status, 200);
  assert.deepEqual(gh.state.dispatches, [{ repo: 'owner/research', ref: 'master',
    inputs: { writer: anna.key, kind: 'full', base: 'mixbf', stage: 'release' } }]);
  const sent = JSON.stringify(gh.state.dispatches);
  assert.ok(!/anna/i.test(sent.replaceAll(anna.key, '')));
  const s = await state(admin, anna.key);
  assert.equal(s.data.ready, true);
  assert.equal(s.data.running, true);
  assert.deepEqual(s.data.runs.map((x) => [x.kind, x.stage, x.state, x.url]),
    [['full', 'release', 'waiting', 'https://github.com/owner/research/actions/runs/9001']]);
});

test('no second run while one is under way; a finished one frees the way', async () => {
  let r = await train(admin, anna.key, { kind: 'lora', stage: 'trial' });
  assert.deepEqual([r.status, r.data.error], [409, 'train_running']);
  assert.equal(gh.state.dispatches.length, 1);
  // GitHub does not list the new run at once: the second press is still refused
  const listed = gh.state.runs.splice(0);
  r = await train(admin, anna.key, { kind: 'lora', stage: 'trial' });
  assert.deepEqual([r.status, r.data.error], [409, 'train_running']);
  gh.state.runs.push(...listed);                       // now it is listed: from here on the list decides
  gh.state.runs[0].status = 'in_progress';
  assert.equal((await state(admin, anna.key)).data.runs[0].state, 'running');
  Object.assign(gh.state.runs[0], { status: 'completed', conclusion: 'success' });
  const s = await state(admin, anna.key);
  assert.deepEqual([s.data.runs[0].state, s.data.running], ['done', false]);
  r = await train(admin, anna.key, { kind: 'lora', stage: 'trial' });
  assert.equal(r.status, 200);
  assert.equal(gh.state.dispatches.length, 2);
  forgetStarts();
});

test('a person sees only their own runs, and runs without a key in the name are left out', async () => {
  gh.state.runs.push({ id: 7, status: 'completed', conclusion: 'failure', display_title: 'Modell für eine Person der Web-App trainieren' },
    { id: 8, status: 'completed', conclusion: 'failure', display_title: `${ben.key} lora trial r16` },
    { id: 'x', status: 'completed', conclusion: 'success', display_title: `${ben.key} lora trial` });
  const s = await state(admin, ben.key);
  assert.deepEqual(s.data.runs.map((x) => [x.id, x.kind, x.stage, x.state]), [[8, 'lora', 'trial', 'failed']]);
  assert.equal(s.data.running, false);
});

test('a refused key and an unreachable GitHub are told apart', async () => {
  Object.assign(gh.state.runs[0], { status: 'completed', conclusion: 'cancelled' });
  assert.equal((await state(admin, anna.key)).data.runs[0].state, 'cancelled');
  env.GH_TRAIN_TOKEN = 'wrong';
  let r = await train(admin, anna.key, { kind: 'lora', stage: 'trial' });
  assert.deepEqual([r.status, r.data.error], [502, 'train_token_rejected']);
  env.GH_TRAIN_TOKEN = 'gh-token';
  gh.state.status = 500;
  r = await train(admin, anna.key, { kind: 'lora', stage: 'trial' });
  assert.deepEqual([r.status, r.data.error], [502, 'train_unreachable']);
  const s = await state(admin, anna.key);
  assert.deepEqual([s.status, s.data.runs], [200, null]);
  gh.state.status = null;
  assert.ok(gh.state.seen.every((q) => q.auth === null || q.auth === 'Bearer gh-token' || q.auth === 'Bearer wrong'));
});
