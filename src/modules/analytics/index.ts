// Anonymous usage analytics.
//
// The app sends at most one ping a day: a random install ID (generated on the device, not tied to
// any account), the app version/build, the platform and the OS version. No IP address, account,
// location or content is stored. Users can opt out in the app, which also deletes the install's rows.
//
// Public:
//   POST   /v1/analytics/ping           { id, version, build?, platform, os? } → 204
//          platform: ios | android | watchos | wearos | web (anything else is stored as "other")
//   DELETE /v1/analytics/installs/:id   → 204 (forget an install)
// Admin:
//   GET    /admin/api/analytics/summary?days=30
import type { Database } from 'bun:sqlite';
import type { Module } from '../../module';
import { rateLimit } from '../../lib/rateLimit';
import { addDays, compareVersions, dayInZone } from './util';

const ID_RE = /^[A-Za-z0-9-]{16,64}$/;
const VERSION_RE = /^[0-9A-Za-z.+-]{1,32}$/;
const PLATFORMS = new Set(['ios', 'android', 'watchos', 'wearos', 'web', 'other']);

type Ping = { id: string; version: string; build: string | null; platform: string; os: string | null };

function parsePing(body: unknown): Ping | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  const id = str(b.id, 64);
  const version = str(b.version, 32);
  if (!id || !ID_RE.test(id) || !version || !VERSION_RE.test(version)) return null;
  const build = str(b.build, 16);
  const platform = typeof b.platform === 'string' && PLATFORMS.has(b.platform) ? b.platform : 'other';
  const os = str(b.os, 32)?.replace(/[^\x20-\x7e]/g, '') || null;
  return { id, version, build: build && VERSION_RE.test(build) ? build : null, platform, os };
}

function summary(db: Database, today: string, days: number) {
  const from = addDays(today, -(days - 1));
  const activeSince = (n: number) =>
    db.query<{ n: number }, [string]>('SELECT COUNT(DISTINCT install_id) AS n FROM activity WHERE day >= ?').get(addDays(today, -(n - 1)))!.n;

  const totalUsers = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM installs').get()!.n;

  // Distributions over the installs active in the selected window, by their latest version.
  const share = (column: 'app_version' | 'platform') => {
    const rows = db
      .query<{ key: string; count: number }, [string]>(
        `SELECT ${column} AS key, COUNT(*) AS count FROM installs WHERE last_day >= ? GROUP BY ${column}`,
      )
      .all(from);
    const total = rows.reduce((s, r) => s + r.count, 0);
    return rows.map((r) => ({ key: r.key, count: r.count, pct: total ? (100 * r.count) / total : 0 }));
  };
  const versions = share('app_version').sort((a, b) => compareVersions(b.key, a.key));
  const platforms = share('platform').sort((a, b) => b.count - a.count);

  const activeByDay = new Map(
    db
      .query<{ day: string; n: number }, [string]>('SELECT day, COUNT(*) AS n FROM activity WHERE day >= ? GROUP BY day')
      .all(from)
      .map((r) => [r.day, r.n]),
  );
  const newByDay = new Map(
    db
      .query<{ day: string; n: number }, [string]>('SELECT first_day AS day, COUNT(*) AS n FROM installs WHERE first_day >= ? GROUP BY first_day')
      .all(from)
      .map((r) => [r.day, r.n]),
  );
  const daily = Array.from({ length: days }, (_, i) => {
    const day = addDays(from, i);
    return { day, active: activeByDay.get(day) ?? 0, new: newByDay.get(day) ?? 0 };
  });

  return {
    today,
    days,
    totalUsers,
    active: { day: activeSince(1), week: activeSince(7), month: activeSince(30), window: activeSince(days) },
    newUsers: daily.reduce((s, d) => s + d.new, 0),
    versions,
    platforms,
    daily,
  };
}

export function analyticsModule(): Module {
  return {
    name: 'analytics',

    migrations: [
      `CREATE TABLE installs (
         id TEXT PRIMARY KEY,
         first_day TEXT NOT NULL,
         last_day TEXT NOT NULL,
         last_seen INTEGER NOT NULL,
         app_version TEXT NOT NULL,
         build TEXT,
         platform TEXT NOT NULL,
         os_version TEXT
       ) WITHOUT ROWID;
       CREATE INDEX installs_last_day ON installs(last_day);
       CREATE INDEX installs_first_day ON installs(first_day);
       CREATE TABLE activity (
         day TEXT NOT NULL,
         install_id TEXT NOT NULL,
         app_version TEXT NOT NULL,
         platform TEXT NOT NULL,
         PRIMARY KEY (day, install_id)
       ) WITHOUT ROWID;`,
    ],

    start({ db, config }) {
      const prune = () => {
        const cutoff = addDays(dayInZone(Date.now(), config.timeZone), -config.retentionDays);
        const { changes } = db.query('DELETE FROM activity WHERE day < ?').run(cutoff);
        if (changes) console.log(`[analytics] pruned ${changes} activity rows before ${cutoff}`);
      };
      prune();
      setInterval(prune, 24 * 3600_000).unref();
    },

    public(app, { db, config }) {
      const upsertInstall = db.query(
        `INSERT INTO installs (id, first_day, last_day, last_seen, app_version, build, platform, os_version)
         VALUES ($id, $day, $day, $now, $version, $build, $platform, $os)
         ON CONFLICT(id) DO UPDATE SET last_day = $day, last_seen = $now, app_version = $version,
           build = $build, platform = $platform, os_version = $os`,
      );
      const upsertActivity = db.query(
        `INSERT INTO activity (day, install_id, app_version, platform) VALUES ($day, $id, $version, $platform)
         ON CONFLICT(day, install_id) DO UPDATE SET app_version = $version, platform = $platform`,
      );
      const record = db.transaction((p: Ping, day: string, now: number) => {
        upsertInstall.run({ id: p.id, day, now, version: p.version, build: p.build, platform: p.platform, os: p.os });
        upsertActivity.run({ day, id: p.id, version: p.version, platform: p.platform });
      });

      app.use('*', rateLimit({ limit: 30, windowMs: 60_000 }));

      app.post('/ping', async (c) => {
        const ping = parsePing(await c.req.json().catch(() => null));
        if (!ping) return c.json({ error: 'Invalid ping' }, 400);
        const now = Date.now();
        record(ping, dayInZone(now, config.timeZone), now);
        return c.body(null, 204);
      });

      app.delete('/installs/:id', (c) => {
        const id = c.req.param('id');
        if (!ID_RE.test(id)) return c.json({ error: 'Invalid id' }, 400);
        db.transaction(() => {
          db.query('DELETE FROM activity WHERE install_id = ?').run(id);
          db.query('DELETE FROM installs WHERE id = ?').run(id);
        })();
        return c.body(null, 204);
      });
    },

    admin(app, { db, config }) {
      app.get('/summary', (c) => {
        const days = Math.min(365, Math.max(7, Number(c.req.query('days')) || 30));
        return c.json(summary(db, dayInZone(Date.now(), config.timeZone), days));
      });
    },
  };
}
