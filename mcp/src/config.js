// Everything host-specific comes from the environment (README.md lists every variable).
import os from 'node:os';
import path from 'node:path';

const int = (env, name, fallback) => {
  const v = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
};
const num = (env, name, fallback) => {
  const v = Number.parseFloat(env[name] ?? '');
  return Number.isFinite(v) ? v : fallback;
};
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

export function loadConfig(env = process.env) {
  const publicUrl = (env.HANDSCHRIFT_PUBLIC_URL || '').trim().replace(/\/+$/, '') || null;
  const data = path.resolve(env.HANDSCHRIFT_DATA || 'data');
  const budget = int(env, 'HANDSCHRIFT_BUDGET', 30);
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return {
    host: env.HANDSCHRIFT_HOST || '0.0.0.0',
    port: int(env, 'PORT', int(env, 'HANDSCHRIFT_PORT', 8080)),
    publicUrl,
    // Host headers accepted besides the public address (421 otherwise); empty: any host
    allowedHosts: list(env.HANDSCHRIFT_ALLOWED_HOSTS),
    // Origin values accepted on /mcp when a browser sends one; empty: not enforced (logged only)
    allowedOrigins: list(env.HANDSCHRIFT_ALLOWED_ORIGINS),
    data,
    keysFile: env.HANDSCHRIFT_KEYS_FILE ? path.resolve(env.HANDSCHRIFT_KEYS_FILE) : path.join(data, 'keys.json'),
    keyHashes: list(env.HANDSCHRIFT_KEY_HASHES).map((h) => h.toLowerCase()),
    modelDir: env.HANDSCHRIFT_MODEL_DIR ? path.resolve(env.HANDSCHRIFT_MODEL_DIR) : null,
    modelRepo: env.HANDSCHRIFT_MODEL_REPO || null,
    // read here once; the token never reaches a worker, a log or a response
    hfToken: env.HF_TOKEN || env.HUGGINGFACE_ACCESS_TOKEN || null,
    waitSeconds: Math.max(0, num(env, 'HANDSCHRIFT_WAIT_SECONDS', 20)),
    keepDays: num(env, 'HANDSCHRIFT_KEEP_DAYS', 7),
    maxMb: num(env, 'HANDSCHRIFT_MAX_MB', 500),
    budget,
    // every tool call counts here, refused ones too, so that refusals are not free
    calls: int(env, 'HANDSCHRIFT_CALLS', 2 * budget),
    queue: int(env, 'HANDSCHRIFT_QUEUE', 3),
    maxMinutes: num(env, 'HANDSCHRIFT_MAX_MINUTES', 20),
    maxChars: int(env, 'HANDSCHRIFT_MAX_CHARS', 40000),
    // the app's choice: one core for the rest, at most 4 engines
    workers: Math.max(1, int(env, 'HANDSCHRIFT_WORKERS', Math.min(4, Math.max(1, cpus - 1)))),
    timeZone: env.HANDSCHRIFT_TIMEZONE || 'Europe/Berlin',
    logLevel: env.HANDSCHRIFT_LOG_LEVEL || 'info',
    // failed authentications per IP and minute before 429
    authFailures: int(env, 'HANDSCHRIFT_AUTH_FAILURES', 20),
  };
}

export const MAX_BODY = 512 * 1024;          // bytes of one MCP request (40,000 characters fit with room)
