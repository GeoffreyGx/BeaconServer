# Beacon server

Backend for the [Beacon](../Beacon) app: static content with a manifest, anonymous usage
analytics, and a password-protected admin dashboard. Bun + [Hono](https://hono.dev) + SQLite
(`bun:sqlite`), no other runtime dependency.

```bash
bun install
cp .env.example .env      # set ADMIN_PASSWORD
bun dev                   # http://localhost:3000, dashboard at /admin
bun run check             # typecheck, lint (ESLint), format check (Prettier), tests
bun run format            # format everything with Prettier
```

Preview the dashboard with fake data:

```bash
DATA_DIR=./demo-data ADMIN_PASSWORD=demo-password bun scripts/seed-demo.ts
DATA_DIR=./demo-data ADMIN_PASSWORD=demo-password bun dev
```

## API

| Method | Path | |
|---|---|---|
| GET | `/health` | `{ ok, modules }` |
| GET | `/v1/content/manifest.json` | `{ schema, revision, generatedAt, meta, files }` — ETag'd |
| GET | `/v1/content/files/:name` | a content file — ETag = sha256; `?v=<sha256>` (the manifest's `url`) is cacheable forever |
| POST | `/v1/analytics/ping` | `{ id, version, build?, platform, os? }` → 204 (30 req/min/IP) |
| DELETE | `/v1/analytics/installs/:id` | forget an install (app opt-out) → 204 |
| GET | `/v1/legal` | `{ documents: { privacy?, terms? } }`, each `{ version, url, htmlUrl, sha256, size, contentType, updatedAt }` — ETag'd |
| GET | `/v1/legal/:doc` | current `privacy` or `terms` document (404 until one is uploaded); `X-Legal-Version` header |
| GET | `/v1/legal/:doc/versions/:version` | a specific version, cacheable forever |
| | `…?format=html` | on both routes above: Markdown / text rendered as a standalone, mobile-friendly web page (HTML and PDF are served as uploaded); `?format=raw` is the default |
| GET | `/v1/notify` | → `{ enabled, platforms: ('ios'\|'android')[] }`: whether instant mode can be offered, and on which platforms (works while disabled) |
| POST | `/v1/notify/subscriptions` | `{ platform: 'ios'\|'android', pushToken, apnsEnv?, bundleId?, hash, lang, texts: { changedTitle, changedBody, refreshTitle, refreshBody }, appVersion, details? }` → 201 `{ id, secret, status }` (`NOTIFY_CREATE_LIMIT` / hour / IP) |
| PUT | `/v1/notify/subscriptions/:id` | `Authorization: Bearer <secret>`, any subset of the fields above (`{}` = heartbeat) → 200 `{ status: 'active'\|'refresh' }` |
| DELETE | `/v1/notify/subscriptions/:id` | `Authorization: Bearer <secret>` → 204 (PUT + DELETE: `NOTIFY_MANAGE_LIMIT` / hour / IP) |

Manifest example:

```json
{
  "schema": 1,
  "revision": "59967bee0adb261b",
  "generatedAt": "2026-11-19T14:54:08.201Z",
  "meta": { "minAppVersion": "1.0.0", "announcement": null },
  "files": {
    "news.json": {
      "url": "/v1/content/files/news.json?v=ab12…",
      "sha256": "ab12…", "size": 512,
      "contentType": "application/json; charset=utf-8",
      "updatedAt": "2026-11-19T10:00:00.000Z"
    }
  }
}
```

`revision` changes whenever any file or `meta` changes, so a client can poll the manifest
(`If-None-Match` → 304) and only download files whose `sha256` differs from its cache. `meta` is
free-form JSON edited from the dashboard (min app version, announcements, feature flags…).

## Analytics & privacy

The app sends at most one ping a day: a random install ID created on the device, the app
version/build, the platform (`ios`, `android`, `watchos`, `wearos` or `web`; anything else is stored
as `other`) and the OS version. A watch app counts as its own install: give it its own ID. The backend stores no IP address (the IP is only
held in memory for rate limiting), no account and no content. Per-day activity rows are pruned
after `RETENTION_DAYS` (default 400); an install is deleted with its activity once unused for
`RETENTION_DAYS`, or 25 months after its first ping (the CNIL's limits for audience measurement exempt
from consent; the app also replaces its ID every 13 months), so the total user count covers that period.

Dashboard numbers:
- **Total users**: installs ever seen (opted-out installs are deleted).
- **Active today / 7 days / 30 days**: distinct installs that pinged in that window.
- **Versions / platforms**: share of the installs active in the selected range, by their latest version.

"Days" are counted in `TIME_ZONE` (default Europe/Paris).

## Timetable notifications (`notify`)

Off until `NOTIFY_ENABLED=1` (all `/v1/notify` routes answer `503 { error: 'disabled' }`, except
DELETE, and nothing is polled). Turn it on only with the university's agreement.

The app sends the **hash** of one timetable's ICS export; the server builds the URL itself
(`https://edt-api.univ-avignon.fr/api/exportAgenda/tdoption/<hash>`; the hash must match
`NOTIFY_HASH_PATTERN`, by default `def50200` + 64–4088 lowercase hex digits: real hashes are 176
characters, a new one at every login, old ones keep working) and downloads it once before accepting
the subscription. Subscriptions whose timetable has the same name (from `X-WR-CALDESC`) **and** the
same classes share one *feed*, polled once: every 10 min Monday–Friday 7:00–20:00, hourly otherwise
(±20 %), at most `NOTIFY_CONCURRENCY` requests at a time and 250 ms apart, 15 s timeout, backoff up
to 6 h on errors, `If-None-Match` / `If-Modified-Since` if the export ever gives validators (it
currently doesn't: every poll is a full download, ~150 KB for a semester, and nothing relies on a
304). Every other hash of a feed is re-checked once a day and split off if it diverges twice. If more than half the requests of the last 10 min fail
(or on a 429), all polling stops for 30 min. The dashboard can pause it too.

A change (a class added, removed or moved within the next 4 weeks, holidays and travel times left
out) must be seen on 2 polls in a row; it's then pushed (APNs / FCM directly, the texts the app
sent), at most once per 30 min per subscription, never between 22:00 and 7:00 (sent at 7:00).

**Detailed pushes** (optional `details` field, `null` turns them off): `{ added, removed, moved, more, locale,
weekdays?, months? }`, line templates already translated by the app (`{day}` `{time}` `{subject}` `{room}`;
`moved`: `{day}` `{subject}` `{from}` `{to}`; `more`: `{count}`, always ≥ 2), the locale of the day labels
and, for languages `Intl` doesn't know, 7 short weekday names (Sunday first) and 12 short month names. The
push body is then one line per class added, removed (cancelled classes are absent from the export) or moved
(same subject and group, less than a week away, another time or room), at most 5 lines (4 + `more`),
describing the net change since the last push to that subscription; a change undone before it went out
sends nothing. If anything is missing, the generic `changedBody` is sent.

Errors: `400 { error: 'invalid', field }`, `401` bad secret, `404` unknown id, `422 { error: 'platform' }`
(APNs / FCM not configured), `422 { error: 'feed' }` (404, not an ICS, no `X-WR-CALDESC`),
`502 { error: 'upstream' }` (university unreachable), `503 { error: 'full' | 'paused' | 'disabled' }`.

`status: 'refresh'`: the subscription's timetable has no working link left (validity ended,
from `X-CALEND` like the app, `X-WR-CALDESC`'s French date only as a fallback; or the export
answers 404 / not-an-ICS 3 times in a row, with no other hash to fall back on). One
`edt-refresh` push is sent; the app should send a new `hash` with PUT. A new device token replaces
the subscription that had it (one subscription per device).

Stored: per feed, sha256 of the name and `{ start, end, sha256(title) }` of the next 4 weeks, and,
only while one of its subscriptions sent `details`, each class's subject, room and group, encrypted; per
subscription, the hash and push token encrypted with AES-256-GCM (key in `DATA_DIR/notify-key`),
sha256 of the secret, platform, APNs env / bundle id, language, texts, detail templates, app version,
dates, and while a detailed push is due, the classes it was last notified about (encrypted). Never
logged: hashes, tokens, secrets, export URLs. Deleted on DELETE, dead push token, 60 days without
a PUT, 30 days in `refresh`; feeds without subscriptions go with them.

## Dashboard

`/admin` — sign in with `ADMIN_PASSWORD` (signed `HttpOnly` / `SameSite=Strict` cookie, 7 days;
login limited to 10 attempts / 15 min / IP). The top bar shows the IP the server reads for you (to check
`TRUST_PROXY`) and the server's version and commit (`BEACON_COMMIT`, set by CI in Docker images; read from
`.git` in a checkout). Overview (stat tiles, daily active users, version and
platform shares, each exportable as CSV for the selected range via
`GET /admin/api/analytics/export.csv?kind=daily|versions|platforms&days=30`) and Content (edit, create, upload, delete files; edit the manifest `meta`). JSON
files are validated before saving. Legal (upload the privacy policy and terms of use as Markdown,
text, HTML or PDF; each upload is a new version, old ones stay at their own URL, so the app can
record which version a user accepted). Notifications (subscriptions by platform and status, feeds,
requests to the university and pushes over 24 h, pause state, a pause switch: counts only; and a
**test notification** form: paste a device's push token and it gets one notification through
APNs / FCM, with Apple's or Google's answer shown, nothing stored; it works while `NOTIFY_ENABLED=0`,
to check the keys before going live). The
top bar shows your IP as the server reads it, to check `TRUST_PROXY`. Plain HTML/CSS/JS in
`admin/`, no build step.

Changing `ADMIN_PASSWORD` (or deleting `DATA_DIR/session-secret`) signs every session out.

## Adding a feature

Each feature is a module in `src/modules/<name>/index.ts`, listed in `src/modules/index.ts`:

```ts
export function pollsModule(): Module {
  return {
    name: 'polls',
    migrations: ['CREATE TABLE polls (...)'],     // append-only, applied once each
    public(app, { db }) { app.get('/', ...) },     // → /v1/polls
    admin(app, { db }) { app.put('/:id', ...) },   // → /admin/api/polls (session required)
    start({ db, config }) {},                       // timers, caches
  };
}
```

Admin write requests must send `X-Beacon-Admin: 1` (the dashboard's `api()` helper does).
Add a tab in `admin/index.html` + `admin/app.js` for its UI.

## Configuration

Environment variables (`.env`, see `.env.example`):

| Variable | Default | |
|---|---|---|
| `ADMIN_PASSWORD` | (required) | dashboard password, 8+ characters |
| `PORT` | `3000` | |
| `DATA_DIR` | `./data` | database, session secret, `content/`, `manifest-meta.json`, `notify-key` |
| `TIME_ZONE` | `Europe/Paris` | how "days" are counted (analytics, notification cadence and quiet hours) |
| `RETENTION_DAYS` | `400` | how long daily activity rows, and installs since their last ping, are kept |
| `TRUST_PROXY` | `0` | number of reverse proxies in front of the server, so rate limiting reads the client's IP from `X-Forwarded-For` (see Deploying) |
| `PUBLIC_URL` | empty | base of the manifest's file URLs, e.g. `https://api.example.com` (empty = relative) |
| `NOTIFY_ENABLED` | `0` | `1` turns timetable notifications on (only with the university's agreement) |
| `NOTIFY_HASH_PATTERN` | `^def50200[0-9a-f]{64,4088}$` | accepted format of the ICS export hash |
| `NOTIFY_CONCURRENCY` | `4` | max simultaneous requests to the university (always 250 ms apart) |
| `NOTIFY_MAX_SUBSCRIPTIONS` | `5000` | total cap (`503 { error: 'full' }` beyond) |
| `NOTIFY_CREATE_LIMIT` | `5` | new subscriptions per hour per IP (each downloads one export from the university; campus Wi-Fi users may share an IP); `0` = no limit |
| `NOTIFY_MANAGE_LIMIT` | `60` | subscription updates and deletions per hour per IP; `0` = no limit |
| `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` | empty | APNs key file name, its key ID, your team ID (iOS refused without them) |
| `NOTIFY_IOS_BUNDLE_IDS` | empty | comma-separated iOS bundle IDs allowed as APNs topic, first = default (iOS refused if empty) |
| `FCM_SERVICE_ACCOUNT` | empty | Firebase service account JSON file name (Android refused without it) |

Push key files go in `./keys` (gitignored, kept out of the Docker build) and the variables take just
their names, e.g. `APNS_KEY_P8=AuthKey_ABC123.p8` (an absolute path also works). The Compose example
mounts `./keys` read-only in the container; the files must be readable by its user
(`chmod 644 keys/*`).

## Deploying

Every push to `main` or `dev` builds a multi-arch image (amd64 + arm64) and publishes it to
`ghcr.io/geoffreygx/beaconserver`. See `.github/workflows/docker.yml`.

Branches work like the app's: `dev` is the integration branch (work on it or on a feature branch
off it, and open pull requests against it); `main` is released code, updated by merging `dev` into it.

| Tag | Points to |
|---|---|
| `latest` | the newest release |
| `1.2.3`, `1.2`, `1` | a release, its newest patch, its newest minor |
| `main`, `sha-<commit>` | every push to `main` (for testing; not releases) |
| `dev` | the newest push to `dev` (for a dev / staging server; never a release) |

**Releasing:** bump `"version"` in `package.json` (semver) and merge `dev` into `main`. When that version has
no `v…` tag yet, CI publishes the version tags and `latest`, then creates the `v1.2.3` git tag and a
GitHub release. A pre-release (`1.3.0-beta.1`) only gets its own tag, never `latest`. Pull requests
are tested and built, not published.

```bash
docker run -d -p 3000:3000 -v beacon-data:/data -e ADMIN_PASSWORD=… -e TRUST_PROXY=1 ghcr.io/geoffreygx/beaconserver:latest
```

Or build it yourself:

```bash
docker build -t beacon-server .
docker run -d -p 3000:3000 -v beacon-data:/data -e ADMIN_PASSWORD=… -e TRUST_PROXY=1 beacon-server
```

Or with Docker Compose (reads `.env`; `DATA_DIR` and `PORT` are fixed inside the container). The
example runs the ghcr.io image; uncomment `build: .` in it to build from the checkout instead:

```bash
cp compose.example.yaml compose.yaml   # adjust if needed (compose.yaml is gitignored)
cp .env.example .env                   # ADMIN_PASSWORD, PUBLIC_URL, TRUST_PROXY=1
docker compose up -d
docker compose logs -f beacon
docker compose pull && docker compose up -d   # update to the latest image
```

The example binds to `127.0.0.1:3000` (edit `ports` in your `compose.yaml` to change it) and uses the same
`beacon-data` volume as `docker run`. The image has a healthcheck on `/health`.

Put it behind HTTPS (Caddy, nginx, a PaaS…) and set `TRUST_PROXY` to the number of proxies a
request goes through, each of which appends to `X-Forwarded-For`: `1` for a single reverse proxy,
`2` for, say, Cloudflare then Caddy. The server takes the client's IP that many entries from the
right, so a client can't pick its own by sending the header. Check it: the dashboard's top bar must
show your real public IP. Too low, it shows a proxy's address and every user shares one rate limit;
too high, clients can forge it. Back up the `/data` volume. Run from the repo root
(the dashboard is served from `./admin`). Then set `EXPO_PUBLIC_BEACON_API_URL` in the app's
`.env.local` / EAS environment to the public URL.

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md): free to use, modify and share for noncommercial purposes.
