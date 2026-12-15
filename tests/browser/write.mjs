#!/usr/bin/env node
// "Meine Schrift" in a real browser, with real model files: a throw-away PostgreSQL, a
// stand-in for Hugging Face that hands out the models, the local server and Chromium.
//   MODELS=<dir> node tests/browser/write.mjs      (SHOTS=<dir> also writes screenshots)
// <dir> holds models/<id>/model.json and model.bin (ids like key-v1.0-20261214-180801).
// Models are private, so none are in the repository: without MODELS the run is skipped.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, startHub } from '../helpers.mjs';
import { serve } from '../../tools/dev-server.mjs';

const MODELS = process.env.MODELS || '';
if (!MODELS || !existsSync(join(MODELS, 'models'))) {
  console.log('skipped: set MODELS to a folder with models/<id>/model.json and model.bin');
  process.exit(0);
}
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const SHOTS = process.env.SHOTS || null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const REPO = 'owner/usermodels';
const TEXT = process.env.TEXT || 'Heute schreibe ich einen Zettel.';

let passed = 0; let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : `  (${detail})`}`);
}
async function until(fn, timeout = 8000, every = 60) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, every));
  }
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };

// ---------- world ----------

const hub = await startHub();
hub.state.tokens.set('owner-token', 'owner');
hub.state.repos.set('owner/collection', new Map());
const ids = readdirSync(join(MODELS, 'models')).filter((id) => /^[a-z0-9]{6,32}-v\d{1,3}\.\d{1,3}-\d{8}-\d{6}$/.test(id)
  && existsSync(join(MODELS, 'models', id, 'model.bin'))).sort();
const entries = ids.map((id) => {
  const [, owner, version, d, t] = /^([a-z0-9]+)-v([\d.]+)-(\d{8})-(\d{6})$/.exec(id);
  const json = readFileSync(join(MODELS, 'models', id, 'model.json'));
  const bin = readFileSync(join(MODELS, 'models', id, 'model.bin'));
  hub.state.models.set(`${REPO}/models/${id}/model.json`, json);
  hub.state.models.set(`${REPO}/models/${id}/model.bin`, bin);
  const trial = Number(version) < 1;
  return {
    id, path: `models/${id}`, owner, version, kind: 'lora', stage: trial ? 'trial' : 'release', tag: trial ? `probe-${version}` : '', lines: 50,
    created: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4)}Z`,
    files: { 'model.json': { bytes: json.length, sha256: '0'.repeat(64) }, 'model.bin': { bytes: bin.length, sha256: JSON.parse(json).sha256 } },
  };
});
if (!entries.length) { console.log('skipped: no model folders in MODELS'); process.exit(0); }
// Without a release among them, the newest stands in for one, so that a default exists.
if (!entries.some((m) => m.stage === 'release')) Object.assign(entries[entries.length - 1], { stage: 'release', tag: '' });
hub.state.models.set(`${REPO}/index.json`, JSON.stringify({ format: 1, models: entries }));
const release = entries.filter((m) => m.stage === 'release').pop();
const others = entries.filter((m) => m !== release);

const pgx = await startDb();
const env = {
  HF_BASE: hub.base, HF_DATASET: 'owner/collection', HF_DATASET_TOKEN: 'owner-token', TOKEN_KEY: 'test-key',
  HF_OAUTH_CLIENT_ID: 'client', HF_OAUTH_CLIENT_SECRET: 'secret', ADMIN_HF_USERS: 'finn',
  HF_MODELS: REPO, MODELS_INDEX_TTL_MS: '0',
};
const app = await serve({ db: pgx.db, env });
const browser = await chromium.launch({ args: ['--disable-gpu'] });
const errors = [];

async function person(login, first) {
  hub.state.login = login;
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, locale: 'de-DE' });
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
const debug = (page) => page.evaluate(() => {
  if (!window.__write) return null;
  const d = window.__write.view.debug();
  return { choice: d.choice, version: d.version, models: d.models, phase: d.phase, sha: d.sha, runs: d.runs, text: d.text, bad: d.bad, settled: d.settled, words: d.page ? d.page.strokes.length : 0 };
});

/** Type a note and wait until it stands on the sheet. Returns { ms, inked, debug }. */
async function write(page, text) {
  await page.fill('#gen-text', text);
  const t0 = Date.now();
  await page.click('#gen-write');
  const done = await until(async () => { const d = await debug(page); return d && d.phase === 'idle' && d.runs > 0 && d.text === text && d.words > 0 && d.settled >= d.words; }, 180000, 150);
  await page.evaluate(() => window.__write.view.painted());
  const inked = await page.evaluate(() => {
    const c = window.__write.view.inkCopy();
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 40) n++;
    return n;
  });
  return { done, ms: Date.now() - t0, inked, debug: await debug(page) };
}

try {
  // ===== The person who runs the app: sees every model, writes with one =====
  const a = await person('finn', 'Finn');
  check('admin: the tab "Meine Schrift" is shown', await a.page.isVisible('#tab-write'));
  await a.page.click('#tab-write');
  await a.page.waitForURL('**/schreiben');
  const ready = await until(async () => { const d = await debug(a.page); return d && !!d.sha; }, 120000, 150);
  check('admin: the page starts and a model is loaded', ready, JSON.stringify(await debug(a.page)));
  const d0 = await debug(a.page);
  check('admin: every model is on the list', d0 && d0.models.length === entries.length, JSON.stringify(d0 && d0.models));
  const labels = await a.page.$$eval('#gen-model-pick option', (os) => os.map((o) => o.textContent));
  console.log('     Modell-Liste:', JSON.stringify(labels));
  check('admin: the model choice is in the open', await a.page.isVisible('#gen-model-pick'));
  check('admin: the list names models name-v1.0-date, never the bare folder', labels.length === entries.length + 1
    && labels.slice(1).every((l) => /-v\d+\.\d+-\d{8}-\d{4}/.test(l) && !/-\d{8}-\d{6}/.test(l)), JSON.stringify(labels));
  await shot(a.page, 'w01-admin-ready');

  const w1 = await write(a.page, TEXT);
  check(`admin: a note is written (${w1.ms} ms, ${w1.inked} px of ink)`, w1.done && w1.inked > 1500, JSON.stringify(w1.debug));
  await shot(a.page, 'w02-admin-note');
  const by = await a.page.evaluate(async () => (await import('/ink/js/generate/engine-client.js')).piecesByKernel());
  check(`admin: the fast kernel wrote it (${by.wasm} pieces with WebAssembly, ${by.js} with JavaScript)`, by.wasm > 0 && by.js === 0, JSON.stringify(by));

  if (others.length) {
    const before = (await debug(a.page)).sha;
    const second = await a.page.$$eval('#gen-model-pick option', (os) => os[os.length - 1].value);
    await a.page.selectOption('#gen-model-pick', second);
    const switched = await until(async () => { const d = await debug(a.page); return d && d.sha && d.sha !== before && d.choice === second; }, 120000, 150);
    check('admin: another model can be chosen and is loaded', switched, JSON.stringify(await debug(a.page)));
    const w2 = await write(a.page, TEXT);
    check(`admin: the other model writes too (${w2.ms} ms)`, w2.done && w2.inked > 1500);
    await shot(a.page, 'w03-admin-other-model');
  }

  // ===== A classmate: nothing until it is turned on =====
  const b = await person('eva-hf', 'Eva');
  check('classmate: no tab before it is turned on', !(await b.page.isVisible('#tab-write')));
  await b.page.goto(app.url + '/schreiben');
  await b.page.waitForSelector('#v-note:not([hidden])');
  check('classmate: the page says it is not turned on yet', (await b.page.textContent('#note-title')).includes('Noch nicht freigeschaltet'));
  const blocked = await b.page.evaluate(async () => (await fetch('/api/write/repo/models/index.json')).status);
  check('classmate: no model list before it is turned on', blocked === 403, String(blocked));
  await shot(b.page, 'w04-classmate-off');

  // ===== The overview: turn it on, give the model, set the default =====
  await a.page.goto(app.url + '/');
  await a.page.waitForSelector('#tab-admin:not([hidden])');
  await a.page.click('#tab-admin');
  await a.page.waitForSelector('#v-uebersicht:not([hidden]) #admin-table tr.person');
  await a.page.locator('#admin-table tr.person').filter({ hasText: 'Eva' }).first().click();
  await a.page.waitForSelector('#adm-write:not([hidden]) #aw-models input[type="checkbox"]');
  await a.page.check('#aw-on');
  await a.page.fill('#aw-handle', 'eva');
  const box = a.page.locator(`#aw-models input[type="checkbox"][value="${release.id}"]`);
  await box.check();
  await shot(a.page, 'w05-overview-box');
  await a.page.click('#aw-save');
  const saved = await until(async () => /gespeichert/i.test(await a.page.textContent('#aw-state')), 8000);
  check('overview: turned on, model given, saved', saved, await a.page.textContent('#aw-state'));
  const [row] = await pgx.db.query("SELECT write_enabled, handle, default_model FROM users WHERE first_name = 'Eva'");
  check('overview: exactly this model is the default', row && row.write_enabled && row.handle === 'eva' && row.default_model === release.id, JSON.stringify(row));
  await shot(a.page, 'w06-overview-saved');

  // ===== The classmate again: the page writes in the given hand =====
  await b.page.goto(app.url + '/');
  await b.page.waitForSelector('#cap[data-state="write"]');
  check('classmate: the tab is there now', await b.page.isVisible('#tab-write'));
  await b.page.click('#tab-write');
  await b.page.waitForURL('**/schreiben');
  const ready2 = await until(async () => { const d = await debug(b.page); return d && !!d.sha; }, 120000, 150);
  const d2 = await debug(b.page);
  check('classmate: the page starts with the given model', ready2 && d2.models.length === 1, JSON.stringify(d2));
  const labels2 = await b.page.$$eval('#gen-model-pick option', (os) => os.map((o) => o.textContent));
  // A model is named after the person whose hand it is (here its owner has no account, so their key stands in).
  check('classmate: the list holds only the given model, by its name', labels2.length === 2 && /-v\d+\.\d+-\d{8}-\d{4}$/.test(labels2[1]), JSON.stringify(labels2));
  check('classmate: with one model there is no choice in the way', !(await b.page.isVisible('#gen-model-pick')));
  const w3 = await write(b.page, TEXT);
  check(`classmate: a note is written (${w3.ms} ms)`, w3.done && w3.inked > 1500, JSON.stringify(w3.debug));
  await shot(b.page, 'w07-classmate-note');
  if (others.length) {
    const other = await b.page.evaluate(async (id) => (await fetch(`/api/write/repo/models/${id}/model.bin`)).status, others[0].id);
    check('classmate: a model that was not given stays out of reach', other === 404, String(other));
  }
  const logged = await until(async () => (await pgx.db.query("SELECT 1 FROM write_log l JOIN users u ON u.id = l.user_id WHERE u.first_name = 'Eva'")).length > 0, 12000, 200);
  check('what was written is kept for the operator', logged);

  check('no errors on any page', errors.length === 0, errors.slice(0, 6).join(' | '));
} catch (e) {
  failed++;
  console.log('FAIL', e.stack || e.message);
  if (errors.length) console.log('page errors:', errors.slice(0, 8).join(' | '));
} finally {
  await browser.close();
  await app.close();
  await hub.stop();
  await pgx.stop();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
