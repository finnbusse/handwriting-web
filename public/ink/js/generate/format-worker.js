// The format a long text of the page mode will be read as ("Markdown", "LaTeX" beside the
// field), read beside the page instead of on it (page-view.js detect()).  Reading the
// whole text takes about 0.2 ms per 1 000 characters in Node and five times that on a
// slow phone: 400 000 characters held the page for half a second each time typing paused.
//
// The page sends { text, format, unwrap } (the text and the stored settings) and gets
// { format }: 'markdown', 'latex' or 'text', what page-view.js source(text).format gives
// for the same text and settings ('text' for an empty one), or null if reading failed.
import { parseMarkup, plainText, detectFormat } from './markup.js';
import { unwrapLines } from './unwrap.js';

// The same as page-view.js (tests/engine/format-worker.test.mjs holds the two together).
const squash = (s) => s.split('\n').map((l) => l.trim().replace(/\s+/gu, ' ')).join('\n').replace(/\n+$/, '');
/** A parsed text with nothing in it but its words and lines: written as the text itself. */
function plainDoc(doc, text) {
  const plainSpan = (sp) => Object.keys(sp).every((k) => k === 'text');
  return doc.blocks.every((b) => (b.type === 'paragraph' || b.type === 'blank') && b.box == null && (!b.align || b.align === 'left') && (b.lines || []).every((l) => l.every(plainSpan)))
    && squash(plainText(doc)) === squash(text.replace(/^\uFEFF/, ''));
}

/** The format page-view.js source(typed).format gives with these settings ('text' for a
 *  text with nothing in it, as page-view.js detect() shows it). */
export function readFormat(typed, { format = 'auto', unwrap = true } = {}) {
  if (!typed.trim() || format === 'text') return 'text';
  const latex = format === 'latex' || (format === 'auto' && detectFormat(typed) === 'latex');
  const text = unwrap && !latex ? unwrapLines(typed).text : typed;
  const doc = parseMarkup(text, format, { today: new Date() });
  return plainDoc(doc, text) ? 'text' : doc.format;
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = (e) => {
    const { text, format, unwrap } = e.data || {};
    let f = null;
    try { f = readFormat(String(text || ''), { format, unwrap }); } catch (_) { f = null; }
    self.postMessage({ format: f });
  };
}
