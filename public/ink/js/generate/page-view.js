// The page mode of Schreiben ("Seite", SPEC 2.5.2): a typed text written onto A4
// pages by several engines at once, shown page by page while it is written, a tap
// on a word writes its piece again, and the pages download as one PDF.
//
// document.js lays out (in the worker of pen.js), render.js draws, pdf.js writes the file;
// all three read the same document object, so the pages on the screen are the pages in the
// PDF.  pen.js also gives the order in which the pen puts a page on paper.
// view.js owns the model and the shared controls (Stil, Lesbarkeit) and hands them in.
import {
  planDocument, pieceSeed, preparePiece, layoutDocument, wordAt, pieceBoxes, typicalSize,
  PAGE, DOC_PAPERS, DOC_SIZES,
} from './document.js';
import { lookColors, drawDocumentPage, BOLD } from './render.js';
import { documentToPDF, pdfFileName } from './pdf.js';
import { createEnginePool, poolSize, STALL_MS } from './engine-client.js';
import { createLayouts, FIRST_PIECES } from './pen.js';
import { PenEntries, bandKey, strokeKey } from './pen-entries.js';
import { parseMarkup, plainText, detectFormat } from './markup.js';
import { unwrapLines } from './unwrap.js';
import { createFormatHelp } from './format-help.js';
import { createEditor } from './editor-tools.js';
import { decide, note as diagNote, limit } from '../diag.js';

// animate: null until the writer sets "Schreiben zeigen" (then: on unless the system asks for less motion)
export const PAGE_DEFAULTS = Object.freeze({ text: '', paper: 'liniert', size: 'mittel', textLayer: true, format: 'auto', unwrap: true, animate: null });
const FORMATS = ['auto', 'markdown', 'latex', 'text'];
const FORMAT_NAMES = { markdown: 'Markdown', latex: 'LaTeX' };
// A region repainted on a page (what a later piece moved or put under the ink) larger than
// this share of the page: the whole page is drawn instead, in one step.
const REGION_MAX = 0.4;
const MAX_PIXELS = 8e6;        // per page canvas
// Drawn pages kept when they scroll away, the ones seen last first: a page dropped is drawn
// again on its way back into view (a Bleistift page: 130 ms in the paint worker).  Three is
// as many as are near the viewport at once anyway, so a document of up to three pages is
// drawn once and scrolling through it draws nothing.
const KEEP_PAGES = 3;
const TAP_MOVE = 10;           // CSS px a tap may move and still count as a tap
const REACH = { touch: 3, pen: 2, mouse: 1.5 };   // mm around a word that still hits it (a finger is wide)
// The pen: points a second at least, the pace of the quick sheet (view.js BASE_PPS).  Three
// engines write about 600 points a second, more than twice that: the pen then goes as fast as
// it must to be done FINISH_S after the last piece, at the engines' measured rate, so that it
// writes evenly instead of racing after each round and resting before the next; once the last
// piece is written, the rest is on the page within FINISH_S.  It gathers speed over SPEEDUP_S.
const PEN_PPS = 260, FINISH_S = 1.8, SPEEDUP_S = 1;
const LOG_MAX = 5000;          // debug: entries of the pen's log kept (a five-page document: about 3 000)

const squash = (s) => s.split('\n').map((l) => l.trim().replace(/\s+/gu, ' ')).join('\n').replace(/\n+$/, '');
/** A parsed text with nothing in it but its words and lines: written as the text itself. */
function plainDoc(doc, text) {
  const plainSpan = (sp) => Object.keys(sp).every((k) => k === 'text');
  return doc.blocks.every((b) => (b.type === 'paragraph' || b.type === 'blank') && b.box == null && (!b.align || b.align === 'left') && (b.lines || []).every((l) => l.every(plainSpan)))
    && squash(plainText(doc)) === squash(text.replace(/^\uFEFF/, ''));
}
/** The words a document writes (for the characters the model cannot write). */
const docText = (doc) => doc.blocks.flatMap((b) => (b.lines || []).map((l) => l.map((sp) => sp.text).join(''))).join('\n');

/**
 * deps: { store, model() -> { entry, info, normalizer } | null, look() -> render.js look,
 * bias() -> number, painter (paint-worker.js: draws the pages), onIdle() (called when
 * nothing is being written any more) }
 */
export function createPageView(deps) {
  const { store, model, look, bias, painter } = deps;
  const $ = (id) => document.getElementById(id);
  const el = {
    stage: $('pg-stage'), pages: $('pg-pages'), empty: $('pg-empty'), pick: $('pg-pick'), redo: $('pg-redo'),
    text: $('pg-text'), write: $('pg-write'), cancel: $('pg-cancel'), restart: $('pg-restart'),
    busy: $('pg-busy'), busyText: $('pg-busy-text'), info: $('pg-info'), bar: $('pg-bar'), fill: $('pg-fill'),
    pdf: $('pg-pdf'), share: $('pg-share'), note: $('pg-note'), chars: $('pg-chars'),
    textLayer: $('pg-textlayer'), detected: $('pg-detected'), unwrap: $('pg-unwrap'), animate: $('pg-animate'), now: $('pg-now'),
    live: $('pg-live'), zoom: $('pg-zoom'), zoomText: $('pg-zoom-text'),
  };
  const P = {
    settings: { ...PAGE_DEFAULTS },
    visible: false, active: false,
    pool: null, poolSha: null,
    run: null,            // { id, token, text, seed, bias, plan, written, version, info, sizeByBias, start, done, cancelled, halt, pen, prev }
    view: null,           // the run whose document is shown (an update shows the one before until its own is laid out)
    doc: null, order: [], settled: 0, phase: 'idle', rewriting: new Set(), pick: null, follow: true, watching: false,
    lay: null, laying: false, again: false, waiters: [], posted: 0,   // the layout worker, one request at a time
    G: null, Gtag: '', shown: [], held: null, cur: null,  // the pen: entries in reading order, what each page shows, the stroke on its way
    frames: [],           // per page: { wrap, canvas, id, key, drawn: Map key -> { n, box } of what is on the canvas, seen }
    near: new Set(), done: new Set(), seen: 0, raf: 0, lastStatus: '',
    message: '', notes: [],   // the note line: a message, and what the marks of the text written could not do
  };
  let token = 0, runs = 0;
  let down = null;             // a press on a page that may be a tap (init)
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // The paint worker lost (paint-worker.js): every page gets its fresh canvas and is drawn
  // again whole, with what the pen has written so far.
  painter.onLost((fresh) => {
    for (const f of P.frames) { f.canvas = fresh.get(f.canvas) || f.canvas; f.key = ''; f.drawn = new Map(); }
    P.done.clear(); P.held = null;
    schedule();
  });

  // ---------- engines ----------

  function ensurePool(m) {
    const sha = m.entry.manifest.sha256;
    if (P.pool && P.poolSha === sha) return P.pool;
    if (P.pool) P.pool.terminate();
    P.pool = createEnginePool(m.entry.manifest, m.entry.buffer, poolSize());
    P.poolSha = sha;
    decide('pool', `${P.pool.size} Worker für Seite`);
    return P.pool;
  }

  /** A newer model: the engines go; written pages stay as they are. */
  function modelChanged() {
    if (P.phase === 'writing' || P.rewriting.size) return;
    if (P.pool) { P.pool.terminate(); P.pool = null; P.poolSha = null; }
  }

  const busy = () => P.phase === 'writing' || P.rewriting.size > 0;

  // A piece the layout flags (a word off the line or far too tall, document.js:
  // preparePiece) gets one more attempt, with a seed derived from its own, and the
  // one with fewer flags is kept.  About 1.5 % of pieces (3 of ~200 test pieces).
  // after: the first attempt goes in after that many pieces queued (engine-client.js: createEnginePool).
  const RETRY_SALT = 0x2545F491;
  async function writeChecked(pool, r, i, seed, first, after) {
    const job = { text: r.plan.pieces[i].text, bias: r.bias };
    const w = preparePiece(await pool.writePiece({ ...job, first, after, seed }), r.info.xhModel);
    if (!w.flags.length) return w;
    r.retried = (r.retried || 0) + 1;
    try {
      const again = preparePiece(await pool.writePiece({ ...job, first: true, seed: (seed ^ RETRY_SALT) >>> 0 }), r.info.xhModel);
      return again.flags.length < w.flags.length ? again : w;
    } catch (e) {
      // stopped: the piece counts as not written, so that "Fortsetzen" writes both attempts
      // again and keeps what a run never paused keeps; failed: the first attempt stands
      if (e && e.cancelled) throw e;
      return w;
    }
  }

  // ---------- layout ----------

  const docSettings = () => ({
    paper: P.settings.paper, size: P.settings.size, textLayer: P.settings.textLayer,
    bias: P.run ? P.run.bias : bias(), seed: P.run ? P.run.seed : 1,
  });

  const layouts = () => P.lay || (P.lay = createLayouts());

  /** Nothing written yet: the empty pages of a plan (or one page), laid out here. */
  function emptyLayout(plan = { paragraphs: [], pieces: [] }) {
    P.doc = layoutDocument(plan, [], docSettings());
    P.order = []; P.settled = 0; P.G = null;
    P.done.clear();
  }

  // While pieces still arrive, a round starts no sooner than a frame, and no sooner than the
  // last round took, after that one ended (laying stays set meanwhile): a round of a long
  // document takes seconds (400 000 characters: 1.5-2 s in Node, about five times that on a
  // phone), and back to back they kept a core busy for the whole run, beside the engines.
  // The pen draws only what is settled, so it waits at most that long more; the round after
  // the last piece is not held back.
  const FRAME_MS = 16;
  let pace = 0, roundEnd = -Infinity, roundMs = 0;
  const pacing = (r) => P.phase === 'writing' && r.done < r.plan.pieces.length;

  /** The pieces written so far laid out again with the current paper and size: in the
   *  layout worker (pen.js), one request at a time; asked for again meanwhile, it runs once
   *  more afterwards with what has come in.  now: not held back (the wait is over). */
  function relayout(now = false) {
    P.stale = false;
    const r = P.run;
    if (!r) { emptyLayout(); flushWaiters(); return; }
    if (P.laying) {
      P.again = true;
      // the last piece came while the next round waited its turn: it starts at once
      if (pace && !pacing(r)) { clearTimeout(pace); pace = 0; P.laying = false; P.again = false; relayout(true); }
      return;
    }
    P.laying = true;
    const wait = now || !pacing(r) ? 0 : roundEnd + Math.max(FRAME_MS, roundMs) - performance.now();
    if (wait > 0) { pace = setTimeout(() => { pace = 0; P.laying = false; P.again = false; relayout(true); }, wait); return; }
    const asked = P.posted, t0 = performance.now();
    // writing: with no layout worker left, a big document is laid out again once it is not
    // (pen.js: direct); a stop, a failed engine and the end of the run each ask again
    layouts().layout(r.id, docSettings(), { writing: P.phase === 'writing' }).then((res) => {
      P.laying = false;
      roundEnd = performance.now(); roundMs = roundEnd - t0;
      if (res && r === P.run) applyLayout(r, res, asked);
      if (P.again) { P.again = false; relayout(); } else flushWaiters();
    });
  }
  const flushWaiters = () => { if (!P.laying && !P.stale) for (const f of P.waiters.splice(0)) f(); };
  /** Resolves once the document shown holds every piece written so far. */
  const laidOut = () => new Promise((res) => { P.waiters.push(res); if (P.stale && !P.laying) relayout(); else flushWaiters(); });

  /** asked: the rewrites posted to the layout before it was asked for this one. */
  function applyLayout(r, res, asked) {
    // an update shows the document before it until its own letter size is fixed
    if (r.prev && P.view !== r && !res.fixed && P.phase === 'writing') return;
    if (P.view !== r) {
      // shown: the run before is never gone back to (writeRest goes back only to a document
      // whose update was not shown yet), so it and its layout let go of their memory now
      if (r.prev) { layouts().drop(r.prev.id); r.prev = null; }
      P.view = r; P.pick = null;
    }
    const had = !!P.G;          // the pen's entries still hold the document before this one
    P.doc = res.doc; P.order = res.order; P.settled = res.settled; P.G = null;
    for (const [i, stamp] of r.redoNext) {
      // a layout asked for before the new ink reached the worker still holds the old ink
      if (stamp > asked) continue;
      r.redoNext.delete(i);
      // a rewritten piece the pen has passed is written by the pen again (what of it stays
      // as it was, a check box before it, stays on the page); one still ahead of it is
      // written in its turn; paused, the piece the pen stands in is written now, whole (else
      // its shown part would vanish until "Fortsetzen"), and the pen goes on after it
      const f = r.pen.frontier, halted = r.halt && P.phase !== 'writing';
      if (!f || i < f.q || (halted && i === f.q)) {
        r.pen.redo.set(i, new Set(had ? entries.passedKeys(i, f) : []));
        if (f && i === f.q) r.pen.frontier = { q: i, k: Infinity };
      } else if (i === f.q) r.pen.frontier = { q: i, k: 0 };
    }
    P.done.clear();
    sync();
    schedule();
  }

  // ---------- drawing ----------

  const dpr = () => window.devicePixelRatio || 1;
  // the column's width, kept from the ResizeObserver: read every frame of the pen, clientWidth
  // would lay the page out each time
  let cssW = 0;
  const cssWidth = () => cssW || (cssW = el.pages.clientWidth);
  const cssPerMm = () => cssWidth() / PAGE.width;
  const lookKey = (l) => [l.pen, l.width, l.scheme, l.ink].join('|');
  /**
   * What a page shows, entry by entry: its highlighter bands, then its strokes (the words'
   * and what is drawn around them), each with a key that is the same for the same ink at the
   * same place in the same style, and a box in device px that holds its ink.  A plain text
   * only ever adds strokes at a page's end; a document also replaces some while it is
   * written (a frame that grows with its box, an underline whose run gets longer, a line in
   * parts that appears at once) and a rewritten piece moves its neighbours and their
   * decorations, so the canvas is compared by keys, not by position.
   */
  function pageItems(page, o) {
    const items = [];
    if (!page) return items;
    const s = o.pw / PAGE.width;
    const pad = 2 * o.look.width * o.doc.geometry.xh * BOLD[o.look.pen] * s + 4;     // the widest pen around the points
    const rect = (x0, y0, x1, y1, d) => [Math.max(0, Math.floor(x0 * s - d)), Math.max(0, Math.floor(y0 * s - d)), Math.min(o.pw, Math.ceil(x1 * s + d)), Math.min(o.ph, Math.ceil(y1 * s + d))];
    const extent = (p, step, d) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < p.length; i += step) { if (p[i] < x0) x0 = p[i]; if (p[i] > x1) x1 = p[i]; if (p[i + 1] < y0) y0 = p[i + 1]; if (p[i + 1] > y1) y1 = p[i + 1]; }
      return rect(x0, y0, x1, y1, d);
    };
    // keys (pen-entries.js): the exact first, middle and last points, so a stroke that moves
    // or changes gets another
    for (const b of page.bands || []) items.push({ band: b, key: bandKey(b), box: extent(b.points, 2, 2) });
    // the box from the points themselves: a word's laid-out box can be narrower than its ink,
    // and a stroke drawn anew only inside a too small box leaves a seam of old ink around it
    page.strokes.forEach((q, i) => {
      if (!q.length) return;
      items.push({ i, key: strokeKey(page, i), box: extent(q, 3, pad) });
    });
    return items;
  }
  // A page's items for one look and width, kept for the pages drawn last (the layout worker
  // hands a page that came out as before back as the same object, and the pen asks every
  // frame); only these pages have any: a long text scrolled through keeps no items of the
  // pages far behind.
  const ITEM_PAGES = 16;
  const itemCache = new Map();
  function itemsOf(page, o) {
    const tag = `${o.pw}|${o.look.pen}|${o.look.width}`;
    let c = page ? itemCache.get(page) : null;
    if (c && c.tag === tag) { itemCache.delete(page); itemCache.set(page, c); return c; }
    c = { tag, list: pageItems(page, o) };
    if (page) {
      itemCache.delete(page);
      itemCache.set(page, c);
      if (itemCache.size > ITEM_PAGES) itemCache.delete(itemCache.keys().next().value);
    }
    return c;
  }

  const meets = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  /** Overlapping boxes joined until none overlap (each is drawn anew once). */
  function disjoint(boxes) {
    const out = boxes.filter((b) => b[2] > b[0] && b[3] > b[1]).map((b) => b.slice());
    for (let joined = true; joined;) {
      joined = false;
      for (let a = 0; a < out.length; a++) {
        for (let b = a + 1; b < out.length; b++) {
          if (!meets(out[a], out[b])) continue;
          const x = out[a], y = out[b];
          out[a] = [Math.min(x[0], y[0]), Math.min(x[1], y[1]), Math.max(x[2], y[2]), Math.max(x[3], y[3])];
          out.splice(b, 1); b = a; joined = true;
        }
      }
    }
    return out;
  }

  // Pages near the viewport (one screen height around it) are drawn; P.done holds the pages
  // whose canvas shows the current document and look, so scrolling past drawn pages runs no
  // drawing at all.
  const frameOf = new WeakMap();      // a page's element -> its index
  const io = typeof IntersectionObserver === 'function' ? new IntersectionObserver((list) => {
    let need = false;
    for (const e of list) {
      const i = frameOf.get(e.target);
      if (i === undefined || !P.frames[i] || P.frames[i].wrap !== e.target) continue;
      if (e.isIntersecting) { P.near.add(i); P.frames[i].seen = ++P.seen; if (!P.done.has(i)) need = true; } else P.near.delete(i);
    }
    if (need) schedule();
  }, { root: el.stage, rootMargin: '100% 0px' }) : null;

  // A page's canvas goes to the painter (in the paint worker: handed over) when it is first
  // drawn: a long text has many pages that are never drawn at all.
  let labels = -1;              // the page count the pages' labels say
  function frames(n) {
    while (P.frames.length < n) {
      const wrap = document.createElement('div');
      wrap.className = 'pg-page';
      const canvas = document.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      wrap.append(canvas);
      el.pages.insertBefore(wrap, el.pick);
      const f = { wrap, canvas, id: `page${P.frames.length}`, key: '', drawn: new Map(), seen: 0, attached: false };
      frameOf.set(wrap, P.frames.length);
      P.frames.push(f);
      if (io) io.observe(wrap); else P.near.add(P.frames.length - 1);
    }
    while (P.frames.length > n) {
      const f = P.frames.pop();
      if (f.attached) painter.run([{ op: 'free', id: f.id }]);
      if (io) io.unobserve(f.wrap);
      f.wrap.remove();
      P.near.delete(P.frames.length); P.done.delete(P.frames.length);
      if (P.held && P.held.page >= P.frames.length) P.held = null;
    }
    if (labels !== n) { labels = n; P.frames.forEach((f, i) => { const t = `Seite ${i + 1} von ${n}`; if (f.label !== t) { f.label = t; f.wrap.setAttribute('aria-label', t); } }); }
    if (el.empty.parentNode !== P.frames[0].wrap) P.frames[0].wrap.append(el.empty);   // the hint sits in the first page's top margin
  }

  function schedule() {
    if (P.raf || !P.visible) return;
    P.raf = requestAnimationFrame((t) => { P.raf = 0; paint(t); });
  }

  // Whole pages in the paint worker at a time: a page drawn whole takes it 115-150 ms
  // (Bleistift), and pages flung past would queue up behind each other (and every answer
  // behind them: paint-worker.js ANSWER_MS).  The others wait for their turn, the nearest
  // first; a frame's small steps (the pen, new strokes) never wait.  Drawn on the main
  // thread, a page is drawn when it is asked for, as always.
  const FLIGHT = 2;
  const draws = { flight: 0, held: false, waiters: [] };    // whole pages sent, not drawn yet; a page held back
  const drawsSettled = () => { for (const w of draws.waiters.splice(0)) w(); };
  function drawn(sent) {
    draws.flight -= sent;
    if (!draws.held) return;
    if (P.visible && P.active) schedule(); else { draws.held = false; drawsSettled(); }
  }
  // painted() (view.js) waits for the pages held back too, and for a frame about to draw.  A
  // hidden tab draws no frame: there it waits for neither (they are drawn once it is shown),
  // and a wait begun before the tab was hidden ends then.
  if (painter.pending) {
    painter.pending(() => (P.visible && P.active && !document.hidden && (draws.held || P.raf) ? new Promise((r) => draws.waiters.push(r)) : null));
    document.addEventListener('visibilitychange', () => { if (document.hidden) drawsSettled(); });
  }

  // ---------- the pen ----------
  //
  // With "Schreiben zeigen" the pages show only what the pen has written: the entries of
  // pen.js penOrder (strokes and bands) in reading order, up to the pen's frontier, a place in
  // that order given as the piece an entry belongs to and how many of that piece's entries
  // came before it (so it stays put when a rewrite or a new paper moves things around).  The
  // entry at the frontier is drawn as far as the pen has got (the quick sheet's hold / unhold:
  // the box under it is kept and put back every frame), and nothing is drawn while its pieces
  // can still move (`settled`).  Pieces kept by an update are there at once; a piece written
  // again after the pen went past it is written by the pen once more (`redo`).  The entries
  // and the pen's place in them: pen-entries.js (P.G: they hold the document shown, null: they
  // take it anew in the next frame).

  const penOf = () => (P.view ? P.view.pen : null);
  const engaged = (pen) => !!pen && (!!pen.frontier || pen.redo.size > 0);
  const penState = (on, kept = null) => ({ frontier: on ? { q: 0, k: 0 } : null, kept, redo: new Map(), used: on, cur: null, last: 0, end: null, v: 0, log: [] });
  const animateOn = () => (P.settings.animate === null ? !reduced.matches : !!P.settings.animate);

  const entries = new PenEntries();
  /** The entries take the document shown (P.G: they hold it), with the points per piece. */
  function takeDoc(doc) {
    entries.update(doc, P.order);
    P.G = entries;
    P.Gppp = doc.placed ? entries.total / doc.placed : 0;
  }
  /** The entry the pen writes next: a rewritten piece first, then the one at the frontier;
   *  null where the next one's pieces are not settled (the pen rests) or nothing is left. */
  const nextEntry = (pen) => entries.next(pen, P.settled);
  function pass(pen, e, now) {
    const rd = pen.redo.get(e.owner);
    if (rd) rd.add(e.key); else entries.pass(pen, e);
    if (pen.log.length < LOG_MAX) pen.log.push([e.p, e.i, e.owner, Math.round(now), e.key]);
  }

  /** Moves the pen on by the time since the last frame; returns { e, pos } for the entry on
   *  its way (pos: points written of it), or null. */
  function penTick(pen, now) {
    const dt = pen.last && !P.paused ? Math.min(0.1, Math.max(0, (now - pen.last) / 1000)) : 0;
    pen.last = now;
    entries.sync(pen, P.settled);
    // what is written but not yet on the page, in points
    let waiting = entries.waiting(pen, P.settled);
    if (pen.cur) waiting -= pen.cur.pos;
    // paused: the stroke on its way is finished and a rewritten piece written, nothing else
    const halt = paused();
    const may = (e) => !halt || pen.redo.has(e.owner) || (!!pen.cur && pen.cur.key === e.key && pen.cur.pos > 0);
    const finishing = !halt && P.phase !== 'writing' && !P.rewriting.size;
    if (!finishing) pen.end = null; else if (pen.end === null) pen.end = now + 1000 * FINISH_S;
    // while the engines write: what waits and what is still to come (at the points per piece
    // laid out so far) spread over the time until the last piece, at the rate measured in
    // this run; at the end, what the deadline asks
    let want = 0;
    const r = P.run, fresh = r ? r.done - r.kept : 0;
    if (finishing) want = waiting / Math.max(dt, (pen.end - now) / 1000);
    else if (r && P.phase === 'writing' && fresh > 0 && r.done < r.plan.pieces.length) {
      const eta = ((now - r.start) / 1000 / fresh) * (r.plan.pieces.length - r.done);
      want = (waiting + Math.max(0, r.plan.pieces.length - P.settled) * P.Gppp) / (eta + FINISH_S);
    } else if (P.phase === 'writing' && r && r.done === r.plan.pieces.length) want = waiting / FINISH_S;
    pen.v = want > pen.v ? pen.v + (want - pen.v) * Math.min(1, dt / SPEEDUP_S) : want;
    const v = Math.max(PEN_PPS, pen.v, finishing ? want : 0);
    let adv = v * dt;
    for (let e = nextEntry(pen); e && adv > 0 && may(e); e = nextEntry(pen)) {
      if (!pen.cur || pen.cur.key !== e.key) pen.cur = { key: e.key, pos: 0 };
      const left = e.pts - pen.cur.pos;
      if (adv < left) { pen.cur.pos += adv; break; }
      adv -= left; pen.cur = null;
      pass(pen, e, now);
    }
    entries.redoDone(pen, P.rewriting);
    const e = nextEntry(pen);
    if (!e || !may(e)) {
      pen.cur = null;
      // nothing more will come: the pen is done, everything laid out is shown
      if (pen.frontier && finishing && !P.laying && !P.stale && !P.run.redoNext.size) { pen.frontier = null; P.finished = true; }
      return null;
    }
    if (!pen.cur || pen.cur.key !== e.key) pen.cur = { key: e.key, pos: 0 };
    return pen.cur.pos >= 1 ? { e, pos: pen.cur.pos } : null;
  }

  /** The pen stops for this run: what is written is shown at once. */
  function penFinish() {
    const pen = penOf();
    if (!engaged(pen)) return;
    pen.frontier = null; pen.redo.clear(); pen.cur = null;
    P.done.clear();
    if (P.phase !== 'writing') unfollow();      // nothing is written live any more: no arrow
    sync();
    schedule();
  }

  /** How the pages are drawn now: device px width, look, colours, and the key of all that. */
  function drawing(doc) {
    const w = cssWidth();
    if (!w) return null;
    const l = look();
    const ratio = Math.min(dpr(), Math.sqrt(MAX_PIXELS / (w * w * (PAGE.height / PAGE.width))));
    const pw = Math.round(w * ratio);
    return { doc, pw, ph: Math.round(pw * PAGE.height / PAGE.width), look: l, colors: lookColors(l), key: [pw, lookKey(l), doc.settings.paper, doc.settings.size].join('#') };
  }

  // Pages whose canvas holds a drawing (f.key set), kept apart so that a frame looks at
  // these and the ones near the view, not at every page of a long text.
  const keyed = new Set();
  function keyedPages() {
    const out = [];
    for (const i of keyed) { if (i < P.frames.length && P.frames[i].key) out.push(i); else keyed.delete(i); }
    return out.sort((a, b) => a - b);
  }
  let workMax = 0;              // the most entries the pen looked at in a frame (debug: pen.work)

  function paint(now = performance.now()) {
    draws.held = false;
    const w0 = entries.work;
    paintFrame(now);
    workMax = Math.max(workMax, entries.work - w0);
    if (!draws.held) drawsSettled();
  }

  function paintFrame(now) {
    if (!P.visible || !P.active) return;
    if (!P.doc) emptyLayout();
    if (P.stale) relayout();
    const doc = P.doc;
    const n = Math.max(1, doc.pages.length);
    frames(n);
    const o = drawing(doc);
    if (!o) return;
    // the pen: what each page shows (null: all of it), and the entry on its way
    const pen = penOf();
    let cur = null, shown = null;
    if (engaged(pen)) {
      if (!P.G) takeDoc(doc);
      cur = penTick(pen, now);
    } else if (!P.G && entries.length) entries.clear();     // they would hold an old document
    if (engaged(pen)) {
      // what the pages near the view and the ones drawn show: any other page is drawn whole
      // once it comes near (P.done only ever holds drawn pages)
      shown = new Array(doc.pages.length);
      const see = (i) => {
        if (i >= doc.pages.length || shown[i]) return;
        const s = shown[i] = entries.shown(pen, P.settled, i), was = P.shown[i];
        if (!was || was.length !== s.length || was.some((v, k) => v !== s[k])) P.done.delete(i);
      };
      for (const i of P.near) see(i);
      for (const i of keyedPages()) see(i);
    } else if (P.shown.length) P.done.clear();
    P.shown = shown || [];
    if (P.finished) { P.finished = false; finished(); }
    // a page the pen left with strokes drawn out of their order is drawn once more whole, so
    // that it is exactly the page drawn without the pen (once the pen is done: a whole
    // Bleistift page holds the paint worker for 130 ms, a stall in the writing)
    // (a kept page away from the view too: scrolling to it should draw nothing)
    const far = [];
    if (!engaged(pen) && pen && pen.used && P.phase !== 'writing' && !P.rewriting.size) {
      for (const i of keyedPages()) { const f = P.frames[i]; if (i < n && f.key === o.key && !f.canon) { f.key = ''; P.done.delete(i); if (!P.near.has(i)) far.push(i); } }
    }
    // the pages on the screen first, then the ones about to come into view
    const mid = el.stage.scrollTop + el.stage.clientHeight / 2;
    const away = (i) => { const f = P.frames[i].wrap; return Math.max(0, f.offsetTop - mid, mid - f.offsetTop - f.offsetHeight); };
    const todo = [...P.near].filter((k) => k < n && !P.done.has(k)).sort((a, b) => away(a) - away(b)).concat(far);
    const steps = [];
    // the box under the stroke on its way goes back before anything else is drawn on its page
    const h = P.held;
    const keepHold = h && cur && h.key === cur.e.key && !todo.includes(h.page) && P.frames[h.page] && P.frames[h.page].key === o.key;
    if (h && !keepHold) { if (P.frames[h.page]) steps.push({ op: 'unhold', id: P.frames[h.page].id, keep: false }); P.held = null; }
    // a whole page near the view waits while FLIGHT of them are on their way to the worker
    const limited = painter.offThread;
    let sent = 0;
    for (const i of todo) {
      if (limited && P.near.has(i) && P.frames[i].key !== o.key && draws.flight + sent >= FLIGHT) { draws.held = true; continue; }
      const s = drawPage(i, o, shown ? shown[i] : null);
      if (s.length && s[0].op === 'size') sent++;
      steps.push(...s);
    }
    if (cur && P.done.has(cur.e.p) && P.frames[cur.e.p].key === o.key) steps.push(...penSteps(cur, o, keepHold));
    P.cur = cur; P.paintedDoc = doc;
    if (sent) { draws.flight += sent; painter.run(steps, () => drawn(sent)); } else painter.run(steps);
    keep();
    el.empty.hidden = !!(P.run && doc.placed) || P.phase === 'writing';
    placeMarks();
    placePick();
    // once a stroke, and about eight times a second while the writer has let go of the view
    const look = performance.now();
    if (!cur || !P.followed || P.followed !== cur.e.key || (!P.follow && P.watching && look - hand.seen > 120)) { P.followed = cur && cur.e.key; hand.seen = look; follow(cur, o); }
    if (engaged(pen) && (paused() ? cur || pen.redo.size > 0 : cur || nextEntry(pen) || (P.phase !== 'writing' && !P.rewriting.size))) schedule();
  }

  /** The stroke on its way: the box under it kept (or put back, keep), then the stroke as far
   *  as the pen has got; a highlighter band as far along its words. */
  function penSteps({ e, pos }, o, keep) {
    const f = P.frames[e.p], page = o.doc.pages[e.p], it = itemsOf(page, o).list[e.k], b = it.box, scale = o.pw / PAGE.width;
    const steps = [];
    if (keep) steps.push({ op: 'unhold', id: f.id, keep: true });
    else { steps.push({ op: 'hold', id: f.id, x: b[0], y: b[1], w: b[2] - b[0], h: b[3] - b[1] }); P.held = { page: e.p, key: e.key }; }
    if (it.band) steps.push({ op: 'sweep', id: f.id, band: it.band, x: (b[0] + (b[2] - b[0]) * Math.min(1, pos / e.pts)) / scale, scale, colors: o.colors });
    else steps.push({ op: 'partial', id: f.id, word: page.strokes[e.i], n: Math.floor(pos), scale, look: o.look, colors: o.colors, xh: o.doc.geometry.xh, style: page.styles ? page.styles[e.i] : null });
    return steps;
  }

  /** The pen is done with the run: everything stays as it is, the following ends. */
  function finished() {
    if (P.phase !== 'writing') { unfollow(); setTimeout(checkArrival, 100); }
    sync();
  }

  /** Bring page i up to date: its new strokes only; where something went or a band came
   *  (ink cannot be taken off a canvas, and a band lies under the ink) that region is drawn
   *  anew, clipped to it, and the new strokes around it; the whole page only for other paper,
   *  pen or size, or when the region is most of the page.  The steps of one page are drawn
   *  together, so the page never shows half a redraw.  vis: the items the pen has written
   *  (null: all).  Returns the steps. */
  function drawPage(i, o, vis = null) {
    const f = P.frames[i];
    const page = o.doc.pages[i];
    const all = itemsOf(page, o).list, items = vis ? all.filter((_, k) => vis[k]) : all;
    const scale = o.pw / PAGE.width, paper = { page: o.doc.page, geometry: o.doc.geometry };
    const pen = { xh: o.doc.geometry.xh, scale, look: o.look, colors: o.colors };
    const ink = (list) => ({ words: list.map((it) => page.strokes[it.i]), ...(page && page.styles ? { styles: list.map((it) => page.styles[it.i]) } : {}) });
    const strokes = (list) => list.filter((it) => !it.band);
    let fresh = f.key !== o.key, added = items, dirty = [];
    if (!fresh) {
      const left = new Map();
      for (const [k, d] of f.drawn) left.set(k, d.n);
      added = [];
      for (const it of items) { const n = left.get(it.key); if (n) left.set(it.key, n - 1); else added.push(it); }
      const gone = [];
      for (const [k, n] of left) if (n) gone.push(f.drawn.get(k).box);
      dirty = disjoint([...gone, ...added.filter((it) => it.band).map((it) => it.box)]);
      // A region grows until it holds all of every stroke and band it meets: a stroke cut
      // by a region's edge is rasterised differently there than when drawn whole (one
      // pixel of a tap-rewrite differed like ink from paper on a 1326 px wide page).
      for (let grew = true; grew;) {
        grew = false;
        for (const d of dirty) {
          for (const { box: q } of items) {
            if (!meets(d, q) || (q[0] >= d[0] && q[1] >= d[1] && q[2] <= d[2] && q[3] <= d[3])) continue;
            d[0] = Math.min(d[0], q[0]); d[1] = Math.min(d[1], q[1]); d[2] = Math.max(d[2], q[2]); d[3] = Math.max(d[3], q[3]);
            grew = true;
          }
        }
        if (grew) dirty = disjoint(dirty);
      }
      if (dirty.reduce((a, b) => a + (b[2] - b[0]) * (b[3] - b[1]), 0) > REGION_MAX * o.pw * o.ph) fresh = true;
      // a plain text redraws its whole page whenever something went, as it always did:
      // a clipped region would change the edge pixels of the ink it cuts
      if (!o.doc.rich && dirty.length) fresh = true;
    }
    const steps = [];
    // canon: the canvas is the page drawn whole (bands, then the strokes in their order)
    if (fresh) {
      if (!f.attached) { painter.attach(f.id, f.canvas); f.attached = true; }
      keyed.add(i);
      // cleared first: the paper ends inside the last device row (297 mm at 663 px: 937.7
      // rows), and paper drawn over paper leaves that row darker than paper drawn once
      steps.push({ op: 'size', id: f.id, w: o.pw, h: o.ph }, { op: 'clear', id: f.id }, { op: 'page', id: f.id, doc: paper, scale, look: o.look, colors: o.colors });
      if (page && page.bands && page.bands.length) { const bands = items.filter((it) => it.band).map((it) => it.band); if (bands.length) steps.push({ op: 'bands', id: f.id, bands, scale, colors: o.colors }); }
      if (page && page.strokes.length) steps.push({ op: 'words', id: f.id, ...ink(strokes(items)), ...pen });
      f.key = o.key;
      f.canon = true; f.top = -1;
    } else {
      // the new strokes first, then every region drawn anew with all it holds, new strokes too
      const more = strokes(added);
      if (more.length) steps.push({ op: 'words', id: f.id, ...ink(more), ...pen });
      for (const d of dirty) {
        const inside = items.filter((it) => meets(d, it.box));
        steps.push({ op: 'region', id: f.id, rect: [d[0], d[1], d[2] - d[0], d[3] - d[1]], doc: paper, bands: inside.filter((it) => it.band).map((it) => it.band), ...ink(strokes(inside)), ...pen });
      }
      if (dirty.length || more.some((it) => it.i < f.top)) f.canon = false;
    }
    for (const it of strokes(added)) f.top = Math.max(f.top, it.i);
    f.drawn = new Map();
    for (const it of items) { const d = f.drawn.get(it.key); if (d) d.n++; else f.drawn.set(it.key, { n: 1, box: it.box }); }
    P.done.add(i);
    return steps;
  }

  /** Pages that scrolled away keep their canvas, KEEP_PAGES in all, the ones seen last
   *  first; the others give their memory back. */
  function keep() {
    const kept = keyedPages().map((i) => ({ f: P.frames[i], i }));
    if (kept.length <= KEEP_PAGES) return;
    kept.sort((a, b) => (P.near.has(b.i) - P.near.has(a.i)) || b.f.seen - a.f.seen);
    for (const { f, i } of kept.slice(KEEP_PAGES)) {
      if (P.near.has(i)) continue;
      painter.run([{ op: 'free', id: f.id }]);
      f.key = ''; f.drawn = new Map();
      P.done.delete(i);
      if (P.held && P.held.page === i) P.held = null;
    }
  }

  // The piece picked for rewriting is marked by boxes laid over the page, blended so that
  // the ink stays on top: picking a word redraws nothing.
  let marksKey = '';
  function placeMarks() {
    const boxes = P.pick && P.doc ? pieceBoxes(P.doc, P.pick.piece) : [];
    const key = JSON.stringify(boxes);
    if (key === marksKey) return;
    marksKey = key;
    for (const m of el.pages.querySelectorAll('.pg-mark')) m.remove();
    const pad = P.doc ? 0.12 * P.doc.geometry.pitch : 0;
    for (const { page, box: [x0, y0, x1, y1] } of boxes) {
      const f = P.frames[page];
      if (!f) continue;
      const m = document.createElement('div');
      m.className = 'pg-mark';
      m.style.cssText = `left:${(100 * (x0 - pad)) / PAGE.width}%;top:${(100 * (y0 - pad)) / PAGE.height}%;width:${(100 * (x1 - x0 + 2 * pad)) / PAGE.width}%;height:${(100 * (y1 - y0 + 2 * pad)) / PAGE.height}%`;
      f.wrap.append(m);
    }
  }

  /** Redraw everything (look, width or theme changed). */
  function redraw() { P.done.clear(); schedule(); pdfFresh(); }

  // The writer scrolling by hand lets go of the following, and the view takes it up again once
  // the line being written is back in view and the hand is off the page: whoever scrolls down
  // to where the pen is, or waits for it at the end of the page, is carried along from there.
  // Meanwhile a round arrow at the lower edge of the view leads back to the pen (as a chat
  // leads back to its newest line), pointing up where the pen is above the view.
  // Listened for only while a run is written, so that scrolling finished pages runs no script.
  const HAND = ['wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'scroll'];
  const HAND_REST = 250;       // ms without a scroll event: a fling has come to rest
  const hand = { down: false, at: 0, seen: 0 };      // a finger is on the page; the last scroll by hand; the last look
  function onHand(e) {
    if (e.type === 'scroll') { if (!P.follow) { hand.at = performance.now(); liveSoon(); } return; }
    hand.at = performance.now();
    if (e.type !== 'wheel') hand.down = e.touches.length > 0;
    if (e.type === 'wheel' || e.type === 'touchmove') P.follow = false;
  }
  function unfollow() { P.follow = false; P.watching = false; for (const t of HAND) el.stage.removeEventListener(t, onHand); live(); }
  function followOn() {
    P.follow = true; hand.down = false;
    if (!P.watching) { P.watching = true; for (const t of HAND) el.stage.addEventListener(t, onHand, { passive: true }); }
    live();
  }

  /** Where the pen is: the page and the box (mm) of the stroke on its way, or of the last word
   *  written without the pen; null where there is none. */
  function penSpot(cur, o) {
    if (cur) {
      const b = itemsOf(P.doc.pages[cur.e.p], o).list[cur.e.k].box, s = o.pw / PAGE.width;
      return { p: cur.e.p, box: [b[0] / s, b[1] / s, b[2] / s, b[3] / s], cur: true };
    }
    if (P.phase === 'writing' && !engaged(penOf())) {
      const p = P.doc.pages.length - 1, page = P.doc.pages[p], last = page && page.words[page.words.length - 1];
      return last ? { p, box: [last.box[0], last.box[1], last.box[2], last.baseline], cur: false } : null;
    }
    return null;
  }
  /** A spot in the stage's scrolled content (CSS px): y its lower edge, x0 x1 its sides. */
  function spotPx(spot) {
    const f = spot && P.frames[spot.p];
    if (!f) return null;
    const k = cssPerMm(), x = el.pages.offsetLeft + f.wrap.offsetLeft, y = el.pages.offsetTop + f.wrap.offsetTop;
    return { y: y + spot.box[3] * k, x0: x + spot.box[0] * k, x1: x + spot.box[2] * k };
  }
  const inView = (q) => {
    const st = el.stage;
    return q.y >= st.scrollTop && q.y <= st.scrollTop + st.clientHeight && q.x1 >= st.scrollLeft && q.x0 <= st.scrollLeft + st.clientWidth;
  };
  /** Something is written live (the engines, or the pen after them), and the view follows it
   *  or waits to: the arrow back to the pen is shown while the view has let go of the pen and
   *  the pen is out of it. */
  const live = () => {
    const q = P.watching && !P.follow && !paused() && P.visible ? spotPx(P.spot) : null;
    const show = !!q && !inView(q) && !gest;
    if (show) {
      const st = el.stage;
      el.live.dataset.dir = q.y < st.scrollTop ? 'up' : q.y > st.scrollTop + st.clientHeight ? 'down' : q.x1 < st.scrollLeft ? 'left' : 'right';
    }
    if (el.live.hidden === show) el.live.hidden = !show;
  };
  let liveRaf = 0;
  const liveSoon = () => { if (!liveRaf) liveRaf = requestAnimationFrame(() => { liveRaf = 0; live(); }); };

  /** Keep the line being written in view while writing (with the pen: the pen's line, also
   *  when it is above the view, as after an update; on zoomed pages also its side), until the
   *  writer scrolls.  jump: the arrow was tapped, the view goes to the pen whatever it shows. */
  function follow(cur, o, jump = false) {
    if (!(P.follow || P.watching) || !P.doc || !P.doc.pages.length) return;
    if (paused()) { live(); return; }        // paused, nothing moves by itself, a word rewritten by a tap neither
    if (gest) return;                        // the pages are being zoomed: the hand leads
    const spot = penSpot(cur, o);
    if (spot) P.spot = spot;
    const q = spotPx(spot || (jump ? P.spot : null));
    if (!q) { live(); return; }
    const st = el.stage, top = st.scrollTop, bottom = top + st.clientHeight, left = st.scrollLeft, right = left + st.clientWidth;
    if (!P.follow) {
      if (!jump && (hand.down || performance.now() - hand.at < HAND_REST || !inView(q))) { live(); return; }
      P.follow = true;
    }
    live();
    const k = cssPerMm(), room = 3 * P.doc.geometry.pitch * k, side = P.doc.geometry.pitch * k;
    let toTop = top, toLeft = left;
    if (q.y + room > bottom) toTop = q.y + room - st.clientHeight;
    else if ((jump || spot.cur) && q.y - room < top) toTop = Math.max(0, q.y - room);
    // zoomed: the stroke's side into view too (a new line brings the view back to its start)
    if (st.scrollWidth > st.clientWidth + 1) {
      if (q.x0 - side < left) toLeft = Math.max(0, q.x0 - side);
      else if (q.x1 + side > right) toLeft = Math.min(q.x0 - side, q.x1 + side - st.clientWidth);
    }
    if (Math.abs(toTop - top) >= 1 || Math.abs(toLeft - left) >= 1) st.scrollTo({ top: toTop, left: toLeft, behavior: reduced.matches ? 'auto' : 'smooth' });
  }

  /** The arrow: the view goes to the pen and follows it again. */
  function jumpToPen() {
    hand.down = false; hand.at = 0;
    P.follow = true;
    const o = P.doc && drawing(P.doc);
    if (o) follow(P.paintedDoc === P.doc ? P.cur : null, o, true);     // a newer layout: the spot kept
    live();
  }

  // ---------- zoom ----------
  //
  // Two fingers on the pages zoom them (and move them with the fingers); a trackpad's pinch
  // or Ctrl + wheel does the same with a mouse.  While the gesture lasts the pages are only
  // scaled on the screen (a CSS transform: nothing is drawn); when it ends the pages take the
  // new width (--pg-zoom), the point under the fingers stays where it is, and the pages are
  // drawn anew, sharp, at the new size (the ResizeObserver: redraw).  Wider than the view the
  // pages scroll sideways too, and the view following the pen keeps its side in view as well.
  const ZOOM_MIN = 0.5, ZOOM_MAX = 4, ZOOM_SNAP = 0.06;  // near 100 %: 100 %
  const WHEEL_REST = 180;      // ms without a zooming wheel event: the zoom is done
  const TAP_AFTER = 350;       // ms after a pinch in which a lifted finger is no tap
  let zoom = 1, gest = null, wheelTimer = 0, noTapUntil = 0;
  const clampZoom = (z) => { const c = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)); return Math.abs(c - 1) < ZOOM_SNAP ? 1 : c; };
  function setZoom(z) {
    zoom = z;
    cssW = 0;                  // the column's width is read anew (the ResizeObserver comes after the next frame)
    el.pages.style.setProperty('--pg-zoom', String(z));
    el.zoomText.textContent = `${Math.round(z * 100)} %`;
    el.zoom.hidden = z === 1;
  }
  /** A gesture starts with its centre at (x, y) (viewport px); by: 'touch', 'gesture', 'wheel'. */
  function gestureStart(x, y, by) {
    const r = el.pages.getBoundingClientRect();
    if (!Number.isFinite(x) || !Number.isFinite(y)) { const b = el.stage.getBoundingClientRect(); x = b.left + b.width / 2; y = b.top + b.height / 2; }
    // the hand zooms: the view lets go of the pen, as when it scrolls (the button keeps it)
    if (by !== 'button' && P.watching) { P.follow = false; hand.at = performance.now(); }
    gest = { by, x, y, fx: x, fy: y, s: 1, raw: 1, dx: 0, dy: 0, sl: el.stage.scrollLeft, st: el.stage.scrollTop };
    down = null;
    el.pages.style.transformOrigin = `${x - r.left}px ${y - r.top}px`;
    el.pages.style.willChange = 'transform';
    live();
  }
  /** s: the scale since the start; (x, y): the centre now. */
  function gestureMove(s, x, y) {
    if (!gest) return;
    gest.s = clampZoom(zoom * s) / zoom;
    if (!(gest.s > 0)) gest.s = 1;
    // a scroll the browser runs meanwhile (a pinch begun after the page already moved with one
    // finger: its moves can no longer be held back) moves the pages already; only the rest here
    gest.fx = x; gest.fy = y;
    gest.dx = x - gest.x + (el.stage.scrollLeft - gest.sl); gest.dy = y - gest.y + (el.stage.scrollTop - gest.st);
    el.pages.style.transform = `translate(${gest.dx}px, ${gest.dy}px) scale(${gest.s})`;
  }
  /** The gesture ends: the pages take the zoom, the point under its centre stays put. */
  function gestureEnd() {
    const g = gest;
    if (!g) return;
    gest = null;
    clearTimeout(wheelTimer);
    noTapUntil = performance.now() + TAP_AFTER;
    const x = g.fx, y = g.fy;
    // the page under the centre (or the nearest), and where on it the centre is
    let best = null;
    for (const f of P.frames) {
      const r = f.wrap.getBoundingClientRect();
      const d = Math.max(0, r.top - y, y - r.bottom);
      if (!best || d < best.d) best = { f, d, u: (x - r.left) / r.width, v: (y - r.top) / r.height };
    }
    el.pages.style.transform = ''; el.pages.style.transformOrigin = ''; el.pages.style.willChange = '';
    const z = clampZoom(zoom * g.s);
    if (z !== zoom) setZoom(z);
    if (best) {
      const r = best.f.wrap.getBoundingClientRect();
      el.stage.scrollLeft += r.left + best.u * r.width - x;
      el.stage.scrollTop += r.top + best.v * r.height - y;
    }
    if (P.watching) hand.at = performance.now();     // the view rests where it was put before it follows again
    live();
  }
  /** Back to 100 %, about the middle of the view (the zoom's button). */
  function resetZoom() {
    const r = el.stage.getBoundingClientRect();
    gestureStart(r.left + r.width / 2, r.top + r.height / 2, 'button');
    gest.s = 1 / zoom;
    gestureEnd();
  }
  const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
  const mid = (a, b) => [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2];
  let pinch0 = 0;
  function onPinchStart(e) {
    if (gest && gest.by === 'touch' && e.touches.length < 2) gestureEnd();   // its end never came (the touched canvas went)
    if (e.touches.length !== 2 || (gest && gest.by !== 'gesture')) return;
    const [a, b] = e.touches;
    if (gest) { gest = null; el.pages.style.transform = ''; }   // Safari's gesture came first: the fingers lead
    gestureStart(...mid(a, b), 'touch');
    pinch0 = dist(a, b) / gest.s;
    P.follow = false;
  }
  function onPinchMove(e) {
    if (!gest || gest.by !== 'touch' || e.touches.length < 2) return;
    if (e.cancelable) e.preventDefault();               // the browser neither pans nor zooms meanwhile
    const [a, b] = e.touches;
    gestureMove(dist(a, b) / pinch0, ...mid(a, b));
  }
  function onPinchEnd(e) { if (gest && gest.by === 'touch' && e.touches.length < 2) gestureEnd(); }
  function onWheelZoom(e) {
    if (!e.ctrlKey) return;                             // a trackpad's pinch comes as Ctrl + wheel
    e.preventDefault();                                 // not the browser's zoom of the whole app
    if (gest && gest.by !== 'wheel') return;
    if (!gest) gestureStart(e.clientX, e.clientY, 'wheel');
    // the scale is gathered unsnapped (each small step of a trackpad counts) and one step of a
    // mouse wheel (about 100 px) zooms about 20 %
    const d = Math.max(-20, Math.min(20, e.deltaY * (e.deltaMode === 1 ? 5 : e.deltaMode === 2 ? 100 : 1)));
    gest.raw = Math.min(ZOOM_MAX / zoom, Math.max(ZOOM_MIN / zoom, gest.raw * Math.exp(-d * 0.01)));
    gestureMove(gest.raw, gest.x, gest.y);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(gestureEnd, WHEEL_REST);
  }
  // Safari: its own pinch (a trackpad on a Mac; on an iPad beside the touches) zooms the pages,
  // never the whole app
  function onGesture(e) {
    e.preventDefault();
    if (e.type === 'gesturestart') { if (!gest) gestureStart(e.clientX, e.clientY, 'gesture'); return; }
    if (!gest || gest.by !== 'gesture') return;
    if (e.type === 'gesturechange') gestureMove(e.scale, e.clientX, e.clientY); else gestureEnd();
  }

  // ---------- tap to rewrite ----------

  /** The "Neu schreiben" bar sits next to the marked piece, under or over it, where
   *  it hides the least of the other words (the margins are often free). */
  function placePick() {
    const pick = P.pick && P.doc ? pieceBoxes(P.doc, P.pick.piece) : [];
    if (!pick.length) { el.pick.hidden = true; return; }
    const b = pick[pick.length - 1];
    const f = P.frames[b.page];
    if (!f) { el.pick.hidden = true; return; }
    const k = cssPerMm();
    el.pick.hidden = false;
    const writing = P.rewriting.has(P.pick.piece);
    el.redo.disabled = writing;
    el.redo.querySelector('span').textContent = writing ? 'schreibt …' : 'Neu schreiben';
    el.redo.classList.toggle('writing', writing);
    const bw = el.pick.offsetWidth / k, bh = el.pick.offsetHeight / k;     // mm
    const pad = 0.12 * P.doc.geometry.pitch, gap = 1.5;
    const others = P.doc.pages[b.page].words.filter((w) => w.piece !== P.pick.piece).map((w) => w.box);
    const clampX = (x) => Math.max(1, Math.min(PAGE.width - bw - 1, x));
    const xs = [clampX((b.box[0] + b.box[2]) / 2 - bw / 2), clampX(b.box[0]), clampX(b.box[2] - bw), 1, PAGE.width - bw - 1];
    const ys = [b.box[3] + pad + gap, b.box[1] - pad - gap - bh].filter((y) => y >= 1 && y + bh <= PAGE.height - 1);
    let best = null;
    for (const y of ys.length ? ys : [b.box[3] + pad + gap]) {
      for (const x of xs) {
        let hidden = 0;
        for (const o of others) hidden += Math.max(0, Math.min(x + bw, o[2]) - Math.max(x, o[0])) * Math.max(0, Math.min(y + bh, o[3]) - Math.max(y, o[1]));
        const away = Math.abs(x + bw / 2 - (b.box[0] + b.box[2]) / 2) / PAGE.width;     // nearer the piece wins a tie
        if (!best || hidden + away < best.score) best = { x, y, score: hidden + away };
      }
    }
    el.pick.style.transform = `translate(${Math.round(best.x * k)}px, ${Math.round(f.wrap.offsetTop + best.y * k)}px)`;
  }

  function choose(piece) {
    P.pick = piece === null || (P.pick && P.pick.piece === piece) ? null : { piece };
    schedule();
  }

  function onTap(e, f) {
    if (!P.doc || !P.run || P.view !== P.run) return;
    const i = P.frames.indexOf(f);
    const r = f.wrap.getBoundingClientRect();
    const k = r.width / PAGE.width;
    const hit = wordAt(P.doc, i, (e.clientX - r.left) / k, (e.clientY - r.top) / k, REACH[e.pointerType] || REACH.mouse);
    choose(hit ? hit.piece : null);
  }

  async function rewrite() {
    const r = P.run;
    if (!P.pick || !r) return;
    const i = P.pick.piece;
    if (P.rewriting.has(i)) return;
    const m = model();
    if (!m) return;
    // A piece of another model would not match its neighbours (size, xh unit).
    if (m.entry.manifest.sha256 !== r.sha) { note('Inzwischen ist ein anderes Modell geladen. Bitte schreib den Text neu.'); return; }
    const pool = ensurePool(m);
    const ver = (r.version[i] || 0) + 1;
    r.version[i] = ver;
    P.rewriting.add(i);
    sync();
    try {
      const w = await writeChecked(pool, r, i, pieceSeed(r.seed, i, ver), true);
      if (r === P.run && r.version[i] === ver) {
        if (!r.written[i]) r.done++;                          // done: the pieces written, counted as they come
        r.written[i] = w;
        layouts().piece(r.id, i, w);
        if (animateOn()) r.redoNext.set(i, ++P.posted);       // the pen writes the new ink, once it is laid out
        relayout();
      }
    } catch (e) {
      if (!e || !e.cancelled) { console.error(e); note('Das Neuschreiben hat nicht geklappt. Bitte versuch es noch einmal.'); }
      if (r.version[i] === ver) r.version[i] = ver - 1;
    }
    P.rewriting.delete(i);
    sync();
    schedule();
    idleCheck();
  }

  // ---------- writing ----------

  // The note line holds a message (an error, "Abgebrochen", a cut paste) and after it what
  // the marks of the text written could not do; either goes without the other.
  // A note is one short sentence; the format it names already stands beside the button.
  const sentence = (s) => { const t = s.replace(/^(Markdown|LaTeX): /, ''); return t.charAt(0).toUpperCase() + t.slice(1) + (/[.…]$/.test(t) ? '' : '.'); };
  const showNote = () => {
    const text = [P.message, ...P.notes].filter(Boolean).map(sentence).join(' ');
    el.note.textContent = text; el.note.hidden = !text;
  };
  const note = (text) => { P.message = text || ''; showNote(); };
  const charsNote = (list) => {
    const set = [...new Set(list)];
    el.chars.textContent = set.length ? `Diese Zeichen kann ich nicht schreiben und lasse sie weg: ${set.slice(0, 8).map((c) => `„${c}“`).join(', ')}${set.length > 8 ? ' …' : ''}` : '';
    el.chars.hidden = !set.length;
  };

  /** What a typed text is written as: the text itself when it has no marks (exactly as
   *  before there were marks) or the choice is 'text', else the document of its marks.
   *  today: what {datum} and \today write. */
  function source(typed, today = new Date()) {
    // The line breaks of a narrower source column come out first (unwrap.js).  Not in a
    // LaTeX text: there a line break is a space already, and a comment ends at one.
    const latex = P.settings.format === 'latex' || (P.settings.format === 'auto' && detectFormat(typed) === 'latex');
    const { text, joined } = P.settings.unwrap && !latex ? unwrapLines(typed) : { text: typed, joined: 0 };
    const flowed = joined ? ['Kopierte Zeilenumbrüche zusammengeführt'] : [];
    if (P.settings.format === 'text') return { text, format: 'text', notes: flowed };
    const doc = parseMarkup(text, P.settings.format, { today });
    const notes = [...flowed, ...doc.notes];
    return plainDoc(doc, text) ? { text, format: 'text', notes } : { text, doc, format: doc.format, notes };
  }

  // a run from the click to its last piece; a second click meanwhile does nothing
  // anew: "Neu schreiben" beside "Fortsetzen", everything anew with a new seed
  let running = false;
  async function write(anew = false) {
    if (running) return;
    running = true;
    try { await run(anew); } catch (e) { stopped(e); } finally { running = false; }
  }

  /** Something threw on the way (the parse or the plan of an odd text, a worker that would
   *  not take the plan): the note and Diagnose say so, and the button works again instead of
   *  doing nothing.  What is written stays; a run that had not begun is not paused. */
  function stopped(e) {
    console.error(e);
    diagNote('Fehler', `Schreiben (Seite): ${e && e.message ? `${e.name || 'Error'}: ${e.message}` : String(e)}`);
    if (P.phase === 'writing') {
      const r = P.run;
      ++token;                   // whatever of it is still on its way is not taken any more
      clearTimeout(stallTimer);
      P.stalled = false;
      if (P.pool) P.pool.cancel();
      if (r) {
        r.cancelled = true;
        // a document shown with pieces missing (a "Fortsetzen" that threw) stays paused
        r.halt = P.view === r && r.done > 0 && r.done < r.plan.pieces.length;
        // an update not shown yet: the document before stays as it was
        if (r.prev && P.view !== r) { try { layouts().drop(r.id); } catch (_) { /* gone with it */ } P.run = r.prev; }
      }
      P.phase = 'idle';
      unfollow();
    }
    letSleep();
    note('Beim Schreiben ist etwas schiefgegangen. Bitte versuch es noch einmal.');
    try { sync(); schedule(); } catch (e2) { console.error(e2); }
    idleCheck();
  }

  // The screen stays on while the engines write (where the browser can keep it on): a long
  // text takes hours, and a phone whose screen goes dark puts the page to sleep with its
  // engines.  Hidden, the browser lets the lock go; shown again while writing, it is asked
  // for again.  Released once nothing is written (done, paused, stopped).  Never throws:
  // without it, or refused (battery saver), the text is written all the same.
  let wake = null, waking = false, wakeHooked = false;
  function stayAwake() {
    try {
      if (!wakeHooked) {
        wakeHooked = true;
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') stayAwake(); });
      }
      if (P.phase !== 'writing' || waking || (wake && !wake.released) || document.visibilityState !== 'visible') return;
      const lock = typeof navigator !== 'undefined' && navigator.wakeLock;
      if (!lock || typeof lock.request !== 'function') return;
      waking = true;
      Promise.resolve().then(() => lock.request('screen')).then((s) => {
        waking = false;
        if (!s) return;
        if (P.phase === 'writing') wake = s;
        else Promise.resolve().then(() => s.release()).catch(() => {});   // done meanwhile
      }, () => { waking = false; });
    } catch (_) { waking = false; }
  }
  function letSleep() {
    const s = wake;
    wake = null;
    if (s && !s.released) Promise.resolve().then(() => s.release()).catch(() => {});
  }

  async function run(anew) {
    const m = model();
    if (!m || P.phase === 'writing') return;
    const how = anew ? 'new' : next();
    if (how === 'continue') { await resume(P.run, m); return; }
    const fresh = (Math.random() * 2 ** 32) >>> 0;      // the seed of a new document, drawn at the click
    const text = textNow();
    const src = source(text);
    P.notes = src.notes;
    note('');
    // only what is written is checked, not the marks around it
    charsNote(m.normalizer.unsupported(src.doc ? docText(src.doc) : src.text));
    await new Promise((res) => setTimeout(res));      // the parse and the plan in tasks of their own
    const plan = planDocument(src.doc || src.text, m.normalizer.normalize);
    if (!plan.pieces.length) {
      note(text.trim() ? 'In diesem Text steht nichts, was ich schreiben kann.' : 'Bitte tippe oder füge zuerst einen Text ein.');
      if (!text.trim()) el.text.focus();
      return;
    }
    const mine = ++token;
    const pool = ensurePool(m);
    if (matchMedia('(pointer: coarse)').matches) el.text.blur();      // the keyboard away: the pages are the thing to watch
    P.pick = null;
    P.rewriting.clear();
    // An update ("Aktualisieren": the text changed since the document shown) keeps the ink of
    // every piece the new plan holds as before: the same text, the n-th of its equal texts,
    // written by the same model with the same Lesbarkeit.  Only the others are written.
    const prev = P.run, sha = m.entry.manifest.sha256;
    const map = plan.pieces.map(() => -1);
    if (how === 'update' && prev.sha === sha && prev.bias === bias()) {
      const old = new Map(), seen = new Map();
      prev.plan.pieces.forEach((p, j) => { if (!old.has(p.text)) old.set(p.text, []); old.get(p.text).push(j); });
      plan.pieces.forEach((p, i) => {
        const n = seen.get(p.text) || 0, j = (old.get(p.text) || [])[n];
        seen.set(p.text, n + 1);
        if (j !== undefined && prev.written[j]) map[i] = j;
      });
    }
    const kept = map.filter((j) => j >= 0).length;
    const on = animateOn();
    P.run = {
      id: ++runs, token: mine, sha, text, format: P.settings.format, doc: src.doc || null,
      seed: kept ? prev.seed : fresh, bias: bias(), plan,
      written: map.map((j) => (j >= 0 ? prev.written[j] : undefined)), version: map.map((j) => (j >= 0 ? prev.version[j] || 0 : 0)), info: m.info,
      sizeByBias: m.entry.manifest.size_by_bias || null, start: performance.now(), done: kept, cancelled: false, workers: pool.size,
      kept, asked: 0, prev: kept ? prev : null, redoNext: new Map(),
      pen: penState(on, kept ? Uint8Array.from(map, (j) => (j >= 0 ? 1 : 0)) : null),
    };
    const r = P.run;
    P.spot = null;
    P.phase = 'writing'; followOn();
    stayAwake();
    sync();
    // the rest in a task of its own: the parse and the plan of a five-page document take
    // 24 and 21 ms the first time (CPU slowed 4x), and with what follows they held the page
    // for 71-86 ms in one task
    await new Promise((res) => setTimeout(res));
    if (!kept) {
      // a new document: its empty pages at once, the pen at the top
      P.view = r;
      emptyLayout(plan);
      el.stage.scrollTop = 0;
    }
    schedule();
    // the document before goes first: it is not shown any more, and it does not stay behind
    // in the layout if the start fails (stopped)
    if (prev && !kept) layouts().drop(prev.id);
    layouts().start(r.id, plan, { gapXh: m.info.gapXh, sizeByBias: r.sizeByBias }, kept ? { from: prev.id, map } : {});
    relayout();
    await writeRest(r, pool, mine);
  }

  /** "Fortsetzen": the paused run goes on where it stopped, with its seed, its layout and its
   *  pen; the engines get the pieces still missing, in text order.  A piece's ink depends only
   *  on its seed and the letter size only on the first pieces, so the document comes out as
   *  the same run never paused. */
  async function resume(r, m) {
    const mine = ++token;
    const pool = ensurePool(m);
    if (matchMedia('(pointer: coarse)').matches) el.text.blur();
    note('');
    // kept: the pieces there before this stretch (the pen's pace and the time left are
    // measured on the ones written now)
    Object.assign(r, { token: mine, halt: false, cancelled: false, dropped: false, start: performance.now(), kept: r.done, asked: 0, workers: pool.size });
    P.phase = 'writing'; followOn();
    stayAwake();
    sync();
    schedule();
    await writeRest(r, pool, mine);
  }

  // A piece that failed twice (the pool tried it on a second engine and replaced a dead one)
  // goes back once into the queue, with its seed: when it comes, its ink is the ink it would
  // have had.  It goes in a few pieces on (AGAIN_AFTER pieces an engine), not at the end: the
  // pages and the pen stop at the first piece missing (pen.js: settledPieces), and at the end
  // of a long text they would stand there for hours while the count went on.  The note says
  // so at once.  Failing again, the run pauses at once, for the same reason (before, it went
  // on with the other pieces and paused only once they were all written).
  const AGAIN_NOTE = 'Ein paar Wörter haben nicht geklappt. Ich versuche sie gleich noch einmal.';
  const AGAIN_AFTER = 2;

  /** The pieces of run r not written yet go to the engines; what is the case afterwards: a
   *  finished document, or a paused one (stopped, or an engine failed). */
  async function writeRest(r, pool, mine) {
    const jobs = [];
    const attempt = (i, after) => writeChecked(pool, r, i, pieceSeed(r.seed, i, 0), false, after);
    const current = () => mine === token && r === P.run && !r.cancelled;
    r.again = 0;                  // pieces put back into the queue, still on their way
    const settle = () => { if (--r.again === 0 && P.message === AGAIN_NOTE) note(''); };
    r.plan.pieces.forEach((p, i) => {
      if (r.written[i] || r.cancelled) return;
      r.asked++;
      jobs.push(attempt(i).catch((e) => {
        if ((e && e.cancelled) || !current() || !pool.size) throw e;
        console.error(e);
        diagNote('Schreiben', `ein Stück ging zweimal nicht (${(e && e.message) || e}), es kommt gleich noch einmal (Seite)`);
        r.again++;
        note(AGAIN_NOTE);
        return attempt(i, AGAIN_AFTER * pool.size).then((w) => { settle(); return w; }, (e2) => {
          // failing again: paused now, with what is written so far (below: failed; its note
          // takes the place of this one)
          if (!(e2 && e2.cancelled) && current()) { r.again--; pool.cancel(); } else settle();
          throw e2;
        });
      }).then((w) => {
        if (mine === token) watchStall(mine, pool);
        if (r !== P.run || r.version[i]) return;            // replaced meanwhile by a rewrite
        // done: the pieces written, counted as they come (counting them all again for every
        // piece took 4.3 s over a run of 400 000 characters)
        if (!r.written[i]) r.done++;
        r.written[i] = w;
        layouts().piece(r.id, i, w);
        // laid out once per frame, not once per piece, and in the layout worker: a five-page
        // document takes 14-23 ms (Node) to lay out, and 3-4 engines often finish within the
        // same frame
        P.stale = true;
        sync();
        schedule();
      }));
    });
    watchStall(mine, pool);
    const outcome = await Promise.allSettled(jobs);
    clearTimeout(stallTimer);
    if (mine !== token) return;
    if (P.stalled) {
      // an engine stopped answering: "Fortsetzen" starts with new ones
      P.stalled = false;
      note('');
      pool.terminate();
      if (P.pool === pool) { P.pool = null; P.poolSha = null; }
    }
    const failed = outcome.find((o) => o.status === 'rejected' && !(o.reason && o.reason.cancelled));
    if (r.prev && (failed || r.cancelled) && P.view !== r) {
      // an update stopped before anything of it is shown: the document before it stays as it
      // was (once shown, the new document stays and is paused like any other)
      if (failed) { console.error(failed.reason); pool.terminate(); if (P.pool === pool) { P.pool = null; P.poolSha = null; } }
      note(failed ? 'Beim Aktualisieren ist etwas schiefgegangen. Die Seiten bleiben, wie sie waren.' : 'Angehalten. Die Seiten bleiben, wie sie waren.');
      layouts().drop(r.id);
      P.run = r.prev;
      if (P.view !== r.prev) {
        P.view = r.prev; P.pick = null;
        if (r.prev.shown) { ({ doc: P.doc, order: P.order, settled: P.settled } = r.prev.shown); P.G = null; P.done.clear(); }
      }
      P.phase = 'idle';
      letSleep();
      unfollow();
      P.stale = true;
      relayout();
      sync();
      schedule();
      idleCheck();
      return;
    }
    if (failed) {
      // A piece failed twice, and again once put back (the pool already retried it and
      // replaced dead engines): stop, and start the next run with fresh engines.
      console.error(failed.reason);
      diagNote('Schreiben', `ein Stück ging auch beim neuen Versuch nicht (${(failed.reason && failed.reason.message) || failed.reason}), angehalten (Seite)`);
      pool.terminate();
      if (P.pool === pool) { P.pool = null; P.poolSha = null; }
      note('Beim Schreiben ist etwas schiefgegangen. Was bis dahin geschrieben ist, bleibt stehen.');
    } else if (r.cancelled && r.dropped) note('Das Neuschreiben ist abgebrochen.');
    // stopped or failed with pieces missing: paused, "Fortsetzen" writes them
    r.halt = (!!failed || r.cancelled) && r.done < r.plan.pieces.length;
    if (r.prev) { layouts().drop(r.prev.id); r.prev = null; }
    r.ms = performance.now() - r.start;
    P.phase = 'idle';
    letSleep();
    // with the pen, the view follows it to its end; stopped or failed: is the paint worker
    // still answering?  (paint-worker.js: ask)
    if (!engaged(r.pen)) { unfollow(); setTimeout(failed || r.cancelled ? () => painter.flush() : checkArrival, 300); }
    relayout();
    sync();
    schedule();
    save();
    idleCheck();
  }

  let stallTimer = 0;
  /** No piece finished and no word from the engines for STALL_MS (view.js): the note says so;
   *  "Anhalten" is the way out. */
  function watchStall(mine, pool, wait = limit('stall', STALL_MS)) {
    clearTimeout(stallTimer);
    // the note before the stall comes back (a piece put back still on its way: writeRest)
    if (P.stalled) { P.stalled = false; note(P.run && P.run.again > 0 ? AGAIN_NOTE : ''); }
    stallTimer = setTimeout(() => {
      if (mine !== token || P.phase !== 'writing') return;
      const quiet = Date.now() - pool.heard;
      if (quiet < limit('stall', STALL_MS)) { watchStall(mine, pool, limit('stall', STALL_MS) - quiet); return; }
      P.stalled = true;
      diagNote('Schreiben', `seit ${Math.round(limit('stall', STALL_MS) / 1000)} s kein Stück fertig und keine Antwort vom Modell (Seite)`);
      note('Das Schreiben kommt nicht voran. Halte an und versuch es noch einmal.');
    }, limit('stall', STALL_MS));
  }

  // Once a visit, after the first document is written out and the pen is done: do the paint
  // worker's frames reach the first page (paint-worker.js: verify)?
  let arrived = false;
  function checkArrival() {
    if (!painter.offThread) return;
    if (arrived) { painter.flush(); return; }     // still answering? (paint-worker.js: ask)
    if (!P.visible || !P.active || P.phase === 'writing' || !P.done.has(0)) return;
    arrived = true;
    painter.verify(['page0']).then((r) => { if (r === 'unsure') arrived = false; });   // redrawn meanwhile: after the next text
  }

  function cancel() {
    if (!busy()) return;
    if (P.run) { P.run.cancelled = true; if (P.rewriting.size) P.run.dropped = true; }
    if (P.pool) P.pool.cancel();
  }

  function idleCheck() { if (!busy() && deps.onIdle) deps.onIdle(); }

  // ---------- status ----------

  const textNow = () => String(el.text.value || '').replace(/\r\n?/g, '\n');
  /** A document is shown and its text has changed since: "Aktualisieren" writes what changed. */
  const updating = () => !!(P.run && P.view === P.run && P.doc && P.doc.placed > 0 && (textNow() !== P.run.text || P.settings.format !== P.run.format));
  /** The run shown was stopped (or an engine failed) with pieces missing. */
  const paused = () => !!(P.run && P.run.halt && P.phase !== 'writing' && P.view === P.run);
  /** What the main button does: 'continue' a paused document ("Fortsetzen"), 'update' a shown
   *  one whose text changed ("Aktualisieren"), else 'new'.  A paused document whose model or
   *  Lesbarkeit changed is written anew: the ink cannot be mixed. */
  function next() {
    const r = P.run, m = model();
    if (paused() && !(m && r.sha === m.entry.manifest.sha256 && r.bias === bias())) return 'new';
    if (updating()) return 'update';
    return paused() && textNow() === r.text && P.settings.format === r.format ? 'continue' : 'new';
  }

  function sync() {
    const writing = P.phase === 'writing';
    const r = P.run, doc = P.doc;
    el.write.hidden = writing; el.cancel.hidden = !writing;
    el.write.disabled = writing || !model();
    if (!writing) el.write.textContent = { continue: 'Fortsetzen', update: 'Aktualisieren', new: 'Schreiben' }[next()];
    if (el.restart) el.restart.hidden = writing || !paused() || next() === 'new';   // no twin of "Schreiben"
    const pen = penOf();
    if (el.now) el.now.hidden = !(engaged(pen) && pen.frontier && P.settled > 0);
    const pages = doc ? doc.pages.length : 0;
    const canSave = !writing && pages > 0 && !!r && doc.placed > 0;
    pdfTools(canSave);
    el.busy.hidden = !writing;
    el.bar.hidden = !writing;
    let info = '';
    if (writing) {
      const total = r.plan.pieces.length;
      // [text, shown on a phone too]: the narrow form keeps to one line beside the tools
      const parts = [['schreibt … ', false], [`${r.done} von ${total}`, true]];
      if (pages > 1) parts.push([` · Seite ${pages}`, false]);
      // the rate is measured: only once every engine has finished a piece does it mean anything
      // (an update: on the pieces written in this run, not the ones kept)
      const fresh = r.done - r.kept;
      if (fresh >= Math.min(r.asked, r.workers) && fresh > 0 && r.done < total) {
        const s = ((performance.now() - r.start) / fresh) * (total - r.done) / 1000;
        // from 75 minutes on in hours, in the words of the training's time left (training/state.js:
        // duration): a long text takes hours, and "noch etwa 390 Min." says little
        const min = s / 60;
        const left = min < 75 ? `${Math.max(1, Math.round(min))} Min.` : min < 105 ? 'eineinhalb Stunden' : min < 150 ? 'zwei Stunden' : `${Math.round(min / 60)} Stunden`;
        if (s < 50) parts.push([' · noch unter 1 Min.', true]);
        else parts.push([' · noch ', true], ['etwa ', false], [left, true]);
      }
      el.busyText.replaceChildren(...parts.map(([t, short]) => { const e = document.createElement('span'); e.textContent = t; if (!short) e.className = 'pg-long'; return e; }));
      el.fill.style.width = `${(100 * r.done) / total}%`;
    } else if (paused()) {
      info = `Angehalten · ${r.done} von ${r.plan.pieces.length}`;
    } else if (r && doc && doc.placed) {
      info = `${pages === 1 ? '1 Seite' : `${pages} Seiten`} · Ein Wort antippen, um es neu schreiben zu lassen.`;
    }
    el.info.textContent = info;
    el.info.hidden = !info;
    if (deps.onStatus) deps.onStatus(writing || !!info);
    placePick();
    live();
  }

  // ---------- PDF ----------

  function title() {
    const r = P.run, d = r && r.doc;
    // a document: its first heading (the title of a header line, not its date), else its first line
    const head = d && d.blocks.find((b) => b.type === 'heading');
    const text = head ? head.lines[0].filter((sp) => !sp.body).map((sp) => sp.text).join('') : d ? plainText(d) : (r && r.text) || '';
    const line = text.split('\n').map((s) => s.trim()).find(Boolean) || 'Handschrift';
    const chars = [...line];                          // by characters: never half an emoji
    return chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : line;
  }

  // One PDF at a time: it is made page by page (pdf.js), the tool tapped counts the pages,
  // both tools wait meanwhile (and a tap then does nothing).  The file is kept for the
  // document, look, text layer and title it was made of, so "Teilen" after "PDF herunterladen"
  // (or the tap after a slow build) does not make it again; a newer document lets it go.
  // Sharing needs the tap's activation, which Chromium keeps for about 5 s: a longer build (a
  // 40 000-character Füller text took 7 s on a desktop, a phone is about four times slower)
  // does not share but turns "Teilen" into "PDF teilen", which shares the file at the next
  // tap.  Chromium also shares at most 50 MB of files (an A4 page is 330-490 KB of PDF): a
  // larger file is not offered, the note says so and points to the download.
  const SHARE_MAX = 50 * 1024 * 1024;
  function pdfState() { return P.pdf || (P.pdf = { build: null, file: null, ready: false }); }
  /** What the file depends on besides the document and its title. */
  function pdfKind() { return JSON.stringify([look(), P.settings.textLayer]); }
  /** The document a kept file was made of, without keeping that document alive. */
  function held(doc) { return typeof WeakRef === 'function' ? new WeakRef(doc) : { deref: () => doc }; }

  /** A PDF tool's words: its own (long null), or a state ("PDF … 3 / 40", "PDF teilen") with a
   *  short form for a phone, where the tools show little more than their icons. */
  function toolSays(btn, long, short = long) {
    let state = [...btn.children].filter((c) => c.dataset.state);
    if (long == null) {
      for (const c of state) c.remove();
      for (const c of btn.children) if (c.matches('.pg-long, .pg-short')) c.hidden = false;
      if ('label' in btn.dataset) { if (btn.dataset.label) btn.setAttribute('aria-label', btn.dataset.label); else btn.removeAttribute('aria-label'); delete btn.dataset.label; }
      return;
    }
    if (!state.length) {
      if (!('label' in btn.dataset)) btn.dataset.label = btn.getAttribute('aria-label') || '';
      for (const c of btn.children) if (c.matches('.pg-long, .pg-short')) c.hidden = true;
      state = ['pg-long', 'pg-short'].map((cls) => Object.assign(document.createElement('span'), { className: cls }));
      for (const c of state) { c.dataset.state = '1'; btn.append(c); }
    }
    state[0].textContent = long; state[1].textContent = short;
    btn.setAttribute('aria-label', long);
  }

  /** The PDF tools as sync() leaves them: off while nothing can be saved or a PDF is being
   *  made. */
  function pdfTools(canSave) {
    pdfFresh();
    el.pdf.disabled = el.share.disabled = !canSave || !!pdfState().build;
  }

  /** A file kept for another document, look or text layer goes, and "PDF teilen" with any
   *  file gone (the tap it asks for would make a new one) or while the pages are written anew
   *  (sync(); redraw(), which a new look calls; the text layer's switch). */
  function pdfFresh() {
    const st = pdfState(), f = st.file;
    if (f && (f.doc.deref() !== P.doc || f.kind !== pdfKind())) st.file = null;
    if (st.ready && (!st.file || P.phase === 'writing')) shareReady(false);
  }

  /** The PDF of the document shown: the file kept when it is of the same document, look, text
   *  layer and title, else made now.  btn: the tool tapped, which counts the pages. */
  function pdfFile(btn) {
    const st = pdfState();
    if (st.build) return st.build;
    st.build = Promise.resolve().then(async () => {
      await laidOut();             // the last piece may still be on its way back from the layout
      const doc = P.doc, kind = pdfKind(), name = title(), kept = st.file;
      if (kept && kept.doc.deref() === doc && kept.kind === kind && kept.title === name) return kept;
      st.file = null;              // gone before the next one is made
      const date = new Date();
      const blob = await documentToPDF(doc, {
        look: look(), title: name, date, textLayer: P.settings.textLayer,
        onPage: (k, n) => toolSays(btn, `PDF … ${k} / ${n}`, `${k} / ${n}`),
      });
      st.file = { doc: held(doc), kind, title: name, blob, name: pdfFileName(date) };
      return st.file;
    }).finally(() => { st.build = null; toolSays(btn, null); sync(); });
    if (btn === el.share) st.ready = false;      // its words now count the pages
    toolSays(btn, 'PDF …', '…');
    el.pdf.disabled = el.share.disabled = true;
    return st.build;
  }

  async function downloadPdf() {
    if (!P.doc || !P.doc.placed || P.phase === 'writing' || pdfState().build) return;   // a tap while a PDF is made: nothing more
    try {
      const { blob, name } = await pdfFile(el.pdf);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.append(a); a.click(); a.remove();
      // a large file may be saved late (a download sheet that asks first): its address stays a minute
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch (e) { console.error(e); if (deps.toast) deps.toast('Das PDF konnte nicht erstellt werden.'); }
  }

  /** "Teilen" as "PDF teilen" (on): the file is ready, the next tap shares it. */
  function shareReady(on) {
    const st = pdfState();
    if (st.ready === on) return;
    st.ready = on;
    toolSays(el.share, on ? 'PDF teilen' : null);
  }

  /** A file made after the tap's activation ran out: "PDF teilen" shares it at the next tap,
   *  if it is still the file of what is shown (the document, look or text layer may have
   *  changed meanwhile, or the pages are being written anew: the next tap makes it anew). */
  function shareLater(f) {
    pdfFresh();
    if (pdfState().file === f && P.phase !== 'writing') {
      shareReady(true);
      if (deps.toast) deps.toast('Das PDF ist fertig. Zum Teilen „PDF teilen“ antippen.', 6000);
    } else if (deps.toast) deps.toast('Die Seite hat sich geändert, während das PDF entstand. Zum Teilen noch einmal „Teilen“ antippen.', 6000);
  }

  async function sharePdf() {
    if (!P.doc || !P.doc.placed || P.phase === 'writing' || pdfState().build) return;   // a tap while a PDF is made: nothing more
    const tapped = performance.now();
    let f;
    try { f = await pdfFile(el.share); } catch (e) { console.error(e); if (deps.toast) deps.toast('Das PDF konnte nicht erstellt werden.'); return; }
    shareReady(false);
    if (f.blob.size > limit('shareBytes', SHARE_MAX)) {
      const mb = f.blob.size / 1048576;
      const size = mb < 1 ? `${Math.ceil(f.blob.size / 1024)} KB` : `${mb < 10 ? mb.toLocaleString('de-DE', { maximumFractionDigits: 1 }) : Math.round(mb)} MB`;
      const text = `Das PDF ist mit ${size} zu groß zum Teilen. Herunterladen geht immer.`;
      note(text);
      if (deps.toast) deps.toast(text, 6000);
      return;
    }
    // the tap's activation has run out while the file was made: the next tap shares it
    const ua = navigator.userActivation;
    if (ua && !ua.isActive) { shareLater(f); return; }
    try {
      await navigator.share({ files: [new File([f.blob], f.name, { type: 'application/pdf' })], title: f.title });
    } catch (e) {
      if (e && e.name === 'AbortError') return;        // the share sheet was closed
      // a browser that does not say whether the tap still counts: refused after a long build
      if (e && e.name === 'NotAllowedError' && !ua && performance.now() - tapped > 1000) { shareLater(f); return; }
      console.error(e);
      if (deps.toast) deps.toast('Teilen hat nicht geklappt. Herunterladen geht immer.');
    }
  }

  const canShareFiles = () => {
    try { return !!(navigator.canShare && navigator.share && navigator.canShare({ files: [new File(['%PDF'], 'x.pdf', { type: 'application/pdf' })] })); } catch (_) { return false; }
  };

  // ---------- settings ----------

  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const { paper, size, textLayer, format, unwrap, animate } = P.settings;
      store.kvSet('page', { text: el.text.value, paper, size, textLayer, format, unwrap, ...(animate === null ? {} : { animate }) }).catch(() => {});
    }, 300);
  }

  /** paper / size: the written pieces are laid out again, nothing is written. */
  function set(key, value) {
    if (key === 'paper' && DOC_PAPERS.includes(value)) P.settings.paper = value;
    else if (key === 'size' && DOC_SIZES.includes(value)) P.settings.size = value;
    else return;
    save();
    relayout();
    sync();
    schedule();
  }

  // The field has no length limit.  A text longer than this is long: it is not laid out
  // whole to size the field, and its format is read beside the page (detect).
  const LONG_TEXT = 20000;
  // Spell checking reads a very long text again and again: off above this, on again below.
  const SPELL_MAX = 100000;
  const spell = () => { const on = el.text.value.length <= SPELL_MAX; if (el.text.spellcheck !== on) el.text.spellcheck = on; };
  // Beside the pages the field fills its column whatever height it is given (styles.css:
  // height auto !important), so there is nothing to measure.  A long text stands at the
  // field's highest anyway (its max-height, or the large field's own height), and is not
  // laid out whole only to learn that.
  const wideField = matchMedia('(min-width: 900px)');
  function autosize() {
    if (!P.visible || !P.active || wideField.matches) return;
    if (el.text.value.length > LONG_TEXT) { el.text.style.height = '10000px'; return; }
    el.text.style.height = 'auto';
    el.text.style.height = `${el.text.scrollHeight + 2}px`;
  }

  // Beside the counter: the format the text will be read as ("Markdown", "LaTeX"; nothing
  // for a plain text or the choice 'text'), read again a moment after typing stops.  The
  // answer is kept with the text and the settings it was read for: the same again costs
  // nothing.  A long text is read beside the page (format-worker.js, the same reading as
  // source()), so that no pause in typing holds the page (400 000 characters: half a second
  // on a slow phone); an answer that comes after the text or the settings changed is kept
  // but not shown.  Without the worker it is read here, once the page is idle.
  let detectTimer = null, detected = null, reader = null;
  const detectShow = (f) => { el.detected.textContent = FORMAT_NAMES[f] || ''; };
  const detectNow = (q) => el.text.value === q.text && P.settings.format === q.format && P.settings.unwrap === q.unwrap;
  function detect() {
    clearTimeout(detectTimer);
    if (!el.detected) return;
    const q = { text: String(el.text.value || ''), format: P.settings.format, unwrap: P.settings.unwrap };
    if (detected && detected.text === q.text && detected.format === q.format && detected.unwrap === q.unwrap) { detectShow(detected.f); return; }
    if (q.text.length > LONG_TEXT) { readFar(q); return; }
    const f = q.text.trim() ? source(q.text).format : 'text';
    detected = { ...q, f };
    detectShow(f);
  }
  function readAnswer(q, f) {
    detected = { ...q, f };
    if (detectNow(q)) detectShow(f);
  }
  const whenIdle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 50));
  function readHere(q) { whenIdle(() => { if (detectNow(q)) readAnswer(q, q.text.trim() ? source(q.text).format : 'text'); }); }
  // one question at a time in the worker; of those asked meanwhile only the newest waits
  function readFar(q) {
    if (reader === null) {
      try {
        const worker = new Worker(new URL('./format-worker.js', import.meta.url), { type: 'module' });
        const r = reader = { worker, busy: null, next: null };
        const fail = (e) => {
          if (e && e.preventDefault) e.preventDefault();
          worker.onmessage = worker.onerror = worker.onmessageerror = null;
          worker.terminate();
          reader = false;
          for (const x of [r.busy, r.next]) if (x) readHere(x);
        };
        worker.onmessage = (e) => {
          const x = r.busy, f = e.data && e.data.format;
          r.busy = null;
          if (x) { if (typeof f === 'string') readAnswer(x, f); else readHere(x); }
          readNext();
        };
        worker.onerror = fail;
        worker.onmessageerror = fail;
      } catch (_) { reader = false; }
    }
    if (!reader) { readHere(q); return; }
    reader.next = q;
    readNext();
  }
  function readNext() {
    if (!reader || reader.busy || !reader.next) return;
    reader.busy = reader.next; reader.next = null;
    reader.worker.postMessage(reader.busy);
  }
  // a longer text waits longer: one reading of 40 000 characters takes about 10 ms (Node),
  // of 400 000 about 100 ms, there in the worker
  const detectSoon = () => { clearTimeout(detectTimer); detectTimer = setTimeout(detect, el.text.value.length > 5000 ? 1000 : 250); };

  async function init() {
    try {
      const v = await store.kvGet('page', null);
      if (v && typeof v === 'object') {
        // (spell checking set first: a long text is not read by it at all)
        if (typeof v.text === 'string') { el.text.spellcheck = v.text.length <= SPELL_MAX; el.text.value = v.text; }
        if (DOC_PAPERS.includes(v.paper)) P.settings.paper = v.paper;
        if (DOC_SIZES.includes(v.size)) P.settings.size = v.size;
        P.settings.textLayer = v.textLayer !== false;
        if (FORMATS.includes(v.format)) P.settings.format = v.format;
        P.settings.unwrap = v.unwrap !== false;
        if (typeof v.animate === 'boolean') P.settings.animate = v.animate;
      }
    } catch (_) { /* defaults */ }
    // the editor asks at every Enter, Tab and tool: the same text is looked at once
    let seen = null;
    const textFormat = () => { const t = el.text.value; if (!seen || seen.t !== t) seen = { t, f: detectFormat(t) }; return seen.f; };
    const editor = createEditor({ text: el.text, root: $('gen'), format: () => (P.settings.format === 'auto' ? textFormat() : P.settings.format), note });
    const help = createFormatHelp({
      text: el.text,
      getFormat: () => P.settings.format,
      setFormat: (f) => { if (FORMATS.includes(f)) { P.settings.format = f; save(); detect(); editor.refresh(); sync(); } },
      onText: () => { spell(); autosize(); save(); detect(); sync(); },
    });
    help.refresh();
    detect();
    el.textLayer.checked = P.settings.textLayer;
    if (el.unwrap) el.unwrap.checked = P.settings.unwrap;
    // "Schreiben zeigen": off (or the system's wish for less motion) shows each piece whole as
    // it comes, as before; switched off while the pen writes, the rest is there at once
    el.animate.checked = animateOn();
    reduced.addEventListener('change', () => { if (P.settings.animate === null) el.animate.checked = animateOn(); });
    el.animate.addEventListener('change', () => { P.settings.animate = el.animate.checked; save(); if (!el.animate.checked) penFinish(); });
    el.now.addEventListener('click', penFinish);
    el.share.hidden = !canShareFiles();
    el.write.addEventListener('click', () => write());
    if (el.restart) el.restart.addEventListener('click', () => write(true));
    // Lesbarkeit is read when writing starts: a paused document written with another can only
    // be written anew, and the button says so
    if ($('gen-bias')) $('gen-bias').addEventListener('input', () => setTimeout(sync));
    // "Anhalten" takes the place of "Fortsetzen": the second click of a double tap is not a pause
    el.cancel.addEventListener('click', (e) => { if (e.detail < 2) cancel(); });
    el.text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); write(); } });
    // Typing clears the message.  One edit of many lines can fire an input event per line,
    // all in one task (Chromium does, for a multi-line text a keyboard puts in: 1 800 events
    // for 100 000 characters): the field is sized and the buttons set at the first and once
    // more after the last, not at each (each of them reads the whole text).
    let inputLater = 0, inputMore = false;
    const afterInput = () => { spell(); autosize(); detectSoon(); sync(); };
    el.text.addEventListener('input', () => {
      note('');
      save();
      if (inputLater) { inputMore = true; return; }
      afterInput();
      inputLater = setTimeout(() => { inputLater = 0; if (inputMore) { inputMore = false; afterInput(); } });
    });
    el.pdf.addEventListener('click', downloadPdf);
    el.share.addEventListener('click', sharePdf);
    el.redo.addEventListener('click', rewrite);
    el.textLayer.addEventListener('change', () => { P.settings.textLayer = el.textLayer.checked; save(); pdfFresh(); });
    if (el.unwrap) el.unwrap.addEventListener('change', () => { P.settings.unwrap = el.unwrap.checked; save(); detect(); });
    // A tap is a short press that hardly moves (a scroll with the finger is not a tap); a
    // second finger makes it a pinch, and a finger lifted just after a pinch is no tap either.
    el.pages.addEventListener('pointerdown', (e) => {
      const f = P.frames.find((x) => x.wrap.contains(e.target));
      down = f && e.isPrimary && !gest && performance.now() > noTapUntil ? { f, x: e.clientX, y: e.clientY } : null;
    });
    el.pages.addEventListener('pointerup', (e) => {
      if (!down || gest || performance.now() < noTapUntil || Math.hypot(e.clientX - down.x, e.clientY - down.y) > TAP_MOVE) { down = null; return; }
      const f = down.f; down = null;
      onTap(e, f);
    });
    el.pages.addEventListener('pointercancel', () => { down = null; });
    // zoom: two fingers, a trackpad's pinch, Ctrl + wheel; the arrow back to the pen
    el.stage.addEventListener('touchstart', onPinchStart, { passive: true });
    el.stage.addEventListener('touchmove', onPinchMove, { passive: false });
    el.stage.addEventListener('touchend', onPinchEnd, { passive: true });
    el.stage.addEventListener('touchcancel', onPinchEnd, { passive: true });
    el.stage.addEventListener('wheel', onWheelZoom, { passive: false });
    for (const t of ['gesturestart', 'gesturechange', 'gestureend']) el.stage.addEventListener(t, onGesture, { passive: false });
    el.zoom.addEventListener('click', resetZoom);
    el.live.addEventListener('click', jumpToPen);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && P.pick && P.active) choose(null); });
    let lastW = 0;
    new ResizeObserver(() => { const w = cssW = el.pages.clientWidth; if (w !== lastW) { lastW = w; redraw(); } }).observe(el.pages);
    sync();
  }

  /** Page i drawn whole on the main thread at the size of its canvas (tests: what an
   *  incremental drawing must equal); shown: only what the pen has written so far, and
   *  the box of the stroke on its way ([x0, y0, x1, y1] device px) as c.pen. */
  function snapshot(i, { shown = false } = {}) {
    const f = P.frames[i], w = cssWidth();
    if (!f || !P.doc || !w) return null;
    const ratio = Math.min(dpr(), Math.sqrt(MAX_PIXELS / (w * w * (PAGE.height / PAGE.width))));
    const pw = Math.round(w * ratio), l = look();
    const c = Object.assign(document.createElement('canvas'), { width: pw, height: Math.round(pw * PAGE.height / PAGE.width) });
    // shown: the document of the last frame drawn (a newer layout may have come since)
    let doc = shown && P.paintedDoc ? P.paintedDoc : P.doc;
    const base = doc;
    let vis = shown && P.shown[i];
    // a page the last frame did not look at (far from the view, not drawn): what it shows now
    const pen = penOf();
    if (shown && !vis && i < P.shown.length && P.G && P.paintedDoc === P.doc && engaged(pen)) vis = entries.shown(pen, P.settled, i);
    if (vis && doc.pages[i]) {
      const page = doc.pages[i], list = itemsOf(page, { doc, pw, ph: c.height, look: l }).list.filter((_, k) => vis[k]);
      const st = list.filter((it) => !it.band);
      const part = { ...page, bands: list.filter((it) => it.band).map((it) => it.band), strokes: st.map((it) => page.strokes[it.i]), ...(page.styles ? { styles: st.map((it) => page.styles[it.i]) } : {}) };
      doc = { ...doc, pages: doc.pages.map((p, k) => (k === i ? part : p)) };
    }
    drawDocumentPage(c.getContext('2d'), doc, i, { scale: pw / PAGE.width, look: l, colors: lookColors(l) });
    if (shown && P.cur && P.cur.e.p === i) c.pen = itemsOf(base.pages[i], { doc: base, pw, ph: c.height, look: l }).list[P.cur.e.k].box;
    return c;
  }

  return {
    init, set, redraw, modelChanged, busy, cancel, autosize, sync,
    /** Drop the mark and its "Neu schreiben" bar (Stil opened over the page). */
    unpick() { if (P.pick) choose(null); },
    get settings() { return { ...P.settings }; },
    /** The page mode is the one in use (shown when the tab is shown). */
    activate(on) { P.active = on; if (on) { autosize(); redraw(); } },
    show() { P.visible = true; if (P.phase === 'writing' || (engaged(penOf()) && penOf().frontier)) followOn(); autosize(); redraw(); },
    hide() { P.visible = false; },
    debug: () => {
      const r = P.run, d = P.doc;
      return {
        phase: running && P.phase === 'idle' ? 'starting' : P.phase, rewriting: [...P.rewriting], pick: P.pick ? P.pick.piece : null,
        seed: r ? r.seed : null, total: r ? r.plan.pieces.length : 0, done: r ? r.done : 0, workers: r ? r.workers : 0, ms: r ? r.ms : null, retried: r ? r.retried || 0 : 0,
        versions: r ? r.plan.pieces.map((_, i) => r.version[i] || 0) : [], settings: { ...P.settings }, pieces: r ? r.plan.pieces.map((p) => p.text) : [],
        pages: d ? d.pages.length : 0, placed: d ? d.placed : 0, zoom, zooming: !!gest,
        words: d ? d.pages.flatMap((p, pi) => p.words.map((w) => ({ page: pi, text: w.text, piece: w.piece, line: w.line, x: w.x, baseline: w.baseline, box: w.box, ...(d.rich ? { block: w.block, frame: w.frame, size: w.size, style: w.style, strokes: w.strokes } : {}) }))) : [],
        ink: r ? r.written.map((w) => (w ? w.words.map((x) => Array.from(x.points.slice(0, 12)).map((v) => Math.round(v * 1000))) : null)) : [],
        drawn: P.frames.map((f) => !!f.key),
        format: r ? (r.doc ? r.doc.format : 'text') : null,
        // the pen: its log ([page, stroke (a band: -1 - index) when written, piece, ms, key]), and
        // its order now ([page, stroke, piece, need, shown, key]); asked: pieces given to the engines in this run
        pen: (() => {
          const pen = penOf();
          return {
            engaged: engaged(pen), used: !!(pen && pen.used), frontier: pen && pen.frontier ? { ...pen.frontier } : null, settled: P.settled,
            log: pen ? pen.log.slice() : [], cur: P.cur ? [P.cur.e.p, P.cur.e.i, Math.floor(P.cur.pos)] : null,
            order: d && pen && drawing(d) ? (() => {
              const all = new PenEntries(), out = [];
              all.update(d, P.order);
              P.Gppp = d.placed ? all.total / d.placed : 0;
              for (let j = 0; j < all.length; j++) out.push([all.P[j], all.I[j], all.O[j], all.need[j], all.shownBy(pen, j, P.settled) ? 1 : 0, all.key(j)]);
              return out;
            })() : [],
            // the most entries the pen looked at in one frame since the last call
            work: (() => { const w = workMax; workMax = 0; return w; })(), entries: entries.length,
            showing: P.view === r, follow: P.follow, asked: r ? r.asked : 0, kept: r ? r.kept : 0, label: el.write.textContent, now: !el.now.hidden,
            paused: paused(), stop: el.cancel.hidden ? null : el.cancel.textContent.trim(), restart: el.restart ? !el.restart.hidden : false,
            canon: P.frames.map((f) => !!f.canon), live: !el.live.hidden, liveDir: el.live.dataset.dir || null,
          };
        })(),
        /** Tests: the pen stands still (on) or goes on, so that a page can be read as it is. */
        pause: (on) => { P.paused = !!on; schedule(); },
        /** Tests: page i drawn whole with only what the pen has written (snapshot below). */
        shownSnapshot: (i) => snapshot(i, { shown: true }),
        /** Tests: the run's pieces laid out from scratch here, as JSON of the pages' words, and
         *  the document shown the same way (an update must equal a document written anew). */
        scratch: () => {
          if (!r || !d) return null;
          const fresh = layoutDocument(r.plan, r.written, docSettings(), { gapXh: r.info.gapXh, sizeByBias: r.sizeByBias, typical: typicalSize(r.written, FIRST_PIECES) });
          const words = (x) => JSON.stringify(x.pages.map((p) => [p.words, p.strokes.map((q) => Array.from(q.slice(0, 6)))]));
          return { same: words(fresh) === words(d), pages: fresh.pages.length };
        },
        rich: d && d.rich ? {
          blocks: d.blocks.map((b) => ({ type: b.type, level: b.level, marker: b.marker, box: b.box })),
          pages: d.pages.map((p) => ({
            strokes: p.styles.map((st, i) => { const q = p.strokes[i]; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (let k = 0; k < q.length; k += 3) { x0 = Math.min(x0, q[k]); x1 = Math.max(x1, q[k]); y0 = Math.min(y0, q[k + 1]); y1 = Math.max(y1, q[k + 1]); } return { ...st, box: [x0, y0, x1, y1] }; }),
            bands: p.bands.map((b) => { const xs = b.points.filter((_, k) => k % 2 === 0), ys = b.points.filter((_, k) => k % 2); return { color: b.color, line: b.line, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] }; }),
            frames: p.frames, markers: p.markers, arrows: p.arrows,
          })),
        } : null,
      };
    },
    snapshot,
  };
}
