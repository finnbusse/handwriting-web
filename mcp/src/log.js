// One line per event on stdout. Never pass a key, a header value, a request text or a
// full URL in here: callers log key ids (8 hex characters of the key's hash) only.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level = 'info', write = (line) => process.stdout.write(line + '\n')) {
  const min = LEVELS[level] ?? LEVELS.info;
  const log = (lvl, message) => {
    if ((LEVELS[lvl] ?? 20) < min) return;
    write(`${new Date().toISOString()} ${lvl} ${message}`);
  };
  return log;
}
