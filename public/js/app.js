// The shell around the capture view: sign-in, first name, lines, account.
// The writing itself is the capture module copied from handwriting-ml-fable (public/hw/).
import * as store from '../hw/js/store.js';
import { loadPrompts } from '../hw/js/prompts.js';
import { createCaptureView } from '../hw/js/capture/view.js';
import { normalize as normalizeDisplay } from '../hw/js/capture/ink.js';
import { api } from './api.js';
import { createOutbox } from './outbox.js';
import { installFeel } from './feel.js';
import { drawDoor } from './door.js';

export const VERSION = '0.1.0';
const CFG = Object.freeze({ appName: 'handwriting-web', version: VERSION, goalBlocks: 5 });
const PROMPTS_URL = 'hw/prompts/de-core.json';

const $ = (id) => document.getElementById(id);
const app = {
  user: null, config: null, route: 'boot', prompts: null, capture: null, uaData: null,
  done: new Set(), skipped: new Set(), serverLines: null,
  display: normalizeDisplay(null), settings: { allowFinger: false, penButtonErase: true },
};
const wid = () => (app.user && app.user.writer_id) || null;
const outbox = createOutbox({ store, api, writerId: wid });

let toastTimer = null;
function toast(text, ms = 3200) {
  const t = $('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
const zeilen = (n) => `${n} ${n === 1 ? 'Zeile' : 'Zeilen'}`;
const showErr = (el, text) => { el.textContent = text || ''; el.hidden = !text; };
const busy = (btn, fn) => async (ev) => {
  if (ev) ev.preventDefault();
  if (btn.disabled) return;
  btn.disabled = true;
  try { await fn(ev); } finally { btn.disabled = false; }
};

// ---------- routing ----------

const ROUTES = ['erfassen', 'zeilen', 'konto', 'uebersicht'];
const VIEWS = { boot: 'v-boot', start: 'v-start', onboard: 'v-onboard', erfassen: 'v-erfassen', zeilen: 'v-zeilen', konto: 'v-konto', uebersicht: 'v-uebersicht' };

function show(route, arg) {
  if (app.route === 'erfassen' && route !== 'erfassen' && app.capture) app.capture.hide();
  app.route = route;
  // The start screens share the look of "start" (no top bar).
  document.body.dataset.route = route === 'onboard' || route === 'boot' ? 'start' : route;
  for (const [r, id] of Object.entries(VIEWS)) { const el = $(id); if (el) el.hidden = r !== route; }
  for (const a of document.querySelectorAll('[data-route]')) {
    if (a.tagName === 'A') { if (a.dataset.route === route) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  }
  if (route === 'erfassen') { app.capture.show(); fixNoCaps(); }
  if (route === 'zeilen') renderLines(true);
  if (route === 'konto') renderAccount();
  if (route === 'uebersicht') renderAdmin(arg);
  $('tab-admin').hidden = !(app.user && app.user.is_admin);
  $('tab-write').hidden = !(app.user && app.user.write);
  if (route !== 'erfassen') window.scrollTo(0, 0);
}

function route() {
  if (!app.user) return show('start');
  if (!app.user.onboarded) return show('onboard');
  if (!app.capture) return show('boot');
  const [r, arg] = location.hash.replace(/^#\//, '').split('/');
  if (r === 'uebersicht' && !app.user.is_admin) return show('erfassen');
  return show(ROUTES.includes(r) ? r : 'erfassen', arg);
}

/** The copied capture view names Chrome when a browser is too old; on an iPad that is the wrong advice. */
function fixNoCaps() {
  if ($('cap').dataset.state !== 'nocaps' || !window.isSecureContext) return;
  $('nocaps-text').textContent = 'Dieser Browser liefert die Stiftpunkte nicht genau genug. Bitte aktualisiere dein Gerät '
    + '(iPad: Einstellungen, Allgemein, Softwareupdate) oder nimm einen aktuellen Browser.';
}

// ---------- start: sign in ----------

function renderStart(message) {
  const c = app.config || {};
  $('start-hf').hidden = !c.hf;
  $('start-note').hidden = !c.hf;
  showErr($('start-err'), message || (!c.hf ? 'Die Anmeldung ist noch nicht eingerichtet.' : ''));
}

async function loadMe() {
  const r = await api('GET', '/api/me');
  if (!r.ok) return null;
  app.config = r.data.config;
  app.user = r.data.user;
  await store.kvSet('me', app.user).catch(() => {});
  return app.user;
}

async function afterSignIn() {
  if (app.user && app.user.onboarded) await enter();
  route();
  if (app.route === 'onboard') $('ob-name').focus();
}

// ---------- first name and the one tick ----------

async function submitOnboard() {
  const name = $('ob-name').value.trim();
  if (!name) { showErr($('ob-err'), 'Bitte gib deinen Vornamen ein.'); $('ob-name').focus(); return; }
  if (!$('ob-consent').checked) { showErr($('ob-err'), 'Bitte setz das Häkchen, sonst darf nichts gespeichert werden.'); return; }
  const r = await api('POST', '/api/onboard', { first_name: name, consent: true });
  if (!r.ok) {
    showErr($('ob-err'), r.error === 'network' ? 'Keine Verbindung. Bitte versuch es gleich noch einmal.' : 'Das hat nicht geklappt. Bitte versuch es noch einmal.');
    return;
  }
  app.user = r.data.user;
  await store.kvSet('me', app.user).catch(() => {});
  await enter();
  location.hash = '#/erfassen';
  route();
}

// ---------- signed in: prompts, progress, capture ----------

const kv = (name) => `${name}:${wid()}`;

/** Prompts that count as written: what the server has, plus what still waits on this device. */
async function loadDone() {
  const id = wid();
  const local = (await store.allLines()).filter((e) => e.writer_id === id && store.isLive(e) && e.state !== 'rejected');
  const cached = await store.kvGet(kv('done'), null);
  // Until the server has answered, everything this device knows counts.
  app.done = new Set([...(cached || []), ...local.map((e) => e.prompt_id)]);
  const r = await api('GET', '/api/progress');
  if (!r.ok) return;
  const waiting = (await store.queuedLines()).filter((e) => e.writer_id === id).map((e) => e.prompt_id);
  app.done = new Set([...r.data.done, ...waiting]);
  app.serverLines = r.data.lines;
  await store.kvSet(kv('done'), r.data.done).catch(() => {});
}

async function enter() {
  if (!app.prompts) app.prompts = await loadPrompts(PROMPTS_URL);
  app.display = normalizeDisplay(await store.kvGet(kv('display'), null));
  app.settings = Object.assign({ allowFinger: false, penButtonErase: true }, await store.kvGet('settings', {}));
  app.skipped = new Set(await store.kvGet(kv('skipped'), []));
  await loadDone();
  if (!app.capture) await mountCapture();
  else { app.capture.setDisplay(app.display); app.capture.setPenOnly(!app.settings.allowFinger); app.capture.newSession(); }
  outbox.flush();
  store.requestPersist().catch(() => {});
}

async function mountCapture() {
  const html = await (await fetch('hw/capture.html', { cache: 'no-cache' })).text();
  const t = document.createElement('template');
  t.innerHTML = html;
  const sprite = t.content.querySelector('svg');
  const section = t.content.querySelector('#v-erfassen');
  document.body.prepend(sprite);
  $('v-zeilen').before(section);
  if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['model', 'platform', 'platformVersion', 'fullVersionList'])
      .then((v) => { app.uaData = v; }).catch(() => {});
  }
  app.capture = createCaptureView({
    cfg: CFG, store, outbox, toast,
    prompts: () => app.prompts,
    doneIds: () => app.done,
    skippedIds: () => app.skipped,
    writer: () => (app.user ? { id: app.user.writer_id, name: app.user.first_name } : null),
    display: () => app.display,
    saveDisplay: async (d) => { app.display = normalizeDisplay(d); await store.kvSet(kv('display'), app.display); },
    settings: () => app.settings,
    uaData: () => app.uaData,
    skip: async (id) => { app.skipped.add(id); await store.kvSet(kv('skipped'), [...app.skipped]); },
    lineSaved: async (record) => {
      app.done.add(record.prompt.id);
      if (app.serverLines !== null) app.serverLines++;
      if (app.skipped.delete(record.prompt.id)) await store.kvSet(kv('skipped'), [...app.skipped]);
      outbox.refresh();
    },
  });
  app.feel = installFeel({
    sheet: $('cap-sheet'), canvas: $('cap-canvas'), root: $('cap'),
    display: () => app.display, settings: () => app.settings,
  });
  window.__hw.feel = app.feel;
}

// ---------- the small cloud in the top bar ----------

function renderWaiting() {
  const st = outbox.status();
  const w = $('waiting');
  const problem = st.queued > 0 && st.lastError && st.lastError !== 'network';
  w.classList.toggle('empty', st.queued === 0);
  w.classList.toggle('problem', !!problem);
  $('waiting-icon').setAttribute('href', problem ? '#i-cloud-alert' : '#i-cloud');
  // Wide screens say it in words, narrow ones show the number next to the cloud.
  const long = document.createElement('span'); long.className = 'w-long';
  long.textContent = st.queued ? `${zeilen(st.queued)} ${st.queued === 1 ? 'wartet' : 'warten'}` : '';
  const short = document.createElement('span'); short.className = 'w-short';
  short.textContent = st.queued ? String(st.queued) : '';
  $('waiting-text').replaceChildren(long, short);
  $('waiting').title = long.textContent;
  if (app.route === 'konto') renderSafe();
}

// ---------- my lines ----------

const lines = { items: [], more: false, loading: false, cache: new Map() };
const when = (iso) => new Date(iso).toLocaleString('de-DE', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

function drawPreview(canvas, record) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.clientWidth; const H = canvas.clientHeight;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
  for (const s of record.strokes) for (let i = 0; i < s.x.length; i++) {
    x0 = Math.min(x0, s.x[i]); x1 = Math.max(x1, s.x[i]); y0 = Math.min(y0, s.y[i]); y1 = Math.max(y1, s.y[i]);
  }
  const pad = 6;
  const k = Math.min((W - 2 * pad) / Math.max(x1 - x0, 1), (H - 2 * pad) / Math.max(y1 - y0, 1), 1);
  const ox = pad - x0 * k; const oy = (H - (y1 - y0) * k) / 2 - y0 * k;
  g.strokeStyle = g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#2847C4';
  g.lineWidth = 1.3; g.lineCap = 'round'; g.lineJoin = 'round';
  for (const s of record.strokes) {
    if (s.x.length === 1) { g.beginPath(); g.arc(s.x[0] * k + ox, s.y[0] * k + oy, 0.9, 0, 7); g.fill(); continue; }
    g.beginPath();
    g.moveTo(s.x[0] * k + ox, s.y[0] * k + oy);
    for (let i = 1; i < s.x.length; i++) g.lineTo(s.x[i] * k + ox, s.y[i] * k + oy);
    g.stroke();
  }
}

/** Row element -> how to get its recording. Previews load when a row comes near the screen. */
const previews = new WeakMap();
const seen = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    seen.unobserve(en.target);
    const load = previews.get(en.target);
    if (load) load().then((record) => { if (record && en.target.isConnected) drawPreview(en.target.querySelector('canvas'), record); });
  }
}, { rootMargin: '200px' });

function lineItem(item) {
  const li = document.createElement('li');
  li.className = 'line'; li.dataset.id = item.id;
  const ink = document.createElement('div'); ink.className = 'line-ink'; ink.append(document.createElement('canvas'));
  const text = document.createElement('p'); text.className = 'line-text'; text.textContent = item.text;
  const meta = document.createElement('p'); meta.className = 'line-meta';
  meta.textContent = item.waiting ? 'wartet auf den Upload' : when(item.at);
  const del = document.createElement('button');
  del.type = 'button'; del.className = 'btn tool'; del.textContent = 'Löschen';
  let armed = null;
  del.addEventListener('click', async () => {
    if (!armed) {                                    // first tap asks, the second one deletes
      del.textContent = 'Wirklich löschen?'; del.classList.add('armed');
      armed = setTimeout(() => { armed = null; del.textContent = 'Löschen'; del.classList.remove('armed'); }, 4000);
      return;
    }
    clearTimeout(armed); del.disabled = true;
    if (await removeLine(item)) li.remove(); else { del.disabled = false; armed = null; del.textContent = 'Löschen'; del.classList.remove('armed'); }
  });
  const body = document.createElement('div'); body.className = 'line-body'; body.append(text, meta);
  li.append(ink, body, del);
  previews.set(li, () => (item.record ? Promise.resolve(item.record) : api('GET', `/api/lines/${item.id}`).then((r) => (r.ok ? r.data : null))));
  seen.observe(li);
  return li;
}

async function removeLine(item) {
  if (!item.waiting) {
    const r = await api('DELETE', `/api/lines/${item.id}`);
    if (!r.ok && r.status !== 404) { toast(r.error === 'network' ? 'Keine Verbindung. Die Zeile ist noch da.' : 'Löschen hat nicht geklappt.'); return false; }
    if (r.ok && !r.data.still_written) app.done.delete(r.data.prompt_id);
    if (app.serverLines) app.serverLines--;
  } else {
    const twin = lines.items.some((x) => x !== item && x.promptId === item.promptId);
    if (!twin) app.done.delete(item.promptId);
  }
  await store.markDeleted(item.id, {}).catch(() => {});
  lines.items = lines.items.filter((x) => x !== item);
  await store.kvSet(kv('done'), [...app.done]).catch(() => {});
  outbox.refresh();
  if (app.capture) app.capture.refresh();
  sumLines();
  return true;
}

function sumLines() {
  const n = lines.items.length;
  $('lines-sum').textContent = n === 0 ? 'Noch keine Zeilen. Schreib die erste unter „Schreiben“.'
    : `${zeilen(app.serverLines !== null ? app.serverLines + lines.items.filter((x) => x.waiting).length : n)} geschrieben. Eine Zeile, die dir nicht gefällt, kannst du löschen.`;
}

async function renderLines(reset) {
  if (lines.loading) return;
  lines.loading = true;
  try {
    const list = $('lines-list');
    if (reset) {
      list.textContent = ''; lines.items = [];
      const waiting = (await store.queuedLines()).filter((e) => e.writer_id === wid()).reverse();
      for (const e of waiting) lines.items.push({ id: e.id, promptId: e.prompt_id, text: e.record.text, at: e.created_at, waiting: true, record: e.record });
    }
    const last = lines.items.filter((x) => !x.waiting).pop();
    const r = await api('GET', `/api/lines?limit=30${!reset && last ? `&before=${encodeURIComponent(last.cursor)}` : ''}`);
    const fresh = reset ? lines.items.slice() : [];
    if (r.ok) {
      for (const l of r.data.lines) {
        const item = { id: l.id, promptId: l.prompt_id, text: l.text, at: l.written_at, cursor: l.received_at, waiting: false };
        lines.items.push(item); fresh.push(item);
      }
      lines.more = r.data.more;
    } else if (reset) toast('Die Zeilen auf dem Server konnten gerade nicht geladen werden.');
    for (const item of fresh) list.append(lineItem(item));
    $('lines-more').hidden = !lines.more;
    sumLines();
  } finally { lines.loading = false; }
}

// ---------- account ----------

function renderSafe() {
  const st = outbox.status();
  const total = app.serverLines;
  let text;
  if (st.queued === 0) text = total === null ? 'Alles ist hochgeladen.' : total === 0 ? 'Noch keine Zeilen.' : `${total === 1 ? 'Deine Zeile ist' : `Alle ${total} Zeilen sind`} sicher gespeichert.`;
  else if (st.lastError === 'network') text = `${zeilen(st.queued)} ${st.queued === 1 ? 'wartet' : 'warten'} auf diesem Gerät. Sobald du wieder online bist, ${st.queued === 1 ? 'wird sie' : 'werden sie'} hochgeladen.`;
  else if (st.lastError === 'signed_out') text = `${zeilen(st.queued)} ${st.queued === 1 ? 'wartet' : 'warten'} auf diesem Gerät. Bitte melde dich neu an.`;
  else text = `${zeilen(st.queued)} ${st.queued === 1 ? 'wartet' : 'warten'} noch auf den Upload. Lass die App so lange offen.`;
  $('safe-text').textContent = text;
  $('safe-retry').hidden = st.queued === 0;
}

function renderAccount() {
  const u = app.user;
  $('name-input').value = u.first_name || '';
  $('signin-how').textContent = u.username ? `Angemeldet mit Hugging Face als ${u.username}.` : '';
  renderSafe();
  api('GET', '/api/progress').then((r) => { if (r.ok) { app.serverLines = r.data.lines; if (app.route === 'konto') renderSafe(); } });

  const own = $('own-dataset');
  own.hidden = !u.own_dataset;
  if (u.own_dataset) {
    own.textContent = '';
    if (u.own_dataset.connected) {
      own.append('Eine Kopie deiner Zeilen liegt in deinem privaten Datensatz ');
      const a = document.createElement('a');
      a.href = `https://huggingface.co/datasets/${u.own_dataset.repo}`; a.target = '_blank'; a.rel = 'noopener'; a.textContent = u.own_dataset.repo;
      own.append(a, u.own_dataset.exists ? '.' : ' (wird mit der ersten Zeile angelegt).');
    } else {
      own.append('Für die Kopie in deinem eigenen Datensatz bitte einmal ');
      const a = document.createElement('a'); a.href = '/api/auth/hf/start'; a.textContent = 'neu anmelden';
      own.append(a, '.');
    }
  }

  $('set-finger').checked = !!app.settings.allowFinger;
  // The prediction switch shows what is in effect: the automatic choice until someone decides.
  const feel = app.feel ? app.feel.info() : { canPredict: false, mode: 'off', lowLatency: false };
  $('predict-row').hidden = !feel.canPredict;
  $('set-predict').checked = app.settings.predict === 'on' || (app.settings.predict !== 'off' && feel.mode === 'on');
  $('predict-note').textContent = feel.lowLatency
    ? 'Dieses Gerät zeichnet schon ohne Umweg. Die Vorhersage ist deshalb aus; du kannst sie zum Vergleich einschalten.'
    : 'Lässt die Tinte dichter an der Stiftspitze erscheinen. Aufgezeichnet wird immer nur, was du wirklich schreibst.';
  $('version').textContent = `Version ${VERSION}`;
  $('delete-box').hidden = true;
  $('g-admin-box').hidden = !u.is_admin;
}

// ---------- overview: everyone who takes part (only for the person who collects) ----------

const adm = { data: null, key: null, lines: [], loading: false };
const day = (iso) => new Date(iso).toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' });
function ago(iso) {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 2) return 'gerade eben';
  if (min < 60) return `vor ${min} Minuten`;
  if (min < 36 * 60) return `vor ${Math.round(min / 60)} Std.`;
  const d = Math.round(min / 1440);
  return d < 14 ? `vor ${d} Tagen` : day(iso);
}
const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const nameOf = (w) => w.first_name || '(noch ohne Namen)';
const signInOf = (w) => (w.username ? `Hugging Face: ${w.username}` : 'ohne Hugging Face');

/** The starter sentences are the first block of the prompt set; the server counts them per person. */
function starterIds() {
  const all = app.prompts ? app.prompts.prompts : [];
  return all.length ? all.filter((p) => p.block === all[0].block).map((p) => p.id) : [];
}

async function loadOverview() {
  const r = await api('GET', `/api/admin/overview?starter=${starterIds().join(',')}`);
  if (r.ok) adm.data = r.data;
  return r.ok;
}

function meter(done, total) {
  const m = node('div', `meter${total && done >= total ? ' full' : ''}`);
  const bar = node('i'); const fill = node('b');
  fill.style.width = `${total ? Math.min(100, Math.round(100 * done / total)) : 0}%`;
  bar.append(fill);
  m.append(bar, node('span', '', total ? `${done} von ${total}` : String(done)));
  return m;
}

async function renderAdmin(key) {
  adm.key = key || null;
  $('adm-all').hidden = !!key; $('adm-one').hidden = !key;
  if (key) return renderPerson(key, false);
  if (!(await loadOverview())) { $('admin-sum').textContent = 'Die Übersicht konnte nicht geladen werden.'; return; }
  if (app.route !== 'uebersicht' || adm.key) return;
  const d = adm.data;
  const total = d.writers.reduce((n, w) => n + w.lines, 0);
  const stats = $('adm-stats');
  stats.textContent = '';
  for (const [n, label] of [
    [d.writers.length, d.writers.length === 1 ? 'Person dabei' : 'Personen dabei'],
    [total, total === 1 ? 'Zeile insgesamt' : 'Zeilen insgesamt'],
    [d.writers.reduce((s, w) => s + w.today, 0), 'in den letzten 24 Stunden'],
    [d.writers.filter((w) => d.starter_total && w.starter >= d.starter_total).length, `mit allen ${d.starter_total} Startsätzen`],
  ]) { const box = node('div'); box.append(node('strong', '', String(n)), node('span', '', label)); stats.append(box); }

  $('admin-sum').textContent = !d.dataset_connected ? 'Der Datensatz ist noch nicht verbunden. Die Zeilen liegen sicher in der Datenbank.'
    : d.pending ? `${zeilen(d.pending)} ${d.pending === 1 ? 'wartet' : 'warten'} auf den Abgleich mit ${d.dataset}.` : `Alle Zeilen liegen in ${d.dataset}.`;
  $('admin-sync').hidden = !(d.dataset_connected && d.pending);
  $('adm-empty').hidden = total > 0;

  const table = $('admin-table');
  table.textContent = '';
  const head = node('tr');
  for (const [text, cls] of [['Person', ''], ['Startsätze', ''], ['Zeilen', 'num'], ['Letzte 24 Std.', 'num'], ['Im Datensatz', 'num'], ['Dabei seit', ''], ['Zuletzt geschrieben', '']]) head.append(node('th', cls, text));
  table.append(head);
  for (const w of d.writers) {
    const tr = node('tr', 'person');
    const who = node('td', 'who-cell');
    const btn = node('button', 'who-btn'); btn.type = 'button';
    btn.append(node('strong', '', nameOf(w)), node('span', '', signInOf(w) + (w.is_admin ? ', Admin' : '') + (w.consent_at ? '' : ', noch nicht gestartet')));
    who.append(btn);
    const prog = node('td'); prog.append(meter(w.starter, d.starter_total));
    const inSet = node('td', `num${w.sync_error ? ' warn' : ''}`, String(w.in_dataset));
    if (w.sync_error) inSet.title = `Abgleich: ${w.sync_error}`;
    tr.append(who, prog, node('td', 'num', String(w.lines)), node('td', 'num', String(w.today)), inSet,
      node('td', '', day(w.created_at)), node('td', '', w.last_line ? ago(w.last_line) : 'noch nichts'));
    tr.addEventListener('click', () => { location.hash = `#/uebersicht/${w.key}`; });
    table.append(tr);
  }
}

/** One person: the facts from the overview and their lines, newest first. */
async function renderPerson(key, more) {
  if (adm.loading) return;
  adm.loading = true;
  try {
    const list = $('adm-lines');
    if (!more) {
      list.textContent = ''; adm.lines = [];
      $('adm-name').textContent = '\u00a0'; $('adm-sub').textContent = '\u00a0'; $('adm-facts').textContent = ''; $('adm-more').hidden = true;
      if (!adm.data) await loadOverview();
    }
    const last = adm.lines[adm.lines.length - 1];
    const r = await api('GET', `/api/admin/writers/${encodeURIComponent(key)}/lines?limit=40${more && last ? `&before=${encodeURIComponent(last.received_at)}` : ''}`);
    if (adm.key !== key) return;
    if (!r.ok) { $('adm-sub').textContent = r.status === 404 ? 'Diese Person gibt es nicht (mehr).' : 'Die Zeilen konnten nicht geladen werden.'; return; }
    const w = r.data.writer;
    if (!more) renderWriteBox(key, w);
    const o = (adm.data && adm.data.writers.find((x) => x.key === key)) || null;
    $('adm-name').textContent = nameOf(w);
    $('adm-sub').textContent = `${w.username ? `Angemeldet mit Hugging Face als ${w.username}, dabei` : 'Dabei'} seit ${day(w.created_at)}.`;
    if (!more && o) {
      const facts = $('adm-facts');
      for (const [k, v] of [
        ['Startsätze', adm.data.starter_total ? `${o.starter} von ${adm.data.starter_total}` : String(o.starter)],
        ['Zeilen', `${o.lines} (${o.prompts} verschiedene Vorlagen)`],
        ['In den letzten 24 Stunden', String(o.today)],
        ['Im Datensatz', o.sync_error ? `${o.in_dataset} (Abgleich: ${o.sync_error})` : String(o.in_dataset)],
        ['Ordner im Datensatz', w.writer_id || 'noch keiner'],
        ['Erste Zeile', o.first_line ? when(o.first_line) : 'noch keine'],
        ['Letzte Zeile', o.last_line ? when(o.last_line) : 'noch keine'],
      ]) facts.append(node('dt', '', k), node('dd', '', v));
    }
    for (const l of r.data.lines) {
      adm.lines.push(l);
      const li = node('li', 'line');
      const ink = node('div', 'line-ink'); ink.append(document.createElement('canvas'));
      const body = node('div', 'line-body');
      body.append(node('p', 'line-text', l.text),
        node('p', 'line-meta', `${when(l.written_at || l.received_at)}, ${l.n_strokes} Striche, ${l.n_points} Punkte${l.in_dataset ? '' : ', noch nicht im Datensatz'}`));
      li.append(ink, body);
      previews.set(li, () => api('GET', `/api/admin/lines/${l.id}`).then((x) => (x.ok ? x.data : null)));
      seen.observe(li);
      list.append(li);
    }
    if (!adm.lines.length) $('adm-sub').textContent += ' Noch keine Zeilen.';
    $('adm-more').hidden = !r.data.more;
  } finally { adm.loading = false; }
}

// ---------- one person: the page "Meine Schrift", their models, what they had written ----------

const KIND = { lora: 'Adapter', full: 'ganzes Modell' };
const WRITE_ERRORS = {
  handle: 'Der Nutzername braucht 2 bis 24 Zeichen: Kleinbuchstaben, Ziffern, - oder _.',
  handle_taken: 'Diesen Nutzernamen hat schon jemand.',
  first_name: 'Der Vorname passt so nicht.',
  models: 'Eines der Modelle gibt es nicht mehr. Bitte die Seite neu laden.',
};

async function renderWriteBox(key, w, keepTrain = false) {
  const box = $('adm-write');
  if (!keepTrain) box.hidden = true;
  $('aw-state').textContent = '';
  const [r, log] = await Promise.all([api('GET', '/api/admin/write'), api('GET', `/api/admin/writers/${encodeURIComponent(key)}/log?limit=40`)]);
  if (adm.key !== key || !r.ok) return;
  const st = r.data.writers.find((x) => x.key === key) || { models: [], write_enabled: false, handle: null, default_model: null };
  adm.first = w.first_name || '';
  $('aw-on').checked = !!st.write_enabled;
  $('aw-first').value = adm.first;
  $('aw-handle').value = st.handle || '';
  const list = $('aw-models');
  list.textContent = '';
  for (const m of r.data.models) {
    const row = node('div', 'aw-model');
    const use = node('label', 'aw-use');
    const cb = Object.assign(document.createElement('input'), { type: 'checkbox', value: m.id, checked: st.models.includes(m.id) });
    const text = node('span', 'aw-text');
    text.append(node('strong', '', m.name), node('span', '', [KIND[m.kind] || m.kind, m.stage === 'trial' ? `Probe${m.tag ? ` ${m.tag}` : ''}` : 'freigegeben', m.lines ? `${m.lines} Zeilen` : ''].filter(Boolean).join(', ')));
    use.append(cb, text);
    const def = node('label', 'aw-default');
    const rd = Object.assign(document.createElement('input'), { type: 'radio', name: 'aw-default', value: m.id, checked: st.default_model === m.id });
    def.append(rd, node('span', '', 'Standard'));
    rd.addEventListener('change', () => { cb.checked = true; });
    cb.addEventListener('change', () => { if (!cb.checked) rd.checked = false; });
    row.append(use, def);
    list.append(row);
  }
  if (!r.data.models.length) list.append(node('p', 'fine', 'Noch gibt es kein trainiertes Modell.'));
  const entries = $('aw-log');
  entries.textContent = '';
  for (const e of (log.ok ? log.data.entries : [])) {
    const li = node('li', '');
    li.append(node('span', 'fine', `${day(e.created_at)}, ${e.mode === 'seite' ? 'Seite' : 'Zettel'}`), node('p', '', e.text.length > 600 ? `${e.text.slice(0, 600)} …` : e.text));
    entries.append(li);
  }
  if (!entries.children.length) entries.append(node('li', 'fine', 'Noch nichts.'));
  box.hidden = false;
  if (!keepTrain) renderTrainBox(key);
}

// ---------- one person: a new model (the training runs on GitHub, the model then joins the list above) ----------

const RUN_STATE = { waiting: 'wartet auf einen Rechner', running: 'läuft', done: 'fertig', failed: 'fehlgeschlagen', cancelled: 'abgebrochen' };
const TRAIN_ERRORS = {
  train_lines: 'Dafür sind noch zu wenige Zeilen im Datensatz.',
  train_token: 'Der Schlüssel für GitHub fehlt noch.',
  train_token_rejected: 'GitHub nimmt den hinterlegten Schlüssel nicht an. Er ist abgelaufen oder darf keine Workflows starten.',
  train_workflow: 'GitHub findet den Trainings-Workflow nicht.',
  train_running: 'Für diese Person läuft schon ein Training.',
  train_unreachable: 'GitHub antwortet gerade nicht. Bitte gleich noch einmal versuchen.',
};
const train = { timer: 0, key: null, wasRunning: false, startedAt: 0 };
const RUN_APPEARS_MS = 150000;          // GitHub lists a run some seconds after it was started
const minutesSince = (iso) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));

function showRuns(runs) {
  const list = $('aw-runs');
  list.textContent = '';
  for (const r of runs || []) {
    const li = node('li', '');
    li.dataset.state = r.state;
    const what = `${KIND[r.kind] || r.kind}, ${r.stage === 'release' ? 'fertiges Modell' : 'Probe'}`;
    const how = r.state === 'running' ? `läuft seit ${minutesSince(r.started)} Min.`
      : r.state === 'done' ? `fertig, ${when(r.updated)}` : r.state === 'waiting' ? RUN_STATE.waiting : `${RUN_STATE[r.state] || r.state}, ${when(r.updated)}`;
    const left = node('span', '');
    left.append(node('strong', '', how), document.createTextNode(` (${what})`));
    li.append(left);
    if (/^https:\/\/github\.com\//.test(r.url)) li.append(Object.assign(node('a', '', 'Auf GitHub ansehen'), { href: r.url, target: '_blank', rel: 'noopener noreferrer' }));
    list.append(li);
  }
}

/** The box "Neues Modell trainieren" of the person shown; keeps looking while a run is under way. */
async function renderTrainBox(key, quiet = false) {
  clearTimeout(train.timer);
  const box = $('aw-train');
  if (!quiet) { box.hidden = true; $('aw-train-state').textContent = ''; train.wasRunning = false; train.startedAt = 0; }
  train.key = key;
  const r = await api('GET', `/api/admin/writers/${encodeURIComponent(key)}/train`);
  if (adm.key !== key || train.key !== key) return;
  if (!r.ok) { if (quiet) train.timer = setTimeout(() => renderTrainBox(key, true), 30000); return; }
  const d = r.data;
  const enough = d.in_dataset >= d.min_lines;
  $('aw-train-sub').textContent = enough
    ? `Aus ${zeilen(d.in_dataset)} im Datensatz. Das Training läuft kostenlos auf GitHub und dauert etwa eine Viertelstunde; das neue Modell steht danach oben in der Liste.`
    : `Ein Modell braucht mindestens ${d.min_lines} Zeilen im Datensatz. Bisher sind es ${d.in_dataset}${d.lines > d.in_dataset ? ` (${d.lines - d.in_dataset} warten noch auf den Abgleich)` : ''}.`;
  $('aw-train-choices').hidden = !enough;
  $('aw-train-go').hidden = !enough || !d.ready;
  $('aw-manual').hidden = !enough || d.ready;
  $('aw-key').textContent = key;
  if (/^https:\/\/github\.com\//.test(d.page)) $('aw-train-page').href = d.page;
  showRuns(d.runs);
  const last = (d.runs || [])[0];
  // Just started from here: until GitHub lists that run, the old list says nothing about it.
  let appearing = false;
  if (train.startedAt) {
    const listed = last && new Date(last.started).getTime() > train.startedAt - 120000;
    if (listed || Date.now() - train.startedAt > RUN_APPEARS_MS) train.startedAt = 0;
    else appearing = true;
  }
  const under = !!d.running || appearing;
  $('aw-train-go').disabled = under;
  if (appearing) $('aw-train-state').textContent = 'Gestartet. GitHub braucht einen Moment, bis das Training erscheint.';
  else if (d.running) $('aw-train-state').textContent = 'Ein Training läuft.';
  else if (train.wasRunning) {
    const done = last && last.state === 'done';
    $('aw-train-state').textContent = done ? 'Das Training ist fertig. Das neue Modell steht oben in der Liste.'
      : last && last.state === 'failed' ? 'Das Training ist fehlgeschlagen.' : 'Das Training ist zu Ende.';
    train.wasRunning = false;
    box.hidden = false;
    if (done) await renderWriteBox(key, { first_name: adm.first }, true);
    return;
  }
  train.wasRunning = under;
  box.hidden = false;
  if (under) train.timer = setTimeout(() => renderTrainBox(key, true), appearing ? 8000 : 20000);
}

async function startTraining() {
  const key = adm.key;
  if (!key) return;
  const pick = (name) => (document.querySelector(`input[name="${name}"]:checked`) || {}).value;
  const go = $('aw-train-go');
  if (go.disabled) return;
  go.disabled = true;
  $('aw-train-state').textContent = 'Wird gestartet …';
  const r = await api('POST', `/api/admin/writers/${encodeURIComponent(key)}/train`, { kind: pick('aw-kind'), stage: pick('aw-stage') });
  if (adm.key !== key) return;
  if (!r.ok) {
    $('aw-train-state').textContent = TRAIN_ERRORS[r.data && r.data.error] || 'Das Training konnte nicht gestartet werden.';
    go.disabled = false;
    return;
  }
  $('aw-train-state').textContent = 'Gestartet. GitHub braucht einen Moment, bis das Training erscheint.';
  train.wasRunning = true;
  train.startedAt = Date.now();
  clearTimeout(train.timer);
  train.timer = setTimeout(() => renderTrainBox(key, true), 6000);
}

async function copyKey() {
  const key = $('aw-key').textContent;
  try { await navigator.clipboard.writeText(key); toast('Schlüssel kopiert.'); }
  catch (_) { const sel = getSelection(); sel.selectAllChildren($('aw-key')); toast('Der Schlüssel ist markiert, bitte von Hand kopieren.'); }
}

async function saveWriteBox() {
  const key = adm.key;
  if (!key) return;
  const models = [...$('aw-models').querySelectorAll('input[type=checkbox]:checked')].map((i) => i.value);
  const def = $('aw-models').querySelector('input[type=radio]:checked');
  const body = { write_enabled: $('aw-on').checked, handle: $('aw-handle').value.trim().toLowerCase() || null, models };
  if (def && models.includes(def.value)) body.default_model = def.value;
  const first = $('aw-first').value.trim();
  if (first && first !== adm.first) body.first_name = first;
  const r = await api('PATCH', `/api/admin/writers/${encodeURIComponent(key)}`, body);
  if (adm.key !== key) return;
  if (!r.ok) { $('aw-state').textContent = WRITE_ERRORS[r.data && r.data.error] || 'Speichern hat nicht geklappt.'; return; }
  const w = r.data.writer;
  if (body.first_name) { $('adm-name').textContent = w.first_name; adm.data = null; }
  await renderWriteBox(key, { first_name: w.first_name });
  $('aw-state').textContent = w.write_enabled
    ? (w.models.length ? 'Gespeichert. Die Seite ist für diese Person freigegeben.' : 'Gespeichert. Freigegeben, aber noch ohne Modell.')
    : 'Gespeichert. Die Seite ist für diese Person aus.';
}

async function adminSync() {
  let before = Infinity;
  for (let i = 0; i < 200; i++) {
    const r = await api('POST', '/api/admin/sync');
    if (!r.ok) { toast('Der Abgleich hat nicht geklappt.'); break; }
    $('admin-sum').textContent = r.data.pending ? `Abgleich läuft, noch ${r.data.pending} …` : 'Abgleich fertig.';
    if (!r.data.pending) break;
    if (r.data.pending >= before && r.data.errors.length) { toast(`Der Datensatz nimmt gerade nichts an (${r.data.errors.join(', ')}).`, 6000); break; }
    before = r.data.pending;
  }
  if (app.route === 'uebersicht' && !adm.key) renderAdmin();
}

async function signOut() {
  await outbox.flush();
  const st = outbox.status();
  if (st.queued && !signOut.warned) {
    signOut.warned = true;
    $('leave-text').textContent = `${zeilen(st.queued)} ${st.queued === 1 ? 'ist' : 'sind'} noch nicht hochgeladen. `
      + 'Sie bleiben auf diesem Gerät und gehen erst hoch, wenn du dich hier wieder anmeldest. Tipp noch einmal auf „Abmelden“, wenn das in Ordnung ist.';
    return;
  }
  await api('POST', '/api/auth/signout', {});
  leave();
}

function leave() {
  app.user = null; app.serverLines = null; signOut.warned = false;
  store.kvSet('me', null).catch(() => {});
  if (app.capture) app.capture.hide();
  history.replaceState(null, '', location.pathname);
  renderStart();
  route();
  outbox.refresh();
}

// ---------- boot ----------

function wire() {
  window.addEventListener('hashchange', route);
  outbox.onChange(renderWaiting);
  outbox.install();

  const obBtn = $('onboard-form').querySelector('button[type="submit"]');
  $('onboard-form').addEventListener('submit', busy(obBtn, submitOnboard));
  $('ob-signout').addEventListener('click', busy($('ob-signout'), async () => { await api('POST', '/api/auth/signout', {}); leave(); }));

  $('lines-more').addEventListener('click', () => renderLines(false));

  const nameBtn = $('name-form').querySelector('button');
  $('name-form').addEventListener('submit', busy(nameBtn, async () => {
    const name = $('name-input').value.trim();
    if (!name || name === app.user.first_name) return;
    const r = await api('PATCH', '/api/me', { first_name: name });
    if (!r.ok) { toast('Der Name konnte nicht gespeichert werden.'); return; }
    app.user = r.data.user;
    await store.kvSet('me', app.user).catch(() => {});
    if (app.capture) app.capture.refresh();
    toast('Gespeichert.');
  }));
  $('safe-retry').addEventListener('click', () => outbox.flush());
  $('set-finger').addEventListener('change', async (e) => {
    app.settings.allowFinger = e.target.checked;
    await store.kvSet('settings', app.settings);
    if (app.capture) app.capture.setPenOnly(!e.target.checked);
  });
  $('set-predict').addEventListener('change', async (e) => {
    app.settings.predict = e.target.checked ? 'on' : 'off';
    await store.kvSet('settings', app.settings);
  });
  $('pen-test').addEventListener('click', async () => { (await import('./pentest.js')).openPenTest(); });
  $('admin-sync').addEventListener('click', busy($('admin-sync'), adminSync));
  $('admin-reload').addEventListener('click', busy($('admin-reload'), () => renderAdmin()));
  $('adm-back').addEventListener('click', () => { location.hash = '#/uebersicht'; });
  $('aw-save').addEventListener('click', busy($('aw-save'), saveWriteBox));
  $('aw-train-go').addEventListener('click', startTraining);
  $('aw-key-copy').addEventListener('click', copyKey);
  $('adm-more').addEventListener('click', () => renderPerson(adm.key, true));
  $('signout').addEventListener('click', busy($('signout'), signOut));
  $('delete-all').addEventListener('click', () => { $('delete-box').hidden = false; $('delete-yes').focus(); });
  $('delete-no').addEventListener('click', () => { $('delete-box').hidden = true; });
  $('delete-yes').addEventListener('click', busy($('delete-yes'), async () => {
    const r = await api('DELETE', '/api/me');
    if (!r.ok) { toast(r.error === 'network' ? 'Keine Verbindung. Es wurde nichts gelöscht.' : 'Löschen hat nicht geklappt.'); return; }
    const id = wid();
    for (const e of await store.allLines()) if (e.writer_id === id) await store.markDeleted(e.id, {}).catch(() => {});
    leave();
    toast('Alles gelöscht.');
  }));
}

async function boot() {
  drawDoor($('door-ink'));
  wire();
  // The sign-in comes back with ?anmeldung=...; the address is cleaned up (old invitation links too).
  const q = new URLSearchParams(location.search);
  const signIn = q.get('anmeldung');
  if (q.has('einladung') || q.has('anmeldung')) history.replaceState(null, '', location.pathname + location.hash);

  const me = await api('GET', '/api/me');
  if (me.ok) {
    app.config = me.data.config; app.user = me.data.user;
    await store.kvSet('me', app.user).catch(() => {});
  } else {
    // No connection: someone who was signed in on this device keeps writing; the lines wait here.
    const cached = await store.kvGet('me', null).catch(() => null);
    if (me.error === 'network' && cached && cached.onboarded) { app.user = cached; app.config = { hf: false }; } else {
      $('boot-text').textContent = me.error === 'network' ? 'Keine Verbindung. Bitte lade die Seite neu, sobald du online bist.'
        : 'Die App ist gerade nicht erreichbar. Bitte versuch es später noch einmal.';
      return;
    }
  }
  renderStart(signIn === 'fehler' ? 'Die Anmeldung hat nicht geklappt. Bitte versuch es noch einmal.'
    : signIn === 'abgebrochen' ? 'Die Anmeldung wurde abgebrochen.' : '');
  try {
    if (app.user && app.user.onboarded) await enter();
  } catch (e) {
    console.error(e);
    $('boot-text').textContent = 'Die App konnte nicht starten. Bitte lade die Seite neu.';
    return;
  }
  route();
}

window.__hw = { app, store, outbox, feel: null };
boot();
