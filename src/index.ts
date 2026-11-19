import { createApp } from './app';
import { config } from './config';
import { migrate, openDatabase } from './db';
import { modules } from './modules';

const db = openDatabase(config.dataDir);
migrate(db, modules);
const ctx = { db, config };
for (const mod of modules) mod.start?.(ctx);

const app = createApp(modules, ctx);
const server = Bun.serve({ port: config.port, fetch: app.fetch });
console.log(`Beacon backend on http://localhost:${server.port} (dashboard: /admin, data: ${config.dataDir})`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.stop();
    db.close();
    process.exit(0);
  });
}
