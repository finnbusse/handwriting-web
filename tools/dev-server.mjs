#!/usr/bin/env node
// Local development: serves public/ and runs the API in this process.
//   DATABASE_URL=postgresql://... node tools/dev-server.mjs          (any PostgreSQL)
// Other settings (HF_OAUTH_CLIENT_ID, ...) are read from the environment,
// exactly as Cloudflare passes them to the Worker.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from '../server/app.js';

const PUBLIC = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};

/** The headers public/_headers sets for every page ("/*"), so the local app runs under the same rules. */
async function siteHeaders() {
  const text = await readFile(join(PUBLIC, '_headers'), 'utf8').catch(() => '');
  const out = {};
  let on = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) { on = line.trim() === '/*'; continue; }
    const i = line.indexOf(':');
    if (on && i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** Start the app. db: {query(sql, params) -> rows}; env: the settings. Returns {url, close}. */
export async function serve({ db, env = {}, port = 0, host = '127.0.0.1' }) {
  const pending = new Set();
  const site = await siteHeaders();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (/^\/(api|auth)\//.test(url.pathname)) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const request = new Request(url, {
          method: req.method, headers: req.headers,
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
        });
        const out = await handle(request, {
          env, db,
          waitUntil: (p) => { const q = Promise.resolve(p).catch((e) => console.error('background:', e.message)).finally(() => pending.delete(q)); pending.add(q); },
        });
        const headers = {};
        out.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
        const cookies = out.headers.getSetCookie();
        if (cookies.length) headers['set-cookie'] = cookies;
        res.writeHead(out.status, headers);
        res.end(Buffer.from(await out.arrayBuffer()));
        return;
      }
      const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
      let file = join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
      if (rel.endsWith('/') || rel === '') file = join(file, 'index.html');
      // Like Cloudflare's static assets: /schreiben is public/schreiben.html.
      let data = await readFile(file).catch(() => null);
      if (!data && !extname(file)) { file += '.html'; data = await readFile(file).catch(() => null); }
      if (!data) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { ...site, 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    } catch (e) {
      console.error(e);
      res.writeHead(500); res.end();
    }
  });
  await new Promise((r) => server.listen(port, host, r));
  return {
    url: `http://${host}:${server.address().port}`,
    settle: async () => { while (pending.size) await Promise.all([...pending]); },
    close: () => new Promise((r) => server.close(r)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const db = { query: async (text, params = []) => (await pool.query(text, params)).rows };
  const app = await serve({ db, env: process.env, port: Number(process.env.PORT) || 8788 });
  console.log(`handwriting-web on ${app.url}`);
}
