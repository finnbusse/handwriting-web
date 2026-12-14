// Start: node src/main.js (or npm start). Configuration from the environment (README.md).
import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { Service } from './service.js';
import { createHttpServer } from './http.js';
import { VERSION } from './server.js';

const cfg = loadConfig(process.env);
const log = createLogger(cfg.logLevel);
const service = new Service(cfg, log);
await service.start();
if (!service.keys.configured) log('warn', `keys: no keys configured yet; create one with "npm run key -- create" (writes ${cfg.keysFile})`);
if (!cfg.modelDir && !cfg.modelRepo) log('warn', 'model: neither HANDSCHRIFT_MODEL_DIR nor HANDSCHRIFT_MODEL_REPO is set; nothing can be written');

const server = createHttpServer(service, log);
server.listen(cfg.port, cfg.host, () => {
  log('info', `handschrift-mcp ${VERSION} listening on ${cfg.host}:${cfg.port}${cfg.publicUrl ? `, public address ${cfg.publicUrl}` : ''}, ${cfg.workers} engine workers`);
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log('info', `${signal}: stopping (waiting calls are answered, the running document stops)`);
  server.close();
  await service.stop().catch(() => {});
  // answers to waiting calls go out before the connections close
  setTimeout(() => { server.closeAllConnections?.(); process.exit(0); }, 1_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
