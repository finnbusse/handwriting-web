// The API against a real local PostgreSQL and a stand-in for Hugging Face.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startDb, startHub, client, line } from './helpers.mjs';

let pgx; let hub; let env;
const ctxOf = () => ({ env, db: pgx.db });
const OWNER_REPO = 'owner/collection';
const files = (repo = OWNER_REPO) => hub.state.repos.get(repo);

before(async () => {
  pgx = await startDb();
  hub = await startHub();
  hub.state.tokens.set('owner-token', 'owner');
  hub.state.repos.set(OWNER_REPO, new Map());
  env = {
    HF_BASE: hub.base, HF_DATASET: OWNER_REPO, HF_DATASET_TOKEN: 'owner-token', TOKEN_KEY: 'test-key',
    HF_OAUTH_CLIENT_ID: 'cid', HF_OAUTH_CLIENT_SECRET: 'csecret', ADMIN_HF_USERS: 'finn',
  };
});
after(async () => { await hub.stop(); await pgx.stop(); });

/** Sign in through the fake Hugging Face as `who`. */
async function hfSignIn(c, who) {
  const start = await c.get('/api/auth/hf/start', { raw: true });
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get('Location'));
  assert.equal(to.origin, hub.base);
  assert.equal(to.searchParams.get('scope'), 'openid profile manage-repos');
  assert.equal(to.searchParams.get('redirect_uri'), 'https://app.test/auth/callback');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  const code = `code-${who}-${Math.random()}`;
  hub.state.codes.set(code, who);
  const back = await c.get(`/auth/callback?code=${encodeURIComponent(code)}&state=${to.searchParams.get('state')}`, { raw: true });
  assert.equal(back.status, 302);
  await c.settle();
  return back.headers.get('Location');
}

/** A signed-in writer with first name and consent, each with a Hugging Face account of their own. */
let nth = 0;
async function writer(name = 'Lena') {
  const c = client(ctxOf);
  const hf = `${name.toLowerCase()}-${++nth}`;
  assert.equal(await hfSignIn(c, hf), 'https://app.test/');
  const o = await c.post('/api/onboard', { first_name: name, consent: true });
  assert.equal(o.status, 200);
  return { c, user: o.data.user, hf };
}

test('signed out: no user, no access', async () => {
  const c = client(ctxOf);
  const me = await c.get('/api/me');
  assert.equal(me.data.user, null);
  assert.equal(me.data.config.hf, true);
  assert.equal((await c.post('/api/auth/code', { code: 'irgendwas' })).status, 404, 'there is no sign-in with a code');
  assert.equal((await c.post('/api/lines', { records: [line(randomUUID())] })).status, 401);
  assert.equal((await c.get('/api/progress')).status, 401);
});

test('a request that changes something needs the app origin', async () => {
  const { c } = await writer();
  assert.equal((await c.post('/api/lines', { records: [line(randomUUID())] }, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await c.post('/api/lines', { records: [line(randomUUID())] }, { origin: null })).status, 403);
});

test('Hugging Face account: one-tick consent, a second device, signing out', async () => {
  const c = client(ctxOf);
  assert.equal(await hfSignIn(c, 'lena-marie'), 'https://app.test/');
  assert.equal((await c.get('/api/me')).data.user.onboarded, false);
  assert.equal((await c.post('/api/lines', { records: [line(randomUUID())] })).status, 409);
  assert.equal((await c.post('/api/onboard', { first_name: 'Lena', consent: false })).status, 400);
  assert.equal((await c.post('/api/onboard', { first_name: '  ', consent: true })).status, 400);
  const o = await c.post('/api/onboard', { first_name: ' Lena  Marie ', consent: true });
  assert.equal(o.data.user.first_name, 'Lena Marie');
  assert.match(o.data.user.writer_id, /^lena-marie-[a-z2-9]{10}$/);
  assert.ok(o.data.user.consent_at);

  const other = client(ctxOf);                       // a second device
  await hfSignIn(other, 'lena-marie');
  assert.equal((await other.get('/api/me')).data.user.key, o.data.user.key);

  await other.post('/api/auth/signout');
  assert.equal((await other.get('/api/me')).data.user, null);
  assert.equal((await c.get('/api/me')).data.user.key, o.data.user.key, 'the first device stays signed in');
});

test('a line: stored with the account as writer, repeated upload is harmless, copied to the dataset', async () => {
  const { c, user } = await writer('Jonas');
  const id = randomUUID();
  const up = await c.post('/api/lines', { records: [line(id)] });
  assert.deepEqual(up.data, { acked: [id], rejected: [] });
  await c.settle();
  const path = `raw/v1/${user.writer_id}/11111111-2222-4333-8444-555555555555/de-start-0001__${id}.json`;
  const stored = JSON.parse(files().get(path));
  assert.equal(stored.writer_id, user.writer_id, 'never the writer the client claimed');
  assert.equal(stored.writer_name, 'Jonas');
  assert.equal(stored.strokes.length, 2);
  const card = JSON.parse(files().get(`writers/${user.writer_id}.json`));
  assert.deepEqual([card.first_name, card.key, card.sign_in], ['Jonas', user.key, 'huggingface']);

  const before = hub.state.commits.length;
  assert.deepEqual((await c.post('/api/lines', { records: [line(id)] })).data, { acked: [id], rejected: [] });
  await c.settle();
  assert.equal(hub.state.commits.length, before, 'nothing is committed twice');

  const thief = await writer('Mia');
  const steal = await thief.c.post('/api/lines', { records: [line(id)] });
  assert.deepEqual(steal.data, { acked: [], rejected: [{ id, reason: 'conflict' }] });
  assert.equal((await thief.c.get(`/api/lines/${id}`)).status, 404, 'no one reads another writer\'s line');

  assert.deepEqual((await c.get('/api/progress')).data, { done: ['de-start-0001'], lines: 1 });
  const list = await c.get('/api/lines');
  assert.equal(list.data.lines.length, 1);
  assert.equal(list.data.lines[0].in_dataset, true);
  assert.equal((await c.get(`/api/lines/${id}`)).data.id, id);
});

test('records that are not acceptable are refused one by one', async () => {
  const { c } = await writer();
  const good = randomUUID();
  const bad = [
    line(randomUUID(), '../../etc/passwd'), line('not-a-uuid'), line(randomUUID(), 'p', { session_id: '../x' }),
    line(randomUUID(), 'p', { strokes: [{ x: [1, 2], y: [1], t: [1, 2], p: [1, 2] }] }),
  ];
  for (const b of bad) {
    const r = await c.post('/api/lines', { records: [b, line(good)] });
    assert.equal(r.data.rejected.length, 1, JSON.stringify(b.prompt));
    assert.equal(r.data.rejected[0].reason, 'invalid');
    assert.deepEqual(r.data.acked, [good]);
  }
  assert.equal((await c.post('/api/lines', { records: [] })).status, 400);
  assert.equal((await c.post('/api/lines', { records: Array.from({ length: 5 }, () => line(randomUUID())) })).status, 400);
});

test('the dataset is down: the line is safe anyway and follows later', async () => {
  const { c, user } = await writer('Paul');
  hub.state.fail = (req) => (req.url.includes('/commit/') ? 503 : 0);
  const id = randomUUID();
  assert.deepEqual((await c.post('/api/lines', { records: [line(id)] })).data.acked, [id]);
  await c.settle();
  assert.equal([...files().keys()].filter((p) => p.includes(user.writer_id)).length, 0);
  assert.equal((await c.get('/api/lines')).data.lines[0].in_dataset, false);
  hub.state.fail = null;
  await pgx.db.query('UPDATE lines SET owner_claim = NULL');
  const s = await c.post('/api/sync');
  assert.deepEqual([s.data.added, s.data.pending], [1, 0]);
  assert.equal([...files().keys()].filter((p) => p.includes(user.writer_id)).length, 2, 'line and writer card');
});

test('deleting a line removes it from the dataset and from the database', async () => {
  const { c, user } = await writer('Emma');
  const a = randomUUID(); const b = randomUUID();
  await c.post('/api/lines', { records: [line(a, 'de-start-0002'), line(b, 'de-start-0002')] });
  await c.settle();
  const d = await c.del(`/api/lines/${a}`);
  assert.deepEqual(d.data, { ok: true, prompt_id: 'de-start-0002', still_written: true });
  await c.settle();
  const mine = [...files().keys()].filter((p) => p.startsWith(`raw/v1/${user.writer_id}/`));
  assert.equal(mine.length, 1);
  assert.ok(mine[0].endsWith(`${b}.json`));
  const [row] = await pgx.db.query('SELECT record, owner_removed_at FROM lines WHERE id = $1', [a]);
  assert.equal(row.record, null);
  assert.ok(row.owner_removed_at);
  assert.equal((await c.del(`/api/lines/${b}`)).data.still_written, false);
  assert.equal((await c.del(`/api/lines/${b}`)).status, 404);
  await c.settle();

  // A file that was removed by hand in the dataset does not block the rest.
  const x = randomUUID(); const y = randomUUID();
  await c.post('/api/lines', { records: [line(x, 'p1'), line(y, 'p2')] });
  await c.settle();
  files().delete([...files().keys()].find((p) => p.endsWith(`${x}.json`)));
  await c.del(`/api/lines/${x}`); await c.settle();
  await c.del(`/api/lines/${y}`); await c.settle();
  assert.equal([...files().keys()].filter((p) => p.startsWith(`raw/v1/${user.writer_id}/`)).length, 0);
});

test('Hugging Face sign-in: the own private dataset is filled automatically', async () => {
  const c = client(ctxOf);
  assert.equal(await hfSignIn(c, 'lena-hf'), 'https://app.test/');
  const me = (await c.get('/api/me')).data.user;
  assert.deepEqual([me.provider, me.username, me.onboarded, me.is_admin], ['hf', 'lena-hf', false, false]);
  const o = await c.post('/api/onboard', { first_name: 'Lena', consent: true });
  assert.equal(o.status, 200);
  const id = randomUUID();
  await c.post('/api/lines', { records: [line(id)] });
  await c.settle();
  const own = files('lena-hf/handschrift-proben');
  assert.ok(own, 'the dataset was created in the writer\'s account');
  assert.ok(own.has('README.md'));
  assert.equal([...own.keys()].filter((p) => p.endsWith(`${id}.json`)).length, 1);
  assert.equal([...files().keys()].filter((p) => p.endsWith(`${id}.json`)).length, 1, 'and in the collection');
  assert.equal((await c.get('/api/me')).data.user.own_dataset.exists, true);
  const [u] = await pgx.db.query('SELECT hf_token_enc FROM users WHERE id = $1', [o.data.user.key]);
  assert.ok(u.hf_token_enc.startsWith('v1.') && !u.hf_token_enc.includes('hf_oauth'), 'the token is stored encrypted');

  // The token ran out: lines still arrive, the own dataset catches up at the next sign-in.
  await pgx.db.query(`UPDATE users SET hf_token_exp = now() - interval '1 hour' WHERE id = $1`, [o.data.user.key]);
  const late = randomUUID();
  await c.post('/api/lines', { records: [line(late, 'de-start-0003')] });
  await c.settle();
  assert.equal([...own.keys()].filter((p) => p.endsWith(`${late}.json`)).length, 0);
  assert.equal((await c.get('/api/me')).data.user.own_dataset.connected, false);
  const c2 = client(ctxOf);
  await hfSignIn(c2, 'lena-hf');
  assert.equal((await c2.get('/api/me')).data.user.key, o.data.user.key, 'the same account');
  assert.equal([...own.keys()].filter((p) => p.endsWith(`${late}.json`)).length, 1);
});

test('sign-in that was tampered with or cancelled does not create a session', async () => {
  const c = client(ctxOf);
  const start = await c.get('/api/auth/hf/start', { raw: true });
  hub.state.codes.set('c1', 'eve');
  const wrong = await c.get('/auth/callback?code=c1&state=other', { raw: true });
  assert.equal(wrong.headers.get('Location'), 'https://app.test/?anmeldung=fehler');
  assert.equal((await c.get('/api/me')).data.user, null);
  const fresh = client(ctxOf);     // no state cookie at all
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  assert.equal((await fresh.get(`/auth/callback?code=c1&state=${state}`, { raw: true })).headers.get('Location'), 'https://app.test/?anmeldung=fehler');
  assert.equal((await c.get('/auth/callback?error=access_denied', { raw: true })).headers.get('Location'), 'https://app.test/?anmeldung=abgebrochen');
});

test('an app without the right to manage repositories still signs people in', async () => {
  const c = client(ctxOf);
  await c.get('/api/auth/hf/start', { raw: true });
  const refused = await c.get('/auth/callback?error=invalid_scope', { raw: true });
  assert.equal(refused.headers.get('Location'), 'https://app.test/api/auth/hf/start?rechte=basis');
  const start = await c.get('/api/auth/hf/start?rechte=basis', { raw: true });
  const to = new URL(start.headers.get('Location'));
  assert.equal(to.searchParams.get('scope'), 'openid profile');
  hub.state.codes.set('basic-1', 'ole');
  await c.get(`/auth/callback?code=basic-1&state=${to.searchParams.get('state')}`, { raw: true });
  await c.settle();
  const me = (await c.get('/api/me')).data.user;
  assert.deepEqual([me.username, me.own_dataset.connected], ['ole', false], 'signed in, no copy into an own dataset');
  // Refused a second time: no loop, back to the start with a message.
  assert.equal((await c.get('/auth/callback?error=invalid_scope', { raw: true })).headers.get('Location'), 'https://app.test/?anmeldung=fehler');
});

test('overview only for the collector; it can push what is waiting', async () => {
  const { c } = await writer('Noah');
  assert.equal((await c.get('/api/admin/overview')).status, 403);
  assert.equal((await c.post('/api/admin/sync')).status, 403);
  const admin = client(ctxOf);
  await hfSignIn(admin, 'finn');
  assert.equal((await admin.get('/api/me')).data.user.is_admin, true);
  assert.equal((await admin.post('/api/onboard', { first_name: 'Finn', consent: true })).status, 200);

  hub.state.fail = (req) => (req.url.includes('/commit/') ? 500 : 0);
  const id = randomUUID();
  await c.post('/api/lines', { records: [line(id)] });
  await c.settle();
  hub.state.fail = null;
  await pgx.db.query('UPDATE lines SET owner_claim = NULL');
  const ov = await admin.get('/api/admin/overview');
  assert.ok(ov.data.pending >= 1);
  const noah = ov.data.writers.find((w) => w.first_name === 'Noah');
  assert.deepEqual([noah.lines, noah.in_dataset], [1, 0]);
  let left = ov.data.pending;
  for (let i = 0; i < 10 && left > 0; i++) left = (await admin.post('/api/admin/sync')).data.pending;
  assert.equal(left, 0);
  assert.equal([...files().keys()].filter((p) => p.endsWith(`${id}.json`)).length, 1);

  // How far everyone is, and what they wrote.
  await c.post('/api/lines', { records: [line(randomUUID(), 'other-0001')] });
  const far = await admin.get('/api/admin/overview?starter=de-start-0001,de-start-0002,bad%20id');
  const n2 = far.data.writers.find((w) => w.first_name === 'Noah');
  assert.deepEqual([far.data.starter_total, n2.lines, n2.prompts, n2.starter, n2.today], [2, 2, 2, 1, 2]);
  const theirs = await admin.get(`/api/admin/writers/${n2.key}/lines`);
  assert.equal(theirs.status, 200);
  assert.deepEqual([theirs.data.writer.first_name, theirs.data.lines.length, theirs.data.more], ['Noah', 2, false]);
  const one = await admin.get(`/api/admin/lines/${id}`);
  assert.equal(one.data.id, id);
  assert.equal(one.data.writer_name, 'Noah');
  assert.equal((await admin.get('/api/admin/writers/nobody0000/lines')).status, 404);
  for (const path of [`/api/admin/writers/${n2.key}/lines`, `/api/admin/lines/${id}`]) assert.equal((await c.get(path)).status, 403, path);
  // Taken off the list, the account loses the overview at once.
  const names = env.ADMIN_HF_USERS;
  env.ADMIN_HF_USERS = 'someone-else';
  assert.equal((await admin.get('/api/admin/overview')).status, 403);
  env.ADMIN_HF_USERS = names;
  assert.equal((await admin.get('/api/admin/overview')).status, 200);
});

test('deleting the account removes every trace from the dataset and the database', async () => {
  const { c, user, hf } = await writer('Clara');
  await c.post('/api/lines', { records: [line(randomUUID(), 'a'), line(randomUUID(), 'b')] });
  await c.settle();
  assert.equal([...files().keys()].filter((p) => p.includes(user.writer_id)).length, 3);
  assert.equal((await c.del('/api/me')).status, 200);
  await c.settle();
  assert.equal([...files().keys()].filter((p) => p.includes(user.writer_id)).length, 0);
  assert.equal((await pgx.db.query('SELECT 1 FROM users WHERE id = $1', [user.key])).length, 0);
  assert.equal((await pgx.db.query('SELECT 1 FROM lines WHERE user_id = $1', [user.key])).length, 0);
  assert.equal((await c.get('/api/me')).data.user, null);
  const back = client(ctxOf);                        // signing in again starts from nothing
  await hfSignIn(back, hf);
  const fresh = (await back.get('/api/me')).data.user;
  assert.notEqual(fresh.key, user.key);
  assert.equal(fresh.onboarded, false);
});

test('first name can be corrected', async () => {
  const { c, user } = await writer('Tmo');
  await c.post('/api/lines', { records: [line(randomUUID())] });
  await c.settle();
  const r = await c.patch('/api/me', { first_name: 'Timo' });
  assert.equal(r.data.user.writer_id, user.writer_id, 'the folder stays');
  await c.settle();
  assert.equal(JSON.parse(files().get(`writers/${user.writer_id}.json`)).first_name, 'Timo');
});
