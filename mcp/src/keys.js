// API keys: format, hashing, and the store that maps a key to its account.
//
// A key is `ink_` + 30 random base62 characters + 6 base62 characters of the CRC32 of
// the first 34 (GitHub's token layout): about 178 bits, and a typo is rejected before
// any lookup. Keys of the earlier server (43 characters of base64url) stay valid.
// Only SHA-256 hashes are stored anywhere; every known hash is compared in constant time.
//
// Sources of hashes, all merged:
//   HANDSCHRIFT_KEY_HASHES          comma-separated hashes, account "standard"
//   <data>/keys.json                 written by the key tool (src/keys-cli.js), re-read when it changes
//   mcp/keys.json in the model repo  read at most once a minute; dropped after an hour unreadable
// File format: { "keys": [ { "sha256", "account"?, "label"?, "created"?, "expires"?, "revoked"? } ],
//                "accounts": { "<account>": { "model"?: "<model id>" | "neuest" } } }
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

export const KEY_RE = /^ink_[0-9A-Za-z]{36}$/;
export const LEGACY_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const REFRESH_MS = 60_000;          // remote keys: at most one read a minute
export const STALE_MS = 3_600_000;         // remote keys: dropped after an hour without a good read
const LOCAL_CHECK_MS = 2_000;              // local file: its mtime looked at this often
export const DEFAULT_ACCOUNT = 'standard';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(text) {
  let c = 0xFFFFFFFF;
  for (const b of Buffer.from(text, 'utf8')) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
const base62 = (n, width) => {
  let s = '';
  for (let i = 0; i < width; i++) { s = B62[n % 62] + s; n = Math.floor(n / 62); }
  return s;
};

/** A fresh key. */
export function newKey() {
  let body = 'ink_';
  for (let i = 0; i < 30; i++) body += B62[randomInt(62)];
  return body + base62(crc32(body), 6);
}

/** Whether a string has the shape of a key (new with a valid checksum, or legacy). */
export function wellFormed(key) {
  if (typeof key !== 'string') return false;
  if (LEGACY_KEY_RE.test(key)) return true;
  return KEY_RE.test(key) && base62(crc32(key.slice(0, 34)), 6) === key.slice(34);
}

export const keyHash = (key) => createHash('sha256').update(key, 'utf8').digest('hex');
/** What logs and the key tool show of a key: 8 hex characters of its hash. */
export const keyId = (hash) => hash.slice(0, 8);

/** Entries of a keys.json -> [{ sha256, account, label, expires, revoked }], bad ones skipped. */
export function parseKeysFile(raw) {
  const data = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
  const entries = data && typeof data === 'object' && Array.isArray(data.keys) ? data.keys : [];
  const keys = [];
  for (const e of entries) {
    const h = e && typeof e === 'object' ? String(e.sha256 || '').trim().toLowerCase() : '';
    if (!HASH_RE.test(h)) continue;
    keys.push({
      sha256: h,
      account: typeof e.account === 'string' && e.account ? e.account : DEFAULT_ACCOUNT,
      label: typeof e.label === 'string' ? e.label : '',
      expires: e.expires ? Date.parse(e.expires) : null,
      revoked: e.revoked === true,
    });
  }
  const accounts = data && typeof data.accounts === 'object' && data.accounts ? data.accounts : {};
  return { keys, accounts };
}

export class KeyStore {
  /**
   * envHashes: hashes from the environment; file: path of the local keys.json;
   * fetchRemote: () => bytes | null (throws when unreadable), or null; log.
   */
  constructor({ envHashes = [], file = null, fetchRemote = null, log = () => {}, now = () => Date.now() } = {}) {
    this.log = log;
    this.now = now;
    this.env = envHashes.filter((h) => HASH_RE.test(h)).map((sha256) => ({ sha256, account: DEFAULT_ACCOUNT, label: 'env', expires: null, revoked: false }));
    if (this.env.length !== envHashes.length) log('warn', `keys: ${envHashes.length - this.env.length} entries of HANDSCHRIFT_KEY_HASHES are not SHA-256 hex and ignored`);
    this.file = file;
    this.local = { keys: [], accounts: {} };
    this.localStamp = null;
    this.localCheckedAt = -Infinity;
    this.fetchRemote = fetchRemote;
    this.remote = { keys: [], accounts: {} };
    this.remoteReadAt = null;
    this.remoteGoodAt = null;
  }

  /** Reads the local file again when it changed. Cheap; called before every check. */
  refreshLocal(force = false) {
    if (!this.file) return;
    const t = this.now();
    if (!force && t - this.localCheckedAt < LOCAL_CHECK_MS) return;
    this.localCheckedAt = t;
    let stamp = null;
    try { const st = statSync(this.file); stamp = `${st.mtimeMs}:${st.size}`; } catch { stamp = null; }
    if (stamp === this.localStamp) return;
    this.localStamp = stamp;
    if (stamp === null) { this.local = { keys: [], accounts: {} }; return; }
    try {
      this.local = parseKeysFile(readFileSync(this.file));
    } catch (e) {
      // a half-written or broken file: the keys of the last good read stay
      this.log('warn', `keys: ${this.file} not readable (${e.name}), ${this.local.keys.length} keys kept`);
      this.localStamp = null;
    }
  }

  /** Reads the remote file, at most once per REFRESH_MS (never inside a request). */
  async refreshRemote() {
    if (!this.fetchRemote) return;
    const t = this.now();
    if (this.remoteReadAt !== null && t - this.remoteReadAt < REFRESH_MS) return;
    this.remoteReadAt = t;
    try {
      const raw = await this.fetchRemote();
      this.remote = raw ? parseKeysFile(raw) : { keys: [], accounts: {} };
      this.remoteGoodAt = t;
    } catch (e) {
      if (this.remote.keys.length && (this.remoteGoodAt === null || t - this.remoteGoodAt > STALE_MS)) {
        this.log('warn', `keys: remote keys not readable for over an hour (${e.name}), ${this.remote.keys.length} keys dropped`);
        this.remote = { keys: [], accounts: {} };
      } else {
        this.log('warn', `keys: remote keys not readable (${e.name}), ${this.remote.keys.length} keys kept`);
      }
    }
  }

  get configured() {
    return this.env.length + this.local.keys.length + this.remote.keys.length > 0;
  }

  /** The account settings of one account (local file before remote). */
  account(name) {
    return { ...(this.remote.accounts[name] || {}), ...(this.local.accounts[name] || {}) };
  }

  /**
   * key -> { keyId, account, settings } or null. Every known hash is compared in
   * constant time, revoked and expired ones too, so that timing tells nothing.
   */
  check(key) {
    if (!wellFormed(key)) return null;
    this.refreshLocal();
    const h = Buffer.from(keyHash(key), 'hex');
    const t = this.now();
    let hit = null, dead = false;
    for (const e of [...this.env, ...this.local.keys, ...this.remote.keys]) {
      if (!timingSafeEqual(h, Buffer.from(e.sha256, 'hex'))) continue;
      if (e.revoked || (e.expires && e.expires <= t)) dead = true;    // revoked in any source: revoked
      else if (!hit) hit = e;
    }
    if (!hit || dead) return null;
    return { keyId: keyId(hit.sha256), account: hit.account, settings: this.account(hit.account) };
  }
}
