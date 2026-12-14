// Sends the lines that wait on this device to the server. A line leaves the queue only
// when the server has answered that it is stored. Lines of another account that was
// signed in on this device before are left alone: they go up when that person signs in again.

const MAX_RECORDS = 4;            // per request (server limit)
const MAX_CHARS = 1200000;
const RETRY_MS = [4000, 15000, 60000, 300000];

export function createOutbox({ store, api, writerId }) {
  let running = false;
  let again = false;
  let lastError = null;
  let fails = 0;
  let timer = null;
  let queued = 0;
  const listeners = new Set();
  const changed = () => { for (const fn of listeners) fn(); };

  const mine = async () => {
    const id = writerId();
    return id ? (await store.queuedLines()).filter((e) => e.writer_id === id) : [];
  };

  function retryLater() {
    clearTimeout(timer);
    timer = setTimeout(() => flush('retry'), RETRY_MS[Math.min(fails, RETRY_MS.length) - 1] || RETRY_MS[0]);
  }

  async function flush() {
    if (running) { again = true; return; }
    running = true;
    clearTimeout(timer);
    try {
      for (;;) {
        const waiting = await mine();
        queued = waiting.length;
        if (!waiting.length) { lastError = null; fails = 0; break; }
        const batch = [];
        let chars = 0;
        for (const e of waiting) {
          const n = JSON.stringify(e.record).length;
          if (batch.length && (batch.length >= MAX_RECORDS || chars + n > MAX_CHARS)) break;
          batch.push(e); chars += n;
        }
        const r = await api('POST', '/api/lines', { records: batch.map((e) => e.record) });
        if (!r.ok) {
          lastError = r.error === 'signed_out' ? 'signed_out' : r.error === 'network' ? 'network' : 'server';
          fails++;
          if (lastError !== 'signed_out') retryLater();
          break;
        }
        const acked = Array.isArray(r.data.acked) ? r.data.acked : [];
        const rejected = Array.isArray(r.data.rejected) ? r.data.rejected : [];
        if (acked.length) await store.markSent(acked, writerId());
        for (const x of rejected) if (x.id) await store.markRejected(x.id, { reason: x.reason, detail: x.detail || null });
        lastError = null; fails = 0;
        queued = Math.max(0, queued - acked.length - rejected.length);
        changed();
        if (!acked.length && !rejected.length) break;        // never spin on an answer that moves nothing
      }
    } catch (_) {
      lastError = 'device'; fails++; retryLater();
    } finally {
      running = false;
      changed();
      if (again) { again = false; flush(); }
    }
  }

  async function refresh() { queued = (await mine()).length; changed(); }

  return {
    flush, refresh,
    status: () => ({ queued, lastError, running }),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** Try again when the device is online again or the app comes back to the front. */
    install() {
      window.addEventListener('online', () => flush());
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flush(); });
    },
  };
}
