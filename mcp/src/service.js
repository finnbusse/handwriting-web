// The server's work, apart from HTTP and MCP: start a document, wait for it, answer
// about it. One instance per process; the MCP tools (server.js) call into it.
import { readFile } from 'node:fs/promises';
import { Job, Refused, Store, Writer, metaOf } from './jobs.js';
import { EnginePool } from './engine/pool.js';
import { ModelSource, HubReader } from './models.js';
import { KeyStore } from './keys.js';
import { prepareDocument, writeDocument, documentPdf } from './pipeline.js';
import { pageSvg } from './preview.js';
import { readArguments, todayIn, SCHEMES } from './options.js';

export const PAGE_CHUNK = 90_000;          // characters of SVG per view call
export const PDF_CHUNK = 75_000;           // bytes of PDF per view call (100,000 characters of base64)
const PEN_NAMES = { fineliner: 'Fineliner', fueller: 'Füller', bleistift: 'Bleistift' };
const INK_NAMES = { blueblack: 'Blauschwarz', black: 'Schwarz', blue: 'Königsblau' };
const RESTART = 'Der Server startet gerade neu. Bitte den Text gleich noch einmal schicken.';
const NO_MODEL = 'Das Handschrift-Modell ist gerade nicht verfügbar. Bitte später noch einmal versuchen.';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const minutes = (ms) => (ms < 90_000 ? `etwa ${Math.max(10, Math.round(ms / 10_000) * 10)} Sekunden` : `etwa ${Math.round(ms / 60_000)} Minuten`);

export class Service {
  constructor(cfg, log, { reader, pool } = {}) {
    this.cfg = cfg;
    this.log = log;
    const source = reader !== undefined ? reader
      : cfg.modelRepo ? new HubReader(cfg.modelRepo, cfg.hfToken) : null;
    this.models = new ModelSource({ modelDir: cfg.modelDir, data: cfg.data, reader: cfg.modelDir ? null : source, log });
    this.keys = new KeyStore({
      envHashes: cfg.keyHashes, file: cfg.keysFile, log,
      fetchRemote: source ? () => source.read('mcp/keys.json') : null,
    });
    this.store = new Store({ data: cfg.data, keepDays: cfg.keepDays, maxMb: cfg.maxMb, log });
    this.pool = pool || new EnginePool({ size: cfg.workers, log });
    this.writer = new Writer(cfg, this.store, (job) => this.run(job), log);
    this.msPerPiece = 400 / Math.min(cfg.workers, 3);      // a first guess, then measured
    this.stopping = false;
    this.timers = [];
  }

  async start() {
    this.keys.refreshLocal(true);
    await this.keys.refreshRemote();
    this.store.cleanup();
    this.timers.push(setInterval(() => { this.keys.refreshRemote().catch(() => {}); }, 30_000));
    this.timers.push(setInterval(() => { try { this.store.cleanup(); } catch { /* next hour */ } this.writer.forgetOld(); }, 3_600_000));
    for (const t of this.timers) t.unref();
    // the model in the background: a first request does not wait for the download twice
    this.models.get(null).then((m) => (m ? this.pool.load(m.version, m.manifest, m.bin) : null)).catch(() => {});
  }

  async stop() {
    this.stopping = true;
    this.writer.stopAll();
    for (const t of this.timers) clearInterval(t);
    const current = this.writer.current;
    if (current) await Promise.race([current.finished, new Promise((r) => setTimeout(r, 5_000))]);
    await this.pool.close();
  }

  // ---------------------------------------------------------------- writing

  /** Writes one job (called by the writer, one at a time). */
  async run(job) {
    const { version, manifest, bin } = job.modelData;
    job.update({ state: 'writing' });
    await this.pool.load(version, manifest, bin);
    const t0 = performance.now();
    const out = await writeDocument(job.prepared, this.pool, manifest, job.settings, {
      onProgress: (done, total, phase) => job.update({ done, state: phase }),
      stopped: () => job.stopped(),
    });
    const pdf = await documentPdf(out.laid, { look: job.look, title: job.title, date: new Date() });
    this.store.savePdf(job.id, pdf);
    out.laid.pages.forEach((_, i) => this.store.savePage(job.id, i + 1, pageSvg(out.laid, i, job.look)));
    const ms = performance.now() - t0;
    if (job.total) this.msPerPiece = 0.7 * this.msPerPiece + 0.3 * (out.ms.write / job.total);
    job.times = out.ms;
    job.update({ pages: out.laid.pages.length });
    this.log('info', `doc ${job.id.slice(0, 4)} key=${job.keyId} model=${version} pieces=${job.total} pages=${out.laid.pages.length} retried=${out.retried} kept=${out.kept} write=${out.ms.write}ms retry=${out.ms.retry}ms layout=${out.ms.layout}ms total=${Math.round(ms)}ms bytes=${pdf.length}`);
  }

  /** Link base: the public address, else the request's own host (only a plain host passes). */
  baseUrl(headers = {}, secure = false) {
    if (this.cfg.publicUrl) return this.cfg.publicUrl;
    const HOST = /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/;
    const hosts = [headers['x-forwarded-host'], headers.host].map((v) => String(v || '').split(',')[0].trim());
    const host = hosts.find((h) => HOST.test(h)) || 'localhost';
    let proto = String(headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto !== 'http' && proto !== 'https') proto = secure ? 'https' : 'http';
    return `${proto}://${host}`;
  }

  /**
   * The generating tool. principal: { keyId, account, settings }; args: tool arguments;
   * ctx: { base, timeZone, signal, onProgress(job) }. -> { text, structured, isError }
   */
  async write(principal, args, ctx, from = null) {
    try {
      return await this._write(principal, args, ctx, from);
    } catch (e) {
      if (e instanceof Refused) {
        this.log('info', `call key=${principal.keyId} refused: ${e.message.slice(0, 40)}`);
        return { isError: true, text: e.message };
      }
      this.log('error', `call key=${principal.keyId} error: ${e && e.name}`);
      return { isError: true, text: 'Beim Schreiben ist etwas schiefgegangen. Bitte später noch einmal versuchen.' };
    }
  }

  /** Writes a stored document of this account again: same text and settings, a new seed. */
  async rewrite(principal, id, seed, ctx) {
    const found = this.find(principal, id);
    const text = found ? this.store.text(id) : null;
    if (!found || text === null) {
      this.log('info', `rewrite key=${principal.keyId} refused: unknown document`);
      return { isError: true, text: 'Dieses Dokument gibt es nicht (mehr) oder es gehört zu einem anderen Schlüssel. Dokumente bleiben 7 Tage gespeichert; danach den Text neu mit handschrift_pdf schicken.' };
    }
    const options = found.job ? found.job.options : found.meta.settings;
    const args = { ...options, text, ...(seed === undefined || seed === null ? {} : { seed }) };
    return this.write(principal, args, ctx, id);
  }

  async _write(principal, args, ctx, from) {
    const t0 = performance.now();
    if (this.stopping) throw new Refused(RESTART);
    this.writer.countCall(principal.keyId);
    const input = readArguments(args, { maxChars: this.cfg.maxChars, Refused });
    const modelData = await this.models.get(principal.settings && principal.settings.model);
    if (!modelData) throw new Refused(NO_MODEL);
    const token = this.writer.reserve(principal.keyId);
    let job = null;
    try {
      const prepared = prepareDocument(input.text, modelData.manifest.charset, { format: input.options.format, today: todayIn(ctx.timeZone || this.cfg.timeZone) });
      if (!prepared.plan.pieces.length) {
        throw new Refused('In diesem Text steht nichts, was sich mit der Hand schreiben lässt (nur Zeichen, die die Handschrift nicht kann, oder nur Formatierung).');
      }
      job = new Job({
        keyId: principal.keyId, account: principal.account, prepared, settings: input.settings, look: input.look,
        model: modelData.version, title: prepared.title, options: { ...input.options },
      });
      job.modelData = modelData;
      job.seed = input.seed;
      job.unsupported = prepared.unsupported;
      job.notes = [...prepared.src.notes, ...input.notes];
      job.source = from;
      this.store.saveText(job.id, input.text);
      this.writer.submit(job);
    } finally {
      if (!job) this.writer.release(principal.keyId, token);
    }
    this.log('info', `call key=${principal.keyId} doc=${job.id.slice(0, 4)} chars=${[...input.text].length} pieces=${job.total} format=${job.prepared ? job.prepared.src.format : '-'} queue=${this.writer.waiting.length} ${Object.values(input.options).join(',')}`);
    const unlisten = ctx.onProgress ? (job.listeners.add(ctx.onProgress), () => job.listeners.delete(ctx.onProgress)) : () => {};
    try {
      await new Promise((resolve) => {
        const timer = setTimeout(done, this.cfg.waitSeconds * 1000);
        const poll = setInterval(() => { if (this.stopping || (ctx.signal && ctx.signal.aborted)) done(); }, 100);
        job.finished.then(done);
        function done() { clearTimeout(timer); clearInterval(poll); resolve(); }
      });
    } finally {
      unlisten();
    }
    this.log('info', `answer key=${job.keyId} doc=${job.id.slice(0, 4)} state=${job.state} after ${Math.round(performance.now() - t0)}ms`);
    if (job.state === 'failed') return { isError: true, text: job.error };
    if (this.stopping && job.state !== 'done') return { isError: true, text: RESTART };
    return this.answer(job, ctx.base);
  }

  /** The tool result of a job that is done or still being written. */
  answer(job, base) {
    const link = `${base}/files/${job.id}`;
    const o = job.options;
    const done = job.state === 'done';
    const settings = `${o.papier}, Schrift ${o.groesse}, ${PEN_NAMES[o.stift]}, ${INK_NAMES[o.tinte]}${o.farbe === 'dunkel' ? ', dunkles Papier' : ''}, Lesbarkeit ${String(o.lesbarkeit).replace('.', ',')}`;
    const again = job.source ? ` (neu geschrieben aus ${job.source})` : '';
    const lines = done
      ? [`Fertig${again}: „${job.title}“, ${plural(job.pages, 'Seite', 'Seiten')} als PDF: ${link}`,
        'Gib dem Nutzer diesen Link (7 Tage gültig).']
      : [`Wird noch geschrieben${again}: „${job.title}“ (${job.total} Stücke, ${job.done} fertig, noch ${minutes(Math.max(1, job.total - job.done) * this.msPerPiece + (this.writer.position(job) ? 30_000 * this.writer.position(job) : 0))}).`,
        `Der Link zeigt den Fortschritt und danach das PDF: ${link}`,
        'Gib dem Nutzer jetzt diesen Link; das Werkzeug nicht noch einmal aufrufen.'];
    lines.push(`Einstellungen: ${settings}; seed ${job.seed}.`);
    if (job.unsupported.length) {
      const shown = job.unsupported.slice(0, 8).map((c) => `„${c}“`).join(', ');
      lines.push(`Weggelassen, weil die Handschrift diese Zeichen nicht kann: ${shown}${job.unsupported.length > 8 ? ' …' : ''}.`);
    }
    if (job.notes.length) lines.push(`Hinweise: ${job.notes.join('; ')}.`);
    const structured = {
      document_id: job.id, status: done ? 'fertig' : 'schreibt', seiten: done ? job.pages : null, link, titel: job.title,
      stuecke: job.total, einstellungen: { ...o }, seed: job.seed, modell: job.model,
      weggelassen: job.unsupported.slice(0, 20), hinweise: job.notes.slice(0, 10), quelle: job.source || null,
    };
    return { isError: false, text: lines.join('\n'), structured };
  }

  // ---------------------------------------------------------------- the view's tools

  /** A document of this account: { job?, meta } or null. Other accounts' documents do not exist. */
  find(principal, id) {
    const job = this.store.base(id) ? this.store.jobs.get(id) : null;
    const meta = job ? null : this.store.meta(id);
    const account = job ? job.account : meta && meta.account;
    if ((!job && !meta) || account !== principal.account) return null;
    return { job, meta };
  }

  /** This account's recent documents, newest first. */
  list(principal, base, limit = 20) {
    const keep = this.cfg.keepDays * 86_400_000;
    return this.store.list(principal.account, limit).map((m) => {
      const job = this.store.jobs.get(m.id);
      const state = job && !job.ended ? (job.state === 'queued' ? 'wartet' : 'schreibt') : m.state === 'done' ? 'fertig' : 'fehler';
      return {
        document_id: m.id, status: state, titel: m.title, seiten: m.pages ?? null, link: `${base}/files/${m.id}`,
        erstellt: new Date(m.created).toISOString(), ablauf: new Date(m.created + keep).toISOString(),
      };
    });
  }

  /** The state of a document of this account, for the model and the view. */
  status(principal, id, base) {
    const found = this.find(principal, id);
    const link = `${base}/files/${id}`;
    if (!found) {
      return { status: 'unbekannt', document_id: String(id).slice(0, 40), text: `Dieses Dokument gibt es nicht (mehr) oder es gehört zu einem anderen Schlüssel. PDFs bleiben ${this.cfg.keepDays} Tage abrufbar.` };
    }
    const { job, meta } = found;
    const m = job ? metaOf(job) : meta;
    let status, phase = null, done = m.pieces ?? null, place = 0, error = null;
    if (job && !job.ended) {
      status = job.state === 'queued' ? 'wartet' : 'schreibt';
      phase = job.state; done = job.done; place = this.writer.position(job);
    } else if (m.state === 'done') status = 'fertig';
    else {
      status = 'fehler';
      error = m.state === 'failed' ? (m.error || 'Beim Schreiben ist etwas schiefgegangen.') : 'Das Schreiben wurde unterbrochen, weil der Server neu gestartet ist. Bitte neu schreiben lassen.';
    }
    const expires = new Date(m.created + this.cfg.keepDays * 86_400_000).toISOString();
    const out = {
      document_id: id, status, link, titel: m.title, seiten: status === 'fertig' ? m.pages : null,
      stuecke: m.pieces ?? 0, fertige_stuecke: done ?? 0, platz: place, phase, fehler: error,
      einstellungen: m.settings || {}, seed: m.seed ?? null, modell: m.model || null,
      weggelassen: (m.unsupported || []).slice(0, 20), hinweise: (m.notes || []).slice(0, 10), ablauf: expires,
    };
    const head = `„${m.title}“: `;
    out.text = status === 'fertig' ? `${head}fertig, ${plural(m.pages, 'Seite', 'Seiten')}. PDF: ${link} (gültig bis ${expires.slice(0, 10)}).`
      : status === 'fehler' ? `${head}${error}`
        : status === 'wartet' ? `${head}wartet auf die Texte davor (Platz ${place}). Link: ${link}`
          : `${head}schreibt … ${done} von ${m.pieces} Stücken${phase === 'retrying' ? ', schief geratene werden neu geschrieben' : phase === 'layout' ? ', setzt die Seiten' : ''}. Link: ${link}`;
    if (out.weggelassen.length) out.text += `\nWeggelassen: ${out.weggelassen.map((c) => `„${c}“`).join(', ')}.`;
    if (out.hinweise.length) out.text += `\nHinweise: ${out.hinweise.join('; ')}.`;
    return out;
  }

  async page(principal, id, n, part = 0) {
    const found = this.find(principal, id);
    const pages = found ? (found.job ? found.job.pages : found.meta.pages) : null;
    const file = found ? this.store.pagePath(id, n) : null;
    if (!file) return null;
    const svg = await readFile(file, 'utf8');
    const parts = Math.max(1, Math.ceil(svg.length / PAGE_CHUNK));
    if (!Number.isInteger(part) || part < 0 || part >= parts) return null;
    return { document_id: id, seite: n, seiten: pages, teil: part, teile: parts, svg: svg.slice(part * PAGE_CHUNK, (part + 1) * PAGE_CHUNK) };
  }

  async pdf(principal, id, part = 0) {
    const found = this.find(principal, id);
    const file = found ? this.store.pdfPath(id) : null;
    if (!file) return null;
    const bytes = await readFile(file);
    const parts = Math.max(1, Math.ceil(bytes.length / PDF_CHUNK));
    if (!Number.isInteger(part) || part < 0 || part >= parts) return null;
    const title = found.job ? found.job.title : found.meta.title;
    return { document_id: id, teil: part, teile: parts, bytes: bytes.length, dateiname: fileName(title),
      base64: bytes.subarray(part * PDF_CHUNK, (part + 1) * PDF_CHUNK).toString('base64') };
  }
}

/** A file name from a title: letters, digits, spaces and a few marks, ".pdf". */
export function fileName(title) {
  const clean = String(title || 'Handschrift').normalize('NFC').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return `${clean || 'Handschrift'}.pdf`;
}

export { SCHEMES };
