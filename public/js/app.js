// The shell around the capture view: sign-in, first name, lines, account.
// The writing itself is the capture module copied from handwriting-ml-fable (public/hw/).
import * as store from '../hw/js/store.js';
import { loadPrompts } from '../hw/js/prompts.js';
import { createCaptureView } from '../hw/js/capture/view.js';
import { normalize as normalizeDisplay } from '../hw/js/capture/ink.js';
import { api } from './api.js';
import { createOutbox } from './outbox.js';
import { installFeel } from './feel.js';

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
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch (_) { /* private mode */ } },
};
const zeilen = (n) => `${n} ${n === 1 ? 'Zeile' : 'Zeilen'}`;
const showErr = (el, text) => { el.textContent = text || ''; el.hidden = !text; };
const prettyCode = (c) => c.replace(/(.{4})(?=.)/g, '$1-');
const busy = (btn, fn) => async (ev) => {
  if (ev) ev.preventDefault();
  if (btn.disabled) return;
  btn.disabled = true;
  try { await fn(ev); } finally { btn.disabled = false; }
};

// ---------- routing ----------

const ROUTES = ['erfassen', 'zeilen', 'konto'];
const VIEWS = { boot: 'v-boot', start: 'v-start', onboard: 'v-onboard', erfassen: 'v-erfassen', zeilen: 'v-zeilen', konto: 'v-konto' };

function show(route) {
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
  if (route !== 'erfassen') window.scrollTo(0, 0);
}

function route() {
  if (!app.user) return show('start');
  if (!app.user.onboarded) return show('onboard');
  if (!app.capture) return show('boot');
  const r = location.hash.replace(/^#\//, '');
  return show(ROUTES.includes(r) ? r : 'erfassen');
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
  const invite = ls.get('hw.invite');
  $('start-invite').hidden = !(c.code && invite);
  $('start-hf').hidden = !c.hf;
  $('start-hf').className = c.code && invite ? 'btn' : 'btn primary';
  $('code-form').hidden = !c.code;
  $('code-label').textContent = invite ? 'Du warst schon mal hier?' : 'Du hast einen Code?';
  $('code-input').placeholder = invite ? 'Dein persönlicher Code' : 'Einladungscode oder persönlicher Code';
  showErr($('start-err'), message || (!c.hf && !c.code ? 'Die Anmeldung ist noch nicht eingerichtet.' : ''));
}

const CODE_ERRORS = {
  wrong_code: 'Dieser Code stimmt nicht.', too_many: 'Zu viele Versuche. Bitte warte ein paar Minuten.',
  network: 'Keine Verbindung. Bitte versuch es gleich noch einmal.',
};

async function signInWithCode(code) {
  const r = await api('POST', '/api/auth/code', { code });
  if (!r.ok) { showErr($('start-err'), CODE_ERRORS[r.error] || 'Das hat nicht geklappt. Bitte versuch es noch einmal.'); return; }
  showErr($('start-err'), '');
  const me = await loadMe();
  if (!me) return;
  // Every device that came in with a code knows it, so the account page can show it.
  ls.set(`hw.code.${me.key}`, r.data.personal_code || code.toLowerCase().replace(/[^a-z0-9]/g, ''));
  await afterSignIn();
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
  const r = await api('POST', '/api/onboard', { first_name: name, consent: true, invite: ls.get('hw.invite') || undefined });
  if (!r.ok) {
    showErr($('ob-err'), r.error === 'invite' ? 'Dafür brauchst du den Einladungslink. Frag nach dem Link und öffne ihn hier.'
      : r.error === 'network' ? 'Keine Verbindung. Bitte versuch es gleich noch einmal.' : 'Das hat nicht geklappt. Bitte versuch es noch einmal.');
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

const seen = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    seen.unobserve(en.target);
    const item = lines.items.find((x) => x.id === en.target.dataset.id);
    if (!item) continue;
    (item.record ? Promise.resolve({ ok: true, data: item.record }) : api('GET', `/api/lines/${item.id}`)).then((r) => {
      if (r.ok && en.target.isConnected) drawPreview(en.target.querySelector('canvas'), r.data);
    });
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
  $('signin-how').textContent = u.provider === 'hf' ? `Angemeldet mit Hugging Face als ${u.username}.` : 'Angemeldet mit einem Code.';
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

  const code = u.provider === 'code' ? ls.get(`hw.code.${u.key}`) : null;
  $('g-code-box').hidden = u.provider !== 'code';
  $('code-show').hidden = !code;
  if (code) $('code-show').textContent = prettyCode(code);
  $('code-text').textContent = code ? 'Mit diesem persönlichen Code kommst du auf jedem Gerät wieder an deine Zeilen. Schreib ihn dir auf.'
    : 'Mit einem persönlichen Code kommst du auf jedem Gerät wieder an deine Zeilen.';
  $('code-new').textContent = code ? 'Neuen Code erzeugen' : 'Code anzeigen';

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
  if (u.is_admin) renderAdmin();
}

async function renderAdmin() {
  const r = await api('GET', '/api/admin/overview');
  if (!r.ok) { $('admin-sum').textContent = 'Die Übersicht konnte nicht geladen werden.'; return; }
  const d = r.data;
  const total = d.writers.reduce((n, w) => n + w.lines, 0);
  $('admin-sum').textContent = `${d.writers.length} Schreibende, ${zeilen(total)}.`
    + (d.dataset_connected ? (d.pending ? ` ${d.pending} warten auf den Abgleich mit ${d.dataset}.` : ` Alles liegt in ${d.dataset}.`)
      : ' Der Datensatz ist noch nicht verbunden: Die Zeilen liegen sicher in der Datenbank.');
  $('admin-sync').hidden = !(d.dataset_connected && d.pending);
  const table = $('admin-table');
  table.textContent = '';
  const row = (cells, tag = 'td') => {
    const tr = document.createElement('tr');
    for (const c of cells) { const el = document.createElement(tag); el.textContent = c; tr.append(el); }
    return tr;
  };
  table.append(row(['Vorname', 'Ordner', 'Anmeldung', 'Zeilen', 'im Datensatz', 'zuletzt'], 'th'));
  for (const w of d.writers) {
    table.append(row([w.first_name || '(noch ohne Namen)', w.writer_id || '', w.provider === 'hf' ? `HF: ${w.username}` : 'Code',
      String(w.lines), String(w.in_dataset) + (w.sync_error ? ` (${w.sync_error})` : ''), w.last_line ? when(w.last_line) : '']));
  }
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
  renderAdmin();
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
  if (app.user) ls.del(`hw.code.${app.user.key}`);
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

  $('start-invite').addEventListener('click', busy($('start-invite'), () => signInWithCode(ls.get('hw.invite') || '')));
  const codeBtn = $('code-form').querySelector('button');
  $('code-form').addEventListener('submit', busy(codeBtn, async () => {
    const v = $('code-input').value.trim();
    if (v) await signInWithCode(v); else $('code-input').focus();
  }));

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
  $('code-new').addEventListener('click', busy($('code-new'), async () => {
    const r = await api('POST', '/api/me/code', {});
    if (!r.ok) { toast('Das hat nicht geklappt.'); return; }
    ls.set(`hw.code.${app.user.key}`, r.data.personal_code);
    renderAccount();
  }));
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
  wire();
  // An invitation link (?einladung=CODE) is remembered on this device; the address is cleaned up.
  const q = new URLSearchParams(location.search);
  if (q.get('einladung')) ls.set('hw.invite', q.get('einladung'));
  const signIn = q.get('anmeldung');
  if (q.has('einladung') || q.has('anmeldung')) history.replaceState(null, '', location.pathname + location.hash);

  const me = await api('GET', '/api/me');
  if (me.ok) {
    app.config = me.data.config; app.user = me.data.user;
    await store.kvSet('me', app.user).catch(() => {});
  } else {
    // No connection: someone who was signed in on this device keeps writing; the lines wait here.
    const cached = await store.kvGet('me', null).catch(() => null);
    if (me.error === 'network' && cached && cached.onboarded) { app.user = cached; app.config = { hf: false, code: false }; } else {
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
