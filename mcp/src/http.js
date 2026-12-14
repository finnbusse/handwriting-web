// The HTTP side, on node:http:
//
//   POST /mcp, /mcp/gen     MCP over Streamable HTTP (key in a header); GET, DELETE: 405
//   GET  /files/<id>        the PDF, or a waiting page while it is written (/d/<id>: same)
//   GET  /healthz           {"ok": true, "model": ..., "busy": ...}
//   GET  /robots.txt        Disallow: /
//   everything else         404 (the OAuth discovery paths included; /api/v1 is reserved)
//
// Every response: no-store, no referrer, noindex. No access log: requests are logged as
// route, status and key id only.
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { authenticate, FailureThrottle } from './auth.js';
import { buildServer } from './server.js';
import { fileName } from './service.js';
import { MAX_BODY } from './config.js';

const SECURITY = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  const buf = typeof body === 'string' ? Buffer.from(body) : body;
  res.writeHead(status, { ...SECURITY, 'content-type': type, 'content-length': buf.length, ...extra });
  res.end(res.req.method === 'HEAD' ? undefined : buf);
}
const json = (res, status, obj, extra) => send(res, status, JSON.stringify(obj), 'application/json', extra);
const notFound = (res) => send(res, 404, 'Not Found');

function page(title, body, refresh = null) {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}<title>${esc(title)}</title>
<style>body{font:17px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#1b2a49;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e9ecf1;background:#1b1f26}}
.bar{height:8px;border-radius:4px;background:#dfe5ee;overflow:hidden}.bar div{height:100%;background:#2141b8}
.small{font-size:14px;opacity:.7}</style></head><body><h1 style="font-size:22px">${esc(title)}</h1>${body}</body></html>`;
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createHttpServer(service, log) {
  const cfg = service.cfg;
  const throttle = new FailureThrottle(cfg.authFailures);
  const publicHost = cfg.publicUrl ? new URL(cfg.publicUrl).host.toLowerCase() : null;
  const hosts = new Set([...(publicHost ? [publicHost] : []), ...cfg.allowedHosts.map((h) => h.toLowerCase())]);
  const seenOrigins = new Set();
  const realm = publicHost || 'handschrift';

  // One MCP handler per endpoint; the factory builds a server for the request's account.
  const handlers = {};
  for (const endpoint of ['all', 'gen']) {
    handlers[endpoint] = createMcpHandler((ctx) => {
      const extra = ctx.authInfo && ctx.authInfo.extra;
      return buildServer({ service, principal: extra.principal, endpoint, base: extra.base });
    }, { legacy: 'stateless', responseMode: 'auto', maxRequestBodySize: MAX_BODY, onerror: () => {}, logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {}, log: () => {} } });
  }

  const hostOk = (req) => {
    if (!hosts.size) return true;
    const h = String(req.headers.host || '').toLowerCase();
    const bare = h.replace(/:\d+$/, '');
    return hosts.has(h) || hosts.has(bare) || ['localhost', '127.0.0.1', '[::1]'].includes(bare);
  };

  async function mcp(req, res, endpoint) {
    const t0 = performance.now();
    if (req.method !== 'POST') return send(res, 405, 'Method Not Allowed', 'text/plain; charset=utf-8', { allow: 'POST' });
    const origin = req.headers.origin;
    if (origin) {
      let host = 'invalid';
      try { host = new URL(origin).host; } catch { /* stays invalid */ }
      if (cfg.allowedOrigins.length && !cfg.allowedOrigins.includes(origin)) return json(res, 403, { error: 'origin not allowed' });
      if (!seenOrigins.has(host) && seenOrigins.size < 50) { seenOrigins.add(host); log('info', `mcp: requests with Origin host ${host}`); }
    }
    const ip = req.socket.remoteAddress || '-';
    const auth = authenticate(req.headers, ip, service.keys, throttle);
    if (!auth.ok) {
      log('info', `mcp ${endpoint} ${auth.status} ${auth.reason}`);
      if (auth.status === 429) return json(res, 429, { error: 'too_many_requests', message: 'Zu viele fehlgeschlagene Anmeldungen. Bitte später noch einmal versuchen.' }, { 'retry-after': String(throttle.retryAfter(ip)) });
      const challenge = auth.reason === 'missing' ? `Bearer realm="${realm}"` : `Bearer realm="${realm}", error="invalid_token"`;
      return json(res, 401, {
        error: auth.reason === 'missing' ? 'unauthorized' : 'invalid_token',
        message: 'Dieser Server braucht einen API-Schlüssel im Header: "Authorization: Bearer <schlüssel>" oder "X-API-Key: <schlüssel>".',
      }, { 'www-authenticate': challenge });
    }
    const body = await readBody(req, MAX_BODY);
    if (body === null) {
      req.resume();                    // the rest is discarded; the connection closes after the answer
      return json(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Die Anfrage ist zu groß (höchstens 512 KB). Bitte einen kürzeren Text schicken.' } }, { connection: 'close' });
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (['authorization', 'x-api-key', 'x-auth-token', 'cookie'].includes(k)) continue;     // the SDK never sees the key
      headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    }
    const request = new Request(`http://localhost${req.url}`, { method: 'POST', headers, body, signal: abort.signal });
    const principal = auth.principal;
    const base = service.baseUrl(req.headers, false);
    let response;
    try {
      response = await handlers[endpoint].fetch(request, { authInfo: { token: principal.keyId, clientId: principal.account, scopes: [], extra: { principal, base } } });
    } catch (e) {
      log('error', `mcp ${endpoint} handler error: ${e && e.name}`);
      return json(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Interner Fehler. Bitte später noch einmal versuchen.' } });
    }
    const out = { ...SECURITY, 'x-accel-buffering': 'no' };
    response.headers.forEach((v, k) => { out[k] = v; });
    res.writeHead(response.status, out);
    if (response.body) {
      try { for await (const chunk of response.body) res.write(chunk); } catch { /* client went away */ }
    }
    res.end();
    log('debug', `mcp ${endpoint} ${response.status} key=${principal.keyId} ${Math.round(performance.now() - t0)}ms`);
  }

  async function files(req, res, id) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed', 'text/plain; charset=utf-8', { allow: 'GET, HEAD' });
    const store = service.store;
    if (!store.base(id)) return notFound(res);
    const job = store.jobs.get(id);
    if (job && !job.ended) {
      let status;
      if (job.state === 'queued') {
        const n = service.writer.position(job);
        status = n ? `Wartet, bis die Texte davor fertig sind (Platz ${n}).` : 'Gleich geht es los.';
      } else if (job.state === 'writing') status = `Schreibt … ${job.done} von ${job.total} Stücken.`;
      else if (job.state === 'retrying') status = `Alle ${job.total} Stücke geschrieben, schief geratene werden neu geschrieben.`;
      else status = 'Setzt die Seiten und erstellt das PDF.';
      const share = job.state === 'queued' ? 0 : (100 * job.done) / Math.max(job.total, 1);
      return send(res, 200, page('Die Seiten werden geschrieben', `<p>${esc(status)}</p><div class=bar><div style="width:${share.toFixed(0)}%"></div></div><p class=small>Diese Seite lädt sich von selbst neu und zeigt dann das PDF.</p>`, 3), 'text/html; charset=utf-8');
    }
    const meta = store.meta(id);
    const pdf = store.pdfPath(id);
    if (!pdf) {
      if (meta && meta.state !== 'done') {
        const why = meta.state === 'failed' ? (meta.error || 'Beim Schreiben ist etwas schiefgegangen.') : 'Das Schreiben wurde unterbrochen, weil der Server neu gestartet ist.';
        return send(res, 410, page('Das hat nicht geklappt', `<p>${esc(why)} Bitte den Text noch einmal schicken.</p>`), 'text/html; charset=utf-8');
      }
      return send(res, 404, page('Nicht gefunden', `<p>Dieses PDF gibt es nicht (mehr). PDFs bleiben ${cfg.keepDays} Tage abrufbar.</p>`), 'text/html; charset=utf-8');
    }
    const st = await stat(pdf);
    const name = fileName(meta && meta.title);
    const ascii = name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '') || 'Handschrift.pdf';
    res.writeHead(200, {
      ...SECURITY, 'content-type': 'application/pdf', 'content-length': st.size,
      'content-disposition': `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(pdf).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostOk(req)) return send(res, 421, 'Misdirected Request');
      const path = (req.url || '/').split('?')[0];
      if (path === '/mcp' || path === '/mcp/') return await mcp(req, res, 'all');
      if (path === '/mcp/gen' || path === '/mcp/gen/') return await mcp(req, res, 'gen');
      const m = /^\/(?:files|d)\/([^/]+)$/.exec(path);
      if (m) return await files(req, res, m[1]);
      if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        return json(res, 200, { ok: true, model: service.models.version, busy: service.writer.busy });
      }
      if (path === '/robots.txt' && (req.method === 'GET' || req.method === 'HEAD')) return send(res, 200, 'User-agent: *\nDisallow: /\n');
      return notFound(res);
    } catch (e) {
      log('error', `http error: ${e && e.name}`);
      if (!res.headersSent) send(res, 500, 'Internal Server Error');
      else res.end();
    }
  });
  server.requestTimeout = 0;           // long tool calls; the SDK keeps SSE alive itself
  server.headersTimeout = 30_000;
  return server;
}
