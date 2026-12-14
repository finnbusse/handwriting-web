// The few Hugging Face Hub calls the server needs. Every function returns
// {ok, status, kind} and never throws for an HTTP error, so the caller can decide
// what a failure means (retry later, sign in again, set-up problem).

const kindOf = (status) => (status === 401 || status === 403 ? 'auth' : status === 404 ? 'missing'
  : status === 409 ? 'conflict' : status === 429 ? 'rate' : status >= 500 ? 'server' : 'other');

async function call(url, init) {
  try {
    const res = await fetch(url, init);
    return { ok: res.ok, status: res.status, kind: res.ok ? null : kindOf(res.status), res };
  } catch (_) {
    return { ok: false, status: 0, kind: 'network', res: null };
  }
}
const auth = (token) => ({ Authorization: `Bearer ${token}` });

/** One commit. files: [{path, text}] to add or replace, [{path, delete: true}] to remove. */
export function commit(base, token, repo, summary, files) {
  const lines = [{ key: 'header', value: { summary } }].concat(files.map((f) => (f.delete
    ? { key: 'deletedFile', value: { path: f.path } }
    : { key: 'file', value: { path: f.path, content: f.text, encoding: 'utf-8' } })));
  return call(`${base}/api/datasets/${repo}/commit/main`, {
    method: 'POST', headers: { ...auth(token), 'Content-Type': 'application/x-ndjson' },
    body: lines.map((l) => JSON.stringify(l)).join('\n'),
  });
}

/** Create a private dataset. "conflict" means it exists already. */
export function createDataset(base, token, name) {
  return call(`${base}/api/repos/create`, {
    method: 'POST', headers: { ...auth(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'dataset', name, private: true }),
  });
}

/** true / false, or null when that cannot be told right now. */
export async function fileExists(base, token, repo, path) {
  const r = await call(`${base}/datasets/${repo}/resolve/main/${path}`, { method: 'HEAD', headers: auth(token), redirect: 'manual' });
  if (r.ok || (r.status >= 300 && r.status < 400)) return true;
  return r.status === 404 ? false : null;
}

export async function exchangeCode(base, { clientId, clientSecret, code, redirectUri, verifier }) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (clientSecret) headers.Authorization = `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
  const r = await call(`${base}/oauth/token`, {
    method: 'POST', headers,
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }),
  });
  if (!r.ok) return null;
  const tok = await r.res.json().catch(() => null);
  return tok && typeof tok.access_token === 'string' ? tok : null;
}

export async function userInfo(base, token) {
  const r = await call(`${base}/oauth/userinfo`, { headers: auth(token) });
  if (!r.ok) return null;
  const u = await r.res.json().catch(() => null);
  return u && typeof u.sub === 'string' && typeof u.preferred_username === 'string' ? u : null;
}
