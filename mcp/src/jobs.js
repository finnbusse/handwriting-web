// Documents: one written at a time, a few waiting behind it, per-key budgets, and the
// files they leave (<data>/files/<id>.pdf, a page preview per page, and <id>.json with
// state and settings but never the text).
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, statSync, rmSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import path from 'node:path';

export const ID_RE = /^[A-Za-z0-9_-]{22}$/;      // 16 random bytes, base64url: 128 bits
export const newId = () => randomBytes(16).toString('base64url');

/** A request answered with this one German sentence (isError result). */
export class Refused extends Error {}

export class Job {
  constructor({ id = newId(), keyId, account, prepared, settings, look, model, title, options }) {
    Object.assign(this, { id, keyId, account, prepared, settings, look, model, title, options });
    this.state = 'queued';     // queued | writing | retrying | layout | done | failed
    this.done = 0;
    this.total = prepared ? prepared.plan.pieces.length : 0;
    this.pages = null;
    this.error = null;
    this.stopReason = null;    // 'stop' (shutdown) | 'deadline'
    this.created = Date.now();
    this.times = null;
    this.listeners = new Set();
    this.finished = new Promise((resolve) => { this.finish = resolve; });
  }

  get ended() { return this.state === 'done' || this.state === 'failed'; }

  update(fields) {
    Object.assign(this, fields);
    for (const fn of this.listeners) { try { fn(this); } catch { /* a listener never stops the job */ } }
  }
}

export class Store {
  constructor({ data, keepDays = 7, maxMb = 500, log = () => {} }) {
    this.dir = path.join(data, 'files');
    this.keepMs = keepDays * 86_400_000;
    this.maxBytes = maxMb * 1e6;
    this.log = log;
    this.jobs = new Map();      // running and recently finished, in memory
    mkdirSync(this.dir, { recursive: true });
  }

  /** The file base of a well-formed id; null otherwise, before anything touches the disk. */
  base(id) {
    return typeof id === 'string' && ID_RE.test(id) ? path.join(this.dir, id) : null;
  }

  writeMeta(id, meta) {
    const b = this.base(id);
    if (!b) return;
    writeFileSync(`${b}.json.tmp`, JSON.stringify(meta));
    renameSync(`${b}.json.tmp`, `${b}.json`);
  }

  /** The stored description of a document (state, account, title, pages ...), or null. */
  meta(id) {
    const b = this.base(id);
    if (!b) return null;
    try {
      const m = JSON.parse(readFileSync(`${b}.json`, 'utf8'));
      if (Date.now() - m.created > this.keepMs) return null;
      return m;
    } catch { return null; }
  }

  savePdf(id, bytes) {
    const b = this.base(id);
    writeFileSync(`${b}.pdf.tmp`, bytes);
    renameSync(`${b}.pdf.tmp`, `${b}.pdf`);
  }

  /** The typed text, kept for the document's lifetime so that it can be written again. */
  saveText(id, text) {
    const b = this.base(id);
    writeFileSync(`${b}.txt.tmp`, text);
    renameSync(`${b}.txt.tmp`, `${b}.txt`);
  }

  text(id) {
    const b = this.base(id);
    if (!b) return null;
    try { return readFileSync(`${b}.txt`, 'utf8'); } catch { return null; }
  }

  /** Descriptions of the stored documents of one account, newest first. */
  list(account, limit = 20) {
    const out = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json') || f.split('.').length !== 2) continue;
      const id = f.slice(0, -5);
      const m = this.meta(id);
      if (m && m.account === account) out.push({ id, ...m });
    }
    return out.sort((a, b) => b.created - a.created).slice(0, limit);
  }

  savePage(id, n, svg) {
    writeFileSync(`${this.base(id)}.${n}.svg`, svg);
  }

  /** Path of the finished PDF, or null (unknown, expired, not finished). */
  pdfPath(id) {
    const b = this.base(id);
    if (!b) return null;
    try {
      const st = statSync(`${b}.pdf`);
      if (Date.now() - st.mtimeMs > this.keepMs) { this.remove(id); return null; }
      return `${b}.pdf`;
    } catch { return null; }
  }

  pagePath(id, n) {
    const b = this.base(id);
    if (!b || !Number.isInteger(n) || n < 1) return null;
    return existsSync(`${b}.${n}.svg`) ? `${b}.${n}.svg` : null;
  }

  remove(id) {
    const b = this.base(id);
    if (!b) return;
    for (const f of readdirSync(this.dir)) {
      if (f.startsWith(`${id}.`)) rmSync(path.join(this.dir, f), { force: true });
    }
  }

  /** Documents past their days go, then the oldest until the total fits the cap. */
  cleanup() {
    const now = Date.now();
    const groups = new Map();
    let removed = 0;
    for (const f of readdirSync(this.dir)) {
      const id = f.split('.')[0];
      let st;
      try { st = statSync(path.join(this.dir, f)); } catch { continue; }
      if (f.endsWith('.tmp') && now - st.mtimeMs > 3_600_000) { rmSync(path.join(this.dir, f), { force: true }); removed++; continue; }
      if (!ID_RE.test(id)) continue;
      const g = groups.get(id) || { id, mtime: 0, size: 0 };
      g.mtime = Math.max(g.mtime, st.mtimeMs);
      g.size += st.size;
      groups.set(id, g);
    }
    const kept = [];
    let busy = 0;
    for (const g of groups.values()) {
      if (this.jobs.has(g.id) && !this.jobs.get(g.id).ended) { busy += g.size; continue; }    // being written: counts, stays
      if (now - g.mtime > this.keepMs) { this.remove(g.id); removed++; } else kept.push(g);
    }
    let total = busy + kept.reduce((s, g) => s + g.size, 0);
    for (const g of kept.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= this.maxBytes) break;
      this.remove(g.id);
      total -= g.size;
      removed++;
    }
    if (removed) this.log('info', `cleanup: ${removed} documents removed`);
    return removed;
  }
}

const HOUR = 3_600_000;

export class Writer {
  /** cfg: { calls, budget, queue, maxMinutes }; run(job) -> Promise: writes one document */
  constructor(cfg, store, run, log = () => {}) {
    this.cfg = cfg;
    this.store = store;
    this.run = run;
    this.log = log;
    this.waiting = [];
    this.current = null;
    this.calls = new Map();       // keyId -> times of tool calls
    this.docs = new Map();        // keyId -> times of accepted documents
    this.reserved = 0;            // calls between reserve() and submit()/release()
    this.stopping = false;
  }

  get busy() { return this.current !== null || this.waiting.length > 0; }

  recent(map, key, now = Date.now()) {
    const list = (map.get(key) || []).filter((t) => now - t < HOUR);
    map.set(key, list);
    return list;
  }

  /** First thing in every generating tool call, before any work: refused calls count too. */
  countCall(keyId, limit = this.cfg.calls) {
    const list = this.recent(this.calls, keyId);
    if (list.length >= limit) throw new Refused('Mit diesem Schlüssel kamen in der letzten Stunde zu viele Aufrufe. Bitte später noch einmal versuchen.');
    list.push(Date.now());
  }

  /** Budget and queue place, before the text is planned; give it back with release() unless submit() follows. */
  reserve(keyId, budget = this.cfg.budget) {
    const list = this.recent(this.docs, keyId);
    if (list.length >= budget) {
      throw new Refused(`Mit diesem Schlüssel sind in der letzten Stunde schon ${budget} PDFs entstanden. Bitte später noch einmal versuchen.`);
    }
    if (this.waiting.length + this.reserved >= this.cfg.queue) {
      throw new Refused('Gerade warten schon zu viele Texte aufs Schreiben. Bitte in ein paar Minuten noch einmal versuchen.');
    }
    const token = Date.now();
    this.reserved++;
    list.push(token);
    return token;
  }

  release(keyId, token) {
    this.reserved--;
    const list = this.docs.get(keyId) || [];
    const i = list.indexOf(token);
    if (i >= 0) list.splice(i, 1);
  }

  submit(job) {
    this.reserved--;
    this.store.jobs.set(job.id, job);
    this.store.writeMeta(job.id, metaOf(job));
    this.waiting.push(job);
    this.pump();
  }

  /** 1-based place in the queue of a waiting job, 0 when it is not waiting. */
  position(job) { return this.waiting.indexOf(job) + 1; }

  pump() {
    if (this.current || !this.waiting.length) return;
    const job = this.waiting.shift();
    this.current = job;
    const deadline = Date.now() + this.cfg.maxMinutes * 60_000;
    job.stopped = () => job.stopReason || (this.stopping ? 'stop' : Date.now() > deadline ? 'deadline' : null);
    Promise.resolve()
      .then(() => (job.stopped() ? Promise.reject(Object.assign(new Error('stop'), { stop: job.stopped() })) : this.run(job)))
      .then(() => {
        job.update({ state: 'done' });
        this.store.writeMeta(job.id, metaOf(job));
      }, (e) => {
        const stop = e && e.stop;
        const error = stop === 'stop'
          ? 'Der Server wurde neu gestartet, bevor das PDF fertig war. Bitte den Text noch einmal schicken.'
          : stop === 'deadline'
            ? `Das Schreiben hat länger als ${this.cfg.maxMinutes} Minuten gedauert und wurde abgebrochen.`
            : 'Beim Schreiben ist etwas schiefgegangen. Bitte noch einmal versuchen.';
        job.update({ state: 'failed', error });
        // a shutdown leaves the state "writing" on disk: after a restart the link says "interrupted"
        if (stop !== 'stop') this.store.writeMeta(job.id, metaOf(job));
        this.log(stop ? 'warn' : 'error', `doc ${job.id.slice(0, 4)} key=${job.keyId} failed: ${stop || (e && e.name) || 'Error'}`);
      })
      .finally(() => {
        job.prepared = null;          // nothing of the text stays in memory longer than needed
        this.current = null;
        job.finish();
        try { this.store.cleanup(); } catch { /* next time */ }
        this.pump();
      });
  }

  /** Shutdown: the running job stops at its next piece, the waiting ones never start. */
  stopAll() {
    this.stopping = true;
    for (const job of this.waiting.splice(0)) {
      job.update({ state: 'failed', error: 'Der Server wurde neu gestartet, bevor das PDF fertig war. Bitte den Text noch einmal schicken.' });
      job.finish();
    }
  }

  forgetOld(keepMs = HOUR) {
    const now = Date.now();
    for (const [id, job] of this.store.jobs) if (job.ended && now - job.created > keepMs) this.store.jobs.delete(id);
    for (const map of [this.calls, this.docs]) for (const key of [...map.keys()]) if (!this.recent(map, key, now).length) map.delete(key);
  }
}

/** What a document's .json holds: never the text. */
export function metaOf(job) {
  return {
    state: job.state === 'done' || job.state === 'failed' ? job.state : 'writing',
    created: job.created, account: job.account, title: job.title, pages: job.pages,
    settings: job.options, model: job.model, error: job.state === 'failed' ? job.error : null,
    seed: job.seed, pieces: job.total, unsupported: job.unsupported || [], notes: job.notes || [], source: job.source || null,
  };
}
