// Anonymous usage analytics.
//
// The app sends at most one ping a day: a random install ID (generated on the device, not tied to
// any account), the app version/build, the platform and the OS version. No IP address, account,
// location or content is stored. Users can opt out in the app, which also deletes the install's rows.
//
// Retention (CNIL guidelines on audience measurement exempt from consent: identifier ≤ 13 months,
// data ≤ 25 months): daily activity rows go after RETENTION_DAYS (400); an install is deleted, with its
// activity, once unused for RETENTION_DAYS or MAX_INSTALL_DAYS (25 months) after its first day. The app
// itself replaces its ID every 13 months (Beacon src/lib/analytics.ts).
//
// Public:
//   POST   /v1/analytics/ping           { id, version, build?, platform, os? } → 204
//          platform: ios | android | watchos | wearos | web (anything else is stored as "other")
//   DELETE /v1/analytics/installs/:id   → 204 (forget an install)
// Admin:
//   GET    /admin/api/analytics/summary?days=30
//   GET    /admin/api/analytics/export.csv?kind=daily|versions|platforms&days=30   (CSV download)
import type { Database } from 'bun:sqlite';
import { transaction } from '../../db';
import { rateLimit } from '../../lib/rateLimit';
import type { Module } from '../../module';
import { addDays, compareVersions, dayInZone } from './util';

const ID_RE = /^[A-Za-z0-9-]{16,64}$/;

/** 25 months: no install record (nor its activity) is kept longer than this after its first ping. */
export const MAX_INSTALL_DAYS = 760;

/** Deletes old activity rows and old installs (see the header). `today` is a YYYY-MM-DD day. */
export function pruneAnalytics(db: Database, today: string, retentionDays: number) {
  const cutoff = addDays(today, -retentionDays);
  const firstCutoff = addDays(today, -MAX_INSTALL_DAYS);
  return transaction(db, () => {
    const old = `SELECT id FROM installs WHERE last_day < ? OR first_day < ?`;
    db.query(`DELETE FROM activity WHERE install_id IN (${old})`).run(cutoff, firstCutoff);
    const installs = db
      .query(`DELETE FROM installs WHERE last_day < ? OR first_day < ?`)
      .run(cutoff, firstCutoff).changes;
    const activity = db.query('DELETE FROM activity WHERE day < ?').run(cutoff).changes;
    return { activity, installs };
  });
}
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
    db
      .query<{ n: number }, [string]>('SELECT COUNT(DISTINCT install_id) AS n FROM activity WHERE day >= ?')
      .get(addDays(today, -(n - 1)))!.n;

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
      .query<{ day: string; n: number }, [string]>(
        'SELECT day, COUNT(*) AS n FROM activity WHERE day >= ? GROUP BY day',
      )
      .all(from)
      .map((r) => [r.day, r.n]),
  );
  const newByDay = new Map(
    db
      .query<{ day: string; n: number }, [string]>(
        'SELECT first_day AS day, COUNT(*) AS n FROM installs WHERE first_day >= ? GROUP BY first_day',
      )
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

const EXPORT_KINDS = ['daily', 'versions', 'platforms'] as const;
type ExportKind = (typeof EXPORT_KINDS)[number];

/** RFC 4180 cell; text that a spreadsheet would run as a formula is prefixed with a quote. */
function csvCell(v: string | number) {
  if (typeof v === 'number') return String(v);
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(kind: ExportKind, s: ReturnType<typeof summary>) {
  const rows: (string | number)[][] =
    kind === 'daily'
      ? [['day', 'active', 'new'], ...s.daily.map((d) => [d.day, d.active, d.new])]
      : [
          [kind === 'versions' ? 'version' : 'platform', 'users', 'pct'],
          ...s[kind].map((r) => [r.key, r.count, Number(r.pct.toFixed(2))]),
        ];
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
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
        const { activity, installs } = pruneAnalytics(db, dayInZone(Date.now(), config.timeZone), config.retentionDays);
        if (activity || installs) console.log(`[analytics] pruned ${activity} activity rows and ${installs} installs`);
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
      const record = (p: Ping, day: string, now: number) =>
        transaction(db, () => {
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
        transaction(db, () => {
          db.query('DELETE FROM activity WHERE install_id = ?').run(id);
          db.query('DELETE FROM installs WHERE id = ?').run(id);
        });
        return c.body(null, 204);
      });
    },

    admin(app, { db, config }) {
      const parseDays = (q: string | undefined) => Math.min(365, Math.max(7, Number(q) || 30));

      app.get('/summary', (c) => {
        return c.json(summary(db, dayInZone(Date.now(), config.timeZone), parseDays(c.req.query('days'))));
      });

      app.get('/export.csv', (c) => {
        const kind = (c.req.query('kind') ?? 'daily') as ExportKind;
        if (!EXPORT_KINDS.includes(kind))
          return c.json({ error: `kind must be one of ${EXPORT_KINDS.join(', ')}` }, 400);
        const days = parseDays(c.req.query('days'));
        const today = dayInZone(Date.now(), config.timeZone);
        return c.body(toCsv(kind, summary(db, today, days)), 200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="beacon-${kind}-${days}d-${today}.csv"`,
          'Cache-Control': 'no-store',
        });
      });
    },
  };
}
