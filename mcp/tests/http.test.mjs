// The HTTP surface without a model: authentication answers, methods, sizes, hosts,
// the files endpoint for unknown or broken ids, health and robots, headers on every answer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, connect, textOf } from './helpers.mjs';
import { newKey } from '../src/keys.js';
import { newId } from '../src/jobs.js';

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
const post = (url, headers = {}, body = INIT) => fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

let s;
before(async () => { s = await start({}, { model: false }); });
after(async () => { await s.close(); });

test('a call without a key gets 401 with WWW-Authenticate and a German hint, nothing else', async () => {
  const res = await post(`${s.url}/mcp`);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /^Bearer realm="[^"]+"$/);
  const body = await res.json();
  assert.equal(body.error, 'unauthorized');
  assert.match(body.message, /Authorization: Bearer/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('a wrong key gets 401 invalid_token; the key is never echoed or logged', async () => {
  const wrong = newKey();
  const res = await post(`${s.url}/mcp`, { authorization: `Bearer ${wrong}` });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/);
  const text = await res.text();
  assert.ok(!text.includes(wrong));
  assert.ok(!s.logs().includes(wrong));
});

test('a key in the query string or the path does not count', async () => {
  for (const url of [`${s.url}/mcp?key=${s.key}`, `${s.url}/mcp?api_key=${s.key}`, `${s.url}/k/${s.key}/mcp`]) {
    const res = await post(url);
    assert.ok([401, 404].includes(res.status), `${res.status} for a key in the URL`);
    await res.body?.cancel();
  }
  assert.ok(!s.logs().includes(s.key));
});

test('the right key works as Bearer, X-API-Key and X-Auth-Token; two different keys do not', async () => {
  for (const headers of [{ authorization: `Bearer ${s.key}` }, { 'x-api-key': s.key }, { 'x-auth-token': s.key }]) {
    const res = await post(`${s.url}/mcp`, headers);
    assert.equal(res.status, 200);
    await res.text();
  }
  const res = await post(`${s.url}/mcp`, { authorization: `Bearer ${s.key}`, 'x-api-key': newKey() });
  assert.equal(res.status, 401);
});

test('GET and DELETE on /mcp are 405 (stateless, no stream)', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(`${s.url}/mcp`, { method, headers: { authorization: `Bearer ${s.key}`, accept: 'text/event-stream' } });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  }
});

test('an oversized request is 413 before the MCP layer', async () => {
  const big = JSON.stringify({ ...INIT, params: { ...INIT.params, pad: 'x'.repeat(600 * 1024) } });
  const res = await post(`${s.url}/mcp`, { authorization: `Bearer ${s.key}` }, big);
  assert.equal(res.status, 413);
  assert.match((await res.json()).error.message, /zu groß/);
});

test('OAuth discovery, /api/v1 and unknown paths are 404; robots and health answer', async () => {
  for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/api/v1', '/api/v1/write', '/', '/mcp/other']) {
    const res = await fetch(s.url + p);
    assert.equal(res.status, 404, p);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    await res.text();
  }
  const robots = await fetch(`${s.url}/robots.txt`);
  assert.match(await robots.text(), /Disallow: \//);
  const health = await (await fetch(`${s.url}/healthz`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.busy, false);
});

test('files: broken ids are 404 without touching the disk, unknown ids a German page', async () => {
  for (const p of ['/files/..%2Fkeys.json', '/files/abc', '/files/' + 'a'.repeat(40), '/d/%00']) {
    const res = await fetch(s.url + p);
    assert.equal(res.status, 404, p);
    await res.text();
  }
  const res = await fetch(`${s.url}/files/${newId()}`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /gibt es nicht \(mehr\)/);
  assert.equal((await fetch(`${s.url}/files/${newId()}`, { method: 'POST' })).status, 405);
});

test('many wrong keys from one address get 429 with Retry-After', async () => {
  const t = await start({ HANDSCHRIFT_AUTH_FAILURES: '3' }, { model: false });
  try {
    for (let i = 0; i < 3; i++) await (await post(`${t.url}/mcp`, { authorization: `Bearer ${newKey()}` })).text();
    const res = await post(`${t.url}/mcp`, { authorization: `Bearer ${newKey()}` });
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    const ok = await post(`${t.url}/mcp`, { authorization: `Bearer ${t.key}` });
    assert.equal(ok.status, 200, 'a valid key still passes');
    await ok.text();
  } finally { await t.close(); }
});

test('with a public address, other Host headers get 421 (localhost stays allowed)', async () => {
  const t = await start({ HANDSCHRIFT_PUBLIC_URL: 'https://handschrift.example' }, { model: false });
  try {
    const port = new URL(t.url).port;
    const wrong = await new Promise((resolve, reject) => {
      import('node:http').then(({ request }) => {
        const req = request({ host: '127.0.0.1', port, path: '/healthz', headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject); req.end();
      });
    });
    assert.equal(wrong, 421);
    assert.equal((await fetch(`${t.url}/healthz`)).status, 200);
  } finally { await t.close(); }
});

test('an Origin outside the allowed list is 403 when the list is set', async () => {
  const t = await start({ HANDSCHRIFT_ALLOWED_ORIGINS: 'https://claude.ai' }, { model: false });
  try {
    const bad = await post(`${t.url}/mcp`, { authorization: `Bearer ${t.key}`, origin: 'https://evil.example' });
    assert.equal(bad.status, 403);
    const good = await post(`${t.url}/mcp`, { authorization: `Bearer ${t.key}`, origin: 'https://claude.ai' });
    assert.equal(good.status, 200);
    await good.text();
  } finally { await t.close(); }
});

test('revoked keys are refused at once, without a restart', async () => {
  const t = await start({}, { model: false, keys: [{ account: 'standard' }, { account: 'standard', revoked: true }] });
  try {
    assert.equal((await post(`${t.url}/mcp`, { authorization: `Bearer ${t.keys[1]}` })).status, 401);
  } finally { await t.close(); }
});

test('without a model, writing answers with one German error line, not an exception', async () => {
  const client = await connect(s.url, s.key);
  const r = await client.callTool({ name: 'handschrift_pdf', arguments: { text: 'Hallo' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /Handschrift-Modell|Modell/);
  assert.ok(!textOf(r).includes('\n'));
  await client.close();
});
