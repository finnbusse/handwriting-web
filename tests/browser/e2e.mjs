#!/usr/bin/env node
// The whole app in a real browser: a throw-away PostgreSQL, a stand-in for Hugging Face,
// the local server, and Chromium with a simulated pen.
//   node tests/browser/e2e.mjs            (SHOTS=<dir> also writes screenshots)
// Needs Playwright with Chromium on the machine; it is not a dependency of the app.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, startHub } from '../helpers.mjs';
import { serve } from '../../tools/dev-server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const SHOTS = process.env.SHOTS || null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const OWNER_REPO = 'owner/handwriting-ml-userdb';

let passed = 0; let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : `  (${detail})`}`);
}
async function until(fn, timeout = 8000, every = 40) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, every));
  }
}

// ---------- pen ----------

/** A pen on one page. Points are viewport CSS px; timestamps are spaced like a 480 Hz pen. */
async function penFor(page) {
  const cdp = await page.context().newCDPSession(page);
  let clock = Date.now() / 1000;
  let held = null;            // { button, buttons } while the pen's side button is held
  const send = (type, x, y, force) => {
    clock += 0.0021;
    return cdp.send('Input.dispatchMouseEvent', {
      type, x, y, button: held ? held.button : 'left', buttons: type === 'mouseReleased' ? 0 : held ? held.buttons : 1, clickCount: 1,
      pointerType: 'pen', force, tiltX: 0, tiltY: 20, twist: 0, timestamp: clock,
    });
  };
  return {
    // A pen that rested for a while starts at the present: stale samples are dropped by the sheet.
    async down(x, y) { clock = Math.max(clock, Date.now() / 1000); await send('mousePressed', x, y, 0.4); },
    async move(x, y) { await send('mouseMoved', x, y, 0.5); },
    async up(x, y) { await send('mouseReleased', x, y, 0); clock += 0.12; },
    /** Hold or let go of the side button (what an S Pen reports as the right button). */
    button(on) { held = on ? { button: 'right', buttons: 2 } : null; },
    async stroke(points) {
      await this.down(points[0][0], points[0][1]);
      for (let i = 1; i < points.length - 1; i++) await this.move(points[i][0], points[i][1]);
      const last = points[points.length - 1];
      await this.up(last[0], last[1]);
    },
  };
}

/** A few joined loops that look like a written word, starting at (x, y). */
function word(x, y, letters = 4, h = 26) {
  const pts = [];
  for (let l = 0; l < letters; l++) {
    for (let i = 0; i <= 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      pts.push([x + l * 19 + 9 * (1 - Math.cos(a)) + i * 0.7, y - (h / 2) * Math.sin(a) * (l % 2 ? 0.7 : 1) - (l % 3 === 0 ? 6 * Math.sin(a / 2) : 0)]);
    }
  }
  return pts;
}

const settle = (page) => page.waitForTimeout(600);     // the buttons ignore taps right after the pen
const rectOf = (page, sel) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; }, sel);

/** Write a line of `words` words on the sheet and accept it. Returns the state afterwards. */
async function writeLine(page, pen, words = 3, { accept = true } = {}) {
  const rc = await rectOf(page, '#cap-canvas');
  for (let w = 0; w < words; w++) await pen.stroke(word(rc.left + 70 + w * 120, rc.top + rc.height * 0.62));
  if (!accept) return null;
  await settle(page);
  await page.click('#cap-done');
  await page.waitForSelector('#cap[data-state="confirm"]');
  await settle(page);
  await page.click('#confirm-ok');
  await page.waitForSelector('#cap[data-state="write"], #cap[data-state="block"]');
  return page.getAttribute('#cap', 'data-state');
}

const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };
const queued = (page) => page.evaluate(() => window.__hw.outbox.status().queued);
const inked = (page, sel) => page.evaluate((s) => {
  const c = document.querySelector(s);
  if (!c || !c.width) return -1;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
  return n;
}, sel);

// ---------- world ----------

const hub = await startHub();
hub.state.tokens.set('owner-token', 'owner');
hub.state.repos.set(OWNER_REPO, new Map());
const pgx = await startDb();
const env = {
  HF_BASE: hub.base, HF_DATASET: OWNER_REPO, HF_DATASET_TOKEN: 'owner-token', TOKEN_KEY: 'test-key',
  HF_OAUTH_CLIENT_ID: 'client', HF_OAUTH_CLIENT_SECRET: 'secret', ADMIN_HF_USERS: 'finn',
};
const app = await serve({ db: pgx.db, env });
const browser = await chromium.launch({ args: ['--disable-gpu'] });
const errors = [];

async function open(opts = {}, path = '/') {
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, locale: 'de-DE', ...opts });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(`console: ${m.text()}`); });
  await page.goto(app.url + path);
  return { ctx, page, pen: await penFor(page) };
}
const owner = () => hub.state.repos.get(OWNER_REPO);

try {
  // ===== A classmate: sign in with Hugging Face, first name, one tick =====
  hub.state.login = 'mia';
  const a = await open({}, '/?einladung=alter-link');
  await a.page.waitForSelector('#v-start:not([hidden])');
  check('start screen: one button, Hugging Face', await a.page.isVisible('#start-hf') && (await a.page.locator('#v-start .btn').count()) === 1);
  check('start screen: the sheet is drawn', (await a.page.locator('#door-ink path').count()) >= 8);
  check('an old invitation link still opens the page; the address is cleaned up', !(await a.page.evaluate(() => location.search)));
  await a.page.waitForTimeout(6500);                 // the sheet has written itself
  await shot(a.page, '01-start');

  await a.page.click('#start-hf');
  await a.page.waitForSelector('#v-onboard:not([hidden])');
  await a.page.click('#onboard-form button[type="submit"]');
  check('first name is asked for', (await a.page.textContent('#ob-err')).includes('Vornamen'));
  await a.page.fill('#ob-name', 'Mia');
  await a.page.click('#onboard-form button[type="submit"]');
  check('the tick is asked for', (await a.page.textContent('#ob-err')).includes('Häkchen'));
  await a.page.check('#ob-consent');
  await shot(a.page, '02-onboard');
  await a.page.click('#onboard-form button[type="submit"]');
  await a.page.waitForSelector('#cap[data-state="write"]');
  const first = await a.page.evaluate(() => ({ prompt: document.getElementById('cap-prompt').textContent.trim(), writer: document.getElementById('cap-writer').textContent.trim() }));
  const [mia] = await pgx.db.query("SELECT id, writer_id, first_name, consent_at, provider FROM users WHERE first_name = 'Mia'");
  check('account: key, first name and folder name', !!mia && /^mia-[a-z0-9]{10}$/.test(mia.writer_id) && !!mia.consent_at && mia.provider === 'hf', JSON.stringify(mia));
  const starter = await a.page.evaluate(() => {
    const all = window.__hw.app.prompts.prompts;
    const block = all.filter((q) => q.block === all[0].block);
    return { n: block.length, first: block[0].text, third: block[2].text, ids: block.slice(0, 2).map((q) => q.id) };
  });
  check('the 50 starter sentences come first', starter.n === 50 && first.prompt === starter.first, JSON.stringify({ starter, first }));

  // Ink appears while the pen is down, and nothing on the page moves.
  const rc = await rectOf(a.page, '#cap-canvas');
  await a.pen.down(rc.left + 70, rc.top + rc.height * 0.6);
  for (const p of word(rc.left + 70, rc.top + rc.height * 0.6).slice(1, 40)) await a.pen.move(p[0], p[1]);
  check('ink is on the sheet while the pen is still down', await inked(a.page, '#cap-canvas') > 50);
  check('buttons step back while the pen is down', await a.page.getAttribute('#cap', 'data-quiet') !== null);
  await a.pen.up(rc.left + 150, rc.top + rc.height * 0.6);

  // The pen's side button rubs out: red while the pen is down, gone when it lifts.
  const strokes = () => a.page.evaluate(() => window.__hw.app.capture.recorder.strokes.length);
  const second = word(rc.left + 190, rc.top + rc.height * 0.6, 2);
  await a.pen.stroke(second);
  await settle(a.page);
  a.pen.button(true);
  await a.pen.down(second[6][0], second[6][1]);
  await a.pen.move(second[8][0], second[8][1]);
  check('pen button held on the writing: marked, nothing removed yet, the tools stay',
    await a.page.getAttribute('#cap', 'data-mode') === 'rub' && await strokes() === 2 && !(await a.page.isVisible('#erase-ok'))
    && JSON.stringify(await a.page.evaluate(() => window.__hw.app.capture.eraser.set)) === '[1]');
  await a.pen.up(second[8][0], second[8][1]);
  a.pen.button(false);
  check('lifting the pen removes it', await until(async () => await strokes() === 1) && await a.page.getAttribute('#cap', 'data-mode') === null);
  await settle(a.page);
  await a.page.click('#cap-undo');
  check('undo brings it back', await until(async () => await strokes() === 2));
  await settle(a.page);
  a.pen.button(true);
  await a.pen.stroke([second[6], second[7], second[6]]);
  a.pen.button(false);
  check('rubbed out again, one stroke is left', await until(async () => await strokes() === 1));
  await settle(a.page);
  await writeLine(a.page, a.pen, 3, { accept: false });
  await a.page.waitForTimeout(400);
  await shot(a.page, '03-writing');
  await settle(a.page);
  await a.page.click('#cap-done');
  await a.page.waitForSelector('#cap[data-state="confirm"]');
  await shot(a.page, '04-confirm');
  await settle(a.page);
  await a.page.click('#confirm-ok');
  await a.page.waitForSelector('#cap[data-state="write"]');
  check('line 1 is uploaded', await until(async () => (await queued(a.page)) === 0));
  await app.settle();
  let rows = await pgx.db.query('SELECT id, path, prompt_id, n_strokes, n_points, record, owner_synced_at FROM lines ORDER BY received_at');
  check('line 1 is in the database under the account', rows.length === 1 && rows[0].path.startsWith(`raw/v1/${mia.writer_id}/`) && rows[0].n_strokes === 4 && rows[0].n_points > 100, JSON.stringify(rows.map((r) => [r.path, r.n_strokes, r.n_points])));
  const rec = rows[0] && JSON.parse(rows[0].record);
  check('record names the writer the server knows', rec && rec.writer_id === mia.writer_id && rec.writer_name === 'Mia' && rec.app.name === 'handwriting-web');
  check('line 1 and the writer card are in the collection dataset', owner().has(rows[0].path) && owner().has(`writers/${mia.writer_id}.json`) && !!rows[0].owner_synced_at, [...owner().keys()].join(', '));

  check('line 2 written', await writeLine(a.page, a.pen, 2) === 'write');
  await until(async () => (await queued(a.page)) === 0);
  await app.settle();
  check('two files in the dataset', [...owner().keys()].filter((k) => k.startsWith('raw/')).length === 2);
  check('the next sentence is the third starter sentence', (await a.page.textContent('#cap-prompt')).trim() === starter.third);

  // My lines: preview, delete with two taps.
  await a.page.click('a[data-route="zeilen"]');
  await a.page.waitForSelector('#lines-list li');
  check('my lines: both are listed', await a.page.locator('#lines-list li').count() === 2);
  check('my lines: the preview is drawn', await until(async () => (await inked(a.page, '#lines-list li canvas')) > 30));
  await shot(a.page, '05-lines');
  const del = a.page.locator('#lines-list li').first().locator('button');
  await del.click();
  check('delete asks first', (await del.textContent()) === 'Wirklich löschen?');
  await del.click();
  check('delete removes the row', await until(async () => (await a.page.locator('#lines-list li').count()) === 1));
  await app.settle();
  rows = await pgx.db.query('SELECT path, deleted_at FROM lines ORDER BY received_at');
  const gone = rows.find((r) => r.deleted_at);
  check('deleted line leaves the dataset too', !!gone && await until(async () => { await app.settle(); return !owner().has(gone.path); }, 4000));

  // Account.
  await a.page.click('a[data-route="konto"]');
  await a.page.waitForSelector('#v-konto:not([hidden])');
  check('account: says who is signed in', (await a.page.textContent('#signin-how')).includes('Hugging Face als mia'));
  check('account: lines are safe', await until(async () => (await a.page.textContent('#safe-text')).includes('sicher gespeichert')));
  check('account: no admin part, no overview tab; the own dataset is named', !(await a.page.isVisible('#g-admin-box')) && !(await a.page.isVisible('#tab-admin')) && (await a.page.textContent('#own-dataset')).includes('mia/handschrift-proben'));
  await shot(a.page, '06-account');

  // Pen test.
  await a.page.click('#pen-test');
  await a.page.waitForSelector('#dlg-pen[open]');
  const pr = await rectOf(a.page, '#pen-canvas');
  for (let w = 0; w < 3; w++) await a.pen.stroke(word(pr.left + 40 + w * 110, pr.top + pr.height * 0.55));
  check('pen test: verdict and values', await until(async () => (await a.page.textContent('#pen-verdict')).trim().length > 10) && await a.page.locator('#pen-values dt').count() >= 5, await a.page.textContent('#pen-verdict'));
  check('pen test: ink is drawn', await inked(a.page, '#pen-canvas') > 50);
  await shot(a.page, '07-pen-test');
  await settle(a.page);
  await a.page.click('#pen-close');
  check('pen test: nothing was stored', (await pgx.db.query('SELECT count(*)::int AS n FROM lines'))[0].n === 2);

  // No connection: the line waits on the device and goes up later.
  await a.page.click('a[data-route="erfassen"]');
  await a.page.waitForSelector('#cap[data-state="write"]');
  await a.ctx.setOffline(true);
  await writeLine(a.page, a.pen, 2);
  check('offline: the line waits', await until(async () => (await a.page.textContent('#waiting-text')).includes('1 Zeile wartet')), await a.page.textContent('#waiting-text'));
  await shot(a.page, '08-offline');
  await a.ctx.setOffline(false);
  check('online again: the line goes up by itself', await until(async () => (await queued(a.page)) === 0, 12000));
  check('three lines stored', (await pgx.db.query('SELECT count(*)::int AS n FROM lines'))[0].n === 3);

  // Reload keeps the session; sign out and come back with the same account.
  await a.page.reload();
  await a.page.waitForSelector('#cap[data-state="write"]');
  check('reload: still signed in, progress kept', await a.page.evaluate(() => window.__hw.app.done.size) === 2);
  await a.page.click('a[data-route="konto"]');
  await a.page.click('#signout');
  await a.page.waitForSelector('#v-start:not([hidden])');
  check('signed out: the API refuses', (await a.page.evaluate(async () => (await fetch('/api/progress')).status)) === 401);
  await a.page.click('#start-hf');
  await a.page.waitForSelector('#cap[data-state="write"]');
  check('signing in again brings the account back', await a.page.evaluate(() => window.__hw.app.user.first_name === 'Mia' && window.__hw.app.done.size === 2));
  await a.ctx.close();

  // ===== Predicted points (iPad): shown ahead of the pen, never recorded =====
  const p = await open();
  await p.page.addInitScript(() => {
    PointerEvent.prototype.getPredictedEvents = function predicted() {
      return [{ clientX: this.clientX + 8, clientY: this.clientY + 1 }, { clientX: this.clientX + 16, clientY: this.clientY + 2 }];
    };
  });
  hub.state.login = 'jonas';
  await p.page.goto(`${app.url}/`);
  await p.page.click('#start-hf');
  await p.page.fill('#ob-name', 'Jonas Peter');
  await p.page.check('#ob-consent');
  await p.page.click('#onboard-form button[type="submit"]');
  await p.page.waitForSelector('#cap[data-state="write"]');
  await p.page.evaluate(async () => { window.__hw.app.settings.predict = 'on'; });
  const prc = await rectOf(p.page, '#cap-canvas');
  const pts = word(prc.left + 70, prc.top + prc.height * 0.6, 3);
  await p.pen.down(pts[0][0], pts[0][1]);
  for (const q of pts.slice(1, -1)) await p.pen.move(q[0], q[1]);
  const tails = await p.page.evaluate(() => window.__hw.feel.info().tails);
  await p.pen.up(pts[pts.length - 1][0], pts[pts.length - 1][1]);
  await p.page.waitForTimeout(120);
  check('prediction: a tail was drawn ahead of the pen', tails > 10, String(tails));
  check('prediction: nothing of it stays on the sheet', await inked(p.page, '.predict-layer') === 0);
  await settle(p.page);
  await p.page.click('#cap-done');
  await p.page.waitForSelector('#cap[data-state="confirm"]');
  await settle(p.page);
  await p.page.click('#confirm-ok');
  await p.page.waitForSelector('#cap[data-state="write"]');
  await until(async () => (await queued(p.page)) === 0);
  const [jr] = await pgx.db.query("SELECT l.record, u.writer_id FROM lines l JOIN users u ON u.id = l.user_id WHERE u.first_name = 'Jonas Peter'");
  const js = JSON.parse(jr.record).strokes[0];
  const maxReal = Math.max(...pts.map((q) => q[0])) - prc.left;
  check('prediction: only real points are recorded', js.x.length <= pts.length && Math.max(...js.x) <= maxReal + 0.5, `${js.x.length} points, max x ${Math.max(...js.x).toFixed(1)} vs ${maxReal.toFixed(1)}`);
  check('folder name from a two-part first name', /^jonas-peter-[a-z0-9]{10}$/.test(jr.writer_id), jr.writer_id);
  await p.ctx.close();

  // ===== Sign in with Hugging Face (the owner): own dataset, overview =====
  hub.state.login = 'finn';
  const f = await open();
  await f.page.waitForSelector('#v-start:not([hidden])');
  await f.page.click('#start-hf');
  await f.page.waitForSelector('#v-onboard:not([hidden])');
  await f.page.fill('#ob-name', 'Finn');
  await f.page.check('#ob-consent');
  await f.page.click('#onboard-form button[type="submit"]');
  await f.page.waitForSelector('#cap[data-state="write"]');
  await writeLine(f.page, f.pen, 3);
  await until(async () => (await queued(f.page)) === 0);
  await app.settle();
  const own = hub.state.repos.get('finn/handschrift-proben');
  check('Hugging Face: the own dataset is created and holds the line', !!own && [...own.keys()].some((k) => k.startsWith('raw/v1/')) && own.has('README.md'), own ? [...own.keys()].join(', ') : 'no repo');
  check('Hugging Face: the line is in the collection dataset as well', [...owner().keys()].some((k) => k.startsWith('raw/v1/finn-')));
  await f.page.click('a[data-route="konto"]');
  await f.page.waitForSelector('#v-konto:not([hidden])');
  check('account: own dataset is named', await until(async () => (await f.page.textContent('#own-dataset')).includes('finn/handschrift-proben')));
  check('account: the admin part points to the overview', await f.page.isVisible('#g-admin-box'));
  await f.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await shot(f.page, '09-account-owner');

  // ----- the overview: everyone, how far they are, their lines -----
  await f.page.click('#tab-admin');
  await f.page.waitForSelector('#v-uebersicht:not([hidden])');
  check('overview: lists the three writers', await until(async () => (await f.page.locator('#admin-table tr').count()) === 4), String(await f.page.locator('#admin-table tr').count()));
  const miaRow = f.page.locator('#admin-table tr.person', { hasText: 'Mia' });
  check('overview: starter sentences are counted per person', /[1-9]\d* von 50/.test(await miaRow.locator('.meter').textContent()), await miaRow.locator('.meter').textContent());
  check('overview: the totals are shown', /3\s*Personen dabei/.test(await f.page.textContent('#adm-stats')), await f.page.textContent('#adm-stats'));
  await shot(f.page, '09b-overview');
  await miaRow.locator('.who-btn').click();
  await f.page.waitForSelector('#adm-one:not([hidden])');
  check('overview: one person with their lines', await until(async () => (await f.page.textContent('#adm-name')) === 'Mia' && (await f.page.locator('#adm-lines li').count()) > 0),
    `${await f.page.textContent('#adm-name')} / ${await f.page.locator('#adm-lines li').count()}`);
  check('overview: the lines are drawn', await until(() => f.page.evaluate(() => {
    const c = document.querySelector('#adm-lines canvas');
    if (!c || !c.width) return false;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < d.length; i += 4) if (d[i]) return true;
    return false;
  })));
  check('overview: facts about the person', (await f.page.textContent('#adm-facts')).includes('Startsätze'));
  await shot(f.page, '09c-overview-person');
  await f.page.click('#adm-back');
  check('overview: back to everyone', await until(() => f.page.isVisible('#admin-table')));
  await f.ctx.close();

  // ===== A cancelled sign-in =====
  hub.state.login = null;
  const c = await open();
  await c.page.click('#start-hf');
  check('cancelled sign-in: back on the start screen with a message', await until(async () => (await c.page.isVisible('#v-start')) && (await c.page.textContent('#start-err')).includes('abgebrochen')));
  await c.ctx.close();

  // ===== Small screens and the dark scheme =====
  hub.state.login = 'tom';
  const ph = await open({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  await ph.page.waitForSelector('#v-start:not([hidden])');
  const wide = (pg) => pg.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  check('phone: start screen fits the width', !(await wide(ph.page)));
  await ph.page.waitForTimeout(3000);
  await shot(ph.page, '10-phone-start');
  await ph.page.click('#start-hf');
  await ph.page.waitForSelector('#v-onboard:not([hidden])');
  await ph.page.fill('#ob-name', 'Tom');
  await ph.page.check('#ob-consent');
  await shot(ph.page, '11-phone-onboard');
  await ph.page.click('#onboard-form button[type="submit"]');
  await ph.page.waitForSelector('#cap[data-state="write"]');
  check('phone: writing screen fits the width', !(await wide(ph.page)));
  await shot(ph.page, '12-phone-write');
  await ph.page.click('a[data-route="konto"]');
  await ph.page.waitForSelector('#v-konto:not([hidden])');
  check('phone: account fits the width', !(await wide(ph.page)));
  await ph.page.setViewportSize({ width: 360, height: 740 });
  check('small phone: tabs on one line, nothing wider than the screen', !(await wide(ph.page))
    && await ph.page.evaluate(() => [...document.querySelectorAll('.tabs a')].every((el) => el.getBoundingClientRect().height < 60)));
  await shot(ph.page, '13-phone-account');
  await ph.ctx.close();

  hub.state.login = 'nora';
  const d = await open({ colorScheme: 'dark' });
  await d.page.waitForSelector('#v-start:not([hidden])');
  await d.page.waitForTimeout(6500);
  await shot(d.page, '14-dark-start');
  await d.page.click('#start-hf');
  await d.page.waitForSelector('#v-onboard:not([hidden])');
  await d.page.fill('#ob-name', 'Nora');
  await d.page.check('#ob-consent');
  await d.page.click('#onboard-form button[type="submit"]');
  await d.page.waitForSelector('#cap[data-state="write"]');
  await writeLine(d.page, d.pen, 3, { accept: false });
  await d.page.waitForTimeout(400);
  await shot(d.page, '15-dark-write');
  await d.ctx.close();

  check('no script errors, nothing blocked by the content policy', errors.length === 0, errors.slice(0, 6).join(' | '));
} catch (e) {
  failed++;
  console.log(`FAIL the run stopped: ${e.stack || e.message}`);
  if (errors.length) console.log(errors.slice(0, 8).join('\n'));
} finally {
  await browser.close();
  await app.close();
  await hub.stop();
  await pgx.stop();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
