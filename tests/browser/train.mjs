#!/usr/bin/env node
// Starting a training from the overview, in a real browser: a throw-away PostgreSQL,
// stand-ins for Hugging Face and GitHub, the local server and Chromium.
//   node tests/browser/train.mjs      (SHOTS=<dir> also writes screenshots)
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, startHub, startGitHub } from '../helpers.mjs';
import { serve } from '../../tools/dev-server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const SHOTS = process.env.SHOTS || null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const REPO = 'owner/usermodels';

let passed = 0; let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : `  (${detail})`}`);
}
async function until(fn, timeout = 8000, every = 80) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, every));
  }
}
const shot = async (page, name) => { if (SHOTS) await page.locator('#adm-write').screenshot({ path: join(SHOTS, `${name}.png`) }); };

const hub = await startHub();
const gh = await startGitHub();
hub.state.tokens.set('owner-token', 'owner');
hub.state.repos.set('owner/collection', new Map());
const pgx = await startDb();
const env = {
  HF_BASE: hub.base, HF_DATASET: 'owner/collection', HF_DATASET_TOKEN: 'owner-token', TOKEN_KEY: 'test-key',
  HF_OAUTH_CLIENT_ID: 'client', HF_OAUTH_CLIENT_SECRET: 'secret', ADMIN_HF_USERS: 'finn',
  HF_MODELS: REPO, MODELS_INDEX_TTL_MS: '0', GH_API: gh.base, TRAIN_REPO: 'owner/research',
};
const app = await serve({ db: pgx.db, env });
const browser = await chromium.launch({ args: ['--disable-gpu'] });
const errors = [];

async function person(login, first) {
  hub.state.login = login;
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 900 }, deviceScaleFactor: 2, locale: 'de-DE' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${login} pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`${login} console: ${m.text()}`); });
  await page.goto(app.url + '/');
  await page.waitForSelector('#v-start:not([hidden])');
  await page.click('#start-hf');
  await page.waitForSelector('#v-onboard:not([hidden])');
  await page.fill('#ob-name', first);
  await page.check('#ob-consent');
  await page.click('#onboard-form button[type="submit"]');
  await page.waitForSelector('#cap[data-state="write"]');
  return { ctx, page };
}
async function giveLines(first, n, synced) {
  const [{ id }] = await pgx.db.query('SELECT id FROM users WHERE first_name = $1', [first]);
  for (let i = 0; i < n; i++) {
    await pgx.db.query(
      `INSERT INTO lines (id, user_id, path, prompt_id, text, status, n_strokes, n_points, record, written_at, owner_synced_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 'Ein Satz.', 'ok', 3, 40, NULL, now(), ${i < synced ? 'now()' : 'NULL'})`,
      [id, `raw/v1/x/s/p${i}.json`, `de-start-${String(i + 1).padStart(4, '0')}`]);
  }
  return id;
}
const entry = (owner, version, created) => {
  const id = `${owner}-v${version}-${created.replace(/[-:TZ]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2')}`;
  return { id, path: `models/${id}`, owner, version, created, kind: 'full', stage: 'release', tag: '', lines: 25,
    files: { 'model.json': { bytes: 10, sha256: 'a'.repeat(64) }, 'model.bin': { bytes: 9, sha256: 'b'.repeat(64) } } };
};
/** Open one person in the overview and wait until the training box shows THIS person. */
async function open(page, first, key) {
  await page.goto(app.url + '/');
  await page.waitForSelector('#tab-admin:not([hidden])');
  await page.click('#tab-admin');
  await page.waitForSelector('#v-uebersicht:not([hidden]) #admin-table tr.person');
  await page.locator('#admin-table tr.person').filter({ hasText: first }).first().click();
  const there = await until(async () => (await page.textContent('#aw-key')) === key && await page.isVisible('#aw-train'), 10000);
  if (!there) throw new Error(`the training box of ${first} did not open`);
}
const text = (page, sel) => page.textContent(sel);

try {
  const a = await person('finn', 'Finn');
  const anna = await person('anna-hf', 'Anna');
  const ben = await person('ben-hf', 'Ben');
  const annaKey = await giveLines('Anna', 25, 25);
  const benKey = await giveLines('Ben', 12, 9);
  await anna.ctx.close(); await ben.ctx.close();
  hub.state.models.set(`${REPO}/index.json`, JSON.stringify({ format: 1, models: [] }));

  // ===== Too few lines: the box says what is missing, nothing to press =====
  await open(a.page, 'Ben', benKey);
  check('too few lines: the box says how many are needed and how many are there',
    /mindestens 20 Zeilen/.test(await text(a.page, '#aw-train-sub')) && /Bisher sind es 9 \(3 warten/.test(await text(a.page, '#aw-train-sub')), await text(a.page, '#aw-train-sub'));
  check('too few lines: no button and no other way offered', !(await a.page.isVisible('#aw-train-go')) && !(await a.page.isVisible('#aw-manual')) && !(await a.page.isVisible('#aw-train-choices')));
  await shot(a.page, 't01-too-few');

  // ===== No key for GitHub yet: the way by hand, with the person's key to copy =====
  await open(a.page, 'Anna', annaKey);
  check('without a key: the way over GitHub is shown instead of the button', await a.page.isVisible('#aw-manual') && !(await a.page.isVisible('#aw-train-go')));
  check('without a key: the person\'s key stands there to copy', (await text(a.page, '#aw-key')) === annaKey);
  check('without a key: the link leads to the workflow', (await a.page.getAttribute('#aw-train-page', 'href')) === 'https://github.com/owner/research/actions/workflows/train-writer.yml');
  await shot(a.page, 't02-by-hand');

  // ===== With the key: choose, start, watch it run and finish =====
  env.GH_TRAIN_TOKEN = 'gh-token';
  await open(a.page, 'Anna', annaKey);
  check('with a key: the button is there, the way by hand is gone', await a.page.isVisible('#aw-train-go') && !(await a.page.isVisible('#aw-manual')));
  check('with a key: the box says from how many lines', /Aus 25 Zeilen im Datensatz/.test(await text(a.page, '#aw-train-sub')), await text(a.page, '#aw-train-sub'));
  await a.page.check('input[name="aw-kind"][value="full"]');
  await a.page.check('input[name="aw-stage"][value="release"]');
  await shot(a.page, 't03-ready');
  await a.page.click('#aw-train-go');
  const started = await until(async () => /Gestartet/.test(await text(a.page, '#aw-train-state')), 8000);
  check('start: the page confirms it', started, await text(a.page, '#aw-train-state'));
  check('start: GitHub got the key and the two choices, nothing else', JSON.stringify(gh.state.dispatches) === JSON.stringify([{ repo: 'owner/research', ref: 'master', inputs: { writer: annaKey, kind: 'full', base: 'mixbf', stage: 'release' } }]), JSON.stringify(gh.state.dispatches));
  check('start: the button cannot be pressed twice', await a.page.isDisabled('#aw-train-go'));
  const listed = await until(async () => /wartet auf einen Rechner/.test(await text(a.page, '#aw-runs')), 15000);
  check('the run appears in the list', listed, await text(a.page, '#aw-runs'));
  check('the list says what is being trained', /ganzes Modell, fertiges Modell/.test(await text(a.page, '#aw-runs')), await text(a.page, '#aw-runs'));
  gh.state.runs[0].status = 'in_progress';
  const running = await until(async () => /läuft seit \d+ Min\./.test(await text(a.page, '#aw-runs')), 30000, 300);
  check('the run is shown as running', running && /Ein Training läuft/.test(await text(a.page, '#aw-train-state')), await text(a.page, '#aw-runs'));
  await shot(a.page, 't04-running');
  // the training ends and its model is in the repository
  const model = entry(annaKey, '1.0', new Date().toISOString().replace(/\.\d+Z$/, 'Z'));
  hub.state.models.set(`${REPO}/index.json`, JSON.stringify({ format: 1, models: [model] }));
  Object.assign(gh.state.runs[0], { status: 'completed', conclusion: 'success', updated_at: new Date().toISOString() });
  const done = await until(async () => /Das Training ist fertig/.test(await text(a.page, '#aw-train-state')), 30000, 300);
  check('the end is announced', done, await text(a.page, '#aw-train-state'));
  const shown = await until(async () => (await a.page.locator(`#aw-models input[type="checkbox"][value="${model.id}"]`).count()) === 1, 8000);
  check('the new model joins the list of models without a reload', shown);
  check('the name of the new model carries the person, not the key', /^anna-v1\.0-\d{8}-\d{4}/.test((await text(a.page, '#aw-models .aw-text strong')) || ''), await text(a.page, '#aw-models'));
  check('after the end a new training can be started', !(await a.page.isDisabled('#aw-train-go')));
  check('the box is still open after the list was renewed', await a.page.isVisible('#aw-train'));
  await shot(a.page, 't05-done');

  // ===== A run that fails =====
  await a.page.click('#aw-train-go');
  await until(async () => gh.state.dispatches.length === 2, 8000);
  await until(async () => /wartet auf einen Rechner/.test(await text(a.page, '#aw-runs')), 15000);
  Object.assign(gh.state.runs[0], { status: 'completed', conclusion: 'failure', updated_at: new Date().toISOString() });
  const failedShown = await until(async () => /fehlgeschlagen/.test(await text(a.page, '#aw-train-state')), 30000, 300);
  check('a failed run is called failed, with a link to look at it', failedShown && (await a.page.getAttribute('#aw-runs li a', 'href')) === `https://github.com/owner/research/actions/runs/${gh.state.runs[0].id}`, await text(a.page, '#aw-train-state'));
  await shot(a.page, 't06-failed');

  // ===== GitHub refuses the key =====
  env.GH_TRAIN_TOKEN = 'expired';
  await a.page.click('#aw-train-go');
  const refused = await until(async () => /nimmt den hinterlegten Schlüssel nicht an/.test(await text(a.page, '#aw-train-state')), 8000);
  check('a refused key is said in plain words, and the button works again', refused && !(await a.page.isDisabled('#aw-train-go')), await text(a.page, '#aw-train-state'));

  check('no errors on the page', errors.length === 0, errors.slice(0, 6).join(' | '));
} catch (e) {
  failed++;
  console.log('FAIL', e.stack || e.message);
  if (errors.length) console.log('page errors:', errors.slice(0, 8).join(' | '));
} finally {
  await browser.close();
  await app.close();
  await gh.stop();
  await hub.stop();
  await pgx.stop();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
