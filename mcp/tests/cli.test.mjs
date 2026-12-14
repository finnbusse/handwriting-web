// The key tool and the vendored engine's manifest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KeyStore, keyHash } from '../src/keys.js';

const MCP_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const run = (dir, args, input) => execFileSync(process.execPath, ['src/keys-cli.js', ...args], {
  cwd: MCP_DIR, env: { PATH: process.env.PATH, HANDSCHRIFT_DATA: dir }, encoding: 'utf8', input,
});

test('key tool: create shows the key once and stores only its hash; list, rotate, revoke', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hw-mcp-cli-'));
  try {
    const out = run(dir, ['create', '--label', 'Laptop', '--account', 'schule']);
    const key = /(ink_[0-9A-Za-z]{36})/.exec(out)[1];
    const file = path.join(dir, 'keys.json');
    const stored = readFileSync(file, 'utf8');
    assert.ok(!stored.includes(key), 'only the hash is stored');
    assert.ok(stored.includes(keyHash(key)));
    assert.equal(statSync(file).mode & 0o077, 0, 'the file is private');
    const store = new KeyStore({ file });
    store.refreshLocal(true);
    assert.equal(store.check(key).account, 'schule');

    const id = keyHash(key).slice(0, 8);
    const list = run(dir, ['list']);
    assert.ok(list.includes(id) && list.includes('Laptop') && !list.includes(key));

    const rotated = run(dir, ['rotate', id]);
    const next = /(ink_[0-9A-Za-z]{36})/.exec(rotated)[1];
    assert.notEqual(next, key);
    assert.match(rotated, /stays valid until/);
    const after = new KeyStore({ file });
    after.refreshLocal(true);
    assert.ok(after.check(key), 'the old key works during the overlap');
    assert.equal(after.check(next).account, 'schule');

    run(dir, ['revoke', id]);
    const revoked = new KeyStore({ file });
    revoked.refreshLocal(true);
    assert.equal(revoked.check(key), null);
    assert.ok(revoked.check(next));
    assert.equal(run(dir, ['hash'], `${next}\n`).trim(), keyHash(next));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the vendored engine matches its manifest (never edited by hand)', () => {
  const vendor = path.join(MCP_DIR, 'vendor');
  const manifest = JSON.parse(readFileSync(path.join(vendor, 'MANIFEST.json'), 'utf8'));
  assert.match(manifest.commit, /^[0-9a-f]{40}$/);
  for (const [file, hash] of Object.entries(manifest.files)) {
    const actual = createHash('sha256').update(readFileSync(path.join(vendor, file))).digest('hex');
    assert.equal(actual, hash, file);
  }
});
