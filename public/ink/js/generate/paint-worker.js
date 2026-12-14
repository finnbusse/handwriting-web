// Draws the Schreiben canvases (the quick sheet and the A4 pages) off the main thread.
//
// A canvas in the page is handed over once (transferControlToOffscreen) and from then on
// only this worker draws on it; the page sends lists of drawing steps.  Measured on a 4x
// slowed CPU with the drawing on the main thread: a pen change on one Bleistift A4 page held
// it for 1.2 s (gathered strokes, render.js), and every frame the page copied each canvas for
// the compositor whether it had changed or not (two A4 pages: 33-50 ms frames while
// scrolling; 2 x 47 MB per frame on a quick sheet of 1 500 characters).  A handed-over
// canvas is copied only when this worker has drawn on it, and the raster happens here.
//
//   const painter = createPainterClient();
//   painter.attach('ink', canvasElement);       // or several strips: attach('ink', strip, k)
//   painter.run([{ op: 'size', id: 'ink', w, h }, { op: 'words', id: 'ink', words, scale, look, colors }]);
//   await painter.flush();                      // everything sent so far is drawn
//
// Steps of one run() are drawn in one task, so the page shows all of them or none.  Where a
// browser cannot hand a canvas over, the same steps are drawn on the main thread.
//
// The worker has to prove itself before any canvas is handed over, and is watched after
// (createPainterClient): a canvas once handed over can never be drawn on here again, so a
// worker that fails to load, throws, stops answering or whose frames never reach the page
// would leave the sheet blank without a word.  In each of these cases the client falls back
// to drawing here, with fresh canvases, and the views draw everything again (onLost).
import { drawWord, drawPartial, drawSheet, drawDocumentPage, drawBands, docWordXh } from './render.js';
import { decide, note, limit } from '../diag.js';

// The quick sheet's ink is a stack of strips this many device px tall.  A canvas that was
// drawn on is copied whole for the compositor, so with one canvas for the sheet every frame
// of the writing animation copied all of it: on 1 500 characters this worker spent 75 s of a
// 122 s run on that, and 383 of 7 216 frames took over 33 ms (on an unslowed core).  A frame
// now copies the strip or two the pen is in.  A multiple of the 64 px Bleistift grain tile,
// so the grain runs on across strips.
export const STRIP = 512;

const make = (w, h) => (typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }));

// The arrival check (createPainterClient: verify) looks at a canvas drawn down to at most this
// many px across: a written text or the paper shows at that size, and it costs little.
const LOOK_PX = 256;

/** Is a canvas read back here as it was drawn?  Not where the browser blanks or adds noise
 *  to what a script reads (Firefox resistFingerprinting): then nothing is judged from it. */
function readable() {
  try {
    const x = make(4, 4).getContext('2d');
    x.fillStyle = 'rgb(10, 200, 30)'; x.fillRect(0, 0, 4, 4);
    const d = x.getImageData(0, 0, 4, 4).data;
    for (let i = 0; i < d.length; i += 4) if (d[i] !== 10 || d[i + 1] !== 200 || d[i + 2] !== 30 || d[i + 3] !== 255) return false;
    return true;
  } catch (_) { return false; }
}

/** How many pixels of src (w x h device px), drawn down small, have anything on them; null
 *  where what is read back cannot be trusted. */
export function inkedPixels(src, w, h) {
  if (!(w > 0 && h > 0)) return 0;
  if (!readable()) return null;
  try {
    const s = Math.min(1, LOOK_PX / Math.max(w, h)), sw = Math.max(1, Math.round(w * s)), sh = Math.max(1, Math.round(h * s));
    const x = make(sw, sh).getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, 0, 0, sw, sh);
    const d = x.getImageData(0, 0, sw, sh).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
    return n;
  } catch (_) { return null; }
}

/** Rows (device px) a word's ink can reach: its points' extent and room for the widest pen. */
function rows(points, scale, look) {
  let y0 = Infinity, y1 = -Infinity;
  for (let i = 1; i < points.length; i += 3) { if (points[i] < y0) y0 = points[i]; if (points[i] > y1) y1 = points[i]; }
  const pad = 2 * look.width * scale + 4;
  return [y0 * scale - pad, y1 * scale + pad];
}

/** Executes drawing steps on canvases (HTMLCanvasElement or OffscreenCanvas) by id.  cache
 *  false: a document's words keep nothing in render.js once drawn (the steps of the page
 *  are its own arrays here, not copies as in the worker; see docWordXh). */
export function createPainter({ cache = true } = {}) {
  const canvases = new Map();     // id -> parts: [{ canvas, y (device px), under: { canvas, x, y, w, h } | null }]
  const meets = (c, [a, b]) => b > c.y && a < c.y + c.canvas.height;

  const steps = {
    size(c, { w, h }) {
      if (c.canvas.width === w && c.canvas.height === h) return;
      c.canvas.width = w; c.canvas.height = h; c.under = null;
    },
    clear(c) { c.canvas.getContext('2d').clearRect(0, 0, c.canvas.width, c.canvas.height); c.under = null; },
    /** The quick sheet's paper (render.js drawSheet). */
    sheet(c, { look, colors, g }) { drawSheet(c.canvas.getContext('2d'), c.canvas.width, c.canvas.height, look, colors, g); },
    /** A document page's paper and ruling (doc = { page, geometry }). */
    page(c, { doc, scale, look, colors }) {
      drawDocumentPage(c.canvas.getContext('2d'), { ...doc, settings: { look }, pages: [] }, 0, { scale, look, colors, ink: false });
    },
    /** Whole words; xh: document words in mm, drawn with the page's x-height as unit;
     *  styles: a document's stroke styles, parallel to words. */
    words(c, { words, styles, scale, look, colors, xh }) {
      const ctx = c.canvas.getContext('2d');
      const o = { scale: xh ? scale * xh : scale, look, colors, offsetY: -c.y, style: null };
      words.forEach((w, i) => {
        const p = xh ? docWordXh(w, xh, { cache }) : w;
        o.style = styles ? styles[i] : null;
        if (meets(c, rows(p, o.scale, look))) drawWord(ctx, p, o);
      });
    },
    /** A document page's highlighter bands (mm), under the ink drawn after them. */
    bands(c, { bands, scale, colors }) { drawBands(c.canvas.getContext('2d'), bands, { scale, colors, offsetY: -c.y }); },
    /** Paper, ruling, bands and ink anew inside one device px rect [x, y, w, h] only: what
     *  a later piece took away or put under the ink, without drawing the page again.  One
     *  rect per step: a clip of several rects changed the edges of all the ink inside it
     *  (up to 3 levels on 34 pixels of a plain page), one rect only those of strokes it
     *  cuts (8-70 pixels of an A4 page, up to 120 of 765 levels summed; no visible seam). */
    region(c, { rect: [x, y, w, h], doc, bands, words, styles, scale, look, colors, xh }) {
      const ctx = c.canvas.getContext('2d');
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y - c.y, w, h);
      ctx.clip();
      ctx.clearRect(x, y - c.y, w, h);            // the paper's last, partly covered row as drawn once
      drawDocumentPage(ctx, { ...doc, settings: { look }, pages: [] }, 0, { scale, look, colors, ink: false, offsetY: -c.y });
      if (bands.length) drawBands(ctx, bands, { scale, colors, offsetY: -c.y });
      steps.words(c, { words, styles, scale, look, colors, xh });
      ctx.restore();
    },
    /** Keep a copy of a box (device px) to draw a growing word over, again and again. */
    hold(c, { x, y, w, h }) {
      const top = Math.max(y, c.y), bottom = Math.min(y + h, c.y + c.canvas.height);
      if (bottom <= top) { c.under = null; return; }
      const hh = bottom - top, yy = top - c.y;
      const u = c.under && c.under.canvas.width >= w && c.under.canvas.height >= hh ? c.under.canvas : make(w, hh);
      const uc = u.getContext('2d');
      uc.clearRect(0, 0, w, hh);
      uc.drawImage(c.canvas, x, yy, w, hh, 0, 0, w, hh);
      c.under = { canvas: u, x, y: yy, w, h: hh };
    },
    /** Put the held box back; keep: hold it for the next frame too. */
    unhold(c, { keep }) {
      const u = c.under;
      if (!u) return;
      const ctx = c.canvas.getContext('2d');
      ctx.clearRect(u.x, u.y, u.w, u.h);
      ctx.drawImage(u.canvas, 0, 0, u.w, u.h, u.x, u.y, u.w, u.h);
      if (!keep) c.under = null;
    },
    /** The first n points of a word (the writing animation); xh, style: a document's
     *  stroke in mm, drawn as the words step draws it. */
    partial(c, { word, n, scale, look, colors, xh, style = null }) {
      const p = xh ? docWordXh(word, xh, { cache }) : word, s = xh ? scale * xh : scale;
      if (meets(c, rows(p, s, look))) drawPartial(c.canvas.getContext('2d'), p, n, { scale: s, look, colors, offsetY: -c.y, style });
    },
    /** A highlighter band (mm) as far as x (mm): the marker going over its words.  Drawn
     *  over the ink; once it is through, its region is drawn anew with the band under it. */
    sweep(c, { band, x, scale, colors }) {
      const ctx = c.canvas.getContext('2d');
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, Math.max(0, x * scale), c.canvas.height);
      ctx.clip();
      drawBands(ctx, [band], { scale, colors, offsetY: -c.y });
      ctx.restore();
    },
    /** Next to no bitmap (a page far from the viewport gives its memory back): one clear
     *  pixel, drawn, so that a handed-over canvas sends a frame of that size.  A canvas sized
     *  to 0 x 0 sends none, and the page kept showing (and holding) its last full frame:
     *  6.5-8.6 MB a page, for every page scrolled past. */
    free(c) { c.canvas.width = 1; c.canvas.height = 1; c.canvas.getContext('2d').clearRect(0, 0, 1, 1); c.under = null; },
  };

  return {
    /** k: the strip's place in a stack of strips (STRIP device px each). */
    attach(id, canvas, k = 0) {
      if (!canvases.has(id)) canvases.set(id, []);
      canvases.get(id)[k] = { canvas, y: k * STRIP, under: null };
    },
    run(list) {
      for (const s of list) {
        const parts = canvases.get(s.id);
        if (!parts) continue;
        if (s.op === 'drop') {                  // strips from s.from on are gone
          for (const c of parts.splice(s.from)) if (c) steps.free(c);
          continue;
        }
        for (const c of parts) if (c) steps[s.op](c, s);
      }
    },
    /** What each strip or page of these ids has on it (the arrival check): { id: [{ n, w, h }] }. */
    look(ids) {
      const out = {};
      for (const id of ids) out[id] = (canvases.get(id) || []).map((c) => (c ? { n: inkedPixels(c.canvas, c.canvas.width, c.canvas.height), w: c.canvas.width, h: c.canvas.height } : null));
      return out;
    },
  };
}



// "Zeichnen" in Einstellungen: 'auto' (the worker where it proves itself) or 'direct' (always
// here), kept on the device.  LOST_KEY: the worker's frames did not reach the page once on
// this device (verify), so from the next visit on it draws here from the start; choosing
// "Automatisch" again forgets it.
const PAINT_KEY = 'hw.paint', LOST_KEY = 'hw.paintLost';
const ls = (f) => { try { return f(localStorage); } catch (_) { return null; } };
export const paintChoice = () => (ls((s) => s.getItem(PAINT_KEY)) === 'direct' ? 'direct' : 'auto');
export const paintLostBefore = () => !!ls((s) => s.getItem(LOST_KEY));
export function setPaintChoice(kind) {
  ls((s) => { if (kind === 'direct') s.setItem(PAINT_KEY, 'direct'); else { s.removeItem(PAINT_KEY); s.removeItem(LOST_KEY); } });
}

// Limits.  The probe is a module worker loading this file and render.js (in the HTTP cache:
// the page has just loaded them) and drawing on an 8 x 8 canvas: answered 17-27 ms after the
// worker was made while the app starts in Chromium, 34-101 ms with the page's CPU slowed 4-6x;
// On a GitHub runner, Firefox 155 on Windows once took longer than 4 s for it in a freshly
// started browser (1 of about 60 starts), and the page then drew here for the whole visit:
// slower, for no reason.  So it waits 8 s: until the probe answers nothing is drawn, which at
// the start is only the empty paper, and a worker that really never answers is rare (one that
// cannot load or run reports an error at once).  An answer (flush,
// verify) waits behind everything sent before it: a pen change on an A4 page took the worker
// 115-150 ms here; the pages send at most two whole pages at a time (page-view.js: FLIGHT),
// so with them and the sheet a device ten times slower stays under 5 s, and every list the
// worker reports drawn meanwhile (run with done) starts the wait anew: pages still queued
// behind a fling count as progress, not as silence.  Both get GRACE_MS more once they run
// out, for an answer that came in while the page itself was busy.  Running out costs speed,
// not the writing: it is then drawn here.
const PROBE_MS = 8000, ANSWER_MS = 5000, GRACE_MS = 1000;
// The arrival check looks again after these waits before it decides: a frame may be late, and
// Firefox 155 read a handed-over strip back blank once, for a single read between reads with
// its ink (1 of 23 reads; the page had just stalled for 10 s with a second browser loading the
// machine).  Before it decides, the worker is asked again whether it still has the ink.
const SECOND_LOOK_MS = 600, LAST_LOOK_MS = 2000;
// A part counts as drawn on in the worker from this many pixels of the small copy on.
const SOME_INK = 8;

const frames = (n) => new Promise((r) => { const f = (k) => (k ? requestAnimationFrame(() => f(k - 1)) : r()); f(n); });

/**
 * The page's side: { attach(id, canvas, k), run(steps, done), flush(), pending(fn),
 * verify(ids), direct(why), onLost(fn), status }.  Calls before the worker has answered its
 * probe wait, in order; then they go to the worker, or to the painter here.
 */
export function createPainterClient() {
  const here = createPainter({ cache: false });
  const parts = new Map();          // `${id}#${k}` -> { id, k, canvas }: every canvas attached, to replace on a fallback
  const lostFns = new Set();
  const asks = new Map();           // seq -> { resolve, timers }
  const acks = new Map();           // seq -> done: lists the worker is to report drawn (run with done)
  const pendings = new Set();       // fn() -> a promise of drawing a view still has to send, or null
  // How often each id's drawing was cleared, resized, dropped or attached anew: the arrival
  // check judges only a drawing that stayed the same between the worker's look and the page's.
  const touched = new Map();
  const touch = (id) => touched.set(id, (touched.get(id) || 0) + 1);
  let worker = null, mode = 'direct', why = '', queue = [], seq = 0;

  const offscreen = typeof OffscreenCanvas === 'function' && typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function';

  function settle(value, reason) {
    mode = value; why = reason;
    decide('painter', value === 'worker' ? 'im Hintergrund' : 'direkt', reason);
  }
  function stopWorker() {
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;   // a late answer is not heard
    worker.terminate();
    worker = null;
    for (const a of asks.values()) { for (const t of a.timers) clearTimeout(t); a.resolve(null); }
    asks.clear();
    acked(Infinity);
  }
  /** Lists sent before seq s are drawn (or will never be): their done, in order. */
  function acked(s) {
    for (const [k, done] of acks) { if (k >= s) break; acks.delete(k); try { done(); } catch (e) { console.error(e); } }
  }
  /** A timer that runs out twice: ms, then GRACE_MS for an answer the busy page had not read yet. */
  function watch(ms, fire) {
    const timers = [];
    timers.push(setTimeout(() => timers.push(setTimeout(fire, GRACE_MS)), ms));
    return timers;
  }

  // ---- to the worker, or here ----
  function attachTo(id, canvas, k) {
    parts.set(`${id}#${k}`, { id, k, canvas });
    touch(id);
    if (mode !== 'worker') { here.attach(id, canvas, k); return; }
    let off;
    try { off = canvas.transferControlToOffscreen(); } catch (e) { lose(`Übergabe: ${e && e.name}`); return; }
    worker.postMessage({ attach: id, k, canvas: off }, [off]);
  }
  function runOn(list, done) {
    for (const s of list) if (s.op === 'clear' || s.op === 'size' || s.op === 'drop' || s.op === 'free') touch(s.id);
    for (const s of list) if (s.op === 'drop') for (const key of [...parts.keys()]) { const p = parts.get(key); if (p.id === s.id && p.k >= s.from) parts.delete(key); }
    if (mode !== 'worker') { here.run(list); if (done) done(); return; }
    if (!done) { worker.postMessage({ list }); return; }
    const s = ++seq;
    acks.set(s, done);
    worker.postMessage({ list, ack: s });
  }
  /** The worker reported a list drawn: it is busy, not stuck, so every answer still awaited
   *  gets its full wait again from now. */
  function progress() {
    for (const [s, a] of asks) {
      for (const t of a.timers) clearTimeout(t);
      a.timers = watch(limit('paintAnswer', ANSWER_MS), () => { if (asks.has(s)) lose('keine Antwort beim Zeichnen'); });
    }
  }
  /** An answer from the worker once it has drawn everything sent before (null here or when lost). */
  function ask(extra = {}) {
    if (mode !== 'worker') return Promise.resolve(null);
    const s = ++seq;
    return new Promise((resolve) => {
      asks.set(s, { resolve, timers: watch(limit('paintAnswer', ANSWER_MS), () => { if (asks.has(s)) lose('keine Antwort beim Zeichnen'); }) });
      worker.postMessage({ ask: s, ...extra });
    });
  }

  /** Resolves once everything sent so far is drawn, and what the views still hold back
   *  (pending) is sent and drawn too. */
  function flushNow(r) {
    const held = [...pendings].map((f) => f()).filter(Boolean);
    const a = ask();
    if (!held.length) a.then(() => r());
    else Promise.all([a, ...held]).then(() => ask()).then(() => r());
  }

  /** The worker is lost while drawing: every canvas it had is replaced by a fresh one drawn
   *  on here, and the views draw everything again (onLost: old canvas -> new). */
  function lose(reason) {
    if (mode !== 'worker') return;
    stopWorker();
    settle('direct', reason);
    const fresh = new Map();
    for (const p of parts.values()) {
      const c = p.canvas.cloneNode(false);        // class, style, aria: as it was
      if (p.canvas.parentNode) p.canvas.replaceWith(c);
      fresh.set(p.canvas, c);
      p.canvas = c;
      here.attach(p.id, c, p.k);
    }
    for (const f of [...lostFns]) { try { f(fresh); } catch (e) { console.error(e); } }
  }

  /** The probe's answer (or none): the waiting calls go where the drawing will be. */
  function decided(ok, reason) {
    if (mode !== 'probing') return;               // a late answer
    if (ok) settle('worker', '');
    else { stopWorker(); settle('direct', reason); }
    const q = queue; queue = [];
    for (const [op, a, b, c] of q) {
      if (op === 'attach') attachTo(a, b, c);
      else if (op === 'run') runOn(a, b);
      else flushNow(a);
    }
  }

  // ---- start ----
  const lostBefore = paintLostBefore();
  if (!offscreen) settle('direct', 'kein OffscreenCanvas');
  else if (paintChoice() === 'direct') settle('direct', 'in den Einstellungen gewählt');
  else if (lostBefore) settle('direct', 'auf diesem Gerät kamen die Bilder früher nicht an');
  else {
    try { worker = new Worker(new URL('./paint-worker.js', import.meta.url), { type: 'module' }); } catch (e) { worker = null; settle('direct', `Worker: ${e && e.name}`); }
  }
  if (worker) {
    mode = 'probing';
    const timers = watch(limit('paintProbe', PROBE_MS), () => decided(false, 'keine Antwort vom Worker'));
    const fail = (reason) => { for (const t of timers) clearTimeout(t); if (mode === 'probing') decided(false, reason); else lose(reason); };
    worker.onerror = (e) => { if (e && e.preventDefault) e.preventDefault(); note('Worker', `Zeichnen: ${(e && e.message) || 'Fehler'}`); fail(`Worker-Fehler: ${(e && e.message) || 'startet nicht'}`); };
    worker.onmessageerror = () => fail('Nachricht nicht lesbar');
    worker.onmessage = (e) => {
      const m = e.data || {};
      if ('probed' in m) { for (const t of timers) clearTimeout(t); decided(m.probed === null, m.probed ? `Probe: ${m.probed}` : ''); }
      else if (m.drawn) { acked(m.drawn + 1); progress(); }
      else if (m.answer) { acked(m.answer); const a = asks.get(m.answer); if (a) { asks.delete(m.answer); for (const t of a.timers) clearTimeout(t); a.resolve(m); } }
      else if (m.failed) { note('Worker', `Zeichnen: ${m.failed}`); fail(`Zeichenfehler im Worker: ${m.failed}`); }
    };
    worker.postMessage({ probe: true });
  }

  return {
    get offThread() { return mode === 'worker'; },
    /** { mode: 'worker' | 'direct' | 'probing', why } */
    get status() { return { mode, why }; },
    attach(id, canvas, k = 0) { if (mode === 'probing') queue.push(['attach', id, canvas, k]); else attachTo(id, canvas, k); },
    /** done(): once these steps are drawn (in the worker: when it says so, or once it is
     *  lost; here: at once). */
    run(list, done) {
      if (!list.length) { if (done) done(); return; }
      if (mode === 'probing') queue.push(['run', list, done]); else runOn(list, done);
    },
    /** Resolves once everything sent so far is drawn (also when the worker is lost meanwhile),
     *  and what a view holds back for later frames (pending) is drawn too. */
    flush() { return new Promise((r) => { if (mode === 'probing') queue.push(['flush', r]); else flushNow(r); }); },
    /** fn() -> a promise that resolves once the drawing a view holds back is sent, or null
     *  when it holds back nothing: flush waits for it too. */
    pending(fn) { pendings.add(fn); return () => pendings.delete(fn); },
    /** fn(fresh: Map old canvas -> new canvas) after a fallback: the views take the new ones
     *  and draw everything again. */
    onLost(fn) { lostFns.add(fn); return () => lostFns.delete(fn); },
    /** "Direkt" chosen while the worker draws: from now on here. */
    direct(reason) { if (mode === 'probing') decided(false, reason); else lose(reason); },
    /**
     * The arrival check: does what the worker drew on these ids reach the canvases in the
     * page?  Asked once a text is written.  Only a part the worker has clearly drawn on (paper
     * or ink) and that the page reads back as empty, twice, counts as not arrived; a page or
     * worker that cannot read back exactly (noise, blanks) is never judged, nor an empty text.
     * Not arrived: the fallback, remembered on this device.  A drawing cleared or resized
     * meanwhile (a new text started) is not judged: 'unsure', the caller asks again after the
     * next text.  Resolves 'ok' | 'lost' | 'direct' | 'unsure'.
     */
    async verify(ids) {
      if (mode !== 'worker') return 'direct';
      const stamp = () => ids.map((id) => touched.get(id) || 0).join();
      const before = stamp();
      const seen = await ask({ look: ids });
      if (!seen || mode !== 'worker') return mode === 'worker' ? 'ok' : 'lost';
      let judged = 0;                              // parts both sides could read back exactly
      const gone = () => {
        judged = 0;
        if (document.hidden) return null;          // a hidden tab may not show frames: no judgement
        for (const id of ids) {
          const list = seen.parts[id] || [];
          for (let k = 0; k < list.length; k++) {
            const r = list[k];
            if (!r || r.n === null || r.n < SOME_INK) continue;
            const p = parts.get(`${id}#${k}`);
            if (!p || !p.canvas.isConnected || !p.canvas.getClientRects().length) continue;
            const n = inkedPixels(p.canvas, r.w, r.h);
            if (n === null) continue;
            judged++;
            if (n === 0) return `${id}#${k}`;
          }
        }
        return null;
      };
      const ok = () => { note('Zeichnen', judged ? 'Bilder aus dem Hintergrund kommen an' : 'Ankunft der Bilder nicht prüfbar'); return 'ok'; };
      let part = null;
      for (const wait of [0, SECOND_LOOK_MS, LAST_LOOK_MS]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        await frames(2);
        if (mode !== 'worker') return 'lost';
        if (stamp() !== before) return 'unsure';
        part = gone();
        if (!part) return ok();
      }
      // blank on every look: does the worker still have ink there?
      const again = await ask({ look: ids });
      if (!again || mode !== 'worker') return mode === 'worker' ? 'unsure' : 'lost';
      const [id, k] = part.split('#'), r = (again.parts[id] || [])[k];
      if (stamp() !== before || !r || r.n === null || r.n < SOME_INK) return 'unsure';
      await frames(2);
      if (mode !== 'worker') return 'lost';
      if (!gone()) return ok();
      ls((s) => s.setItem(LOST_KEY, String(Date.now())));
      lose(`Bilder kommen nicht an (${part})`);
      return 'lost';
    },
  };
}

/** The worker's probe: a small canvas of its own, a 2d context, a drawing.  null: fine. */
function probe() {
  try {
    if (typeof OffscreenCanvas !== 'function') return 'kein OffscreenCanvas';
    const x = new OffscreenCanvas(8, 8).getContext('2d');
    if (!x) return 'kein 2d-Kontext';
    x.fillStyle = '#123456'; x.fillRect(0, 0, 8, 8);
    x.beginPath(); x.moveTo(1, 1); x.lineTo(7, 7); x.stroke();
    return null;
  } catch (e) { return `${e && e.name}: ${e && e.message}`; }
}

// As a worker: steps arrive in order; each message is one task, drawn as a whole.  A step
// that throws is reported (the page then draws on its own); nothing after it is drawn.
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  const painter = createPainter();
  let failed = false;
  self.onmessage = (e) => {
    const m = e.data;
    if (failed) return;
    try {
      if (m.probe) self.postMessage({ probed: probe() });
      else if (m.attach) painter.attach(m.attach, m.canvas, m.k);
      else if (m.list) { painter.run(m.list); if (m.ack) self.postMessage({ drawn: m.ack }); }
      else if (m.ask) self.postMessage(m.look ? { answer: m.ask, parts: painter.look(m.look) } : { answer: m.ask });
    } catch (err) {
      failed = true;
      self.postMessage({ failed: `${(err && err.name) || 'Error'}: ${(err && err.message) || err}`.slice(0, 200) });
    }
  };
}
