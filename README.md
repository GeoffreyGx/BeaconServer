# Beacon server

Backend for the [Beacon](../Beacon) app: static content with a manifest, anonymous usage
analytics, and a password-protected admin dashboard. Bun + [Hono](https://hono.dev) + SQLite
(`bun:sqlite`), no other runtime dependency.

```bash
bun install
cp .env.example .env      # set ADMIN_PASSWORD
bun dev                   # http://localhost:3000, dashboard at /admin
bun test && bun run typecheck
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
after `RETENTION_DAYS` (default 400); the installs table is kept for the total user count.

Dashboard numbers:
- **Total users**: installs ever seen (opted-out installs are deleted).
- **Active today / 7 days / 30 days**: distinct installs that pinged in that window.
- **Versions / platforms**: share of the installs active in the selected range, by their latest version.

"Days" are counted in `TIME_ZONE` (default Europe/Paris).

## Dashboard

`/admin` — sign in with `ADMIN_PASSWORD` (signed `HttpOnly` / `SameSite=Strict` cookie, 7 days;
login limited to 10 attempts / 15 min / IP). Overview (stat tiles, daily active users, version and
platform shares, each exportable as CSV for the selected range via
`GET /admin/api/analytics/export.csv?kind=daily|versions|platforms&days=30`) and Content (edit, create, upload, delete files; edit the manifest `meta`). JSON
files are validated before saving. Legal (upload the privacy policy and terms of use as Markdown,
text, HTML or PDF; each upload is a new version, old ones stay at their own URL, so the app can
record which version a user accepted). Plain HTML/CSS/JS in `admin/`, no build step.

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

See `.env.example`: `ADMIN_PASSWORD` (required, ≥ 8 chars), `PORT`, `DATA_DIR` (database,
session secret, `content/`, `manifest-meta.json`), `TIME_ZONE`, `RETENTION_DAYS`, `TRUST_PROXY`
(set to 1 behind a reverse proxy so rate limiting uses `X-Forwarded-For`), `PUBLIC_URL` (absolute
URLs in the manifest).

## Deploying

Every push to `main` builds a multi-arch image (amd64 + arm64) and publishes it to
`ghcr.io/geoffreygx/beaconserver` (tags `latest`, `main`, `sha-<commit>`; a `v1.2.3` tag also
publishes `1.2.3` and `1.2`). See `.github/workflows/docker.yml`. Pull requests are tested and built,
not published.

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

The example binds to `127.0.0.1:3000` (`BEACON_PORT` changes the host port) and uses the same
`beacon-data` volume as `docker run`. The image has a healthcheck on `/health`.

Put it behind HTTPS (Caddy, nginx, a PaaS…). Back up the `/data` volume. Run from the repo root
(the dashboard is served from `./admin`). Then set `EXPO_PUBLIC_BEACON_API_URL` in the app's
`.env.local` / EAS environment to the public URL.

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md): free to use, modify and share for noncommercial purposes.
