// Cloudflare Worker: requests below /api/ and /auth/ go to the app in server/, everything
// else is a file from public/. Secrets and settings come from the Worker (Settings -> Variables and
// Secrets) and from wrangler.jsonc, never from this repository. See docs/SETUP.md.
import { neon } from '@neondatabase/serverless';
import { handle } from '../server/app.js';

let db = null;
let dbUrl = null;

export default {
  async fetch(request, env, ctx) {
    if (!/^\/(api|auth)\//.test(new URL(request.url).pathname)) return env.ASSETS.fetch(request);
    if (env.DATABASE_URL && env.DATABASE_URL !== dbUrl) {
      const sql = neon(env.DATABASE_URL);
      db = { query: (text, params = []) => sql.query(text, params) };
      dbUrl = env.DATABASE_URL;
    }
    return handle(request, { env, db, waitUntil: (p) => ctx.waitUntil(Promise.resolve(p).catch(() => {})) });
  },
};
