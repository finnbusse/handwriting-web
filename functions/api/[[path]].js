// Cloudflare Pages Function: every request below /api/ goes to the app in server/.
// Secrets and settings come from the Pages project (Settings -> Variables and Secrets),
// never from this repository. See docs/SETUP.md.
import { neon } from '@neondatabase/serverless';
import { handle } from '../../server/app.js';

let db = null;
let dbUrl = null;

export async function onRequest(context) {
  const { env, request } = context;
  if (env.DATABASE_URL && env.DATABASE_URL !== dbUrl) {
    const sql = neon(env.DATABASE_URL);
    db = { query: (text, params = []) => sql.query(text, params) };
    dbUrl = env.DATABASE_URL;
  }
  return handle(request, { env, db, waitUntil: (p) => context.waitUntil(Promise.resolve(p).catch(() => {})) });
}
