// The page "Meine Schrift": typed text, written in a trained hand, in the browser.
//
// It runs the writing view of the research app unchanged (public/ink/). That view reads a
// model repository on Hugging Face; here it is handed stand-ins that read the same files
// from this app instead, which gives out exactly the models this person may use.
import { api } from './api.js';
import * as store from '/ink/js/store.js';
import { createGenerateView } from '/ink/js/generate/view.js';
import { setKernel } from '/ink/js/generate/engine-client.js';

const $ = (id) => document.getElementById(id);

let toastTimer = null;
function toast(text, ms = 3200) {
  const t = $('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function note(title, text, link, label) {
  $('note-title').textContent = title;
  $('note-text').textContent = text;
  $('note-link').href = link; $('note-link').textContent = label;
  $('v-note').hidden = false;
}

class RepoError extends Error {
  constructor(kind) { super(kind); this.kind = kind; }
}

/** What the view knows as its Hugging Face access: the files come from this app. */
function repoOf(user) {
  return {
    userName: () => user.key,
    modelRepoId: () => 'models',
    classify401: async () => 'auth',
    async downloadFile(repo, path, { signal } = {}) {
      // The view also asks for a description of the training data; models here have none.
      if (path.endsWith('/trained_on.json')) throw new RepoError('notfound');
      let r;
      try { r = await fetch(`/api/write/repo/${path}`, { credentials: 'same-origin', cache: 'no-store', signal }); }
      catch (e) { throw new RepoError(e && e.name === 'AbortError' ? 'cancelled' : 'network'); }
      if (r.ok) return r;
      throw new RepoError(r.status === 404 ? 'notfound' : r.status === 401 ? 'auth' : r.status === 403 ? 'forbidden' : 'server');
    },
  };
}

/**
 * The device store the view saves its settings in. The view asks it who is writing (so that
 * "Neuestes" means this person's default model), and what it saves of the text goes to the
 * app as well, a moment after the last change.
 */
function storeOf(user) {
  let timer = null;
  let last = '';
  const send = (mode, value) => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const text = String(value.text || '');
      if (!text.trim() || `${mode}\n${text}` === last) return;
      last = `${mode}\n${text}`;
      const choice = await store.kvGet('modelChoice', null).catch(() => null);
      const { text: _t, ...options } = value;
      api('POST', '/api/write/log', { mode, text, model: choice && choice.user === user.key ? choice.id : 'newest', options }).catch(() => {});
    }, 4000);
  };
  return {
    ...store,
    kvGet: (key, fallback = null) => (key === 'writer' ? Promise.resolve(user.key) : key === 'writers' ? Promise.resolve([]) : store.kvGet(key, fallback)),
    kvSet: (key, value) => {
      if (value && typeof value === 'object' && typeof value.text === 'string') {
        if (key === 'generate') send('zettel', value);
        if (key === 'page') send('seite', value);
      }
      return store.kvSet(key, value);
    },
  };
}

/**
 * The model choice, in the open: the view keeps it under "Stil", "Erweitert". Whoever has
 * more than one model gets it next to the status line instead; with a single model there
 * is nothing to choose and it stays out of the way.
 */
function showModelChoice() {
  const row = $('gen-model-row');
  const pick = $('gen-model-pick');
  const tools = document.querySelector('#gen-work .gen-tools');
  if (!row || !pick || !tools) return;
  row.className = 'write-model';
  tools.before(row);
  const sync = () => row.classList.toggle('single', pick.options.length <= 2);     // "Neuestes" and one model
  new MutationObserver(sync).observe(pick, { childList: true });
  sync();
}

/**
 * The fast kernel (WebAssembly) computes here unless the device says otherwise. The engine
 * checks it against the model when it loads and computes in JavaScript by itself where a
 * browser cannot run it. "hw.kernel" = "js" on the device keeps the JavaScript kernel.
 */
function chooseKernel() {
  let stored = null;
  try { stored = localStorage.getItem('hw.kernel'); } catch (_) { /* no storage: the choice holds for this visit */ }
  if (stored !== 'js') setKernel('wasm');
}

async function main() {
  self.__writeStarted = true;
  chooseKernel();
  const me = await api('GET', '/api/me');
  if (!me.ok) return note('Keine Verbindung', 'Die Seite konnte nicht geladen werden. Bitte später noch einmal versuchen.', '/schreiben', 'Nochmal versuchen');
  const user = me.data.user;
  if (!user) { location.replace('/'); return undefined; }
  $('tab-admin').hidden = !user.is_admin;
  if (!user.write) {
    return note('Noch nicht freigeschaltet', 'Hier schreibt bald dein eigenes Modell getippten Text in deiner Handschrift. Sobald es für dich freigeschaltet ist, findest du es an dieser Stelle.', '/', 'Zurück');
  }
  const view = createGenerateView({ store: storeOf(user), hf: repoOf(user), toast, signIn: () => { location.href = '/'; } });
  document.body.dataset.route = 'schreiben';
  $('v-schreiben').hidden = false;
  showModelChoice();
  await view.init();
  view.show();
  window.__write = { view, user };
  return undefined;
}

main().catch((e) => {
  console.error(e);
  note('Das hat nicht geklappt', 'Die Schreibseite konnte nicht gestartet werden. Bitte die Seite neu laden.', '/schreiben', 'Neu laden');
});
