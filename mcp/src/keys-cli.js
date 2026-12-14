// The key tool: npm run key -- <command>
//
//   create [--label <text>] [--account <name>] [--expires <YYYY-MM-DD>]
//                         a new key; shown once, only its SHA-256 hash is stored
//   list                  id, account, label, created, expires, revoked (never a key)
//   revoke <id>           revokes the key with this id (8 hex characters, see list)
//   rotate <id>           a new key with the same account and label; the old one
//                         stays valid for 7 more days, then expires
//   hash                  reads a key from standard input and prints its hash
//                         (for HANDSCHRIFT_KEY_HASHES or a keys.json kept elsewhere)
//
// The file is HANDSCHRIFT_KEYS_FILE, else <HANDSCHRIFT_DATA>/keys.json. The running
// server notices changes within two seconds; no restart.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { newKey, keyHash, keyId, wellFormed, DEFAULT_ACCOUNT } from './keys.js';

const ROTATE_DAYS = 7;
const cfg = loadConfig(process.env);
const file = cfg.keysFile;
const [command, ...rest] = process.argv.slice(2);

function option(name) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : null;
}
function load() {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return { keys: Array.isArray(data.keys) ? data.keys : [], accounts: data.accounts && typeof data.accounts === 'object' ? data.accounts : {} };
  } catch (e) {
    if (e.code === 'ENOENT') return { keys: [], accounts: {} };
    console.error(`${file} is not readable: ${e.message}`);
    process.exit(1);
  }
}
function save(data) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
function find(data, id) {
  const hits = data.keys.filter((k) => typeof k.sha256 === 'string' && k.sha256.startsWith(String(id || '').toLowerCase()));
  if (!id || hits.length !== 1) {
    console.error(hits.length ? `id ${id} is ambiguous` : `no key with id ${id}`);
    process.exit(1);
  }
  return hits[0];
}
function add(data, { account, label, expires }) {
  const key = newKey();
  const entry = { sha256: keyHash(key), account: account || DEFAULT_ACCOUNT, label: label || '', created: new Date().toISOString() };
  if (expires) {
    if (Number.isNaN(Date.parse(expires))) { console.error(`--expires ${expires} is not a date`); process.exit(1); }
    entry.expires = new Date(expires).toISOString();
  }
  data.keys.push(entry);
  return { key, entry };
}
function shown(key, entry) {
  console.log(`New key (id ${keyId(entry.sha256)}, account ${entry.account}). It is shown only now:\n\n  ${key}\n`);
  console.log('Send it as a header: "Authorization: Bearer <key>" (or "X-API-Key: <key>").');
}

switch (command) {
  case 'create': {
    const data = load();
    const { key, entry } = add(data, { account: option('account'), label: option('label'), expires: option('expires') });
    save(data);
    shown(key, entry);
    break;
  }
  case 'list': {
    const data = load();
    if (!data.keys.length) console.log(`no keys in ${file}`);
    for (const k of data.keys) {
      const flags = [k.revoked ? 'revoked' : '', k.expires ? `expires ${k.expires.slice(0, 10)}` : ''].filter(Boolean).join(', ');
      console.log(`${keyId(String(k.sha256))}  ${String(k.account || DEFAULT_ACCOUNT).padEnd(12)} ${String(k.created || '').slice(0, 10).padEnd(10)}  ${k.label || ''}${flags ? `  (${flags})` : ''}`);
    }
    break;
  }
  case 'revoke': {
    const data = load();
    const k = find(data, rest[0]);
    k.revoked = true;
    save(data);
    console.log(`key ${keyId(k.sha256)} revoked`);
    break;
  }
  case 'rotate': {
    const data = load();
    const old = find(data, rest[0]);
    const until = new Date(Date.now() + ROTATE_DAYS * 86_400_000).toISOString();
    if (!old.expires || old.expires > until) old.expires = until;
    const { key, entry } = add(data, { account: old.account, label: old.label });
    save(data);
    shown(key, entry);
    console.log(`The old key ${keyId(old.sha256)} stays valid until ${old.expires.slice(0, 10)}.`);
    break;
  }
  case 'hash': {
    const key = readFileSync(0, 'utf8').trim();
    if (!wellFormed(key)) { console.error('this is not a key'); process.exit(1); }
    console.log(keyHash(key));
    break;
  }
  default:
    console.log('usage: npm run key -- create [--label <text>] [--account <name>] [--expires <YYYY-MM-DD>] | list | revoke <id> | rotate <id> | hash');
    process.exit(command ? 1 : 0);
}
