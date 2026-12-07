// Database schema of the notify module (append-only migrations) and the row types read from it.

export const MIGRATIONS = [
  `CREATE TABLE notify_feeds (
     id TEXT PRIMARY KEY,
     name_sha256 TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'ok',            -- ok | dead (no usable hash left)
     snapshot_json TEXT NOT NULL,                 -- reference: { at, events: [[start, end, digest]] }
     pending_json TEXT,                           -- a different state seen once, waiting for confirmation
     etag TEXT,
     last_modified TEXT,
     last_full_at INTEGER,                        -- last 200 answer
     poll_sub_id TEXT,                            -- whose hash is polled
     next_poll_at INTEGER NOT NULL,
     failures INTEGER NOT NULL DEFAULT 0,
     last_ok_at INTEGER,
     last_error_at INTEGER,
     last_status INTEGER,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX notify_feeds_name ON notify_feeds(name_sha256);
   CREATE INDEX notify_feeds_due ON notify_feeds(state, next_poll_at);
   CREATE TABLE notify_subscriptions (
     id TEXT PRIMARY KEY,
     secret_sha256 TEXT NOT NULL,
     feed_id TEXT NOT NULL REFERENCES notify_feeds(id),
     hash_enc TEXT NOT NULL,
     hash_ok INTEGER NOT NULL DEFAULT 1,
     hash_failures INTEGER NOT NULL DEFAULT 0,
     valid_until INTEGER,
     hash_checked_at INTEGER,
     diverged INTEGER NOT NULL DEFAULT 0,
     platform TEXT NOT NULL,
     push_token_enc TEXT NOT NULL,
     push_token_sha256 TEXT NOT NULL,
     apns_env TEXT,
     bundle_id TEXT,
     lang TEXT NOT NULL,
     texts_json TEXT NOT NULL,
     app_version TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',      -- active | refresh
     created_at INTEGER NOT NULL,
     last_seen INTEGER NOT NULL,
     refresh_since INTEGER,
     change_due INTEGER NOT NULL DEFAULT 0,
     refresh_due INTEGER NOT NULL DEFAULT 0,
     last_change_push_at INTEGER,
     push_failures INTEGER NOT NULL DEFAULT 0,
     push_retry_at INTEGER
   ) WITHOUT ROWID;
   CREATE INDEX notify_subscriptions_feed ON notify_subscriptions(feed_id);
   CREATE INDEX notify_subscriptions_token ON notify_subscriptions(push_token_sha256);
   CREATE TABLE notify_stats (
     hour INTEGER NOT NULL,                       -- floor(ms / 1 h)
     kind TEXT NOT NULL,                          -- req_ok | req_err | push_ok | push_err
     n INTEGER NOT NULL,
     PRIMARY KEY (hour, kind)
   ) WITHOUT ROWID;
   CREATE TABLE notify_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;`,
  // Detailed pushes: the readable info of a feed's classes (encrypted, only while a subscription
  // asks for details), the app's line templates, and what each subscription was last notified about.
  `ALTER TABLE notify_feeds ADD COLUMN details_enc TEXT;        -- { digest: [subject, room, group] }
   ALTER TABLE notify_subscriptions ADD COLUMN details_json TEXT; -- DetailTexts, null = generic pushes
   ALTER TABLE notify_subscriptions ADD COLUMN base_enc TEXT;     -- Base, set when a change becomes due`,
];

/** A timetable, polled once for all its subscriptions. */
export type Feed = {
  id: string;
  name_sha256: string;
  state: 'ok' | 'dead';
  snapshot_json: string;
  pending_json: string | null;
  etag: string | null;
  last_modified: string | null;
  last_full_at: number | null;
  poll_sub_id: string | null;
  next_poll_at: number;
  failures: number;
  details_enc: string | null;
};

/** One device watching one timetable. */
export type Sub = {
  id: string;
  secret_sha256: string;
  feed_id: string;
  hash_enc: string;
  hash_ok: number;
  hash_failures: number;
  valid_until: number | null;
  diverged: number;
  platform: 'ios' | 'android';
  push_token_enc: string;
  apns_env: 'production' | 'sandbox' | null;
  bundle_id: string | null;
  lang: string;
  texts_json: string;
  app_version: string;
  status: 'active' | 'refresh';
  refresh_due: number;
  change_due: number;
  push_failures: number;
  details_json: string | null;
  base_enc: string | null;
};
