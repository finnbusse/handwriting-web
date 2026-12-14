// The pen of the page mode (SPEC 2.5.2): the order in which a person would put a laid-out
// document on paper, how much of the text the layout can no longer move, and, run as a
// worker, the layout itself, off the main thread.
//
//   const layouts = createLayouts();
//   layouts.start(id, plan, { gapXh, sizeByBias }, { from, map });   // map[i]: piece i of run `from`, or -1
//   layouts.piece(id, i, written);
//   const { doc, order, settled } = await layouts.layout(id, settings);
//
// A five-page document with lists, boxes and a table (218 pieces) takes 14-23 ms to lay out
// in Node and 85-90 ms on the page with the CPU slowed 4x, once per frame while pieces
// arrive.  Here it runs beside the page: written so at CPU / 4, no task over 50 ms on the
// page; laid out on the page as before, 40 tasks over 50 ms.  A page that came out as before
// is not sent again (the page keeps its object), the strokes of the others are handed over.
import { layoutDocument, typicalSize } from './document.js';
import { decide, note, limit } from '../diag.js';

// How long the worker may take to answer a layout: at least LAYOUT_MS, ten times the last
// round of the run it answered, and 2 ms a piece laid out.  A layout costs what the
// document holds: 40 000 characters of lists, boxes and tables (2 218 pieces, 31 pages) take
// 280-350 ms in Node, 400 000 characters (22 149 pieces, 304 pages) 1.4-2 s, about five
// times that on a phone with the CPU slowed 4x (see above): 7-10 s, too close to a fixed 15 s.
// A worker that does not answer in time or fails: a document of up to BIG_PIECES pieces is
// laid out here from then on, and so is every layout after it, as before.  A bigger one is
// not laid out here while it is written (seconds a round, holding the page, round after
// round): a new worker is started and given the runs again (start and every piece the page
// holds), up to RESPAWNS times in a row (a worker that answers starts the count again);
// after that a big document is laid out here only while it is not being written (every
// piece written, stopped, an engine failed, a rewrite or another paper while paused), and
// the pages shown while it is written stay as they are.  Where no module worker starts at
// all, or none has answered yet when it fails (one that does not load), every layout runs
// here, as before.
const LAYOUT_MS = 15000, LAYOUT_ROUNDS = 10, LAYOUT_PIECE_MS = 2;
const BIG_PIECES = 3000, RESPAWNS = 2;

// The page's typical letter size is the median of the first pieces only (document.js:
// typicalSize), so that nothing shown moves while the rest arrives.  The pen writes only what
// can no longer move, so it starts after them: here four pieces, one round of four engines,
// not document.js's twelve (TYPICAL_PIECES), after which the page stayed empty for three
// rounds (20 s with three engines on a loaded machine).  Four put the writing's size within
// 2.8 % rms (at most 5.5 %) of what the median of the whole text gives, twelve within 1.9 %
// (5.1 %): real model, 6 texts x 3 seeds, up to 40 pieces each.
export const FIRST_PIECES = 4;

/** A stroke's or band's extent: [x0, y0, x1, y1] (mm). */
export function extent(p, step) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += step) { if (p[i] < x0) x0 = p[i]; if (p[i] > x1) x1 = p[i]; if (p[i + 1] < y0) y0 = p[i + 1]; if (p[i + 1] > y1) y1 = p[i + 1]; }
  return [x0, y0, x1, y1];
}
// How far a box reaches out of a rect (mm, 0: inside), to tell which frame or grid a stroke
// belongs to: a frame's first line starts with a hook, the ends of a line overshoot.
const outside = (b, r) => Math.max(0, r[0] - b[0], b[2] - r[2], r[1] - b[1], b[3] - r[3]);
const nearest = (list, rect, b) => { let best = null, d = 4; for (const x of list) { const o = outside(b, rect(x)); if (o < d) { d = o; best = x; } } return best; };

// A highlighter goes over a word faster than the word was written: one point of the pen's
// pace per this many x-heights of the band (writing moves about 0.12 x-heights a point).
const BAND_STEP = 0.35;

/**
 * The pen's order of a laid-out document: per page a Float64Array of entries, four numbers
 * each: stroke index (a band: -1 - its index), need, owner, points.  need: how many pieces
 * from the start of the text must be settled (settledPieces) before the entry may be drawn,
 * never less than the entry before it; owner: the piece it belongs to (a decoration: the
 * word it follows, a mark before its text: that text).
 *
 * In reading order, row by row: what stands before the words (a bullet, a check box and its
 * tick, an arrow, a rule) at its place, a line under or through words (underline, strike,
 * highlighter) right after the last of them, a frame after its last row, a table's grid
 * before its cells, one cell after the other.  A line under the last row written so far
 * waits for the rest of its line: the run may still go on there.
 */
export function penOrder(doc, plan) {
  const B = doc.geometry.baselines;
  const near = (y) => { let best = 0; for (let l = 1; l < B.length; l++) if (Math.abs(B[l] - y) < Math.abs(B[best] - y)) best = l; return best; };
  let last = null;                                  // the last row with words: [page, line]
  doc.pages.forEach((p, pi) => { for (const w of p.words) if (!last || pi > last[0] || w.line > last[1]) last = [pi, w.line]; });
  const lineEnd = (piece) => { const list = plan.paragraphs[plan.pieces[piece].para] || []; return list[list.length - 1]; };
  // the first piece written on a later page: the text of a mark that ends a page (a rule)
  const later = doc.pages.map(() => -1);
  for (let pi = doc.pages.length - 2; pi >= 0; pi--) {
    const ws = doc.pages[pi + 1].words;
    let first = Infinity;
    for (const w of ws) first = Math.min(first, w.piece);
    later[pi] = ws.length ? first : later[pi + 1];
  }
  let need = 0;
  return doc.pages.map((page, pi) => {
    // a table is written cell by cell, row by row: a cell's rows go before the next cell
    const cellRows = new Map();                     // page line -> [first line of its table row, column xs]
    for (const t of page.tables || []) for (const rs of t.rows) for (const l of rs) cellRows.set(l, [rs[0], t.xs]);
    const cellOf = (line, x) => { const c = cellRows.get(line); if (!c) return [line, 0]; let k = 1; while (k < c[1].length - 1 && x >= c[1][k]) k++; return [c[0], k]; };
    const rowMax = new Map(), ofWord = new Int32Array(page.strokes.length).fill(-1);
    page.words.forEach((w, wi) => {
      rowMax.set(w.line, Math.max(rowMax.has(w.line) ? rowMax.get(w.line) : -1, w.piece));
      const [a, b] = doc.rich ? w.strokes : [wi, wi + 1];
      for (let s = a; s < b; s++) ofWord[s] = wi;
    });
    const complete = (line) => !rowMax.has(line) || doc.complete || pi < last[0] || (pi === last[0] && line < last[1]) || lineEnd(rowMax.get(line)) === rowMax.get(line);
    const rowNeed = (line) => (complete(line) ? (rowMax.has(line) ? rowMax.get(line) + 1 : 0) : Infinity);
    const maxIn = (test) => { let m = -1; for (const w of page.words) if (test(w)) m = Math.max(m, w.piece); return m + 1; };
    const list = [];
    page.strokes.forEach((q, s) => {
      if (!q.length) return;
      const pts = q.length / 3, wi = ofWord[s];
      if (wi >= 0) { const w = page.words[wi]; list.push({ i: s, line: w.line, cell: cellOf(w.line, w.x), x: w.x, r: 0, piece: w.piece, own: w.piece + 1, pts }); return; }
      const kind = page.styles ? page.styles[s].kind : 'word', bx = extent(q, 3), cy = (bx[1] + bx[3]) / 2;
      if (kind === 'grid') {
        const t = nearest(page.tables || [], (tb) => [tb.xs[0], tb.ys[0], tb.xs[tb.xs.length - 1], tb.ys[tb.ys.length - 1]], bx);
        const line = t ? t.rows[0][0] : near(bx[1]);
        list.push({ i: s, line, cell: [line, -1], x: -Infinity, r: -1, own: t ? maxIn((w) => w.block === t.block) : 0, pts });
      } else if (kind === 'frame') {
        const f = nearest(page.frames || [], (fr) => fr.rect, bx);
        let line = near(bx[3]);
        if (f) B.forEach((b, l) => { if (b < f.rect[3]) line = l; });
        list.push({ i: s, line, cell: [line, Infinity], x: Infinity, r: 2, after: true, own: f ? maxIn((w) => w.box[0] > f.rect[0] && w.box[2] < f.rect[2] && w.box[1] > f.rect[1] && w.box[3] < f.rect[3]) : 0, pts });
      } else if (kind === 'underline' || kind === 'strike') {
        const line = near(cy);
        list.push({ i: s, line, cell: cellOf(line, bx[0]), x: bx[2], r: 1, after: true, own: rowNeed(line), pts });
      } else {                                      // bullet, check box, tick, arrow, rule
        const line = near(cy);
        // a check box's two strokes and its tick in the order drawn, at the place of the box
        const mk = kind === 'check' || kind === 'tick' ? (page.markers || []).find((m) => m.line === line && Math.abs(m.x - bx[0]) < 2 * doc.geometry.xh) : null;
        list.push({ i: s, line, cell: cellOf(line, bx[0]), x: mk ? mk.x : bx[0], r: kind === 'tick' ? 0.5 : 0, own: 0, pts });
      }
    });
    (page.bands || []).forEach((bd, b) => {
      const bx = extent(bd.points, 2);
      list.push({ i: -1 - b, line: bd.line, cell: cellOf(bd.line, bx[0]), x: bx[2], r: 1, after: true, own: rowNeed(bd.line), pts: Math.max(8, Math.round((bx[2] - bx[0]) / (BAND_STEP * doc.geometry.xh))) });
    });
    list.sort((a, b) => a.cell[0] - b.cell[0] || a.cell[1] - b.cell[1] || a.line - b.line || a.x - b.x || a.r - b.r || (a.i < 0 ? 1e6 - a.i : a.i) - (b.i < 0 ? 1e6 - b.i : b.i));
    // a decoration belongs to the word it follows, a mark before its text to that text
    const owner = list.map((e) => e.piece ?? -1);
    for (let j = 0, prev = -1; j < list.length; j++) { if (list[j].piece !== undefined) prev = list[j].piece; else if (list[j].after) owner[j] = prev; }
    for (let j = list.length - 1, next = later[pi]; j >= 0; j--) { if (list[j].piece !== undefined) next = list[j].piece; else if (owner[j] < 0) owner[j] = next; }
    // A mark with no text after it yet waits for that text: the pen's place is counted per
    // owner, and the text arriving would take the mark over from the word before it (a check
    // box passed under piece 8 came back in front of the pen under piece 9).
    for (let j = 0; j < list.length; j++) if (owner[j] < 0 && !list[j].after && !doc.complete) list[j].own = Infinity;
    for (let j = 0, prev = -1; j < list.length; j++) { if (owner[j] >= 0) prev = owner[j]; else owner[j] = prev; }
    const out = new Float64Array(4 * list.length);
    list.forEach((e, j) => {
      need = Math.max(need, e.own);
      out.set([e.i, need, owner[j], e.pts], 4 * j);
    });
    return out;
  });
}

/**
 * How many pieces from the start of the text the layout can no longer move: the first
 * piece not yet written, held back to the start of every unit whose place depends on all
 * of it while some of it is missing (a box: it moves to the next page when it no longer
 * fits; a heading near the end of a page: it goes to the next page with the row after it
 * when that row does not fit, so it waits for it; a numbered list: its text column follows
 * its widest label; a centred or right-aligned line: it is shifted once it is filled; a
 * table and a line in parts: shown only whole).  0 until the typical letter size is fixed
 * (FIRST_PIECES): until then every piece shown may still change its size.
 * doc: the layout of `written`, which tells where a heading stands.
 */
export function settledPieces(plan, written, fixed, doc = null) {
  const N = plan.pieces.length;
  let f = 0;
  while (f < N && written[f]) f++;
  if (!fixed) return 0;
  if (!plan.rich || f === N) return f;
  const groups = [];
  const span = (ks) => { let a = Infinity, b = -1; for (const k of ks) for (const i of plan.paragraphs[k] || []) { a = Math.min(a, i); b = Math.max(b, i + 1); } return b < 0 ? null : [a, b]; };
  // folded, not spread: a numbered list of 130 000 items or more would overflow the stack
  const join = (list) => {
    let a = Infinity, b = -Infinity, any = false;
    for (const x of list) if (x) { a = Math.min(a, x[0]); b = Math.max(b, x[1]); any = true; }
    return any ? [a, b] : null;
  };
  const blockSpan = plan.blocks.map((b) => span(b.lines));
  const add = (g) => { if (g) groups.push(g); };
  // boxes: consecutive blocks of one box
  for (let bi = 0; bi < plan.blocks.length;) {
    const box = plan.blocks[bi].box;
    let e = bi + 1;
    if (box !== null) while (e < plan.blocks.length && plan.blocks[e].box === box) e++;
    if (box !== null) add(join(blockSpan.slice(bi, e)));
    bi = e;
  }
  // tables, lines in parts, centred and right-aligned lines
  plan.blocks.forEach((b, bi) => {
    if (b.type === 'table') add(blockSpan[bi]);
    else for (const k of b.lines) if (plan.lines[k].parts || b.align !== 'left') add(span([k]));
  });
  // numbered lists: the run of items document.js gives one text column
  let run = [];
  const flush = () => { if (run.some((bi) => plan.blocks[bi].marker === 'number')) add(join(run.map((bi) => blockSpan[bi]))); run = []; };
  plan.blocks.forEach((b, bi) => {
    if (b.type === 'item' && (!run.length || plan.blocks[run[0]].box === b.box)) run.push(bi);
    else if (b.type !== 'blank') { flush(); if (b.type === 'item') run.push(bi); }
  });
  flush();
  // headings, from the last: with the unit of the block after them
  for (let bi = plan.blocks.length - 1; bi >= 0; bi--) {
    if (plan.blocks[bi].type !== 'heading' || !blockSpan[bi]) continue;
    let nb = bi + 1;
    while (nb < plan.blocks.length && plan.blocks[nb].type === 'blank') nb++;
    const own = blockSpan[bi], next = nb < plan.blocks.length ? blockSpan[nb] : null;
    // Far enough from the page's end for itself (a second row), the empty rows after it and
    // the next row, a heading before plain text or a list cannot move: it does not wait.
    const at = doc && doc.pieces[own[1] - 1], nbk = next ? plan.blocks[nb] : null;
    if (at && nbk && nbk.type !== 'table' && nbk.type !== 'heading' && nbk.box === plan.blocks[bi].box
      && at.line + 3 + Math.max(1, nb - bi - 1) < doc.geometry.baselines.length) continue;
    let end = own[1];
    if (next) { end = Math.max(end, next[0] + 1); for (const g of groups) if (g[0] <= next[0] && next[0] < g[1]) end = Math.max(end, g[1]); }
    groups.push([own[0], end]);
  }
  let R = f;
  for (let moved = true; moved;) {
    moved = false;
    for (const [a, b] of groups) if (b > f && a < R) { R = a; moved = true; }
  }
  return R;
}

/** One run's layout state: the plan, what is written (count: how many pieces), the typical
 *  size once fixed; in the worker what the page was last given of it (pack). */
const newRun = (plan, opts, written = [], typical = undefined) => {
  let count = 0;
  for (const w of written) if (w) count++;
  return { plan, opts, written, count, typical, sent: [], orders: [], pieces: null, ms: 0, dirty: new Set(), last: null, reach: null };
};

/** Lay out a run (the typical size fixed once the first FIRST_PIECES pieces are there, then
 *  kept, so a rewrite moves nothing before it). */
function layoutRun(r, settings) {
  if (r.typical === undefined) {
    const need = Math.min(FIRST_PIECES, r.plan.pieces.length);
    let have = 0;
    for (let i = 0; i < need; i++) if (r.written[i]) have++;
    if (have === need) r.typical = typicalSize(r.written, FIRST_PIECES);
  }
  const doc = layoutDocument(r.plan, r.written, settings, { ...r.opts, typical: r.typical });
  const fixed = r.typical !== undefined;
  return { doc, order: penOrder(doc, r.plan), settled: settledPieces(r.plan, r.written, fixed, doc), fixed };
}

// A page's fingerprint: two 32-bit hashes, independent of each other, and the count of what
// went into them: its words, styles, arrows, markers, frames and tables, and of every stroke
// and band its length and its first, middle and last points.  A page whose fingerprint is
// the one sent last time came out as before.  It stood in a string of all that, kept for the
// whole run: 52 MB at 400 000 characters, 5 MB at 40 000.
const F64 = new Float64Array(1), U32 = new Uint32Array(F64.buffer);
let h1 = 0, h2 = 0, hn = 0;
const mix = (x) => {
  let k = Math.imul(x, 0xCC9E2D51);                 // murmur3
  k = Math.imul((k << 15) | (k >>> 17), 0x1B873593);
  h1 ^= k; h1 = (h1 << 13) | (h1 >>> 19); h1 = (Math.imul(h1, 5) + 0xE6546B64) | 0;
  h2 = (h2 + Math.imul(x, 0x85EBCA77)) | 0;         // xxhash32
  h2 = Math.imul((h2 << 13) | (h2 >>> 19), 0x9E3779B1);
  hn++;
};
const mixNumber = (v) => {
  if (v === (v | 0)) { mix(1); mix(v); return; }   // -0 as 0, as JSON writes it
  F64[0] = v; mix(2); mix(U32[0]); mix(U32[1]);
};
const mixString = (t) => {
  mix(3); mix(t.length);
  for (let i = 0; i < t.length; i += 2) mix(t.charCodeAt(i) | (t.charCodeAt(i + 1) << 16));
};
function mixValue(v) {
  if (typeof v === 'number') mixNumber(v);
  else if (typeof v === 'string') mixString(v);
  else if (typeof v === 'boolean') mix(v ? 4 : 5);
  else if (v === undefined) mix(6);
  else if (v === null) mix(7);
  else if (Array.isArray(v)) { mix(8); mix(v.length); for (let i = 0; i < v.length; i++) mixValue(v[i]); }
  else if (ArrayBuffer.isView(v)) { mix(9); mix(v.length); for (let i = 0; i < v.length; i++) mixNumber(v[i]); }
  else if (typeof v === 'object') { const ks = Object.keys(v); mix(10); mix(ks.length); for (const k of ks) { mixString(k); mixValue(v[k]); } }
  else mixString(String(v));
}
const mixSig = (p, step) => {
  const n = p.length, m = step * Math.floor(n / (2 * step));
  mix(11); mix(n);
  if (n) { mixNumber(p[0]); mixNumber(p[1]); mixNumber(p[m]); mixNumber(p[m + 1]); mixNumber(p[n - step]); mixNumber(p[n - step + 1]); }
};
function fingerprint(page) {
  h1 = 0x2F8A61C3; h2 = 0x165667B1; hn = 0;
  for (const part of [page.words, page.styles, page.arrows, page.markers, page.frames, page.tables]) mixValue(part);
  for (const b of page.bands || []) { mixValue(b.color); mixValue(b.line); mixValue(b.block); mixSig(b.points, 2); }
  for (const q of page.strokes) mixSig(q, 3);
  return [h1 >>> 0, h2 >>> 0, hn];
}
const samePrint = (a, b) => !!a && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const sameOrder = (a, b) => {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
const samePiece = (a, b) => {
  if (a === undefined || b === undefined) return a === b;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!Object.is(a[k], b[k])) return false;
  return true;
};
// what a rich document takes over from its plan as it is: the page has it already
const FROM_PLAN = ['blocks', 'styles', 'notes'];

/** The worker's answer, only what the page does not hold yet: the pages that changed since
 *  the last answer for this run (the others { same: true }), their orders (the others null),
 *  doc.pieces from the first entry that changed, the doc without what it takes over from the
 *  plan; the strokes' and orders' buffers to hand over. */
function pack(r, { doc, order, settled, fixed }) {
  const transfer = new Set();
  const pages = doc.pages.map((page, k) => {
    const fp = fingerprint(page);
    if (samePrint(r.sent[k], fp)) return { same: true };
    r.sent[k] = fp;
    for (const q of page.strokes) if (q.byteOffset === 0 && q.byteLength === q.buffer.byteLength) transfer.add(q.buffer);
    return page;
  });
  r.sent.length = doc.pages.length;
  const orders = order.map((o, k) => {
    if (sameOrder(r.orders[k], o)) return null;
    r.orders[k] = o.slice();
    transfer.add(o.buffer);
    return o;
  });
  r.orders.length = order.length;
  const was = r.pieces, now = doc.pieces;
  let from = 0;
  if (was) for (const n = Math.min(was.length, now.length); from < n && samePiece(was[from], now[from]);) from++;
  r.pieces = now;
  const head = { ...doc, pages: null, pieces: null }, plan = [];
  for (const k of FROM_PLAN) if (k in doc && doc[k] === r.plan[k]) { head[k] = null; plan.push(k); }
  return {
    msg: { doc: head, plan, pieces: { from, tail: now.slice(from), length: now.length }, pages, orders, settled, fixed, typical: r.typical },
    transfer: [...transfer],
  };
}

/** Nothing the layout of run r reads came since its last one, which is then its layout now:
 *  the same settings and letter size, the first piece missing then still missing, and every
 *  piece that came meanwhile after it (the layout stops at it) and none it reads past that
 *  stop (reach): a number label (a numbered list's text column follows all of its labels
 *  written) and a piece of a line in parts (every part of it is laid out, also after one
 *  stopped; doc.stats counts what is cut in them).  Pieces coming out of order, a third to
 *  a half of them in a shuffled text. */
function unchanged(r, key) {
  const was = r.last;
  if (!was || was.key !== key || r.typical === undefined || r.typical !== was.typical || r.written[was.f]) return false;
  if (!r.reach) {
    r.reach = new Set();
    for (const line of r.plan.lines || []) for (const it of line.items || []) if (it.piece !== undefined && (it.label || line.parts)) r.reach.add(it.piece);
  }
  for (const i of r.dirty) if (i <= was.f || r.reach.has(i)) return false;
  return true;
}

/** The worker's side of one message of the page (start, piece, drop, layout) on its runs:
 *  the answer to a layout and the buffers to hand over with it, else null. */
export function serve(runs, m) {
  if (m.op === 'start') {
    const src = m.from !== null && m.from !== undefined ? runs.get(m.from) : null;
    const written = m.written || (src && m.map ? m.map.map((j) => (j >= 0 ? src.written[j] : undefined)) : []);
    runs.set(m.id, newRun(m.plan, m.opts, written, m.typical));
  } else if (m.op === 'piece') {
    const r = runs.get(m.id);
    if (r) { if (!r.written[m.i]) r.count++; r.written[m.i] = m.w; r.dirty.add(m.i); }
  } else if (m.op === 'drop') runs.delete(m.id);
  else if (m.op === 'layout') {
    const r = runs.get(m.id);
    if (!r) return { msg: { id: m.id, seq: m.seq, gone: true }, transfer: [] };
    const key = JSON.stringify(m.settings);
    if (unchanged(r, key)) {
      // what pack would answer for the same layout: every page, order and piece as sent
      r.dirty.clear();
      const { head, plan, settled, fixed } = r.last, n = r.pieces.length;
      return {
        msg: { id: m.id, seq: m.seq, doc: head, plan, pieces: { from: n, tail: [], length: n }, pages: r.sent.map(() => ({ same: true })), orders: r.orders.map(() => null), settled, fixed, typical: r.typical },
        transfer: [],
      };
    }
    r.dirty.clear();
    const res = layoutRun(r, m.settings), { msg, transfer } = pack(r, res);
    let f = 0;
    while (f < r.plan.pieces.length && r.written[f]) f++;
    r.last = { key, typical: r.typical, f, head: msg.doc, plan: msg.plan, settled: msg.settled, fixed: msg.fixed };
    return { msg: { id: m.id, seq: m.seq, ...msg }, transfer };
  }
  return null;
}

/** The page's side: a worker where module workers run, else the same work here. */
export function createLayouts() {
  const runs = new Map();          // id -> the run here too: the fallback, the kept pieces of an update, a new worker's start
  const last = new Map();          // id -> { pages, orders, pieces } of the last answer
  const waiting = new Map();       // seq -> { resolve, id, settings, writing, timer, at }
  // respawns: workers started again in a row, none of them answering yet; proven: a worker
  // has answered (else one that fails is one that does not run here: no new one)
  let worker = null, seq = 0, respawns = 0, gone = false, spawnable = false, proven = false;
  const local = (id, settings) => layoutRun(runs.get(id), settings);
  const big = (r) => r.count > BIG_PIECES;
  const anyBig = () => { for (const r of runs.values()) if (big(r)) return true; return false; };
  // how long a layout of run r may take (LAYOUT_MS)
  const deadline = (r) => Math.max(limit('layout', LAYOUT_MS), r ? Math.max(LAYOUT_ROUNDS * r.ms, LAYOUT_PIECE_MS * r.count) : 0);
  const quit = () => {
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    worker = null;
  };
  const answer = (e) => {
    const m = e.data, w = waiting.get(m.seq), r = runs.get(m.id);
    if (w) { waiting.delete(m.seq); clearTimeout(w.timer); }
    proven = true; respawns = 0;
    if (m.gone || !r) { if (w) w.resolve(null); return; }
    // what the page holds already: the pages, orders and pieces of the last answer, the plan
    const prev = last.get(m.id) || { pages: [], orders: [], pieces: [] };
    const pages = m.pages.map((p, k) => (p.same ? prev.pages[k] : p));
    const order = m.orders.map((o, k) => o || prev.orders[k]);
    const { from, tail, length } = m.pieces, pieces = prev.pieces.slice(0, from);
    pieces.length = from;
    for (let j = 0; j < tail.length; j++) if (j in tail) pieces[from + j] = tail[j];
    pieces.length = length;
    last.set(m.id, { pages, orders: order, pieces });
    if (m.typical !== undefined) r.typical = m.typical;
    if (w) r.ms = performance.now() - w.at;
    const doc = { ...m.doc, pages, pieces };
    for (const k of m.plan) doc[k] = r.plan[k];
    if (w) w.resolve({ doc, order, settled: m.settled, fixed: m.fixed });
  };
  const post = (s, w) => {
    w.at = performance.now();
    w.timer = setTimeout(() => { if (waiting.get(s) === w) fail('keine Antwort beim Layout'); }, deadline(runs.get(w.id)));
    worker.postMessage({ op: 'layout', id: w.id, seq: s, settings: w.settings });
  };
  const open = () => {
    const wk = new Worker(new URL('./pen.js', import.meta.url), { type: 'module' });
    wk.onmessage = answer;
    wk.onerror = (e) => { if (e && e.preventDefault) e.preventDefault(); note('Worker', `Layout: ${(e && e.message) || 'Fehler'}`); fail(`Worker-Fehler: ${(e && e.message) || 'startet nicht'}`); };
    wk.onmessageerror = () => fail('Nachricht nicht lesbar');
    return wk;
  };
  const fallback = (why) => {       // no worker (any more): what was asked of it is done here
    if (worker) { quit(); decide('layout', 'direkt', why); }
    for (const [s, w] of waiting) { waiting.delete(s); clearTimeout(w.timer); w.resolve(runs.has(w.id) ? local(w.id, w.settings) : null); }
  };
  // a new worker, given every run again: its plan, the pieces the page holds, its letter size;
  // what was asked of the one before is asked again
  const respawn = (why) => {
    respawns++;
    quit();
    try { worker = open(); } catch (e) { worker = null; giveUp(`${why}; startet nicht neu`); return; }
    decide('layout', 'im Hintergrund', `neu gestartet: ${why}`);
    for (const [id, r] of runs) worker.postMessage({ op: 'start', id, plan: r.plan, opts: r.opts, from: null, map: null, written: r.written, typical: r.typical });
    for (const [s, w] of waiting) { clearTimeout(w.timer); post(s, w); }
  };
  // no worker for a big document any more: what was asked is answered as layout() would
  const giveUp = (why) => {
    quit();
    gone = true;
    decide('layout', 'direkt', why);
    for (const [s, w] of waiting) { waiting.delete(s); clearTimeout(w.timer); w.resolve(direct(w.id, w.settings, w.writing)); }
  };
  // laid out here: a big document only while it is not being written or has every piece
  const direct = (id, settings, writing) => {
    const r = runs.get(id);
    if (!r) return null;
    return writing && big(r) && r.count < r.plan.pieces.length ? null : local(id, settings);
  };
  const fail = (why) => {
    if (!worker) return;
    if (!proven) { spawnable = false; fallback(why); }      // none has answered: none runs here
    else if (!anyBig()) fallback(why);
    else if (respawns < RESPAWNS) respawn(why);
    else giveUp(why);
  };
  try {
    worker = open();
    spawnable = true;
    decide('layout', 'im Hintergrund');
  } catch (e) { worker = null; decide('layout', 'direkt', `Worker: ${e && e.name}`); }
  return {
    get offThread() { return !!worker; },
    /** A new run; from / map: the pieces it takes over from run `from` (map[i] its index there, or -1). */
    start(id, plan, opts, { from = null, map = null } = {}) {
      const src = from !== null ? runs.get(from) : null;
      const written = src && map ? map.map((j) => (j >= 0 ? src.written[j] : undefined)) : [];
      runs.set(id, newRun(plan, opts, written));
      last.delete(id);
      if (worker) worker.postMessage({ op: 'start', id, plan, opts, from: src ? from : null, map: src ? map : null });
    },
    piece(id, i, w) {
      const r = runs.get(id);
      if (!r) return;
      if (!r.written[i]) r.count++;
      r.written[i] = w;
      if (worker) worker.postMessage({ op: 'piece', id, i, w });
    },
    written: (id) => (runs.get(id) || { written: [] }).written,
    /** The run laid out with these settings: { doc, order, settled, fixed }, or null.
     *  writing: pieces of it still arrive; then, with no worker left for a big document,
     *  null until it is no longer written (the pages shown stay as they are). */
    layout(id, settings, { writing = false } = {}) {
      const r = runs.get(id);
      if (!r) return Promise.resolve(null);
      // laid out here after a fallback, the document has grown big: a worker again
      if (!worker && !gone && spawnable && big(r)) {
        if (respawns < RESPAWNS) respawn('groß geworden'); else gone = true;
      }
      if (!worker) return Promise.resolve(gone ? direct(id, settings, writing) : local(id, settings));
      return new Promise((resolve) => {
        const s = ++seq, w = { resolve, id, settings, writing, timer: 0, at: 0 };
        waiting.set(s, w);
        post(s, w);
      });
    },
    /** Tests: how long the worker has for a layout of run id now (ms). */
    deadline: (id) => (runs.has(id) ? deadline(runs.get(id)) : null),
    drop(id) { runs.delete(id); last.delete(id); if (worker) worker.postMessage({ op: 'drop', id }); },
  };
}

// As a worker: the runs' layout state; every message one task.
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  const runs = new Map();
  self.onmessage = (e) => {
    const out = serve(runs, e.data);
    if (out) self.postMessage(out.msg, out.transfer);
  };
}
