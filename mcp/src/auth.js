// The one place that turns an HTTP request into an account. Today: an API key in a
// header. Sign-in with OAuth (for ChatGPT) would be a second branch here that turns a
// verified access token into the same { keyId, account, settings } shape; nothing
// else in the server would change (README.md, "Anmeldung über OAuth").
//
// Accepted: `Authorization: Bearer <key>`, `X-API-Key: <key>`, `X-Auth-Token: <key>`.
// Never the query string or the path.

/** The key a request carries, or { error } when it carries two different ones. */
export function credentialOf(headers) {
  const found = [];
  const auth = headers.authorization;
  if (typeof auth === 'string' && auth.trim()) {
    const m = /^bearer\s+(\S+)\s*$/i.exec(auth.trim());
    found.push(m ? m[1] : '');            // another scheme counts as a wrong key
  }
  for (const name of ['x-api-key', 'x-auth-token']) {
    const v = headers[name];
    if (typeof v === 'string' && v.trim()) found.push(v.trim());
  }
  if (!found.length) return { key: null };
  if (found.some((k) => k !== found[0])) return { key: '', conflict: true };
  return { key: found[0] };
}

/** Per-IP count of failed authentications, for a 429 after too many in a minute. */
export class FailureThrottle {
  constructor(limit = 20, windowMs = 60_000, now = () => Date.now()) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.hits = new Map();
  }

  blocked(ip) {
    const list = this.recent(ip);
    return this.limit > 0 && list.length >= this.limit;
  }

  record(ip) {
    this.recent(ip).push(this.now());
    if (this.hits.size > 10_000) this.hits.clear();     // a flood of addresses: start over
  }

  recent(ip) {
    const t = this.now();
    const list = (this.hits.get(ip) || []).filter((x) => t - x < this.windowMs);
    this.hits.set(ip, list);
    return list;
  }

  retryAfter(ip) {
    const list = this.recent(ip);
    return list.length ? Math.max(1, Math.ceil((this.windowMs - (this.now() - list[0])) / 1000)) : 1;
  }
}

/**
 * request headers + client address -> { ok: true, principal } | { ok: false, status, reason }.
 * status 401: no or a wrong credential; 429: too many failures from this address.
 * A request with a valid key always passes, even from a throttled address: the hosts
 * share their egress addresses.
 */
export function authenticate(headers, ip, keys, throttle) {
  const { key, conflict } = credentialOf(headers);
  if (key === null) return { ok: false, status: 401, reason: 'missing' };
  const principal = conflict ? null : keys.check(key);
  if (principal) return { ok: true, principal };
  if (throttle.blocked(ip)) return { ok: false, status: 429, reason: 'throttled' };
  throttle.record(ip);
  return { ok: false, status: 401, reason: 'invalid' };
}
