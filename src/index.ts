// Entry point: opens the database, starts the modules and serves the app.
import { createApp, MAX_REQUEST_BYTES } from './app';
import { config } from './config';
import { migrate, openDatabase } from './db';
import { modules } from './modules';

const db = openDatabase(config.dataDir);
migrate(db, modules);
const ctx = { db, config };
for (const mod of modules) mod.start?.(ctx);

const app = createApp(modules, ctx);
const server = Bun.serve({ port: config.port, fetch: app.fetch, maxRequestBodySize: MAX_REQUEST_BYTES });
console.log(`Beacon server on http://localhost:${server.port} (dashboard: /admin, data: ${config.dataDir})`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    for (const mod of modules) mod.stop?.();
    void server.stop();
    db.close();
    process.exit(0);
  });
}
