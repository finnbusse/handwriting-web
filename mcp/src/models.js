// The writing models. Either one local folder (HANDSCHRIFT_MODEL_DIR: model.json +
// model.bin, the folder's name is the version), or the private model repository
// (HANDSCHRIFT_MODEL_REPO, read with HF_TOKEN): models/index.json lists the published
// versions newest first, each in models/<id>/ with model.json (manifest with sha256 and
// bytes of the weights) and model.bin. Downloads are checked against the manifest and
// cached in <data>/models/<id>/. Only reads from the network.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, readdir, writeFile, access } from 'node:fs/promises';
import path from 'node:path';

export const CHECK_EVERY_MS = 600_000;     // a look for a newer version at most this often
export const NEWEST = 'neuest';             // an account's model setting for "the newest"
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEEP_LOADED = 2;                       // decoded models kept in memory

/** Reads files of the model repository over HTTPS. read(path) -> Buffer | null (404); throws otherwise. */
export class HubReader {
  constructor(repo, token, fetchImpl = globalThis.fetch) {
    this.repo = repo;
    this.token = token;
    this.fetch = fetchImpl;
  }

  async read(file) {
    const url = `https://huggingface.co/${this.repo}/resolve/main/${file.split('/').map(encodeURIComponent).join('/')}`;
    const headers = this.token ? { authorization: `Bearer ${this.token}` } : {};
    const res = await this.fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(120_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { name: 'HubError' });
    return Buffer.from(await res.arrayBuffer());
  }
}

/** The same interface over a local folder with the repository's layout (tests, mirrors). */
export class FolderReader {
  constructor(dir) { this.dir = dir; }
  async read(file) {
    try { return await readFile(path.join(this.dir, ...file.split('/'))); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Throws unless model.bin matches the manifest (format 1). */
export function checkModel(manifest, bin) {
  if (!manifest || manifest.format !== 1) throw Object.assign(new Error('unsupported model format'), { name: 'ModelError' });
  if (manifest.bytes !== undefined && manifest.bytes !== bin.length) throw Object.assign(new Error('model.bin size differs'), { name: 'ModelError' });
  if (manifest.sha256 && manifest.sha256 !== sha256(bin)) throw Object.assign(new Error('model.bin checksum differs'), { name: 'ModelError' });
}

export class ModelSource {
  /** cfg: { modelDir, data }; reader: HubReader | FolderReader | null; log */
  constructor({ modelDir = null, data, reader = null, log = () => {}, now = () => Date.now() }) {
    this.modelDir = modelDir;
    this.cache = path.join(data, 'models');
    this.reader = reader;
    this.log = log;
    this.now = now;
    this.index = null;            // { models: [{ id, ... }], research: [...] }
    this.checkedAt = null;
    this.loaded = new Map();      // id -> { version, manifest, bin }
    this.pending = new Map();     // id -> Promise
    this.newestId = null;
  }

  /** The version a fresh document gets by default (null while none is known). */
  get version() {
    if (this.modelDir) return path.basename(this.modelDir);
    return this.newestId;
  }

  /** Which version `wanted` (an account's setting) means right now. */
  async resolve(wanted) {
    if (this.modelDir) return path.basename(this.modelDir);
    await this.refreshIndex();
    if (wanted && wanted !== NEWEST && ID_RE.test(wanted)) return wanted;
    return this.newestId;
  }

  async refreshIndex(force = false) {
    if (!this.reader) return;
    const t = this.now();
    if (!force && this.checkedAt !== null && t - this.checkedAt < CHECK_EVERY_MS && this.newestId) return;
    this.checkedAt = t;
    try {
      const raw = await this.reader.read('models/index.json');
      const index = raw ? JSON.parse(raw.toString('utf8')) : { models: [] };
      const first = (index.models || []).find((m) => m && ID_RE.test(String(m.id || '')));
      this.index = index;
      if (first && first.id !== this.newestId) this.log('info', `model: newest version is ${first.id}`);
      this.newestId = first ? first.id : this.newestId;
    } catch (e) {
      this.log('warn', `model: repository index not readable (${e.name}); ${this.newestId ? `keeping ${this.newestId}` : 'no model yet'}`);
      if (!this.newestId) this.newestId = await this.newestCached();
    }
  }

  /** Offline at start: the version cached last (ids end in a timestamp, so the largest). */
  async newestCached() {
    try {
      const ids = (await readdir(this.cache)).filter((d) => ID_RE.test(d) && !d.startsWith('.')).sort().reverse();
      for (const id of ids) {
        try { await access(path.join(this.cache, id, 'model.bin')); return id; } catch { /* incomplete */ }
      }
    } catch { /* no cache */ }
    return null;
  }

  /** wanted (account setting or null) -> { version, manifest, bin }, or null when no model can be had. */
  async get(wanted = null) {
    let id;
    try { id = await this.resolve(wanted); } catch { id = null; }
    if (!id) return null;
    if (this.loaded.has(id)) {
      const m = this.loaded.get(id);
      this.loaded.delete(id); this.loaded.set(id, m);    // most recently used last
      return m;
    }
    if (!this.pending.has(id)) {
      this.pending.set(id, this.load(id).finally(() => this.pending.delete(id)));
    }
    try {
      const m = await this.pending.get(id);
      this.loaded.set(id, m);
      while (this.loaded.size > KEEP_LOADED) this.loaded.delete(this.loaded.keys().next().value);
      return m;
    } catch (e) {
      this.log('warn', `model: ${id} not loadable (${e.name})`);
      return null;
    }
  }

  async load(id) {
    if (this.modelDir) {
      const manifest = JSON.parse(await readFile(path.join(this.modelDir, 'model.json'), 'utf8'));
      const bin = await readFile(path.join(this.modelDir, 'model.bin'));
      checkModel(manifest, bin);
      this.log('info', `model: ${id} loaded from the model folder`);
      return { version: id, manifest, bin };
    }
    const folder = path.join(this.cache, id);
    try {
      const manifest = JSON.parse(await readFile(path.join(folder, 'model.json'), 'utf8'));
      const bin = await readFile(path.join(folder, 'model.bin'));
      checkModel(manifest, bin);
      return { version: id, manifest, bin };
    } catch { /* not cached or damaged: fetch */ }
    if (!this.reader) throw Object.assign(new Error('no model source'), { name: 'ModelError' });
    const rawManifest = await this.reader.read(`models/${id}/model.json`);
    const bin = rawManifest ? await this.reader.read(`models/${id}/model.bin`) : null;
    if (!rawManifest || !bin) throw Object.assign(new Error('model files missing'), { name: 'ModelError' });
    const manifest = JSON.parse(rawManifest.toString('utf8'));
    checkModel(manifest, bin);
    await mkdir(this.cache, { recursive: true });
    const tmp = path.join(this.cache, `.get-${id}-${process.pid}`);
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp);
    await writeFile(path.join(tmp, 'model.json'), rawManifest);
    await writeFile(path.join(tmp, 'model.bin'), bin);
    await rm(folder, { recursive: true, force: true });
    await rename(tmp, folder);
    this.log('info', `model: ${id} downloaded and checked (${bin.length} bytes)`);
    await this.prune(id);
    return { version: id, manifest, bin };
  }

  /** Cached versions other than the newest, the one just fetched and the loaded ones go. */
  async prune(keep) {
    const wanted = new Set([keep, this.newestId, ...this.loaded.keys()]);
    try {
      for (const d of await readdir(this.cache)) {
        if (!wanted.has(d) && !d.startsWith('.')) await rm(path.join(this.cache, d), { recursive: true, force: true });
      }
    } catch { /* nothing cached */ }
  }
}
