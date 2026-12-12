// The notify module's logic: subscriptions, feeds (one per timetable), polling, change detection,
// push dispatch and cleanup. Routes live in index.ts; this file has no HTTP framework in it, and
// takes its clock, randomness and push senders as options so tests can drive it. The schema is in
// schema.ts, input validation in validate.ts.
//
// Model
// - A feed is one timetable, keyed by sha256(normalized name). Several subscriptions (and so
//   several hashes) can share it; it's polled once, with one of their hashes (poll_sub_id).
// - Each hash has its own validity (X-CALEND, stored per subscription). A hash is
//   usable while hash_ok = 1 and it hasn't expired. A feed with no usable hash left is "dead": its
//   subscriptions go to status 'refresh' (one edt-refresh push) until the app sends a new hash.
// - A hash is declared dead after 3 consecutive 404 / not-ICS answers, so one maintenance page
//   doesn't send everyone to 'refresh'.
// - Pending pushes are flags on the subscription (change_due, refresh_due): quiet hours and the
//   30-min collapse are just conditions of the dispatcher.
// - Detailed pushes (details.ts): while a subscription of the feed sent `details`, the feed also
//   keeps its classes' readable info, encrypted (details_enc); when a change becomes due, such a
//   subscription keeps the old reference with its info (base_enc), and the push lists what changed
//   since then. Without them, or if anything is missing, the push is the generic text.
import type { Database } from 'bun:sqlite';
import { transaction } from '../../db';
import { randomBytes, randomUUID } from 'node:crypto';
import { describeChanges, diffDetails, infoOf, type Base, type DetailTexts, type InfoMap } from './details';
import { parseIcs, type Calendar, type IcsEvent } from './ics';
import type { PushMessage, PushResult, PushSender, PushTarget } from './push';
import { decrypt, encrypt, loadKey, secretMatches, sha256hex } from './secrets';
import { nameDigest, parseSnapshot, sameOnSharedWindow, titleDigest, toSnapshot, type Snapshot } from './snapshot';
import { DAY, HOUR, MINUTE, isQuietHours, pollInterval } from './time';
import { Upstream, Watchdog } from './upstream';
import type { Feed, Sub } from './schema';
import {
  completeFields,
  ID_RE,
  parseFields,
  parseTestPush,
  REQUIRED,
  SECRET_RE,
  type Fields,
  type Texts,
} from './validate';

export const FEED_BASE_URL = 'https://edt-api.univ-avignon.fr/api/exportAgenda/tdoption/';

export type NotifyOptions = {
  enabled: boolean;
  hashPattern: RegExp;
  concurrency: number;
  maxSubscriptions: number;
  iosBundleIds: string[];
  timeZone: string;
  dataDir: string;
  userAgent: string;
  /** null = platform not configured (refused at subscription). */
  apns: PushSender | null;
  fcm: PushSender | null;
  feedBaseUrl: string;
  minSpacingMs: number;
  timeoutMs: number;
  now: () => number;
  random: () => number;
};

/** What a route answers: status and JSON body (null = no body). */
export type ApiResult = { status: number; body: Record<string, unknown> | null };
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): ApiResult => ({
  status,
  body: { error, ...extra },
});

// ---- Engine -------------------------------------------------------------------------------------

export class NotifyEngine {
  readonly enabled: boolean;
  private readonly key: Buffer;
  private readonly upstream: Upstream;
  private readonly watchdog: Watchdog;
  private readonly inFlight = new Set<string>();
  private ticking = false;
  private lastCleanup = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Database,
    private readonly o: NotifyOptions,
  ) {
    this.enabled = o.enabled;
    this.key = loadKey(o.dataDir);
    this.watchdog = new Watchdog(o.now);
    this.upstream = new Upstream({
      baseUrl: o.feedBaseUrl,
      concurrency: o.concurrency,
      minSpacingMs: o.minSpacingMs,
      timeoutMs: o.timeoutMs,
      userAgent: o.userAgent,
      now: o.now,
      isPaused: () => this.pauseState().paused,
      onResult: (ok, status) => this.onRequest(ok, status),
    });
  }

  // ---- Small helpers ----------------------------------------------------------------------------

  private getState(key: string) {
    return (
      this.db.query<{ value: string }, [string]>('SELECT value FROM notify_state WHERE key = ?').get(key)?.value ?? null
    );
  }
  private setState(key: string, value: string | null) {
    if (value === null) this.db.query('DELETE FROM notify_state WHERE key = ?').run(key);
    else
      this.db
        .query(
          'INSERT INTO notify_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(key, value);
  }
  private bump(kind: 'req_ok' | 'req_err' | 'push_ok' | 'push_err') {
    this.db
      .query(
        'INSERT INTO notify_stats (hour, kind, n) VALUES (?, ?, 1) ON CONFLICT(hour, kind) DO UPDATE SET n = n + 1',
      )
      .run(Math.floor(this.o.now() / HOUR), kind);
  }
  private getFeed(id: string) {
    return this.db.query<Feed, [string]>('SELECT * FROM notify_feeds WHERE id = ?').get(id);
  }
  private getSub(id: string) {
    return this.db.query<Sub, [string]>('SELECT * FROM notify_subscriptions WHERE id = ?').get(id);
  }
  private enc = (value: string, subId: string, field: string) => encrypt(this.key, value, `${subId}:${field}`);
  private dec = (blob: string, subId: string, field: string) => decrypt(this.key, blob, `${subId}:${field}`);
  private sender(platform: 'ios' | 'android') {
    if (platform === 'ios') return this.o.apns && this.o.iosBundleIds.length ? this.o.apns : null;
    return this.o.fcm;
  }

  /** What the app may offer (GET /v1/notify): on, and the platforms the server can push to. */
  availability(): { enabled: boolean; platforms: ('ios' | 'android')[] } {
    if (!this.enabled) return { enabled: false, platforms: [] };
    return { enabled: true, platforms: (['ios', 'android'] as const).filter((p) => this.sender(p)) };
  }

  // ---- Readable info (detailed pushes) ----------------------------------------------------------

  private readInfo(feed: Pick<Feed, 'id' | 'details_enc'>): InfoMap | null {
    if (!feed.details_enc) return null;
    try {
      return JSON.parse(this.dec(feed.details_enc, feed.id, 'details')) as InfoMap;
    } catch {
      return null;
    }
  }

  /**
   * Keeps the feed's readable info in step with its reference and pending state, from a freshly
   * parsed export (older entries are kept for classes it no longer has). Dropped when no
   * subscription of the feed wants details.
   */
  private storeInfo(feedId: string, events: IcsEvent[]) {
    const feed = this.getFeed(feedId);
    if (!feed) return;
    const wanted = this.db
      .query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM notify_subscriptions WHERE feed_id = ? AND details_json IS NOT NULL',
      )
      .get(feedId)!.n;
    let value: string | null = null;
    if (wanted) {
      const digests = new Set<string>();
      for (const snap of [parseSnapshot(feed.snapshot_json), parseSnapshot(feed.pending_json)])
        for (const e of snap?.events ?? []) digests.add(e[2]);
      const old = this.readInfo(feed) ?? {};
      const fresh = infoOf(events, digests, titleDigest);
      const info: InfoMap = {};
      for (const d of digests) {
        const i = fresh[d] ?? old[d];
        if (i) info[d] = i;
      }
      value = this.enc(JSON.stringify(info), feedId, 'details');
    }
    this.db.query('UPDATE notify_feeds SET details_enc = ? WHERE id = ?').run(value, feedId);
  }

  /** Detailed subscriptions with no change due yet remember `ref` (the reference being replaced). */
  private saveBases(feed: Feed, ref: Snapshot | null) {
    const info = this.readInfo(feed);
    const subs = this.db
      .query<{ id: string }, [string]>(
        `SELECT id FROM notify_subscriptions
         WHERE feed_id = ? AND status = 'active' AND change_due = 0 AND details_json IS NOT NULL`,
      )
      .all(feed.id);
    if (!subs.length || !ref || !info) return;
    const baseInfo: InfoMap = {};
    for (const e of ref.events) {
      const i = info[e[2]];
      if (!i) return; // incomplete: these pushes stay generic
      baseInfo[e[2]] = i;
    }
    const base = JSON.stringify({ at: ref.at, events: ref.events, info: baseInfo } satisfies Base);
    const save = this.db.query('UPDATE notify_subscriptions SET base_enc = ? WHERE id = ?');
    for (const { id } of subs) save.run(this.enc(base, id, 'base'), id);
  }

  /** The detailed body of a change push; null = generic text; '' = nothing changed in the end. */
  private detailedBody(sub: Sub, now: number): string | null {
    if (!sub.details_json || !sub.base_enc) return null;
    const feed = this.getFeed(sub.feed_id);
    const ref = feed && parseSnapshot(feed.snapshot_json);
    const refInfo = feed && this.readInfo(feed);
    if (!ref || !refInfo) return null;
    try {
      const base = JSON.parse(this.dec(sub.base_enc, sub.id, 'base')) as Base;
      const changes = diffDetails(base, ref, refInfo, now, this.o.timeZone);
      if (!changes) return null;
      return describeChanges(changes, base.info, refInfo, JSON.parse(sub.details_json) as DetailTexts, this.o.timeZone);
    } catch {
      return null;
    }
  }

  /** Normal delay before the next poll: cadence ± 20 %. */
  private nextDelay(now: number) {
    return Math.round(pollInterval(now, this.o.timeZone) * (0.8 + 0.4 * this.o.random()));
  }
  /** After `failures` consecutive errors: doubles from 10 min, at least the normal cadence, at most 6 h. */
  private backoffDelay(now: number, failures: number) {
    const base = Math.max(pollInterval(now, this.o.timeZone), 5 * MINUTE * 2 ** Math.min(failures, 10));
    return Math.min(6 * HOUR, Math.round(base * (0.8 + 0.4 * this.o.random())));
  }

  pauseState() {
    const now = this.o.now();
    const admin = this.getState('admin_paused') === '1';
    const until = Number(this.getState('auto_paused_until') ?? 0);
    const auto = until > now;
    return {
      paused: admin || auto,
      admin,
      autoUntil: auto ? until : null,
      reason: admin ? 'paused from the dashboard' : auto ? this.getState('auto_pause_reason') : null,
    };
  }

  setAdminPause(paused: boolean) {
    this.setState('admin_paused', paused ? '1' : null);
    if (!paused) {
      // Resuming by hand also lifts the watchdog's pause.
      this.setState('auto_paused_until', null);
      this.setState('auto_pause_reason', null);
      this.watchdog.reset();
    }
    console.log(`[notify] polling ${paused ? 'paused' : 'resumed'} from the dashboard`);
  }

  private onRequest(ok: boolean, status: number | null) {
    this.bump(ok ? 'req_ok' : 'req_err');
    const reason = this.watchdog.record(ok, status);
    if (reason && !this.pauseState().paused) {
      const until = this.o.now() + 30 * MINUTE;
      this.setState('auto_paused_until', String(until));
      this.setState('auto_pause_reason', reason);
      this.watchdog.reset();
      console.warn(`[notify] polling paused for 30 min: ${reason}`);
    }
  }

  // ---- Feeds ------------------------------------------------------------------------------------

  private matchesFeed(feed: Feed, snap: Snapshot, now: number) {
    const ref = parseSnapshot(feed.snapshot_json);
    const pending = parseSnapshot(feed.pending_json);
    return (
      (!!ref && sameOnSharedWindow(ref, snap, now, this.o.timeZone)) ||
      (!!pending && sameOnSharedWindow(pending, snap, now, this.o.timeZone))
    );
  }

  /**
   * A live feed with the same name and the same classes, or a new one. Two hashes only share a
   * feed when both match.
   */
  private findOrCreateFeed(nameSha: string, snap: Snapshot, now: number, exclude = '') {
    const candidates = this.db
      .query<Feed, [string, string]>("SELECT * FROM notify_feeds WHERE name_sha256 = ? AND state = 'ok' AND id != ?")
      .all(nameSha, exclude);
    const match = candidates.find((f) => this.matchesFeed(f, snap, now));
    if (match) return match.id;
    const id = randomUUID();
    this.db
      .query(
        `INSERT INTO notify_feeds (id, name_sha256, state, snapshot_json, next_poll_at, created_at)
         VALUES (?, ?, 'ok', ?, ?, ?)`,
      )
      .run(id, nameSha, JSON.stringify(snap), now + this.nextDelay(now), now);
    return id;
  }

  /** The usable hash to poll with: the current one if still usable, else the longest-valid one. */
  private pickPollSub(feedId: string, now: number, prefer: string | null, avoid = '') {
    return this.db
      .query<Sub, [string, string, number, string]>(
        `SELECT * FROM notify_subscriptions
         WHERE feed_id = ? AND id != ? AND hash_ok = 1 AND (valid_until IS NULL OR valid_until > ?)
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, COALESCE(valid_until, 0) DESC, created_at DESC LIMIT 1`,
      )
      .get(feedId, avoid, now, prefer ?? '');
  }

  /** Sets the feed (and its subscriptions) live or dead depending on whether a usable hash is left. */
  private updateFeedHealth(feedId: string, pushOnRefresh: boolean) {
    const now = this.o.now();
    if (this.pickPollSub(feedId, now, null)) {
      this.db.query("UPDATE notify_feeds SET state = 'ok' WHERE id = ?").run(feedId);
      this.db
        .query(
          "UPDATE notify_subscriptions SET status = 'active', refresh_since = NULL, refresh_due = 0 WHERE feed_id = ? AND status = 'refresh'",
        )
        .run(feedId);
      return;
    }
    this.db
      .query("UPDATE notify_feeds SET state = 'dead', poll_sub_id = NULL, pending_json = NULL WHERE id = ?")
      .run(feedId);
    const { changes } = this.db
      .query(
        `UPDATE notify_subscriptions SET status = 'refresh', refresh_since = ?, refresh_due = ?, change_due = 0,
           base_enc = NULL WHERE feed_id = ? AND status = 'active'`,
      )
      .run(now, pushOnRefresh ? 1 : 0, feedId);
    if (changes)
      console.log(`[notify] feed ${feedId}: no usable hash left, ${changes} subscription(s) waiting for a new one`);
  }

  /** Deletes a feed left without subscriptions; forgets a poll hash whose subscription is gone. */
  private tidyFeed(feedId: string) {
    const n = this.db
      .query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM notify_subscriptions WHERE feed_id = ?')
      .get(feedId)!.n;
    if (n === 0) {
      this.db.query('DELETE FROM notify_feeds WHERE id = ?').run(feedId);
      return;
    }
    this.db
      .query(
        'UPDATE notify_feeds SET poll_sub_id = NULL WHERE id = ? AND poll_sub_id NOT IN (SELECT id FROM notify_subscriptions)',
      )
      .run(feedId);
  }

  private deleteSub(id: string) {
    const sub = this.getSub(id);
    if (!sub) return;
    this.db.query('DELETE FROM notify_subscriptions WHERE id = ?').run(id);
    this.tidyFeed(sub.feed_id);
    if (sub.details_json && this.getFeed(sub.feed_id)) this.refreshInfo(sub.feed_id);
  }

  /** Without a new export: drops the feed's readable info if nobody wants it any more. */
  private refreshInfo(feedId: string) {
    const wanted = this.db
      .query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM notify_subscriptions WHERE feed_id = ? AND details_json IS NOT NULL',
      )
      .get(feedId)!.n;
    if (!wanted) this.db.query('UPDATE notify_feeds SET details_enc = NULL WHERE id = ?').run(feedId);
  }

  /** A change is confirmed: `feed` as it was, its reference about to be replaced. */
  private markChange(feed: Feed) {
    const feedId = feed.id;
    this.saveBases(feed, parseSnapshot(feed.snapshot_json));
    const { changes } = this.db
      .query("UPDATE notify_subscriptions SET change_due = 1 WHERE feed_id = ? AND status = 'active'")
      .run(feedId);
    console.log(`[notify] feed ${feedId}: change confirmed, ${changes} subscription(s) to notify`);
  }

  /** Downloads and parses a hash's export, for a subscription or a new hash. */
  private async fetchCalendar(hash: string): Promise<{ cal: Calendar } | { error: ApiResult }> {
    const r = await this.upstream.fetchFeed(hash);
    if (r.kind === 'paused') return { error: fail(503, 'paused') };
    if (r.kind === 'error' || r.kind === 'not-modified') return { error: fail(502, 'upstream') };
    if (r.kind === 'gone') return { error: fail(422, 'feed') };
    const cal = parseIcs(r.text, this.o.timeZone);
    if (!cal?.caldesc || !cal.name) return { error: fail(422, 'feed') };
    return { cal };
  }

  // ---- Public API -------------------------------------------------------------------------------

  private countSubs() {
    return this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM notify_subscriptions').get()!.n;
  }

  async subscribe(body: unknown): Promise<ApiResult> {
    const parsed = parseFields(body, this.o.hashPattern);
    if ('invalid' in parsed) return fail(400, 'invalid', { field: parsed.invalid });
    const missing = REQUIRED.find((k) => parsed.fields[k] === undefined);
    if (missing) return fail(400, 'invalid', { field: missing });
    // Before the platform-specific checks: an unconfigured platform isn't the app's mistake.
    if (!this.sender(parsed.fields.platform!)) return fail(422, 'platform');
    const done = completeFields(parsed.fields, this.o.iosBundleIds);
    if ('invalid' in done) return fail(400, 'invalid', { field: done.invalid });
    const f = done.fields;
    if (this.countSubs() >= this.o.maxSubscriptions) return fail(503, 'full');

    const fetched = await this.fetchCalendar(f.hash);
    if ('error' in fetched) return fetched.error;
    const { cal } = fetched;

    const now = this.o.now();
    const id = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const tokenSha = sha256hex(`${f.platform}:${f.pushToken}`);
    const status = transaction(this.db, () => {
      // One subscription per device: a new one replaces the old.
      for (const old of this.db
        .query<{ id: string }, [string]>('SELECT id FROM notify_subscriptions WHERE push_token_sha256 = ?')
        .all(tokenSha)) {
        this.deleteSub(old.id);
      }
      const feedId = this.findOrCreateFeed(nameDigest(cal.name!), toSnapshot(cal.events, now, this.o.timeZone), now);
      this.db
        .query(
          `INSERT INTO notify_subscriptions (id, secret_sha256, feed_id, hash_enc, valid_until, hash_checked_at, platform,
             push_token_enc, push_token_sha256, apns_env, bundle_id, lang, texts_json, app_version, details_json, status,
             created_at, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          id,
          sha256hex(secret),
          feedId,
          this.enc(f.hash, id, 'hash'),
          cal.validUntil,
          now,
          f.platform,
          this.enc(f.pushToken, id, 'token'),
          tokenSha,
          f.apnsEnv,
          f.bundleId,
          f.lang,
          JSON.stringify(f.texts),
          f.appVersion,
          f.details ? JSON.stringify(f.details) : null,
          now,
          now,
        );
      this.storeInfo(feedId, cal.events);
      // An already expired hash with nothing to fall back on: 'refresh' right away (no push, the app knows).
      this.updateFeedHealth(feedId, false);
      return this.getSub(id)!.status;
    });
    console.log(`[notify] subscription ${id} created (${f.platform})`);
    return { status: 201, body: { id, secret, status } };
  }

  /** The subscription if `secret` opens it, else the error to answer. */
  private authorize(id: string, secret: string | null): { sub: Sub } | { error: ApiResult } {
    const sub = ID_RE.test(id) ? this.getSub(id) : null;
    if (!sub) return { error: fail(404, 'not_found') };
    if (!secret || !SECRET_RE.test(secret) || !secretMatches(secret, sub.secret_sha256))
      return { error: fail(401, 'unauthorized') };
    return { sub };
  }

  async update(id: string, secret: string | null, body: unknown): Promise<ApiResult> {
    const auth = this.authorize(id, secret);
    if ('error' in auth) return auth.error;
    const { sub } = auth;
    const parsed = parseFields(body, this.o.hashPattern);
    if ('invalid' in parsed) return fail(400, 'invalid', { field: parsed.invalid });
    const p = parsed.fields;

    let currentHash: string | null = null;
    let currentToken: string | null = null;
    try {
      currentHash = this.dec(sub.hash_enc, id, 'hash');
      currentToken = this.dec(sub.push_token_enc, id, 'token');
    } catch {
      // Unreadable (key changed): the app must send them again.
    }
    const platformChanged = p.platform !== undefined && p.platform !== sub.platform;
    const merged: Partial<Fields> = {
      platform: p.platform ?? sub.platform,
      pushToken: p.pushToken ?? (platformChanged ? undefined : (currentToken ?? undefined)),
      apnsEnv: p.apnsEnv ?? (platformChanged ? null : sub.apns_env),
      bundleId: p.bundleId ?? (platformChanged ? null : sub.bundle_id),
      lang: p.lang ?? sub.lang,
      texts: p.texts ?? (JSON.parse(sub.texts_json) as Texts),
      appVersion: p.appVersion ?? sub.app_version,
      details:
        p.details !== undefined ? p.details : sub.details_json ? (JSON.parse(sub.details_json) as DetailTexts) : null,
    };
    if (merged.pushToken === undefined) return fail(400, 'invalid', { field: 'pushToken' });
    if (!this.sender(merged.platform!)) return fail(422, 'platform');
    const done = completeFields(merged, this.o.iosBundleIds);
    if ('invalid' in done) return fail(400, 'invalid', { field: done.invalid });
    const f = done.fields;

    // A new hash (or the same one while in 'refresh', to give it another chance) is checked once.
    let cal: Calendar | null = null;
    if (p.hash !== undefined && (p.hash !== currentHash || sub.status === 'refresh')) {
      const fetched = await this.fetchCalendar(p.hash);
      if ('error' in fetched) return fetched.error;
      cal = fetched.cal;
    } else if (currentHash === null && p.hash === undefined) {
      return fail(400, 'invalid', { field: 'hash' });
    }

    const now = this.o.now();
    const status = transaction(this.db, () => {
      if (!this.getSub(id)) return null; // deleted while we were fetching
      const tokenSha = sha256hex(`${f.platform}:${f.pushToken}`);
      for (const other of this.db
        .query<{ id: string }, [string, string]>(
          'SELECT id FROM notify_subscriptions WHERE push_token_sha256 = ? AND id != ?',
        )
        .all(tokenSha, id)) {
        this.deleteSub(other.id);
      }
      this.db
        .query(
          `UPDATE notify_subscriptions SET platform = ?, push_token_enc = ?, push_token_sha256 = ?, apns_env = ?, bundle_id = ?,
             lang = ?, texts_json = ?, app_version = ?, details_json = ?, last_seen = ?,
             base_enc = CASE WHEN ? THEN base_enc END WHERE id = ?`,
        )
        .run(
          f.platform,
          this.enc(f.pushToken, id, 'token'),
          tokenSha,
          f.apnsEnv,
          f.bundleId,
          f.lang,
          JSON.stringify(f.texts),
          f.appVersion,
          f.details ? JSON.stringify(f.details) : null,
          now,
          f.details ? 1 : 0,
          id,
        );
      if (cal && p.hash) this.assignHash(id, p.hash, cal, now);
      // Details turned on or off: the feed starts or stops keeping readable info.
      else if (!!f.details !== !!sub.details_json && cal === null) this.refreshInfo(sub.feed_id);
      return this.getSub(id)!.status;
    });
    if (!status) return fail(404, 'not_found');
    return { status: 200, body: { status } };
  }

  /** Gives a subscription a freshly checked hash: same feed if it still matches, else another one. */
  private assignHash(subId: string, hash: string, cal: Calendar, now: number) {
    const sub = this.getSub(subId)!;
    const feed = this.getFeed(sub.feed_id)!;
    const nameSha = nameDigest(cal.name!);
    const snap = toSnapshot(cal.events, now, this.o.timeZone);
    const fits = feed.state === 'ok' && feed.name_sha256 === nameSha && this.matchesFeed(feed, snap, now);
    const target = fits ? feed.id : this.findOrCreateFeed(nameSha, snap, now, feed.id);
    this.db
      .query(
        `UPDATE notify_subscriptions SET feed_id = ?, hash_enc = ?, hash_ok = 1, hash_failures = 0, valid_until = ?,
           hash_checked_at = ?, diverged = 0, base_enc = CASE WHEN ? THEN base_enc END WHERE id = ?`,
      )
      .run(target, this.enc(hash, subId, 'hash'), cal.validUntil, now, target === feed.id ? 1 : 0, subId);
    this.storeInfo(target, cal.events);
    if (target !== feed.id) {
      this.tidyFeed(feed.id);
      if (this.getFeed(feed.id)) this.refreshInfo(feed.id);
      console.log(`[notify] subscription ${subId} moved to feed ${target} (new hash)`);
    }
    this.updateFeedHealth(target, false);
  }

  remove(id: string, secret: string | null): ApiResult {
    const auth = this.authorize(id, secret);
    if ('error' in auth) return auth.error;
    transaction(this.db, () => this.deleteSub(id));
    console.log(`[notify] subscription ${id} deleted (by the app)`);
    return { status: 204, body: null };
  }

  // ---- Polling ----------------------------------------------------------------------------------

  /** One poll of a feed with its current hash. */
  async pollFeed(feedId: string) {
    if (this.inFlight.has(feedId)) return;
    this.inFlight.add(feedId);
    try {
      let feed = this.getFeed(feedId);
      if (!feed || feed.state !== 'ok') return;
      const now = this.o.now();
      const sub = this.pickPollSub(feedId, now, feed.poll_sub_id);
      if (!sub) {
        this.updateFeedHealth(feedId, true);
        return;
      }
      if (sub.id !== feed.poll_sub_id) {
        // Validators belong to the other hash's URL.
        this.db
          .query('UPDATE notify_feeds SET poll_sub_id = ?, etag = NULL, last_modified = NULL WHERE id = ?')
          .run(sub.id, feedId);
        feed = this.getFeed(feedId)!;
      }
      let hash: string;
      try {
        hash = this.dec(sub.hash_enc, sub.id, 'hash');
      } catch {
        this.db.query('UPDATE notify_subscriptions SET hash_ok = 0 WHERE id = ?').run(sub.id);
        return;
      }
      // Conditional requests, but a full download at least once a day so the reference stays whole.
      const conditional = feed.last_full_at !== null && now - feed.last_full_at < DAY;
      const r = await this.upstream.fetchFeed(
        hash,
        conditional ? { etag: feed.etag, lastModified: feed.last_modified } : {},
      );
      const t = this.o.now();
      feed = this.getFeed(feedId);
      if (!feed || feed.state !== 'ok' || !this.getSub(sub.id)) return; // changed while we were waiting
      if (r.kind === 'paused') return;
      if (r.kind === 'error') return this.feedFailed(feed, t, r.status);
      if (r.kind === 'not-modified') return this.onNotModified(feed, t);
      const cal = r.kind === 'ok' ? parseIcs(r.text, this.o.timeZone) : null;
      if (r.kind === 'gone' || !cal) return this.hashFailed(feed, sub, t, r.kind === 'gone' ? r.status : 200);
      transaction(this.db, () => this.onContent(feed, sub.id, cal, r.kind === 'ok' ? r : null, t));
    } finally {
      this.inFlight.delete(feedId);
    }
  }

  private feedFailed(feed: Feed, now: number, status: number | null) {
    const failures = feed.failures + 1;
    this.db
      .query('UPDATE notify_feeds SET failures = ?, last_error_at = ?, last_status = ?, next_poll_at = ? WHERE id = ?')
      .run(failures, now, status, now + this.backoffDelay(now, failures), feed.id);
    console.warn(`[notify] feed ${feed.id}: request failed (${status ?? 'network/timeout'}), attempt ${failures}`);
  }

  /** 404 / not an ICS: strike against this hash (dead after 3), then try another hash of the feed. */
  private hashFailed(feed: Feed, sub: Sub, now: number, status: number) {
    transaction(this.db, () => {
      const strikes = sub.hash_failures + 1;
      this.db
        .query('UPDATE notify_subscriptions SET hash_failures = ?, hash_ok = ? WHERE id = ?')
        .run(strikes, strikes >= 3 ? 0 : 1, sub.id);
      const other = this.pickPollSub(feed.id, now, null, sub.id);
      if (other) {
        this.db
          .query(
            'UPDATE notify_feeds SET poll_sub_id = ?, etag = NULL, last_modified = NULL, last_error_at = ?, last_status = ?, next_poll_at = ? WHERE id = ?',
          )
          .run(other.id, now, status, now + MINUTE, feed.id);
      } else {
        this.feedFailed(feed, now, status);
        if (strikes >= 3) this.updateFeedHealth(feed.id, true);
      }
    });
    console.warn(
      `[notify] feed ${feed.id}: hash of subscription ${sub.id} failed (${status}), strike ${sub.hash_failures + 1}`,
    );
  }

  private pollDone(feedId: string, now: number) {
    this.db
      .query('UPDATE notify_feeds SET failures = 0, last_ok_at = ?, next_poll_at = ? WHERE id = ?')
      .run(now, now + this.nextDelay(now), feedId);
    this.setState('last_ok_poll_at', String(now));
  }

  /** 304: same content as the last download, so a pending state is seen a second time. */
  private onNotModified(feed: Feed, now: number) {
    transaction(this.db, () => {
      if (feed.pending_json) {
        this.markChange(feed);
        this.db
          .query('UPDATE notify_feeds SET snapshot_json = pending_json, pending_json = NULL WHERE id = ?')
          .run(feed.id);
      }
      this.pollDone(feed.id, now);
    });
  }

  /**
   * Debounce: a state that differs from the reference is only confirmed (notified, and becomes the
   * reference) when the next poll sees it again, identical.
   */
  private onContent(
    feed: Feed,
    subId: string,
    cal: Calendar,
    res: { etag: string | null; lastModified: string | null } | null,
    now: number,
  ) {
    this.db
      .query('UPDATE notify_subscriptions SET valid_until = ?, hash_failures = 0, hash_checked_at = ? WHERE id = ?')
      .run(cal.validUntil, now, subId);
    const snap = toSnapshot(cal.events, now, this.o.timeZone);
    const ref = parseSnapshot(feed.snapshot_json);
    const pending = parseSnapshot(feed.pending_json);
    let reference = feed.snapshot_json;
    let next: string | null = null;
    if (!ref || sameOnSharedWindow(ref, snap, now, this.o.timeZone)) {
      reference = JSON.stringify(snap); // keeps the shared window as wide as possible
    } else if (pending && sameOnSharedWindow(pending, snap, now, this.o.timeZone)) {
      reference = JSON.stringify(snap);
      this.markChange(feed);
    } else {
      next = JSON.stringify(snap);
    }
    this.db
      .query(
        'UPDATE notify_feeds SET snapshot_json = ?, pending_json = ?, etag = ?, last_modified = ?, last_full_at = ? WHERE id = ?',
      )
      .run(reference, next, res?.etag ?? null, res?.lastModified ?? null, now, feed.id);
    this.storeInfo(feed.id, cal.events);
    this.pollDone(feed.id, now);
    if (cal.validUntil !== null && cal.validUntil <= now) this.updateFeedHealth(feed.id, true);
  }

  /**
   * Daily check of a hash that isn't the one polled (1 request): if its content stops matching
   * the feed twice in a row (an hour apart), it moves to its own feed.
   */
  async recheck(subId: string) {
    const key = `recheck:${subId}`;
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      const sub = this.getSub(subId);
      const feed0 = sub && this.getFeed(sub.feed_id);
      if (!sub || !feed0 || feed0.state !== 'ok' || feed0.poll_sub_id === sub.id) return;
      let hash: string;
      try {
        hash = this.dec(sub.hash_enc, sub.id, 'hash');
      } catch {
        this.db.query('UPDATE notify_subscriptions SET hash_ok = 0 WHERE id = ?').run(sub.id);
        return;
      }
      const r = await this.upstream.fetchFeed(hash);
      const now = this.o.now();
      const feed = this.getFeed(sub.feed_id);
      if (!feed || !this.getSub(subId) || r.kind === 'paused') return;
      const retrySoon = now - DAY + HOUR; // checked again in an hour
      if (r.kind === 'error' || r.kind === 'not-modified') {
        this.db.query('UPDATE notify_subscriptions SET hash_checked_at = ? WHERE id = ?').run(retrySoon, subId);
        return;
      }
      const cal = r.kind === 'ok' ? parseIcs(r.text, this.o.timeZone) : null;
      transaction(this.db, () => {
        if (!cal) {
          const strikes = sub.hash_failures + 1;
          this.db
            .query('UPDATE notify_subscriptions SET hash_failures = ?, hash_ok = ?, hash_checked_at = ? WHERE id = ?')
            .run(strikes, strikes >= 3 ? 0 : 1, retrySoon, subId);
          return;
        }
        this.db
          .query('UPDATE notify_subscriptions SET valid_until = ?, hash_failures = 0 WHERE id = ?')
          .run(cal.validUntil, subId);
        const snap = toSnapshot(cal.events, now, this.o.timeZone);
        const nameSha = cal.name ? nameDigest(cal.name) : '';
        if (nameSha === feed.name_sha256 && this.matchesFeed(feed, snap, now)) {
          this.db
            .query('UPDATE notify_subscriptions SET diverged = 0, hash_checked_at = ? WHERE id = ?')
            .run(now, subId);
        } else if (sub.diverged + 1 >= 2 && cal.name) {
          const target = this.findOrCreateFeed(nameSha, snap, now, feed.id);
          this.db
            .query(
              'UPDATE notify_subscriptions SET feed_id = ?, diverged = 0, hash_checked_at = ?, base_enc = NULL WHERE id = ?',
            )
            .run(target, now, subId);
          this.storeInfo(target, cal.events);
          this.tidyFeed(feed.id);
          if (this.getFeed(feed.id)) this.refreshInfo(feed.id);
          this.updateFeedHealth(target, false);
          console.log(`[notify] subscription ${subId} split from feed ${feed.id} to ${target} (content diverged)`);
        } else {
          this.db
            .query('UPDATE notify_subscriptions SET diverged = ?, hash_checked_at = ? WHERE id = ?')
            .run(sub.diverged + 1, retrySoon, subId);
        }
      });
      if (this.getFeed(feed.id)) this.updateFeedHealth(feed.id, true);
    } finally {
      this.inFlight.delete(key);
    }
  }

  // ---- Push -------------------------------------------------------------------------------------

  /** Sends what's due, outside quiet hours: edt-refresh first, else edt-change (≤ 1 per 30 min). */
  async dispatch() {
    const now = this.o.now();
    if (isQuietHours(now, this.o.timeZone)) return;
    const due = this.db
      .query<Sub, [number, number]>(
        `SELECT * FROM notify_subscriptions
         WHERE (refresh_due = 1 OR (change_due = 1 AND (last_change_push_at IS NULL OR last_change_push_at <= ?)))
           AND (push_retry_at IS NULL OR push_retry_at <= ?)
         LIMIT 500`,
      )
      .all(now - 30 * MINUTE, now);
    let i = 0;
    const worker = async () => {
      while (i < due.length) await this.pushOne(due[i++]!);
    };
    await Promise.all(Array.from({ length: Math.min(8, due.length) }, worker));
  }

  private async pushOne(sub: Sub) {
    const refresh = sub.refresh_due === 1 && sub.status === 'refresh';
    const change = !refresh && sub.change_due === 1 && sub.status === 'active';
    const clear = () =>
      this.db
        .query(
          'UPDATE notify_subscriptions SET refresh_due = 0, change_due = 0, push_failures = 0, push_retry_at = NULL, base_enc = NULL WHERE id = ?',
        )
        .run(sub.id);
    const sender = this.sender(sub.platform);
    if ((!refresh && !change) || !sender) return clear();

    const texts = JSON.parse(sub.texts_json) as Texts;
    const details = change ? this.detailedBody(sub, this.o.now()) : null;
    if (details === '') return clear(); // changed back since: nothing to say
    const msg: PushMessage = refresh
      ? { type: 'edt-refresh', title: texts.refreshTitle, body: texts.refreshBody }
      : { type: 'edt-change', title: texts.changedTitle, body: details ?? texts.changedBody };
    let target: PushTarget;
    try {
      const token = this.dec(sub.push_token_enc, sub.id, 'token');
      target =
        sub.platform === 'ios'
          ? {
              platform: 'ios',
              token,
              apnsEnv: sub.apns_env ?? 'production',
              bundleId: sub.bundle_id ?? this.o.iosBundleIds[0]!,
            }
          : { platform: 'android', token };
    } catch {
      transaction(this.db, () => this.deleteSub(sub.id));
      return;
    }

    let result: PushResult;
    try {
      result = await sender.send(target, msg);
    } catch {
      result = 'retry';
    }
    const now = this.o.now();
    if (result === 'ok') {
      this.bump('push_ok');
      this.db
        .query(
          `UPDATE notify_subscriptions SET refresh_due = 0, change_due = 0, push_failures = 0, push_retry_at = NULL,
             base_enc = NULL, last_change_push_at = CASE WHEN ? THEN ? ELSE last_change_push_at END WHERE id = ?`,
        )
        .run(change ? 1 : 0, now, sub.id);
      return;
    }
    this.bump('push_err');
    if (result === 'dead') {
      transaction(this.db, () => this.deleteSub(sub.id));
      console.log(`[notify] subscription ${sub.id} deleted: push token no longer valid`);
      return;
    }
    const failures = sub.push_failures + 1;
    if (result === 'error' || failures >= 5) {
      console.warn(`[notify] subscription ${sub.id}: ${msg.type} push dropped after ${failures} attempt(s)`);
      return clear();
    }
    this.db
      .query('UPDATE notify_subscriptions SET push_failures = ?, push_retry_at = ? WHERE id = ?')
      .run(failures, now + 2 ** failures * MINUTE, sub.id);
  }

  // ---- Scheduling -------------------------------------------------------------------------------

  /** Polls due feeds, re-checks a few extra hashes, sends due pushes, cleans up hourly. */
  async tick() {
    if (!this.enabled || this.ticking) return;
    this.ticking = true;
    try {
      const now = this.o.now();
      if (!this.pauseState().paused) {
        const feeds = this.db
          .query<{ id: string }, [number]>(
            "SELECT id FROM notify_feeds WHERE state = 'ok' AND next_poll_at <= ? ORDER BY next_poll_at LIMIT 100",
          )
          .all(now);
        const rechecks = this.db
          .query<{ id: string }, [number]>(
            `SELECT s.id FROM notify_subscriptions s JOIN notify_feeds f ON f.id = s.feed_id
             WHERE f.state = 'ok' AND f.poll_sub_id IS NOT NULL AND s.id != f.poll_sub_id AND s.hash_ok = 1
               AND COALESCE(s.hash_checked_at, 0) <= ?
             ORDER BY COALESCE(s.hash_checked_at, 0) LIMIT 4`,
          )
          .all(now - DAY);
        await Promise.all([...feeds.map((f) => this.pollFeed(f.id)), ...rechecks.map((s) => this.recheck(s.id))]);
      }
      await this.dispatch();
      if (now - this.lastCleanup >= HOUR) {
        this.lastCleanup = now;
        this.cleanup();
      }
    } catch (e) {
      console.error('[notify] tick failed:', e instanceof Error ? e.name : 'error');
    } finally {
      this.ticking = false;
    }
  }

  /** Deletes subscriptions silent for 60 days or in 'refresh' for 30, empty feeds, old stats. */
  cleanup() {
    const now = this.o.now();
    const stale = this.db
      .query<{ id: string }, [number, number]>(
        "SELECT id FROM notify_subscriptions WHERE last_seen < ? OR (status = 'refresh' AND refresh_since < ?)",
      )
      .all(now - 60 * DAY, now - 30 * DAY);
    transaction(this.db, () => {
      for (const s of stale) this.deleteSub(s.id);
      this.db
        .query(
          'DELETE FROM notify_feeds WHERE NOT EXISTS (SELECT 1 FROM notify_subscriptions s WHERE s.feed_id = notify_feeds.id)',
        )
        .run();
      this.db.query('DELETE FROM notify_stats WHERE hour < ?').run(Math.floor(now / HOUR) - 24 * 8);
    });
    if (stale.length) console.log(`[notify] deleted ${stale.length} expired subscription(s)`);
  }

  start(intervalMs = 30_000) {
    if (!this.enabled || this.timer) return;
    // After downtime, spread overdue feeds over one interval instead of polling them all at once.
    const now = this.o.now();
    const overdue = this.db
      .query<{ id: string }, [number]>('SELECT id FROM notify_feeds WHERE next_poll_at < ?')
      .all(now);
    const reschedule = this.db.query('UPDATE notify_feeds SET next_poll_at = ? WHERE id = ?');
    for (const f of overdue)
      reschedule.run(now + Math.round(this.o.random() * pollInterval(now, this.o.timeZone)), f.id);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    console.log(`[notify] polling on (${overdue.length} overdue feed(s) spread out)`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.o.apns?.close();
    this.o.fcm?.close();
  }

  // ---- Dashboard --------------------------------------------------------------------------------

  /**
   * Sends one notification to one device, as the dispatcher would, and returns Apple's / Google's
   * answer. Works while notify is disabled (to check the keys first); stores and logs nothing.
   */
  async testPush(body: unknown): Promise<ApiResult> {
    const parsed = parseTestPush(body, this.o.iosBundleIds);
    if ('invalid' in parsed) return fail(400, `Invalid ${parsed.invalid}`);
    const sender = this.sender(parsed.target.platform);
    if (!sender) {
      const missing =
        parsed.target.platform === 'ios'
          ? 'APNs is not configured (APNS_KEY_P8, APNS_KEY_ID, APNS_TEAM_ID and NOTIFY_IOS_BUNDLE_IDS)'
          : 'FCM is not configured (FCM_SERVICE_ACCOUNT)';
      return fail(422, missing);
    }
    let detail = '';
    const result = await sender.send(parsed.target, parsed.msg, (d) => (detail = d));
    return { status: 200, body: { result, detail } };
  }

  summary() {
    const now = this.o.now();
    const subs = this.db
      .query<{ platform: string; status: string; n: number }, []>(
        'SELECT platform, status, COUNT(*) AS n FROM notify_subscriptions GROUP BY platform, status',
      )
      .all();
    const count = (platform: string, status: string) =>
      subs.find((r) => r.platform === platform && r.status === status)?.n ?? 0;
    const feeds = this.db
      .query<{ state: string; n: number }, []>('SELECT state, COUNT(*) AS n FROM notify_feeds GROUP BY state')
      .all();
    const stats = this.db
      .query<{ kind: string; n: number }, [number]>(
        'SELECT kind, SUM(n) AS n FROM notify_stats WHERE hour > ? GROUP BY kind',
      )
      .all(Math.floor(now / HOUR) - 24);
    const stat = (k: string) => stats.find((s) => s.kind === k)?.n ?? 0;
    const reqTotal = stat('req_ok') + stat('req_err');
    const lastOk = this.getState('last_ok_poll_at');
    return {
      enabled: this.enabled,
      configured: { ios: !!this.sender('ios'), android: !!this.sender('android') },
      iosBundleIds: this.o.iosBundleIds,
      subscriptions: {
        total: subs.reduce((n, r) => n + r.n, 0),
        ios: { active: count('ios', 'active'), refresh: count('ios', 'refresh') },
        android: { active: count('android', 'active'), refresh: count('android', 'refresh') },
      },
      feeds: {
        total: feeds.reduce((n, r) => n + r.n, 0),
        ok: feeds.find((f) => f.state === 'ok')?.n ?? 0,
        dead: feeds.find((f) => f.state === 'dead')?.n ?? 0,
      },
      requests24h: { total: reqTotal, failed: stat('req_err'), errorRate: reqTotal ? stat('req_err') / reqTotal : 0 },
      pushes24h: { sent: stat('push_ok'), failed: stat('push_err') },
      lastOkPollAt: lastOk ? Number(lastOk) : null,
      pause: this.pauseState(),
    };
  }
}
