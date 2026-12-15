// Training a model for one person. The training runs on free GitHub runners: the workflow
// train-writer.yml of the research repository reads the person's lines from the collection
// dataset, trains, and puts the model into the model repository. From here that workflow is
// only started and watched.
//
// The log of that workflow is public. Nothing but the person's random key and the two
// choices goes into it: no name, no text.
import { json } from './util.js';

const KEY = /^[a-z0-9]{6,32}$/;
const WORKFLOW = 'train-writer.yml';
const KINDS = ['lora', 'full'];
const STAGES = ['trial', 'release'];
// The workflow names its runs "<key> <kind> <stage>"; that is how a run finds its person.
const TITLE = /^([a-z0-9]{6,32}) (lora|full) (trial|release)(?: |$)/;
const RUNS_SHOWN = 6;
export const MIN_LINES = 20;                 // the training refuses fewer (scripts/train_writer.py)

const clean = (s) => String(s).replace(/\/+$/, '');
export const trainRepo = (env) => env.TRAIN_REPO || 'finnbusse/handwriting-ml-fable';
const trainRef = (env) => env.TRAIN_REF || 'master';
const trainBase = (env) => env.TRAIN_BASE || 'mixbf';
const webBase = (env) => clean(env.GH_WEB || 'https://github.com');
const manualPage = (env) => `${webBase(env)}/${trainRepo(env)}/actions/workflows/${WORKFLOW}`;

function gh(env, method, path, body) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'handwriting-web' };
  if (env.GH_TRAIN_TOKEN) headers.Authorization = `Bearer ${env.GH_TRAIN_TOKEN}`;
  if (body) headers['Content-Type'] = 'application/json';
  return fetch(`${clean(env.GH_API || 'https://api.github.com')}/repos/${trainRepo(env)}${path}`,
    { method, headers, body: body ? JSON.stringify(body) : undefined });
}

const stateOf = (run) => (run.status !== 'completed' ? (run.status === 'in_progress' ? 'running' : 'waiting')
  : run.conclusion === 'success' ? 'done' : run.conclusion === 'cancelled' ? 'cancelled' : 'failed');

/** The latest training runs of one person, newest first; null when GitHub does not answer. */
async function runsOf(env, key) {
  const r = await gh(env, 'GET', `/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=50`).catch(() => null);
  if (!r || !r.ok) return null;
  const j = await r.json().catch(() => null);
  const page = `${webBase(env)}/${trainRepo(env)}/actions/runs/`;
  const out = [];
  for (const run of (j && Array.isArray(j.workflow_runs) ? j.workflow_runs : [])) {
    const m = TITLE.exec(String(run.display_title || ''));
    if (!m || m[1] !== key || !Number.isSafeInteger(run.id)) continue;
    out.push({ id: run.id, kind: m[2], stage: m[3], state: stateOf(run),
      started: String(run.run_started_at || run.created_at || ''), updated: String(run.updated_at || ''), url: `${page}${run.id}` });
    if (out.length === RUNS_SHOWN) break;
  }
  return out;
}

const active = (runs) => !!runs && runs.some((r) => r.state === 'running' || r.state === 'waiting');

// GitHub lists a run a few seconds after it was started. Until it does, a second press of
// the button must not start a second run (as far as this instance of the server remembers).
const JUST_STARTED_MS = 90000;
const CLOCKS_MS = 15000;                     // how far GitHub's clock and this one may differ
const started = new Map();
/** For tests: forget which runs were just started. */
export const forgetStarts = () => started.clear();
function notListedYet(key, runs) {
  const at = started.get(key) || 0;
  if (Date.now() - at >= JUST_STARTED_MS) return false;
  return !(runs || []).some((r) => Date.parse(r.started) > at - CLOCKS_MS);
}

export function trainRoutes({ fail, requireAdmin, body }) {
  async function person(ctx, key) {
    if (!KEY.test(key)) fail(404, 'not_found');
    const [w] = await ctx.db.query(
      `SELECT u.id AS key, u.writer_id,
              count(l.id) FILTER (WHERE l.deleted_at IS NULL)::int AS lines,
              count(l.id) FILTER (WHERE l.deleted_at IS NULL AND l.owner_synced_at IS NOT NULL)::int AS in_dataset
       FROM users u LEFT JOIN lines l ON l.user_id = u.id
       WHERE u.id = $1 AND u.deleted_at IS NULL GROUP BY u.id`, [key]);
    if (!w) fail(404, 'not_found');
    return w;
  }

  /** May a training be started from here, with how many lines, and how are the runs doing. */
  async function trainState(ctx, request, url, key) {
    await requireAdmin(ctx, request, url);
    const w = await person(ctx, key);
    const runs = await runsOf(ctx.env, key);
    return json(200, {
      ready: !!ctx.env.GH_TRAIN_TOKEN, page: manualPage(ctx.env), min_lines: MIN_LINES,
      lines: w.lines, in_dataset: w.in_dataset, runs, running: active(runs),
    }, { 'Cache-Control': 'no-store' });
  }

  /** Start a training run for this person: only an adapter or the whole model, as a trial or for use. */
  async function trainStart(ctx, request, url, key) {
    await requireAdmin(ctx, request, url);
    const w = await person(ctx, key);
    const b = await body(request);
    const kind = KINDS.includes(b.kind) ? b.kind : null;
    const stage = STAGES.includes(b.stage) ? b.stage : null;
    if (!kind || !stage) fail(400, 'train_choice');
    if (!w.writer_id || w.in_dataset < MIN_LINES) fail(409, 'train_lines');
    if (!ctx.env.GH_TRAIN_TOKEN) fail(409, 'train_token');
    const before = await runsOf(ctx.env, key);
    if (active(before) || notListedYet(key, before)) fail(409, 'train_running');
    const r = await gh(ctx.env, 'POST', `/actions/workflows/${WORKFLOW}/dispatches`,
      { ref: trainRef(ctx.env), inputs: { writer: key, kind, base: trainBase(ctx.env), stage } }).catch(() => null);
    if (!r) fail(502, 'train_unreachable');
    if (r.status === 401 || r.status === 403) fail(502, 'train_token_rejected');
    if (r.status === 404 || r.status === 422) fail(502, 'train_workflow');
    if (r.status !== 204 && !r.ok) fail(502, 'train_unreachable');
    started.set(key, Date.now());
    return json(200, { ok: true });
  }

  return [
    ['GET', /^\/api\/admin\/writers\/([^/]+)\/train$/, trainState],
    ['POST', /^\/api\/admin\/writers\/([^/]+)\/train$/, trainStart],
  ];
}
