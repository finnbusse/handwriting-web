// The app's page mode ("Seite") without a page: typed text -> parsed document -> plan ->
// pieces written by the engine pool -> prepared, flagged pieces written once more ->
// laid-out pages -> PDF. The order and the calls follow web/js/generate/page-view.js
// (source(), writeChecked(), title()) so that a page here is the page the app writes.
//
// document.js keeps module-global state (CELL_CUTS, filled by planDocument and read by
// preparePiece). Every block below that plans, prepares or lays out is synchronous and
// plans again first, so two documents can never mix their table cuts.
import { detectFormat, parseMarkup, plainText } from '../vendor/generate/markup.js';
import { unwrapLines } from '../vendor/generate/unwrap.js';
import { planDocument, preparePiece, layoutDocument, pieceSeed } from '../vendor/generate/document.js';
import { pdfBytes } from '../vendor/generate/pdf.js';
import { createNormalizer } from '../vendor/engine/engine.js';
import { Cancelled } from './engine/pool.js';

export const RETRY_SALT = 0x2545F491;      // page-view.js: the second attempt's own seed

const squash = (s) => s.split('\n').map((l) => l.trim().replace(/\s+/gu, ' ')).join('\n').replace(/\n+$/, '');
/** page-view.js plainDoc(): a parsed text with nothing in it but words and lines. */
function plainDoc(doc, text) {
  const plainSpan = (sp) => Object.keys(sp).every((k) => k === 'text');
  return doc.blocks.every((b) => (b.type === 'paragraph' || b.type === 'blank') && b.box == null && (!b.align || b.align === 'left') && (b.lines || []).every((l) => l.every(plainSpan)))
    && squash(plainText(doc)) === squash(text.replace(/^﻿/, ''));
}
/** page-view.js docText(): the words a document writes. */
const docText = (doc) => doc.blocks.flatMap((b) => (b.lines || []).map((l) => l.map((sp) => sp.text).join(''))).join('\n');

/** page-view.js title(): the first heading (not a header line's date), else the first line. */
export function titleOf(src) {
  const d = src.doc;
  const head = d && d.blocks.find((b) => b.type === 'heading');
  const text = head ? head.lines[0].filter((sp) => !sp.body).map((sp) => sp.text).join('') : d ? plainText(d) : src.text || '';
  const line = text.split('\n').map((s) => s.trim()).find(Boolean) || 'Handschrift';
  const chars = [...line];
  return chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : line;
}

/**
 * page-view.js source(): what a typed text is written as.
 * format: 'auto' | 'markdown' | 'latex' | 'text'; today: the Date {datum} writes.
 * -> { text, doc?, format, notes[] }
 */
export function source(typed, { format = 'auto', unwrap = true, today = new Date() } = {}) {
  const latex = format === 'latex' || (format === 'auto' && detectFormat(typed) === 'latex');
  const { text, joined } = unwrap && !latex ? unwrapLines(typed) : { text: typed, joined: 0 };
  const flowed = joined ? ['Kopierte Zeilenumbrüche zusammengeführt'] : [];
  if (format === 'text') return { text, format: 'text', notes: flowed };
  const doc = parseMarkup(text, format, { today });
  const notes = [...flowed, ...doc.notes];
  return plainDoc(doc, text) ? { text, format: 'text', notes } : { text, doc, format: doc.format, notes };
}

/**
 * Text -> everything needed to write it, without writing: the source, the plan, the
 * characters the model cannot write, the title. charset: the model's (model.json).
 */
export function prepareDocument(typed, charset, options = {}) {
  const normalizer = createNormalizer(charset);
  const src = source(typed, options);
  const unsupported = [...new Set(normalizer.unsupported(src.doc ? docText(src.doc) : src.text))];
  const plan = planDocument(src.doc || src.text, normalizer.normalize);
  return { src, plan, unsupported, title: titleOf(src), normalize: normalizer.normalize };
}

/** Plans `doc` again (document.js CELL_CUTS) and prepares raw engine results; synchronous. */
function prepareAll(doc, results, xhModel) {
  planDocument(doc.src.doc || doc.src.text, doc.normalize);
  return results.map((r) => (r ? preparePiece(r, xhModel) : null));
}

/**
 * Writes a prepared document (prepareDocument()) with the engine pool and lays it out.
 *   manifest: the model's model.json; settings: { paper, size, bias, seed }
 *   hooks: { onProgress(done, total, phase), stopped() -> reason | null }
 * -> { laid (document.js layoutDocument result), retried, kept, ms: { write, retry, layout } }
 * Throws { stop: reason } when hooks.stopped() answers during the work.
 */
export async function writeDocument(doc, pool, manifest, settings, hooks = {}) {
  const { plan } = doc;
  const total = plan.pieces.length;
  const { bias, seed } = settings;
  const xhModel = manifest.xh_model ?? 100;
  const stopped = () => (hooks.stopped ? hooks.stopped() : null);
  const check = () => { const why = stopped(); if (why) throw Object.assign(new Error(why), { stop: why }); };
  const progress = (done, phase) => { if (hooks.onProgress) hooks.onProgress(done, total, phase); };
  const watch = setInterval(() => { if (stopped()) pool.cancel(); }, 100);
  const t0 = performance.now();
  try {
    check();
    let done = 0;
    const raw = new Array(total);
    await Promise.all(plan.pieces.map((p, i) => pool.write(p.text, bias, pieceSeed(seed, i, 0)).then((r) => {
      raw[i] = r;
      progress(++done, 'writing');
    })));
    check();
    const t1 = performance.now();
    const first = prepareAll(doc, raw, xhModel);
    const flagged = first.map((w, i) => (w.flags.length ? i : -1)).filter((i) => i >= 0);
    const second = new Array(total);
    if (flagged.length) progress(total, 'retrying');
    await Promise.all(flagged.map((i) => pool.write(plan.pieces[i].text, bias, (pieceSeed(seed, i, 0) ^ RETRY_SALT) >>> 0)
      .then((r) => { second[i] = r; })));
    check();
    const t2 = performance.now();
    progress(total, 'layout');
    // one synchronous block: plan again, prepare the second attempts, keep the better, lay out
    const again = prepareAll(doc, second, xhModel);
    let kept = 0;
    const written = first.map((w, i) => {
      if (again[i] && again[i].flags.length < w.flags.length) { kept++; return again[i]; }
      return w;
    });
    const laid = layoutDocument(plan, written, { paper: settings.paper, size: settings.size, bias, seed, textLayer: true },
      { gapXh: manifest.gap_xh, sizeByBias: manifest.size_by_bias });
    const t3 = performance.now();
    return { laid, retried: flagged.length, kept, ms: { write: Math.round(t1 - t0), retry: Math.round(t2 - t1), layout: Math.round(t3 - t2) } };
  } catch (e) {
    if (e instanceof Cancelled) { const why = stopped(); if (why) throw Object.assign(new Error(why), { stop: why }); }
    throw e;
  } finally {
    clearInterval(watch);
  }
}

/** The PDF of a laid-out document. look: { pen, width, scheme, ink }; date: Date. */
export function documentPdf(laid, { look, title, date = new Date() }) {
  return pdfBytes(laid, { look, title, date, textLayer: true });
}
