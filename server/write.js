// Writing typed text in a trained hand: who may use the page, which models a person may
// choose, and the model files themselves. The models live in a private Hugging Face repo;
// nobody gets them from there directly, the Worker hands out exactly the files of the
// models a person was given.
//
// The page uses the writing view of the research app unchanged. That view reads a model
// repository (models/index.json, models/<folder>/model.json, model.bin), so the routes
// under /api/write/repo/ answer in that shape.
import { json, slug, cleanName } from './util.js';
import { hfBase, syncUser } from './sync.js';

const MODEL_ID = /^[a-z0-9]{6,32}-v\d{1,3}\.\d{1,3}-\d{8}-\d{6}$/;
const KEY = /^[a-z0-9]{6,32}$/;
const HANDLE = /^[a-z0-9][a-z0-9_-]{1,23}$/;
const FILES = { 'model.json': 'application/json; charset=utf-8', 'model.bin': 'application/octet-stream' };
const INDEX_TTL_MS = 20000;
const MAX_TEXT = 20000;
const LOG_ROWS_PER_USER = 2000;

export const modelsRepo = (env) => env.HF_MODELS || 'finnbusse/handwriting-ml-usermodels';
const repoToken = (env) => env.HF_MODELS_TOKEN || env.HF_DATASET_TOKEN || env.HUGGINGFACE_ACCESS_TOKEN || null;

function repoFile(env, path) {
  const token = repoToken(env);
  if (!token) return null;
  return fetch(`${hfBase(env)}/${modelsRepo(env)}/resolve/main/${path}`, { headers: { Authorization: `Bearer ${token}` } });
}

const usable = (m) => m && typeof m === 'object' && typeof m.id === 'string' && MODEL_ID.test(m.id) && m.path === `models/${m.id}`
  && typeof m.owner === 'string' && KEY.test(m.owner) && m.files && m.files['model.json'] && m.files['model.bin'];

let cache = { at: 0, from: '', models: [] };

/** The models in the repo (its index.json), newest first. Kept for a few seconds. */
export async function loadIndex(env, { fresh = false } = {}) {
  const from = `${hfBase(env)}/${modelsRepo(env)}`;
  const ttl = env.MODELS_INDEX_TTL_MS === undefined ? INDEX_TTL_MS : Number(env.MODELS_INDEX_TTL_MS);
  if (!fresh && cache.from === from && Date.now() - cache.at < ttl) return cache.models;
  const r = await repoFile(env, 'index.json');
  if (!r) return [];
  if (r.status === 404) { cache = { at: Date.now(), from, models: [] }; return []; }
  if (!r.ok) {
    if (cache.from === from && cache.models.length) return cache.models;     // the Hub hiccups: the last list is better than none
    throw new Error(`model index: ${r.status}`);
  }
  const j = await r.json().catch(() => null);
  const models = (j && Array.isArray(j.models) ? j.models : []).filter(usable).map((m) => ({
    id: m.id, path: m.path, owner: m.owner, version: String(m.version || ''), created: String(m.created || ''),
    kind: m.kind === 'full' ? 'full' : 'lora', stage: m.stage === 'release' ? 'release' : 'trial',
    tag: typeof m.tag === 'string' ? m.tag.slice(0, 40) : '', note: typeof m.note === 'string' ? m.note.slice(0, 120) : '',
    lines: Number.isFinite(m.lines) ? m.lines : null,
    sha256: String(m.files['model.bin'].sha256 || ''),
  })).sort((a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id));
  cache = { at: Date.now(), from, models };
  return models;
}

const stampOf = (created) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(created);
  return m ? `${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}` : '';
};

/** "name-v1.0-20261214-1808": the owner's user name, else their first name, else their key. */
export function modelName(m, owner) {
  const who = (owner && (owner.handle || slug(owner.first_name || ''))) || m.owner;
  const stamp = stampOf(m.created);
  return `${who}-v${m.version}${stamp ? `-${stamp}` : ''}`;
}

async function ownersOf(db, models) {
  const keys = [...new Set(models.map((m) => m.owner))];
  if (!keys.length) return new Map();
  const rows = await db.query(
    'SELECT id, handle, first_name FROM users WHERE id IN (SELECT json_array_elements_text($1::json)) AND deleted_at IS NULL', [JSON.stringify(keys)]);
  return new Map(rows.map((r) => [r.id, r]));
}

/** The model that is chosen when the person chose none: their default, else the newest released one. */
const defaultOf = (models, wanted) => (models.find((m) => m.id === wanted) || models.find((m) => m.stage === 'release') || models[0] || null);

export function writeRoutes({ fail, requireUser, requireAdmin, isAdmin, body }) {
  /** The models this person may use: everything for the person who runs the app, else what they were given. */
  async function visible(ctx, u) {
    const all = await loadIndex(ctx.env);
    if (isAdmin(ctx, u)) return all;
    if (!u.write_enabled) fail(403, 'write_off');
    const rows = await ctx.db.query('SELECT model_id FROM model_grants WHERE user_id = $1', [u.id]);
    const mine = new Set(rows.map((r) => r.model_id));
    return all.filter((m) => mine.has(m.id));
  }

  /** models/index.json as the writing view expects it. */
  async function repoIndex(ctx, request, url) {
    const u = await requireUser(ctx, request, url);
    const models = await visible(ctx, u);
    const admin = isAdmin(ctx, u);
    const owners = await ownersOf(ctx.db, models);
    const chosen = defaultOf(models, u.default_model);
    const seen = new Set();
    const list = models.map((m) => {
      let name = modelName(m, owners.get(m.owner));
      for (let i = 2; seen.has(name); i++) name = `${modelName(m, owners.get(m.owner))}-${i}`;
      seen.add(name);
      const trial = m.stage !== 'release';
      return {
        id: name, path: m.path, kind: m.kind,
        ...(trial ? { note: m.tag ? `Probe ${m.tag}` : 'Probe' } : m.note ? { note: m.note } : {}),
        // A trial is only ever chosen by hand; the default is the one "Neuestes" stands for.
        ...(admin && trial && !(chosen && chosen.id === m.id) ? { research: true } : {}),
        ...(chosen && chosen.id === m.id ? { writer: u.id } : {}),
      };
    });
    return json(200, { format: 1, models: list }, { 'Cache-Control': 'no-store' });
  }

  async function repoModelFile(ctx, request, url, id, name) {
    const u = await requireUser(ctx, request, url);
    if (!MODEL_ID.test(id) || !FILES[name]) fail(404, 'not_found');
    const m = (await visible(ctx, u)).find((x) => x.id === id);
    if (!m) fail(404, 'not_found');
    const r = await repoFile(ctx.env, `${m.path}/${name}`);
    if (!r || !r.ok || !r.body) fail(r && r.status === 404 ? 404 : 502, r && r.status === 404 ? 'not_found' : 'models_unreachable');
    return new Response(r.body, { status: 200, headers: { 'Content-Type': FILES[name], 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
  }

  /** What a person had written, kept for the person who runs the app. */
  async function log(ctx, request, url) {
    const u = await requireUser(ctx, request, url);
    if (!isAdmin(ctx, u) && !u.write_enabled) fail(403, 'write_off');
    const b = await body(request);
    const text = typeof b.text === 'string' ? b.text.slice(0, MAX_TEXT) : '';
    if (!text.trim()) return json(200, { ok: true });
    const mode = b.mode === 'seite' ? 'seite' : 'zettel';
    const model = typeof b.model === 'string' ? b.model.slice(0, 80) : null;
    let options = null;
    try { options = b.options && typeof b.options === 'object' ? JSON.stringify(b.options).slice(0, 2000) : null; } catch (_) { /* none */ }
    const done = await ctx.db.query(
      `INSERT INTO write_log (user_id, model_id, mode, text, options)
       SELECT $1, $2, $3, $4, $5
       WHERE NOT EXISTS (SELECT 1 FROM write_log WHERE user_id = $1 AND mode = $3 AND text = $4 AND created_at > now() - interval '1 hour')
       RETURNING id`, [u.id, model, mode, text, options]);
    if (done.length) {
      await ctx.db.query(
        `DELETE FROM write_log WHERE user_id = $1 AND id NOT IN (SELECT id FROM write_log WHERE user_id = $1 ORDER BY id DESC LIMIT ${LOG_ROWS_PER_USER})`, [u.id]);
    }
    return json(200, { ok: true });
  }

  // ---------- for the person who runs the app ----------

  const personState = async (db, key) => {
    const [w] = await db.query('SELECT id AS key, first_name, handle, write_enabled, default_model FROM users WHERE id = $1 AND deleted_at IS NULL', [key]);
    if (!w) return null;
    const rows = await db.query('SELECT model_id FROM model_grants WHERE user_id = $1 ORDER BY granted_at', [key]);
    return { ...w, models: rows.map((r) => r.model_id) };
  };

  /** Every model in the repo with its name, and for every person: may they write, and with what. */
  async function adminWrite(ctx, request, url) {
    await requireAdmin(ctx, request, url);
    const models = await loadIndex(ctx.env, { fresh: true });
    const owners = await ownersOf(ctx.db, models);
    const people = await ctx.db.query('SELECT id AS key, handle, write_enabled, default_model FROM users WHERE deleted_at IS NULL');
    const grants = await ctx.db.query('SELECT user_id, model_id FROM model_grants');
    const by = new Map(people.map((p) => [p.key, { ...p, models: [] }]));
    for (const g of grants) if (by.has(g.user_id)) by.get(g.user_id).models.push(g.model_id);
    return json(200, {
      repo: modelsRepo(ctx.env),
      models: models.map((m) => ({ id: m.id, name: modelName(m, owners.get(m.owner)), owner: m.owner, version: m.version, kind: m.kind, stage: m.stage, tag: m.tag, created: m.created, lines: m.lines })),
      writers: [...by.values()],
    });
  }

  /** Change one person: the page on or off, their user name, first name, models and default. */
  async function adminPerson(ctx, request, url, key) {
    await requireAdmin(ctx, request, url);
    if (!KEY.test(key)) fail(404, 'not_found');
    const { db } = ctx;
    const before = await personState(db, key);
    if (!before) fail(404, 'not_found');
    const b = await body(request);

    if ('handle' in b) {
      const handle = b.handle === null || b.handle === '' ? null : String(b.handle).trim().toLowerCase();
      if (handle !== null && !HANDLE.test(handle)) fail(400, 'handle');
      if (handle !== null) {
        const [taken] = await db.query('SELECT 1 AS x FROM users WHERE lower(handle) = $1 AND id <> $2 AND deleted_at IS NULL', [handle, key]);
        if (taken) fail(409, 'handle_taken');
      }
      await db.query('UPDATE users SET handle = $2 WHERE id = $1', [key, handle]);
    }
    if ('first_name' in b) {
      const name = cleanName(b.first_name);
      if (!name) fail(400, 'first_name');
      await db.query('UPDATE users SET first_name = $2, card_synced_at = NULL WHERE id = $1', [key, name]);
      ctx.waitUntil(syncUser(ctx, key));
    }
    if ('write_enabled' in b) {
      await db.query('UPDATE users SET write_enabled = $2::boolean WHERE id = $1', [key, b.write_enabled === true ? 'true' : 'false']);
    }
    if ('models' in b || 'default_model' in b) {
      const index = await loadIndex(ctx.env, { fresh: true });
      const known = new Map(index.map((m) => [m.id, m]));
      let ids = before.models;
      if ('models' in b) {
        if (!Array.isArray(b.models) || b.models.length > 200 || b.models.some((id) => typeof id !== 'string' || !known.has(id))) fail(400, 'models');
        ids = [...new Set(b.models)];
        await db.query('DELETE FROM model_grants WHERE user_id = $1 AND model_id NOT IN (SELECT json_array_elements_text($2::json))', [key, JSON.stringify(ids)]);
        for (const id of ids) await db.query('INSERT INTO model_grants (user_id, model_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, id]);
      }
      // Exactly one default as long as the person has a model at all.
      const wanted = 'default_model' in b ? b.default_model : before.default_model;
      if ('default_model' in b && wanted !== null && !ids.includes(wanted)) fail(400, 'default_model');
      const given = ids.map((id) => known.get(id)).filter(Boolean)
        .sort((a, c) => c.created.localeCompare(a.created));
      const chosen = ids.length ? (ids.includes(wanted) ? wanted : (defaultOf(given, null) || { id: ids[0] }).id) : null;
      await db.query('UPDATE users SET default_model = $2 WHERE id = $1', [key, chosen]);
    }
    return json(200, { writer: await personState(db, key) });
  }

  /** What one person had written on the page, newest first. */
  async function adminLog(ctx, request, url, key) {
    await requireAdmin(ctx, request, url);
    if (!KEY.test(key)) fail(404, 'not_found');
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 50, 1), 200);
    const rows = await ctx.db.query(
      'SELECT id, model_id, mode, text, options, created_at FROM write_log WHERE user_id = $1 ORDER BY id DESC LIMIT $2::int', [key, limit]);
    return json(200, { entries: rows });
  }

  return [
    ['GET', /^\/api\/write\/repo\/models\/index\.json$/, repoIndex],
    ['GET', /^\/api\/write\/repo\/models\/([^/]+)\/([^/]+)$/, repoModelFile],
    ['POST', /^\/api\/write\/log$/, log],
    ['GET', /^\/api\/admin\/write$/, adminWrite],
    ['PATCH', /^\/api\/admin\/writers\/([^/]+)$/, adminPerson],
    ['GET', /^\/api\/admin\/writers\/([^/]+)\/log$/, adminLog],
  ];
}
