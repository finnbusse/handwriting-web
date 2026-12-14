// The API of the sample-collection app: sign-in, consent, lines. Runs in a Cloudflare
// Worker and, for tests and local development, in Node 22.
//
//   ctx = { env, db: { query(sql, params) -> rows }, waitUntil(promise) }
import * as hub from './hub.js';
import { problem, prepare, LIMITS, PROMPT_ID } from './validate.js';
import { syncUser, pendingUsers, pendingCount, hfBase, ownerTarget, userDatasetName } from './sync.js';
import { json, readCookies, cookie, randomToken, randomCode, sha256, sha256b64, sameSecret, encrypt, slug, cleanName } from './util.js';

export const CONSENT_VERSION = '2026-12-14';
const SESSION_DAYS = 180;
const MAX_LINES_PER_REQUEST = 4;
const MAX_BODY = 3000000;
const DEFAULT_MAX_LINES = 5000;          // per writer
const ATTEMPTS = { max: 10, minutes: 10 };

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new HttpError(status, code, message); };

// ---------- request helpers ----------

const secure = (url) => url.protocol === 'https:';
const names = (url) => (secure(url) ? { session: '__Host-hw_session', oauth: '__Host-hw_oauth' } : { session: 'hw_session', oauth: 'hw_oauth' });
const setCookie = (url, name, value, maxAge) => (secure(url) ? cookie(name, value, maxAge) : cookie(name, value, maxAge).replace(' Secure;', ''));
// Where Hugging Face sends people back to. This exact address is registered with the OAuth app.
const HF_CALLBACK = '/auth/callback';
const appOrigin = (env, url) => (env.APP_ORIGIN || url.origin).replace(/\/$/, '');
const normCode = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function body(request) {
  if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) fail(415, 'content_type');
  const text = await request.text();
  if (text.length > MAX_BODY) fail(413, 'too_large');
  try { const v = JSON.parse(text); if (v && typeof v === 'object') return v; } catch (_) { /* below */ }
  return fail(400, 'bad_json');
}

async function currentUser(ctx, request, url) {
  const token = readCookies(request)[names(url).session];
  if (!token) return null;
  const [u] = await ctx.db.query(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.deleted_at IS NULL`, [await sha256(token)]);
  return u || null;
}
async function requireUser(ctx, request, url, { onboarded = false } = {}) {
  const u = await currentUser(ctx, request, url);
  if (!u) fail(401, 'signed_out');
  if (onboarded && !u.writer_id) fail(409, 'not_onboarded');
  return u;
}

async function startSession(ctx, url, userId) {
  const token = randomToken(32);
  await ctx.db.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => ${SESSION_DAYS}))`,
    [await sha256(token), userId]);
  return setCookie(url, names(url).session, token, SESSION_DAYS * 86400);
}

async function newUser(ctx, fields) {
  for (let i = 0; i < 5; i++) {
    const id = randomCode(10);
    const rows = await ctx.db.query(
      `INSERT INTO users (id, provider, subject, username, recovery_hash, is_admin)
       VALUES ($1, $2, $3, $4, $5, $6::boolean) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [id, fields.provider, fields.subject, fields.username || null, fields.recovery_hash || null, fields.is_admin ? 'true' : 'false']);
    if (rows.length) return id;
  }
  return fail(500, 'no_id');
}

const config = (env) => ({
  hf: !!env.HF_OAUTH_CLIENT_ID,
  code: !!env.INVITE_CODE,
  invite_required: !!env.INVITE_CODE,
  consent_version: CONSENT_VERSION,
  dataset_connected: !!ownerTarget(env),
});

function publicUser(u, env) {
  const hf = u.provider === 'hf';
  const tokenOk = hf && !!u.hf_token_enc && (!u.hf_token_exp || new Date(u.hf_token_exp) > new Date());
  return {
    key: u.id, provider: u.provider, username: hf ? u.username : null, first_name: u.first_name,
    writer_id: u.writer_id, onboarded: !!u.writer_id, is_admin: !!u.is_admin,
    consent_at: u.consent_at ? new Date(u.consent_at).toISOString() : null,
    own_dataset: hf ? { repo: u.hf_dataset || `${u.username}/${userDatasetName(env)}`, exists: !!u.hf_dataset, connected: tokenOk && !!env.TOKEN_KEY } : null,
  };
}

// ---------- sign-in ----------

async function hfStart(ctx, request, url) {
  const { env } = ctx;
  if (!env.HF_OAUTH_CLIENT_ID) fail(404, 'hf_off');
  const state = randomToken(16);
  const verifier = randomToken(48);
  const p = new URLSearchParams({
    client_id: env.HF_OAUTH_CLIENT_ID, redirect_uri: `${appOrigin(env, url)}${HF_CALLBACK}`,
    response_type: 'code', scope: env.HF_OAUTH_SCOPES || 'openid profile manage-repos', state,
    code_challenge: await sha256b64(verifier), code_challenge_method: 'S256',
  });
  return new Response(null, {
    status: 302,
    headers: { Location: `${hfBase(env)}/oauth/authorize?${p}`, 'Set-Cookie': setCookie(url, names(url).oauth, `${state}.${verifier}`, 600), 'Cache-Control': 'no-store' },
  });
}

async function hfCallback(ctx, request, url) {
  const { env, db } = ctx;
  const home = appOrigin(env, url);
  const back = (params, cookies = []) => {
    const h = new Headers({ Location: `${home}/${params ? `?${params}` : ''}`, 'Cache-Control': 'no-store' });
    h.append('Set-Cookie', setCookie(url, names(url).oauth, '', 0));
    for (const c of cookies) h.append('Set-Cookie', c);
    return new Response(null, { status: 302, headers: h });
  };
  const [state, verifier] = (readCookies(request)[names(url).oauth] || '').split('.');
  const q = url.searchParams;
  if (q.get('error')) return back('anmeldung=abgebrochen');
  if (!state || !verifier || !q.get('code') || !(await sameSecret(state, q.get('state') || ''))) return back('anmeldung=fehler');

  const tok = await hub.exchangeCode(hfBase(env), {
    clientId: env.HF_OAUTH_CLIENT_ID, clientSecret: env.HF_OAUTH_CLIENT_SECRET, code: q.get('code'),
    redirectUri: `${home}${HF_CALLBACK}`, verifier,
  });
  const info = tok && await hub.userInfo(hfBase(env), tok.access_token);
  if (!info) return back('anmeldung=fehler');

  const username = info.preferred_username;
  const isAdmin = adminNames(env).includes(username.toLowerCase());
  const enc = env.TOKEN_KEY ? await encrypt(env.TOKEN_KEY, tok.access_token) : null;
  const exp = Number.isFinite(tok.expires_in) ? new Date(Date.now() + (tok.expires_in - 60) * 1000).toISOString() : null;

  let [u] = await db.query(`SELECT id FROM users WHERE provider = 'hf' AND subject = $1`, [info.sub]);
  const id = u ? u.id : await newUser(ctx, { provider: 'hf', subject: info.sub, username, is_admin: isAdmin });
  await db.query(
    `UPDATE users SET username = $2, is_admin = $3::boolean, hf_token_enc = $4, hf_token_exp = $5::timestamptz, deleted_at = NULL WHERE id = $1`,
    [id, username, isAdmin ? 'true' : 'false', enc, exp]);
  const session = await startSession(ctx, url, id);
  ctx.waitUntil(syncUser(ctx, id));      // lines written before this sign-in reach the own dataset now
  return back('', [session]);
}

async function tooManyAttempts(ctx, request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const ipHash = await sha256(`${ctx.env.TOKEN_KEY || ''}:${ip}`);
  const [r] = await ctx.db.query(
    `SELECT count(*)::int AS n FROM auth_attempts WHERE ip_hash = $1 AND at > now() - make_interval(mins => ${ATTEMPTS.minutes})`, [ipHash]);
  return { blocked: r.n >= ATTEMPTS.max, note: () => ctx.db.query('INSERT INTO auth_attempts (ip_hash) VALUES ($1)', [ipHash]) };
}

/** One field for two things: the invitation code (new account) or a personal code (coming back). */
async function codeSignIn(ctx, request, url) {
  const { env, db } = ctx;
  const { code } = await body(request);
  const c = normCode(code);
  const attempts = await tooManyAttempts(ctx, request);
  if (attempts.blocked) fail(429, 'too_many');
  if (c.length >= 6) {
    const [known] = await db.query('SELECT id FROM users WHERE recovery_hash = $1 AND deleted_at IS NULL', [await sha256(c)]);
    if (known) return json(200, { ok: true }, { 'Set-Cookie': await startSession(ctx, url, known.id) });
    if (env.INVITE_CODE && await sameSecret(c, normCode(env.INVITE_CODE))) {
      const personal = randomCode(12);
      const id = await newUser(ctx, { provider: 'code', subject: randomToken(18), recovery_hash: await sha256(personal) });
      return json(200, { ok: true, personal_code: personal }, { 'Set-Cookie': await startSession(ctx, url, id) });
    }
  }
  await attempts.note();
  ctx.waitUntil(db.query(`DELETE FROM auth_attempts WHERE at < now() - interval '1 day'`));
  return fail(401, 'wrong_code');
}

async function signOut(ctx, request, url) {
  const token = readCookies(request)[names(url).session];
  if (token) await ctx.db.query('DELETE FROM sessions WHERE token_hash = $1', [await sha256(token)]);
  return json(200, { ok: true }, { 'Set-Cookie': setCookie(url, names(url).session, '', 0) });
}

// ---------- account ----------

async function onboard(ctx, request, url) {
  const { env, db } = ctx;
  const u = await requireUser(ctx, request, url);
  const b = await body(request);
  const name = cleanName(b.first_name);
  if (!name) fail(400, 'first_name');
  if (b.consent !== true) fail(400, 'consent');
  // With an invitation code set, an account that did not come in through it needs it once here.
  if (env.INVITE_CODE && u.provider !== 'code' && !u.is_admin && !u.writer_id
      && !(await sameSecret(normCode(b.invite), normCode(env.INVITE_CODE)))) fail(403, 'invite');
  const writerId = u.writer_id || `${slug(name)}-${u.id}`;
  const [row] = await db.query(
    `UPDATE users SET first_name = $2, writer_id = $3, consent_version = $4, consent_at = now(), card_synced_at = NULL
     WHERE id = $1 RETURNING *`, [u.id, name, writerId, CONSENT_VERSION]);
  return json(200, { user: publicUser(row, env) });
}

async function rename(ctx, request, url) {
  const u = await requireUser(ctx, request, url, { onboarded: true });
  const name = cleanName((await body(request)).first_name);
  if (!name) fail(400, 'first_name');
  const [row] = await ctx.db.query('UPDATE users SET first_name = $2, card_synced_at = NULL WHERE id = $1 RETURNING *', [u.id, name]);
  ctx.waitUntil(syncUser(ctx, u.id));
  return json(200, { user: publicUser(row, ctx.env) });
}

async function newPersonalCode(ctx, request, url) {
  const u = await requireUser(ctx, request, url);
  if (u.provider !== 'code') fail(400, 'not_code_account');
  const personal = randomCode(12);
  await ctx.db.query('UPDATE users SET recovery_hash = $2 WHERE id = $1', [u.id, await sha256(personal)]);
  return json(200, { personal_code: personal });
}

/** Everything of this writer goes: lines, the files in the collection dataset, the account. */
async function deleteAccount(ctx, request, url) {
  const { db } = ctx;
  const u = await requireUser(ctx, request, url);
  await db.query('UPDATE lines SET deleted_at = now() WHERE user_id = $1 AND deleted_at IS NULL', [u.id]);
  await db.query(
    `UPDATE users SET deleted_at = now(), first_name = NULL, username = NULL, subject = 'deleted:' || id,
       recovery_hash = NULL, hf_token_enc = NULL, hf_token_exp = NULL, is_admin = false WHERE id = $1`, [u.id]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
  ctx.waitUntil((async () => { for (let i = 0; i < 4; i++) await syncUser(ctx, u.id); })());
  return json(200, { ok: true }, { 'Set-Cookie': setCookie(url, names(url).session, '', 0) });
}

// ---------- lines ----------

async function postLines(ctx, request, url) {
  const { db, env } = ctx;
  const u = await requireUser(ctx, request, url, { onboarded: true });
  const b = await body(request);
  const records = Array.isArray(b.records) ? b.records : [];
  if (!records.length || records.length > MAX_LINES_PER_REQUEST) fail(400, 'records');
  const cap = Number(env.MAX_LINES_PER_USER) || DEFAULT_MAX_LINES;
  const acked = [];
  const rejected = [];
  for (const r of records) {
    const id = r && typeof r.id === 'string' ? r.id : null;
    const why = problem(r);
    if (why) { rejected.push({ id, reason: 'invalid', detail: why }); continue; }
    const p = prepare(r, u);
    if (p.record.length > LIMITS.bytes) { rejected.push({ id, reason: 'invalid', detail: 'too large' }); continue; }
    const done = await db.query(
      `INSERT INTO lines (id, user_id, path, prompt_id, text, status, n_strokes, n_points, record, written_at)
       SELECT $1::uuid, $2, $3, $4, $5, $6, $7::int, $8::int, $9, $10::timestamptz
       WHERE (SELECT count(*) FROM lines WHERE user_id = $2 AND deleted_at IS NULL) < $11::int
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [p.id, u.id, p.path, p.prompt_id, p.text, p.status, p.n_strokes, p.n_points, p.record, p.written_at, cap]);
    if (done.length) { acked.push(p.id); continue; }
    // Nothing inserted: the line is here already (a repeated upload), or the limit is reached.
    const [have] = await db.query('SELECT user_id FROM lines WHERE id = $1::uuid', [p.id]);
    if (have && have.user_id === u.id) acked.push(p.id);
    else rejected.push({ id: p.id, reason: have ? 'conflict' : 'limit' });
  }
  if (acked.length) ctx.waitUntil(syncUser(ctx, u.id));
  return json(200, { acked, rejected });
}

async function listLines(ctx, request, url) {
  const u = await requireUser(ctx, request, url, { onboarded: true });
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 40, 1), 100);
  const before = url.searchParams.get('before');
  const rows = await ctx.db.query(
    `SELECT id, prompt_id, text, status, n_strokes, written_at, received_at, owner_synced_at IS NOT NULL AS in_dataset
     FROM lines WHERE user_id = $1 AND deleted_at IS NULL AND ($2::timestamptz IS NULL OR received_at < $2::timestamptz)
     ORDER BY received_at DESC LIMIT $3::int`, [u.id, before && !Number.isNaN(Date.parse(before)) ? before : null, limit]);
  return json(200, { lines: rows, more: rows.length === limit });
}

/** Which prompts are written already: lets a second device continue where the first stopped. */
async function progress(ctx, request, url) {
  const u = await requireUser(ctx, request, url, { onboarded: true });
  const rows = await ctx.db.query('SELECT DISTINCT prompt_id FROM lines WHERE user_id = $1 AND deleted_at IS NULL', [u.id]);
  const [n] = await ctx.db.query('SELECT count(*)::int AS n FROM lines WHERE user_id = $1 AND deleted_at IS NULL', [u.id]);
  return json(200, { done: rows.map((r) => r.prompt_id), lines: n.n });
}

const lineId = (s) => (/^[0-9a-f-]{36}$/.test(s) ? s : fail(404, 'not_found'));

async function getLine(ctx, request, url, id) {
  const u = await requireUser(ctx, request, url, { onboarded: true });
  const [row] = await ctx.db.query('SELECT record FROM lines WHERE id = $1::uuid AND user_id = $2 AND deleted_at IS NULL', [lineId(id), u.id]);
  if (!row || !row.record) fail(404, 'not_found');
  return new Response(row.record, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function deleteLine(ctx, request, url, id) {
  const u = await requireUser(ctx, request, url, { onboarded: true });
  const [row] = await ctx.db.query(
    'UPDATE lines SET deleted_at = now() WHERE id = $1::uuid AND user_id = $2 AND deleted_at IS NULL RETURNING prompt_id', [lineId(id), u.id]);
  if (!row) fail(404, 'not_found');
  const [other] = await ctx.db.query(
    'SELECT 1 AS x FROM lines WHERE user_id = $1 AND prompt_id = $2 AND deleted_at IS NULL LIMIT 1', [u.id, row.prompt_id]);
  ctx.waitUntil(syncUser(ctx, u.id));
  return json(200, { ok: true, prompt_id: row.prompt_id, still_written: !!other });
}

async function syncMine(ctx, request, url) {
  const u = await requireUser(ctx, request, url, { onboarded: true });
  const r = await syncUser(ctx, u.id);
  return json(200, { ...r, pending: await pendingCount(ctx.db, u.id) });
}

// ---------- overview for the person who collects ----------

const adminNames = (env) => String(env.ADMIN_HF_USERS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);

/** Only the Hugging Face accounts named in ADMIN_HF_USERS, checked on every request. */
async function requireAdmin(ctx, request, url) {
  const u = await requireUser(ctx, request, url);
  if (!u.is_admin || u.provider !== 'hf' || !adminNames(ctx.env).includes(String(u.username || '').toLowerCase())) fail(403, 'forbidden');
  return u;
}

/**
 * Everyone who takes part and how far they are. `starter` (optional, comma-separated prompt
 * ids) is the set of starter sentences; the answer says how many of them each person has.
 */
async function adminOverview(ctx, request, url) {
  await requireAdmin(ctx, request, url);
  const starter = String(url.searchParams.get('starter') || '').split(',').filter((id) => PROMPT_ID.test(id)).slice(0, 400);
  const writers = await ctx.db.query(
    `SELECT u.id AS key, u.writer_id, u.first_name, u.provider, u.username, u.created_at, u.consent_at, u.sync_error, u.is_admin,
            count(l.id) FILTER (WHERE l.deleted_at IS NULL)::int AS lines,
            count(DISTINCT l.prompt_id) FILTER (WHERE l.deleted_at IS NULL)::int AS prompts,
            count(DISTINCT l.prompt_id) FILTER (WHERE l.deleted_at IS NULL
              AND l.prompt_id IN (SELECT json_array_elements_text($1::json)))::int AS starter,
            count(l.id) FILTER (WHERE l.deleted_at IS NULL AND l.owner_synced_at IS NOT NULL)::int AS in_dataset,
            count(l.id) FILTER (WHERE l.deleted_at IS NULL AND l.received_at > now() - interval '24 hours')::int AS today,
            min(l.received_at) FILTER (WHERE l.deleted_at IS NULL) AS first_line,
            max(l.received_at) FILTER (WHERE l.deleted_at IS NULL) AS last_line
     FROM users u LEFT JOIN lines l ON l.user_id = u.id
     WHERE u.deleted_at IS NULL GROUP BY u.id ORDER BY max(l.received_at) DESC NULLS LAST, u.created_at DESC LIMIT 500`, [JSON.stringify(starter)]);
  return json(200, {
    writers, starter_total: starter.length, pending: await pendingCount(ctx.db),
    dataset: ctx.env.HF_DATASET || null, dataset_connected: !!ownerTarget(ctx.env),
  });
}

/** The lines of one person, newest first. */
async function adminWriterLines(ctx, request, url, key) {
  await requireAdmin(ctx, request, url);
  if (!/^[a-z0-9]{6,32}$/.test(key)) fail(404, 'not_found');
  const [w] = await ctx.db.query(
    'SELECT id AS key, writer_id, first_name, provider, username, created_at FROM users WHERE id = $1 AND deleted_at IS NULL', [key]);
  if (!w) fail(404, 'not_found');
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 40, 1), 100);
  const before = url.searchParams.get('before');
  const rows = await ctx.db.query(
    `SELECT id, prompt_id, text, status, n_strokes, n_points, written_at, received_at, owner_synced_at IS NOT NULL AS in_dataset
     FROM lines WHERE user_id = $1 AND deleted_at IS NULL AND ($2::timestamptz IS NULL OR received_at < $2::timestamptz)
     ORDER BY received_at DESC LIMIT $3::int`, [key, before && !Number.isNaN(Date.parse(before)) ? before : null, limit]);
  return json(200, { writer: w, lines: rows, more: rows.length === limit });
}

/** One line of anyone, for the preview. */
async function adminLine(ctx, request, url, id) {
  await requireAdmin(ctx, request, url);
  const [row] = await ctx.db.query('SELECT record FROM lines WHERE id = $1::uuid AND deleted_at IS NULL', [lineId(id)]);
  if (!row || !row.record) fail(404, 'not_found');
  return new Response(row.record, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function adminSync(ctx, request, url) {
  await requireAdmin(ctx, request, url);
  const errors = [];
  let added = 0; let removed = 0;
  for (const id of await pendingUsers(ctx.db, 3)) {
    const r = await syncUser(ctx, id);
    added += r.added; removed += r.removed; errors.push(...r.errors);
  }
  return json(200, { added, removed, errors: [...new Set(errors)], pending: await pendingCount(ctx.db) });
}

// ---------- router ----------

const ROUTES = [
  ['GET', /^\/api\/me$/, async (ctx, request, url) => {
    const u = await currentUser(ctx, request, url);
    return json(200, { user: u ? publicUser(u, ctx.env) : null, config: config(ctx.env) });
  }],
  ['GET', /^\/api\/auth\/hf\/start$/, hfStart],
  ['GET', /^\/auth\/callback$/, hfCallback],
  ['POST', /^\/api\/auth\/code$/, codeSignIn],
  ['POST', /^\/api\/auth\/signout$/, signOut],
  ['POST', /^\/api\/onboard$/, onboard],
  ['PATCH', /^\/api\/me$/, rename],
  ['DELETE', /^\/api\/me$/, deleteAccount],
  ['POST', /^\/api\/me\/code$/, newPersonalCode],
  ['POST', /^\/api\/lines$/, postLines],
  ['GET', /^\/api\/lines$/, listLines],
  ['GET', /^\/api\/progress$/, progress],
  ['GET', /^\/api\/lines\/([^/]+)$/, getLine],
  ['DELETE', /^\/api\/lines\/([^/]+)$/, deleteLine],
  ['POST', /^\/api\/sync$/, syncMine],
  ['GET', /^\/api\/admin\/overview$/, adminOverview],
  ['GET', /^\/api\/admin\/writers\/([^/]+)\/lines$/, adminWriterLines],
  ['GET', /^\/api\/admin\/lines\/([^/]+)$/, adminLine],
  ['POST', /^\/api\/admin\/sync$/, adminSync],
];

export async function handle(request, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  try {
    if (!ctx.db) fail(503, 'not_configured', 'DATABASE_URL is not set');
    // Requests that change something must come from the app itself (the session cookie is
    // SameSite=Lax; this closes the rest).
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.get('Origin') !== appOrigin(ctx.env, url)) fail(403, 'origin');
    for (const [method, re, fn] of ROUTES) {
      const m = re.exec(path);
      if (m && method === request.method) return await fn(ctx, request, url, ...m.slice(1));
    }
    return json(404, { error: 'not_found' });
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.code });
    console.error('api error', path, e && e.message);       // never the request body: it may hold a code
    return json(500, { error: 'server' });
  }
}
