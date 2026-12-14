// Diagnostics (Einstellungen, "Diagnose"): what went wrong on this device, in memory only.
//
//   note('Fehler', 'TypeError: x is undefined (view.js:12)');   // one line of the last 30
//   decide('painter', 'direkt', 'Modul-Worker startet nicht');  // a decision, kept by name
//   notes(), decisions()                                        // for the text in Einstellungen
//
// Nothing here is stored or sent.  What goes in is cut short and scrubbed (scrub): tokens,
// addresses and names do not belong in a text the person copies and hands on.
const MAX = 30;
const list = [];                 // { at, kind, text }
const facts = {};                // name -> { value, why }
const secrets = new Set();       // strings that must never appear (user and writer names)

/** A name to blank out of every line (a user or writer name), set by main.js: whole, and each
 *  of its words from 3 letters on ("Mariella" of "Mariella Beispiel" in an error message). */
export function hide(name) {
  const whole = String(name || '').trim();
  if (whole.length > 1) secrets.add(whole);
  for (const w of whole.split(/[\s,.;:_\-]+/)) if (w.length >= 3) secrets.add(w);
}

/** A line made safe to show: no token, no address (only its file name), no name. */
export function scrub(s) {
  let t = String(s == null ? '' : s)
    .replace(/hf_[A-Za-z0-9_]{4,}/g, 'hf_…')
    // a value after "Bearer" or "token" that looks like a key; not the word in a message
    // ("Unexpected token 'export'")
    .replace(/\b(Bearer|token)([\s=:"']+)[A-Za-z0-9_\-.~+/]{12,}=*/gi, '$1$2…')
    .replace(/\b(?:https?|blob|file):\/\/[^\s'")]+/g, (u) => (u.split(/[?#]/)[0].split('/').pop() || '…'));
  for (const w of [...secrets].sort((a, b) => b.length - a.length)) t = t.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'gu'), '…');
  return t.replace(/\s+/g, ' ').trim().slice(0, 200);
}

export function note(kind, text) {
  list.push({ at: Date.now(), kind, text: scrub(text) });
  if (list.length > MAX) list.shift();
}

// The decisions' names as Einstellungen shows them.
const LABELS = { painter: 'Zeichnen', layout: 'Layout', engine: 'Modell', pool: 'Rechenkern' };

/** A decision by name (painter, layout, engine, pool): kept as the latest, and noted. */
export function decide(name, value, why = '') {
  facts[name] = { value, why: scrub(why) };
  note(LABELS[name] || name, why ? `${value} (${scrub(why)})` : value);
}

export const notes = () => list.slice();
export const decisions = () => ({ ...facts });

/** A limit in ms; tests shorten them (self.HW_TEST_LIMITS, set by an init script). */
export function limit(name, ms) {
  const t = typeof self !== 'undefined' && self.HW_TEST_LIMITS;
  return t && Number.isFinite(t[name]) ? t[name] : ms;
}

const where = (file, line) => (file ? ` (${String(file).split(/[?#]/)[0].split('/').pop()}${line ? `:${line}` : ''})` : '');

/** Page errors and unhandled rejections into the list (once, from main.js). */
export function install() {
  addEventListener('error', (e) => {
    if (!e || e.target !== window) return;          // a failed <img> or <script> load: not a script error
    note('Fehler', `${e.message || (e.error && e.error.message) || 'Fehler'}${where(e.filename, e.lineno)}`);
  });
  addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    note('Fehler', `nicht abgefangen: ${r && r.message ? `${r.name || 'Error'}: ${r.message}` : String(r)}`);
  });
}
