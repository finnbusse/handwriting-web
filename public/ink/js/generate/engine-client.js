// Main-thread side of the engine worker (js/engine/worker.js).
//
//   const engine = createEngine(manifest, buffer);
//   const info = await engine.ready;            // { charset, xhModel, gapXh }
//   const result = await engine.writePiece({ text, bias, seed });   // optional tries: a cap on the attempts
//   engine.cancel();                            // pending writePiece() promises reject with .cancelled = true
//   engine.terminate();
//
// `buffer` stays with the caller: the workers read it from one Blob made of a copy.
//
// What computes the network ("Rechenkern" in Einstellungen) is chosen here for every
// engine: setKernel('js' | 'wasm').  Engines start with the choice of the moment and
// start anew with a changed choice once nothing is asked of them, so a text being
// written finishes with the kernel it started with.  Where the WebAssembly kernel
// cannot run, the workers compute in JavaScript and kernelStatus() says why.

import { simdSupported, compileKernel } from '../engine/kernel.js';
import { note, limit } from '../diag.js';

// A text with no piece finished and no word from its engines for this long says so (view.js,
// page-view.js).  An engine reports every 100 ms while it computes (worker.js: progress), so
// a long piece (up to 6 attempts, 20-40 s on a server core, minutes on a slow device) keeps
// the note away; 60 s of silence means the engine is stuck.  Without it an engine that stops
// answering, but does not fail, would leave "schreibt …" standing for good.
export const STALL_MS = 60000;

function cancelled() { const e = new Error('cancelled'); e.cancelled = true; return e; }

// The choice is kept on the device (localStorage hw.kernel), read before the first engine starts.
const KERNEL_KEY = 'hw.kernel';
const storedChoice = () => { try { return localStorage.getItem(KERNEL_KEY) === 'wasm' ? 'wasm' : 'js'; } catch (_) { return 'js'; } };
let kernelChoice = storedChoice();
const choiceListeners = new Set();
const piecesBy = { js: 0, wasm: 0 };  // pieces written so far, by what computed them (tests, Technische Werte)
let lastModel = null;                 // the latest model handed to an engine, for measureSpeed()
const asking = new Map();             // engine -> null (computes with the kernel) | why it fell back to JavaScript
let fellBack = null;                  // why the last engines that asked for 'wasm' all fell back
const statusListeners = new Set();
const notify = (set) => { for (const f of [...set]) f(); };

function choose(kind) {
  if (kind === kernelChoice) return;
  kernelChoice = kind;
  notify(choiceListeners);
  notify(statusListeners);
}
/** The kernel new engines use; running engines follow once idle. */
export function setKernel(kind) {
  kind = kind === 'wasm' ? 'wasm' : 'js';
  try { localStorage.setItem(KERNEL_KEY, kind); } catch (_) { /* this visit only */ }
  choose(kind);
}
// A choice made in another tab of the app: followed here as if made in this one.
if (typeof addEventListener === 'function') addEventListener('storage', (e) => { if (e.key === KERNEL_KEY || e.key === null) choose(storedChoice()); });
export const kernelChoiceNow = () => kernelChoice;
export const piecesByKernel = () => ({ ...piecesBy });

function noteKernel(engine, reason) {
  if (reason === undefined) asking.delete(engine); else asking.set(engine, reason);
  const fell = [...asking.values()].filter((r) => r);
  if (fell.length < asking.size) fellBack = null;
  else if (asking.size) fellBack = fell[0];
  notify(statusListeners);
}

let probe = null;
/** Can this device run the WebAssembly kernel?  { ok, reason, part }: reason 'simd' (none in
 *  this browser), 'file' (kernel.wasm not loaded), 'model', 'memory' or 'check' (the workers
 *  found the kernel unfit for the model, out of memory or computing something else; only
 *  when every engine that asked for it fell back).  part: { wasm, of, reason } when only
 *  some of the engines compute with the kernel. */
export async function kernelStatus() {
  if (!probe) probe = compileKernel().then(() => null, (e) => e.reason || 'file');
  const reason = (await probe) || fellBack;
  const fell = [...asking.values()].filter((r) => r);
  const part = !reason && fell.length ? { wasm: asking.size - fell.length, of: asking.size, reason: fell[0] } : null;
  return { ok: !reason, reason, part };
}
/** Called when the status or the choice changes (also from another tab). */
export function onKernelStatus(fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); }

// Copying the 7.6 MB model for every engine on the main thread (slice, then a structured
// clone) takes 98 ms for four engines on a 4x slowed CPU, a task that stops the page just as
// writing starts.  One Blob per model is made once; each worker reads it on its own thread.
const blobs = new WeakMap();
const modelBlob = (buffer) => { let b = blobs.get(buffer); if (!b) { b = new Blob([buffer]); blobs.set(buffer, b); } return b; };

/**
 * o.kernel: 'js' | 'wasm' (default: the choice of the moment); o.follow (default true):
 * start the worker anew when the choice changes and nothing is pending (a pool follows
 * for all its engines at once instead).
 */
export function createEngine(manifest, buffer, { workerUrl = new URL('../engine/worker.js', import.meta.url), kernel, follow = true } = {}) {
  let worker = null, kind = null;
  const pending = new Map();           // id -> { resolve, reject }
  let nextId = 1;
  let dead = null;
  let readyHandlers = null;
  let onProgress = null;
  let running = null;                  // what computes in the worker: 'js' | 'wasm'
  const me = {};                       // this engine in `asking`
  let fallback = null;                 // why it computes in JavaScript though 'wasm' was asked for

  let heard = Date.now();               // the last message from the worker (STALL_MS)
  const ready = new Promise((resolve, reject) => { readyHandlers = { resolve, reject }; });
  ready.catch(() => {});
  lastModel = { manifest, buffer };

  const failAll = (error) => {
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };

  const start = () => {
    kind = kernel || kernelChoice;
    running = null;
    const w = worker = new Worker(workerUrl, { type: 'module' });
    const asked = kind;
    noteKernel(me, undefined);
    w.onmessage = (event) => {
      const m = event.data;
      heard = Date.now();
      if (m.type === 'ready') {
        running = m.kernel;
        if (asked === 'wasm') noteKernel(me, fallback = m.kernel === 'wasm' ? null : (m.reason || 'file'));
        readyHandlers.resolve({ charset: m.charset, xhModel: m.xhModel, gapXh: m.gapXh });
      } else if (m.type === 'progress') { if (onProgress) onProgress(m); }
      else if (m.type === 'done') {
        const p = pending.get(m.id);
        if (p) { pending.delete(m.id); piecesBy[running || 'js']++; p.resolve(m.result); }
        later();
      } else if (m.type === 'bench') {
        const p = pending.get(BENCH);
        if (p) { pending.delete(BENCH); p.resolve({ js: m.js, wasm: m.wasm, ratio: m.ratio }); }
      }
      else if (m.type === 'error') {
        const error = new Error(m.message || 'engine error');
        if (m.id !== undefined && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.reject(error); later(); }
        else { dead = error; readyHandlers.reject(error); failAll(error); noteKernel(me, undefined); }     // the model did not load: this engine is no use
      }
    };
    w.onerror = (event) => {
      note('Worker', `Modell: ${(event && event.message) || 'Fehler'}`);
      dead = new Error((event && event.message) || 'worker failed');
      readyHandlers.reject(dead);
      failAll(dead);
      noteKernel(me, undefined);
    };
    w.postMessage({ type: 'load', manifest, model: modelBlob(buffer), kernel: kind });
  };

  // A changed choice takes effect when nothing is pending, checked a task later: a
  // writer asks for its next piece right after the last one is done (page-writer.js,
  // page-view.js: writeChecked), and that piece still belongs to the text before.
  let timer = 0;
  const renew = () => {
    timer = 0;
    if (dead || pending.size || kind === (kernel || kernelChoice) || !worker) return;
    worker.terminate();
    start();
  };
  function later() { if (follow && !timer && !pending.size && kind !== (kernel || kernelChoice)) timer = setTimeout(renew); }
  if (follow) choiceListeners.add(later);

  start();

  return {
    ready,
    /** The worker crashed or could not load the model; every writePiece() fails. */
    get failed() { return !!dead; },
    /** When the worker last said anything (Date.now()); it reports while it computes. */
    get heard() { return heard; },
    /** What computes: 'js' | 'wasm' (null until the worker is ready). */
    get kernel() { return running; },
    /** Why 'wasm' was asked for and JavaScript computes (null otherwise). */
    get kernelReason() { return fallback; },
    set onProgress(fn) { onProgress = fn; },
    writePiece({ text, bias, seed, tries }) {
      if (dead) return Promise.reject(dead);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ type: 'write', id, text, bias, seed, tries });
      });
    },
    /** "Tempo messen" (worker.js: bench): { js, wasm } steps a second and their ratio.  Fails with the
     *  worker like a piece (it waits in `pending`). */
    bench() {
      if (dead) return Promise.reject(dead);
      return new Promise((resolve, reject) => {
        pending.set(BENCH, { resolve, reject });
        ready.then(() => worker.postMessage({ type: 'bench' }), () => {});
      });
    },
    cancel() {
      worker.postMessage({ type: 'cancel' });
      failAll(cancelled());
    },
    terminate() {
      choiceListeners.delete(later);
      clearTimeout(timer);
      worker.terminate();
      failAll(cancelled());
      noteKernel(me, undefined);
    },
  };
}
const BENCH = 0;                       // the id of "Tempo messen" in `pending`; pieces count from 1

/**
 * "Tempo messen": the same fixed piece with both kernels, in a worker of its own with the
 * model last handed to an engine.  { js, wasm, ratio, reason }: steps a second (wasm null and a
 * reason where the kernel cannot run); null without a model.
 */
// It takes about 3 s (worker.js: bench); a worker that stops answering, e.g. one the system
// ended for memory, fails it after ten times that.
const MEASURE_LIMIT_MS = 30000;
export async function measureSpeed(o = {}) {
  if (!lastModel) return null;
  const e = createEngine(lastModel.manifest, lastModel.buffer, { ...o, kernel: 'wasm', follow: false });
  let timer = 0, why = 'file';
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Tempo messen: no answer')), o.limit || MEASURE_LIMIT_MS); });
  e.ready.then(null, () => {});
  try {
    const r = await Promise.race([e.ready.then(() => e.bench()), limit]);
    if (r.wasm === null) why = e.kernelReason || (await kernelStatus()).reason || why;
    return { ...r, reason: r.wasm === null ? why : null };
  } finally { clearTimeout(timer); e.terminate(); }
}

/** Does this browser run module workers (every worker of the app is one)?  The constructor
 *  does not tell: Firefox before 114 takes { type: 'module' } and the script fails afterwards
 *  with a SyntaxError.  A worker made of a line only a module can run answers, or fails.
 *  true | false | null (no answer within 3 s: not known). */
let moduleProbe = null;
export function moduleWorkers() {
  if (!moduleProbe) {
    moduleProbe = new Promise((resolve) => {
      let w = null, url = null, timer = 0;
      const done = (v) => { clearTimeout(timer); if (w) w.terminate(); if (url) URL.revokeObjectURL(url); resolve(v); };
      timer = setTimeout(() => done(null), 3000);
      try {
        url = URL.createObjectURL(new Blob(['export const x = 1; postMessage(x);'], { type: 'text/javascript' }));
        w = new Worker(url, { type: 'module' });
        w.onmessage = () => done(true);
        w.onerror = (e) => { if (e && e.preventDefault) e.preventDefault(); done(false); };
      } catch (_) { done(false); }
    });
  }
  return moduleProbe;
}

/** How many engines a device can spare for writing pages: one core stays with the
 *  page, at most 4 (a piece is about 600 steps at ~200 steps/s per core), and fewer
 *  where memory is small (every engine holds its own copy of the model). */
export function poolSize(nav = typeof navigator !== 'undefined' ? navigator : {}) {
  let n = Math.min(4, Math.max(1, (nav.hardwareConcurrency || 2) - 1));
  const mem = nav.deviceMemory;
  if (mem && mem <= 2) n = 1;
  else if (mem && mem <= 4) n = Math.min(n, 2);
  return n;
}

// A long text is written for hours (400 000 characters: about 6.5 h with three engines on a
// desktop, a day on a phone), and over hours the system ends a worker now and then (memory,
// a phone's background): replacements are counted over the last RENEW_WINDOW_MS only, so a
// death now and then is always made good, and only many deaths close together (a worker
// that cannot run here) drop an engine.  They are also counted since a piece last came out:
// a worker that dies on every piece, however slowly (minutes a piece on a slow phone), is
// dropped after as many deaths as before, and the run stops instead of starting workers
// without end.
export const RENEW_WINDOW_MS = 5 * 60 * 1000;

/** The pool's queue: in at either end, out at the front, each in constant time also with tens
 *  of thousands of pieces waiting (a long text queues them all at once; Array.prototype.shift
 *  moves every item of so large an array: 13-28 µs a piece with 22 000 queued). */
function createQueue() {
  let items = [], head = 0;
  return {
    get length() { return items.length - head; },
    push(x) { items.push(x); },
    unshift(x) { if (head > 0) items[--head] = x; else items.unshift(x); },
    shift() {
      if (head >= items.length) return undefined;
      const x = items[head];
      items[head++] = undefined;
      if (head >= 1024 && head * 2 >= items.length) { items = items.slice(head); head = 0; }
      return x;
    },
    /** In after the first k queued (at the end when fewer are queued).  Rare (a piece written
     *  again), so it may move the items behind it. */
    insert(k, x) {
      const at = head + Math.max(0, Math.min(k, items.length - head));
      if (at === items.length) items.push(x); else items.splice(at, 0, x);
    },
    /** Everything queued, in order; the queue is empty afterwards. */
    drain() { const out = items.slice(head); items = []; head = 0; return out; },
  };
}

/**
 * Several engines writing pieces side by side.  Same interface as one engine, plus
 * `size`; writePiece({ ..., first: true }) goes ahead of everything queued (a piece
 * the writer asked to rewrite), writePiece({ ..., after: n }) in after the first n
 * queued (a piece written again soon, page-view.js: writeRest).  Pieces are handed
 * out in the order they are asked for, so the start of a text is written first.
 *
 * A piece that fails is tried once more, on another engine if there is one.  An
 * engine whose worker died (crash, out of memory, model not loaded) is replaced by
 * a fresh one; after `size` + 1 replacements within RENEW_WINDOW_MS, or `size` + 1
 * since a piece last came out, a dead engine is dropped instead, and only when none
 * is left do the pieces fail.  Without this a dead engine, which fails at once, would
 * take most of the queue and fail the whole text.
 *
 * o.now: the clock of the replacements (default Date.now; tests).
 */
export function createEnginePool(manifest, buffer, size = poolSize(), o = {}) {
  const make = o.createEngine || createEngine;
  const now = o.now || Date.now;
  let kind = kernelChoice;
  const opts = () => ({ ...o, kernel: kind, follow: false });
  const engines = Array.from({ length: Math.max(1, size) }, () => make(manifest, buffer, opts()));
  const busy = new Set();
  const queue = createQueue();   // { job, resolve, reject, tried }
  const renewed = [];            // when engines were replaced, within the last RENEW_WINDOW_MS
  let barren = 0;                // engines replaced since a piece last came out
  const ready = Promise.any(engines.map((e) => e.ready));
  ready.catch(() => {});

  const replace = (e) => {
    const k = engines.indexOf(e);
    if (k < 0) return;
    e.terminate();
    const t = now(), span = limit('renew', RENEW_WINDOW_MS);
    while (renewed.length && t - renewed[0] >= span) renewed.shift();
    if (renewed.length < engines.length + 1 && barren < engines.length + 1) {
      renewed.push(t); barren++;
      engines[k] = make(manifest, buffer, opts()); engines[k].ready.catch(() => {});
    } else engines.splice(k, 1);
  };

  // A changed choice: all engines anew, once no piece is queued or running for a whole task
  // (see createEngine: renew).  Their model is read again: 0.3 s on a server core.
  let timer = 0;
  const renew = () => {
    timer = 0;
    if (busy.size || queue.length || kind === kernelChoice) return;
    kind = kernelChoice;
    for (let k = 0; k < engines.length; k++) { engines[k].terminate(); engines[k] = make(manifest, buffer, opts()); engines[k].ready.catch(() => {}); }
  };
  const later = () => { if (!timer && kind !== kernelChoice && !busy.size && !queue.length) timer = setTimeout(renew); };
  choiceListeners.add(later);

  const pump = () => {
    if (!engines.length) {
      for (const it of queue.drain()) it.reject(new Error('no engine left'));
      return;
    }
    for (const e of [...engines]) {
      if (!queue.length) return;
      if (busy.has(e)) continue;
      const item = queue.shift();
      busy.add(e);
      e.writePiece(item.job).then((result) => { barren = 0; item.resolve(result); }, (error) => {
        if (error && error.cancelled) { item.reject(error); return; }
        if (e.failed) replace(e);
        if (item.tried) item.reject(error);
        else { item.tried = true; queue.unshift(item); }
      }).finally(() => { busy.delete(e); pump(); later(); });
    }
  };

  return {
    ready,
    get size() { return engines.length; },
    /** When any of the engines last said anything (createEngine: heard). */
    get heard() { return Math.max(0, ...engines.map((e) => e.heard || 0)); },
    writePiece(job) {
      return new Promise((resolve, reject) => {
        const { first, after, ...rest } = job;
        const item = { job: rest, resolve, reject, tried: false };
        if (first) queue.unshift(item);
        else if (Number.isFinite(after)) queue.insert(after, item);
        else queue.push(item);
        pump();
      });
    },
    /** Pending and running pieces reject with .cancelled = true. */
    cancel() {
      for (const it of queue.drain()) it.reject(cancelled());
      for (const e of busy) e.cancel();
    },
    terminate() {
      this.cancel();
      choiceListeners.delete(later);
      clearTimeout(timer);
      for (const e of engines) e.terminate();
    },
  };
}
