// Test helpers: a throw-away local PostgreSQL, a fake Hugging Face, and a client with a cookie jar.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { handle } from '../server/app.js';

const BIN = process.env.PG_BIN || '/usr/lib/postgresql/16/bin';
const asPostgres = process.getuid && process.getuid() === 0;   // PostgreSQL refuses to run as root

function run(cmd, args) {
  if (asPostgres) return execFileSync('runuser', ['-u', 'postgres', '--', join(BIN, cmd), ...args], { stdio: 'pipe' });
  return execFileSync(join(BIN, cmd), args, { stdio: 'pipe' });
}

/** Starts PostgreSQL on a free port with the schema loaded. Returns {db, pool, stop}. */
export async function startDb() {
  const dir = mkdtempSync(join(tmpdir(), 'hwpg-'));
  if (asPostgres) execFileSync('chown', ['postgres', dir]);
  const port = 20000 + Math.floor(Math.random() * 20000);
  run('initdb', ['-D', dir, '-A', 'trust', '-U', 'postgres', '--no-sync']);
  run('pg_ctl', ['-D', dir, '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off`, '-w', '-l', join(dir, 'log'), 'start']);
  const pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 4 });
  const dirOf = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dirOf).filter((n) => n.endsWith('.sql')).sort()) await pool.query(readFileSync(new URL(f, dirOf), 'utf8'));
  const db = { query: async (text, params = []) => (await pool.query(text, params)).rows };
  const stop = async () => {
    await pool.end();
    try { run('pg_ctl', ['-D', dir, '-m', 'immediate', 'stop']); } catch (_) { /* gone already */ }
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, pool, stop, port };
}

/**
 * A stand-in for huggingface.co: OAuth endpoints and dataset commits. `state` shows what
 * arrived (repos -> Map path -> text) and lets a test break things (`state.fail`).
 */
export async function startHub() {
  const state = { repos: new Map(), models: new Map(), commits: [], fail: null, users: new Map(), codes: new Map(), tokens: new Map() };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://hub');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body ?? {})); };
    const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (state.fail && state.fail(req, url)) return send(state.fail(req, url), { error: 'forced' });

    // The sign-in page: whoever `state.login` names agrees at once (null = presses "cancel").
    if (url.pathname === '/oauth/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('state', url.searchParams.get('state'));
      if (state.login) {
        const code = `code-${state.login}-${state.codes.size}`;
        state.codes.set(code, state.login);
        back.searchParams.set('code', code);
      } else back.searchParams.set('error', 'access_denied');
      res.writeHead(302, { Location: back.href });
      return res.end();
    }
    if (url.pathname === '/oauth/token') {
      const p = new URLSearchParams(text);
      const who = state.codes.get(p.get('code'));
      if (!who) return send(400, { error: 'invalid_grant' });
      const token = `hf_oauth_${who}_${state.tokens.size}`;
      state.tokens.set(token, who);
      return send(200, { access_token: token, expires_in: 3600, token_type: 'bearer' });
    }
    if (url.pathname === '/oauth/userinfo') {
      const who = state.tokens.get(bearer);
      return who ? send(200, { sub: `sub-${who}`, preferred_username: who, name: who }) : send(401);
    }
    const who = state.tokens.get(bearer);
    if (!who) return send(401, { error: 'bad token' });
    if (url.pathname === '/api/repos/create') {
      const repo = `${who}/${JSON.parse(text).name}`;
      if (state.repos.has(repo)) return send(409);
      state.repos.set(repo, new Map());
      return send(200, { url: repo });
    }
    let m = /^\/api\/datasets\/([^/]+\/[^/]+)\/commit\/main$/.exec(url.pathname);
    if (m) {
      const files = state.repos.get(m[1]);
      if (!files) return send(404);
      if (m[1].split('/')[0] !== who && !state.tokens.get(bearer).startsWith('owner')) return send(403);
      const lines = text.split('\n').map((l) => JSON.parse(l));
      for (const l of lines) if (l.key === 'deletedFile' && !files.has(l.value.path)) return send(400, { error: 'no such file' });
      for (const l of lines) {
        if (l.key === 'file') files.set(l.value.path, l.value.content);
        if (l.key === 'deletedFile') files.delete(l.value.path);
      }
      state.commits.push({ repo: m[1], summary: lines[0].value.summary, n: lines.length - 1 });
      return send(200, { commitOid: 'x' });
    }
    // A model repository: files as they are (state.models: Map "owner/name/path" -> text or Buffer).
    m = /^\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(url.pathname);
    if (m && m[1].split('/')[0] !== 'datasets') {
      const file = state.models.get(`${m[1]}/${m[2]}`);
      if (file === undefined) return send(404);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(file);
    }
    m = /^\/datasets\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(url.pathname);
    if (m) { res.writeHead(state.repos.get(m[1])?.has(m[2]) ? 200 : 404); return res.end(); }
    return send(404);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, base: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((r) => server.close(r)) };
}

/** A stand-in for the part of GitHub the app uses: starting the training workflow and listing its runs. */
export async function startGitHub() {
  const state = { token: 'gh-token', runs: [], dispatches: [], seen: [], status: null, nextId: 9001 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://gh');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
    state.seen.push({ method: req.method, path: url.pathname, auth: req.headers.authorization || null });
    if (state.status) return send(state.status, { message: 'forced' });
    const m = /^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/train-writer\.yml\/(runs|dispatches)$/.exec(url.pathname);
    if (!m) return send(404, { message: 'Not Found' });
    if (m[2] === 'runs' && req.method === 'GET') return send(200, { total_count: state.runs.length, workflow_runs: state.runs });
    if (m[2] === 'dispatches' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${state.token}`) return send(401, { message: 'Bad credentials' });
      const b = JSON.parse(text);
      state.dispatches.push({ repo: m[1], ...b });
      const i = b.inputs || {};
      state.runs.unshift({ id: state.nextId++, status: 'queued', conclusion: null, display_title: `${i.writer} ${i.kind} ${i.stage}`,
        created_at: new Date().toISOString(), run_started_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      return send(204);
    }
    return send(405, { message: 'no' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, base: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((r) => server.close(r)) };
}

/** Calls the app like a browser on one device: keeps cookies, sends the Origin header. */
export function client(ctxOf, origin = 'https://app.test') {
  const jar = new Map();
  const pending = [];
  const call = async (method, path, body, { origin: o = origin, raw = false } = {}) => {
    const headers = { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    if (method !== 'GET' && o) headers.Origin = o;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await handle(new Request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' }),
      { ...ctxOf(), waitUntil: (p) => pending.push(Promise.resolve(p).catch((e) => { console.error('background', e); })) });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      if (/Max-Age=0/.test(c)) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    if (raw) return res;
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: res.status, data, headers: res.headers };
  };
  return {
    jar, get: (p, o) => call('GET', p, undefined, o), post: (p, b = {}, o) => call('POST', p, b, o),
    patch: (p, b, o) => call('PATCH', p, b, o), del: (p, o) => call('DELETE', p, undefined, o),
    /** Wait for everything the app started in the background (the dataset sync). */
    settle: async () => { while (pending.length) await pending.shift(); },
  };
}

/** A small valid hwline/v1 record. */
export function line(id, promptId = 'de-start-0001', over = {}) {
  const n = 40;
  const stroke = (x0) => ({
    x: Array.from({ length: n }, (_, i) => x0 + i * 1.5), y: Array.from({ length: n }, (_, i) => 100 + Math.sin(i / 4) * 12),
    t: Array.from({ length: n }, (_, i) => x0 * 10 + i * 4.2), p: Array.from({ length: n }, () => 0.5),
    tiltX: Array(n).fill(0), tiltY: Array(n).fill(0), buttons: 1, end: 'up', up: null,
  });
  return {
    schema: 'hwline/v1', id, session_id: '11111111-2222-4333-8444-555555555555', seq: 1,
    writer_id: 'someone-else', writer_name: 'Someone Else', created_at: '2026-12-14T10:00:00.000Z', tz_offset_min: 60,
    app: { name: 'handwriting-web', version: '0.1.0' }, prompt: { id: promptId, set: 'de-core@6', text: 'Zwölf Boxkämpfer jagen Viktor.', lang: 'de' },
    text: 'Zwölf Boxkämpfer jagen Viktor.', status: 'accepted', attempt: 1, flags: [],
    time: { unit: 'ms', base: 'first_pen_down', t0_epoch_ms: 1, source: 'event.timeStamp', resolution_ms: 1 },
    coord: { unit: 'css_px', origin: 'canvas_top_left', y_down: true, canvas_css: [1000, 240], dpr: 2 },
    guides: null, strokes: [stroke(40), stroke(140)], ...over,
  };
}
