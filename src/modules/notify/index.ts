// Push notifications for timetable changes ("instant" mode in the app).
//
// The app sends the hash of one timetable's ICS export (the server builds the URL itself:
// https://edt-api.univ-avignon.fr/api/exportAgenda/tdoption/<hash>), a push token and the
// notification texts, already translated. The server polls the export (once per timetable, however
// many subscribers), and when a class of the next 4 weeks changes (confirmed on 2 polls in a row),
// sends a push through APNs or FCM directly: the generic text, or with `details` one line per
// changed class (details.ts). No account: a subscription is opened by a
// secret only the device knows (only its sha256 is stored). Off until NOTIFY_ENABLED=1.
//
// Stored: per timetable, start/end/sha256(title) of the next 4 weeks' classes and sha256(name), plus
// their subject / room / group encrypted while a subscription asks for details;
// per subscription, the hash and push token encrypted (AES-256-GCM, DATA_DIR/notify-key), platform,
// APNs env / bundle id, language, texts, detail templates, app version, dates, and (encrypted) the
// classes last notified about while a detailed push is due. Never logged: hashes, tokens, secrets,
// URLs. Deleted on DELETE, dead token, 60 days without a heartbeat, 30 days in 'refresh'.
//
// Public (503 { error: 'disabled' } while NOTIFY_ENABLED=0, except GET and DELETE):
//   GET    /v1/notify                    → { enabled, platforms: ('ios'|'android')[] } (platforms the server can push
//                                           to): the app only offers instant mode when its platform is listed
//   POST   /v1/notify/subscriptions      { platform: 'ios'|'android', pushToken, apnsEnv?, bundleId?, hash, lang,
//                                           texts: { changedTitle, changedBody, refreshTitle, refreshBody }, appVersion,
//                                           details?: { added, removed, moved, more, locale, weekdays?, months? } | null }
//          → 201 { id, secret, status: 'active'|'refresh' }
//          400 { error: 'invalid', field } · 422 { error: 'platform' | 'feed' } · 502 { error: 'upstream' }
//          503 { error: 'full' | 'paused' | 'disabled' } · 429 (NOTIFY_CREATE_LIMIT / hour / IP, default 5)
//   PUT    /v1/notify/subscriptions/:id  Authorization: Bearer <secret>; any subset of the fields above, {} = heartbeat
//          → 200 { status: 'active'|'refresh' } · 400 · 401 · 404 · 422 · 502 · 503
//   DELETE /v1/notify/subscriptions/:id  Authorization: Bearer <secret> → 204 · 401 · 404
//          PUT + DELETE: NOTIFY_MANAGE_LIMIT / hour / IP, default 60
// Admin:
//   GET    /admin/api/notify/summary     counts, requests / pushes over 24 h, pause state (no hash, token or name)
//   PUT    /admin/api/notify/pause       { paused: boolean } (false also lifts the watchdog's 30-min pause)
//   POST   /admin/api/notify/test-push   { platform, pushToken, bundleId?, apnsEnv, type, title, body }
//          → { result: ok | dead | retry | error, detail } — one push to one device, nothing stored
import { readFileSync } from 'node:fs';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import type { Config } from '../../config';
import { rateLimit } from '../../lib/rateLimit';
import type { Env, Module, ModuleContext } from '../../module';
import { FEED_BASE_URL, NotifyEngine, type ApiResult, type NotifyOptions } from './engine';
import { MIGRATIONS } from './schema';
import { Apns, Fcm, readServiceAccount, type PushSender } from './push';
import { HOUR } from './time';

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

function serverVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : '1';
  } catch {
    return '1';
  }
}

/** Push senders from the configured key files; a platform whose config is missing or broken is off. */
function sendersFromConfig(n: Config['notify']): { apns: PushSender | null; fcm: PushSender | null } {
  let apns: PushSender | null = null;
  let fcm: PushSender | null = null;
  if (n.apnsKeyP8 && n.apnsKeyId && n.apnsTeamId) {
    try {
      apns = new Apns({ keyPem: readFileSync(n.apnsKeyP8, 'utf8'), keyId: n.apnsKeyId, teamId: n.apnsTeamId });
    } catch (e) {
      console.error(`[notify] APNs disabled: ${errorMessage(e)}`);
    }
  }
  if (n.fcmServiceAccount) {
    try {
      fcm = new Fcm({ serviceAccount: readServiceAccount(n.fcmServiceAccount) });
    } catch (e) {
      console.error(`[notify] FCM disabled: ${errorMessage(e)}`);
    }
  }
  return { apns, fcm };
}

export type NotifyModuleOptions = Partial<NotifyOptions> & { timers?: boolean };
export type NotifyModule = Module & { engine(ctx: ModuleContext): NotifyEngine };

const bearer = (c: Context) => /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? null;
const reply = (c: Context, r: ApiResult) =>
  r.body === null ? c.body(null, r.status as 204) : c.json(r.body, r.status as 200);

export function notifyModule(overrides: NotifyModuleOptions = {}): NotifyModule {
  let engine: NotifyEngine | null = null;
  const get = ({ db, config }: ModuleContext) => {
    if (engine) return engine;
    const n = config.notify;
    const enabled = overrides.enabled ?? n.enabled;
    // Keys load even while disabled, so the dashboard's test notification can check them first.
    const senders = 'apns' in overrides || 'fcm' in overrides ? { apns: null, fcm: null } : sendersFromConfig(n);
    if (senders.apns && !(overrides.iosBundleIds ?? n.iosBundleIds).length) {
      console.warn('[notify] APNs key set but NOTIFY_IOS_BUNDLE_IDS is empty: iOS subscriptions are refused');
    }
    engine = new NotifyEngine(db, {
      enabled,
      hashPattern: new RegExp(n.hashPattern),
      concurrency: n.concurrency,
      maxSubscriptions: n.maxSubscriptions,
      iosBundleIds: n.iosBundleIds,
      timeZone: config.timeZone,
      dataDir: config.dataDir,
      userAgent: `BeaconServer/${serverVersion()}`,
      feedBaseUrl: FEED_BASE_URL,
      minSpacingMs: 250,
      timeoutMs: 15_000,
      now: Date.now,
      random: Math.random,
      ...senders,
      ...overrides,
    });
    return engine;
  };

  return {
    name: 'notify',
    migrations: MIGRATIONS,
    engine: get,

    start(ctx) {
      if (overrides.timers !== false) get(ctx).start();
    },

    stop() {
      engine?.stop();
    },

    public(app, ctx) {
      const e = get(ctx);
      const disabled = createMiddleware<Env>(async (c, next) => {
        if (!e.enabled) return c.json({ error: 'disabled' }, 503);
        await next();
      });
      const { createLimit: perHour, manageLimit: managePerHour } = ctx.config.notify;
      const createLimit = rateLimit({ limit: perHour, windowMs: HOUR });
      const manageLimit = rateLimit({ limit: managePerHour, windowMs: HOUR });
      const limitBody = bodyLimit({
        maxSize: 16 * 1024,
        onError: (c) => c.json({ error: 'invalid', field: 'body' }, 413),
      });
      const json = (c: Context) => c.req.json().catch(() => null);

      app.get('/', manageLimit, (c) => {
        c.header('Cache-Control', 'no-cache');
        return c.json(e.availability());
      });
      app.post('/subscriptions', disabled, createLimit, limitBody, async (c) =>
        reply(c, await e.subscribe(await json(c))),
      );
      app.put('/subscriptions/:id', disabled, manageLimit, limitBody, async (c) =>
        reply(c, await e.update(c.req.param('id'), bearer(c), await json(c))),
      );
      // Works even while disabled: deleting must always be possible.
      app.delete('/subscriptions/:id', manageLimit, (c) => reply(c, e.remove(c.req.param('id'), bearer(c))));
    },

    admin(app, ctx) {
      const e = get(ctx);
      app.get('/summary', (c) => c.json(e.summary()));
      app.put('/pause', async (c) => {
        const body = (await c.req.json().catch(() => null)) as { paused?: unknown } | null;
        if (typeof body?.paused !== 'boolean') return c.json({ error: 'Expected { paused: boolean }' }, 400);
        e.setAdminPause(body.paused);
        return c.json({ ok: true, pause: e.pauseState() });
      });
      app.post('/test-push', async (c) => reply(c, await e.testPush(await c.req.json().catch(() => null))));
    },
  };
}
