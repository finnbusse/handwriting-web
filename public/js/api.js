// One call to the app's own API. Never throws: {ok, status, data, error}.
// error is the server's code ('signed_out', 'wrong_code', ...) or 'network'.
export async function api(method, path, body) {
  try {
    const res = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* no body */ }
    return { ok: res.ok, status: res.status, data, error: res.ok ? null : (data && data.error) || `http_${res.status}` };
  } catch (_) {
    return { ok: false, status: 0, data: null, error: 'network' };
  }
}
