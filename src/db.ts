// SQLite database (bun:sqlite) with per-module migrations.
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { Module } from './module';

export function openDatabase(dataDir: string) {
  const db = new Database(join(dataDir, 'beacon.db'), { create: true, strict: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (module TEXT NOT NULL, idx INTEGER NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (module, idx))',
  );
  return db;
}

/** Runs `fn` in a transaction (rolled back if it throws) and returns its result. */
export function transaction<T>(db: Database, fn: () => T): T {
  return (db.transaction(fn) as unknown as () => T)();
}

/** Applies each module's migrations that haven't run yet, each one in a transaction. */
export function migrate(db: Database, modules: Module[]) {
  const applied = db.query<{ idx: number }, [string]>('SELECT idx FROM _migrations WHERE module = ?');
  const record = db.query('INSERT INTO _migrations (module, idx, applied_at) VALUES (?, ?, ?)');
  for (const mod of modules) {
    const done = new Set(applied.all(mod.name).map((r) => r.idx));
    (mod.migrations ?? []).forEach((sql, idx) => {
      if (done.has(idx)) return;
      transaction(db, () => {
        db.exec(sql);
        record.run(mod.name, idx, Date.now());
      });
      console.log(`[db] ${mod.name}: applied migration ${idx}`);
    });
  }
}
