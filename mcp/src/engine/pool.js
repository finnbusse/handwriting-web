// N worker_threads, each running the app's engine worker (worker-shim.js). Pieces are
// handed out in the order they are asked for, one at a time per worker, as the app's
// engine-client.js does. One model is loaded at a time; load() with another version
// reloads every worker.
import { Worker } from 'node:worker_threads';

const SHIM = new URL('./worker-shim.js', import.meta.url);

export class Cancelled extends Error {
  constructor() { super('cancelled'); this.cancelled = true; }
}

export class EnginePool {
  /** size: number of workers; log: (level, message) => void; script: the worker (tests) */
  constructor({ size = 2, log = () => {}, script = SHIM } = {}) {
    this.size = Math.max(1, size | 0);
    this.script = script;
    this.log = log;
    this.workers = [];       // { worker, busy: task | null }
    this.queue = [];         // tasks waiting for a worker
    this.version = null;     // model version loaded in every worker
    this.kernel = null;      // 'wasm' or 'js'
    this.loading = null;
    this.serial = 0;
  }

  /** Load a model (manifest object, model.bin bytes) into every worker, unless loaded. */
  async load(version, manifest, bin) {
    if (this.version === version && this.workers.length) return;
    if (this.loading) await this.loading.catch(() => {});
    if (this.version === version && this.workers.length) return;
    this.loading = this._load(version, manifest, bin);
    try { await this.loading; } finally { this.loading = null; }
  }

  async _load(version, manifest, bin) {
    this.cancel();
    await this.close();
    const blob = new Blob([bin]);
    const started = performance.now();
    const ready = await Promise.all(Array.from({ length: this.size }, () => new Promise((resolve, reject) => {
      const worker = new Worker(this.script, { env: {}, stdout: false, stderr: false });   // no secrets in a worker
      const slot = { worker, busy: null };
      const onReady = (m) => {
        if (m.type === 'ready') { worker.off('message', onReady); resolve({ slot, info: m }); }
        else if (m.type === 'error') { worker.off('message', onReady); reject(new Error('model not loadable')); }
      };
      worker.on('message', onReady);
      worker.once('error', reject);
      worker.postMessage({ type: 'load', manifest, model: blob, kernel: 'wasm' });
    })));
    this.workers = ready.map(({ slot }) => slot);
    for (const slot of this.workers) this._watch(slot);
    const kinds = ready.map(({ info }) => info.kernel);
    this.kernel = kinds.every((k) => k === 'wasm') ? 'wasm' : 'js';
    if (this.kernel !== 'wasm') {
      this.log('warn', `engine: WebAssembly kernel not available (${ready.map(({ info }) => info.reason || '-').join(',')}), JavaScript is about 10x slower`);
    }
    this.version = version;
    this.log('info', `engine: ${this.size} workers ready, kernel=${this.kernel}, ${Math.round(performance.now() - started)} ms`);
  }

  _watch(slot) {
    slot.worker.on('message', (m) => {
      const task = slot.busy;
      if (!task || m.id !== task.id) return;
      if (m.type === 'done') { slot.busy = null; task.resolve(m.result); this._next(); }
      else if (m.type === 'error') { slot.busy = null; task.reject(new Error('engine error')); this._next(); }
    });
    slot.worker.on('error', () => {
      // a crashed worker: its piece fails, the pool loads afresh on the next document
      if (slot.busy) { slot.busy.reject(new Error('engine crashed')); slot.busy = null; }
      this.version = null;
    });
  }

  /** Write one piece with the app's attempt policy. Resolves with the worker's result. */
  write(text, bias, seed) {
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this.serial, text, bias, seed, resolve, reject });
      this._next();
    });
  }

  _next() {
    for (const slot of this.workers) {
      if (slot.busy || !this.queue.length) continue;
      const task = this.queue.shift();
      slot.busy = task;
      slot.worker.postMessage({ type: 'write', id: task.id, text: task.text, bias: task.bias, seed: task.seed });
    }
  }

  /** Drop every queued and running piece; their promises reject with Cancelled. */
  cancel() {
    const dropped = [...this.queue.splice(0), ...this.workers.map((s) => s.busy).filter(Boolean)];
    for (const slot of this.workers) {
      if (slot.busy) { slot.busy = null; slot.worker.postMessage({ type: 'cancel' }); }
    }
    for (const task of dropped) task.reject(new Cancelled());
  }

  async close() {
    const workers = this.workers.splice(0);
    this.version = null;
    await Promise.all(workers.map((s) => s.worker.terminate()));
  }
}
