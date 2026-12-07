# Beacon server — project guide

This is the backend of **Beacon** ([GeoffreyGx/Beacon](https://github.com/GeoffreyGx/Beacon)), a
student app for **Université d'Avignon** (timetable, free rooms, buses, Crous, student card, Izly).
The app talks to the university services directly; this server only provides what those services
can't: content and analytics that the maintainer controls.

It does four things:

1. **Content**: static files (news, announcements, config…) plus a manifest the app polls to know
   what changed. `meta` in the manifest is free-form JSON (min app version, announcements, feature flags).
2. **Anonymous analytics**: at most one ping a day per install (random install ID, app version/build,
   platform, OS version), so the maintainer can see active users and version/platform shares.
3. **Timetable-change notifications** (`notify`, off by default): polls ICS exports, pushes via APNs / FCM.
4. **Admin dashboard** at `/admin` (password-protected) to read the stats and edit the content.

Stack: **Bun + [Hono](https://hono.dev) + SQLite (`bun:sqlite`)**, no other runtime dependency. The
dashboard is plain HTML/CSS/JS in `admin/`, with no build step.

## Link with the Beacon app

- The app repo usually sits next to this one (`../Beacon`). It's an Expo / React Native app (iOS,
  Android); the server also accepts watchOS / Wear OS clients. Its own guide is `../Beacon/AGENTS.md`.
- The app finds this server through `EXPO_PUBLIC_BEACON_API_URL` (its `.env.local` / EAS environment),
  set to this server's public URL. `PUBLIC_URL` here makes manifest file URLs absolute.
- The **public API under `/v1` is a contract with released apps**: installed versions can't be updated
  on demand. Only make backward-compatible changes (add optional fields, new routes); never rename or
  remove fields, routes or accepted values. If a breaking change is unavoidable, add a new route or
  version and keep the old one working.
- Keep the names that both sides share as they are: the `X-Beacon-Admin` header, the `beacon_admin`
  cookie, `beacon.db` and the `beacon-data` Docker volume (renaming them breaks clients, sessions or data).
- **Privacy is promised to users in the app**. The server stores no IP address (IPs only live in
  memory for rate limiting), no account, no location and no content. Opting out in the app calls
  `DELETE /v1/analytics/installs/:id`, which must delete every row for that install. If you change
  what is collected, the app's user-facing text has to change too: tell the maintainer.
- When a change here needs a matching change in the app (new endpoint, new manifest `meta` key,
  new platform value…), say so rather than editing `../Beacon` without being asked.

## Commands

```bash
bun install
cp .env.example .env       # set ADMIN_PASSWORD (≥ 8 chars)
bun dev                    # http://localhost:3000, dashboard at /admin
bun test                   # tests (test/*.test.ts, temp DATA_DIR)
bun run typecheck          # tsc --noEmit
bun run lint               # ESLint (eslint.config.js, type-aware)
bun run format             # Prettier (.prettierrc.json); format:check only checks
bun run check              # all of the above, as CI runs them
```

Run `bun run check` before declaring a task done (CI fails on lint or formatting too: run
`bun run format` first). Use `bun`, not npm.
Demo data for the dashboard: see README ("Preview the dashboard with fake data").

## Code map

```
src/index.ts             entry point (Bun.serve)
src/app.ts               Hono app: mounts modules at /v1/<name> and /admin/api/<name>, serves admin/
src/config.ts            env config (see .env.example)
src/db.ts                SQLite + per-module migrations, transaction() helper
src/module.ts            Module interface (name, migrations, public, admin, start, stop)
src/modules/index.ts     list of enabled modules
src/modules/content/     manifest + files, ETags
src/modules/analytics/   ping, opt-out, dashboard summary
src/modules/legal/       privacy policy / terms uploads, versioned, ?format=html pages
src/modules/notify/      timetable-change push notifications: ICS polling, APNs / FCM (off unless NOTIFY_ENABLED=1)
                         index.ts routes · engine.ts logic · schema.ts tables · validate.ts input checks
                         ics / snapshot / upstream / push / secrets / time: one concern each
src/lib/auth.ts          admin login, signed session cookie, X-Beacon-Admin check
src/lib/clientIp.ts      client IP from X-Forwarded-For (TRUST_PROXY = number of proxies), rate-limit key
src/lib/rateLimit.ts     in-memory per-IP rate limiting (an IPv6 /64 counts as one)
src/lib/http.ts          sandbox CSP for served files, If-None-Match matching
src/lib/markdown.ts      small, escape-first Markdown → HTML renderer (legal pages)
admin/                   dashboard (index.html, app.js, style.css)
scripts/seed-demo.ts     fake analytics data
test/                    API tests (api.test.ts), lib helpers (lib.test.ts), renderer (markdown.test.ts),
                         notify (notify.test.ts, local fake servers only)
```

## Conventions

- **New feature = new module** in `src/modules/<name>/index.ts`, listed in `src/modules/index.ts`
  (see `src/module.ts` and the README). Give it a dashboard tab in `admin/` if it needs one.
- **Migrations are append-only**: never edit a shipped migration, add a new one.
- Validate every public input (lengths, regexes, allow-lists, like `parsePing`) and rate-limit public routes.
- A route that serves an uploaded file a browser could run (HTML, SVG, XML) sets `SANDBOX_CSP`
  (`src/lib/http.ts`), and so does an admin route: the dashboard's own CSP only covers its pages.
- Use `transaction(db, fn)` from `src/db.ts` for anything that writes more than one row.
- Admin write routes rely on the session plus the `X-Beacon-Admin: 1` header (CSRF guard).
- "Days" are computed in `TIME_ZONE` (default Europe/Paris) with `src/modules/analytics/util.ts`.
- Keep the README's API table and the header comment of each module in sync with the routes.
- Never commit `.env`, `data/`, `demo-data/` or any secret (they're gitignored).

## Deploying

Docker image (`docker build -t beacon-server .`), data in the `/data` volume, behind HTTPS with
`TRUST_PROXY=1`. Details in the README.

**Branches**: `main` = released code, `dev` = integration branch (same as the app). Work on `dev`
or a feature branch off it; pull requests target **`dev`**. Never commit to or merge into `main`
unless the maintainer says so. Pushes to `dev` publish the `dev` image tag (for a dev server), never
a release.

**Releases come from `package.json`**: pushing a new `"version"` to `main` publishes images
`1.2.3` / `1.2` / `1` / `latest` and creates the `v1.2.3` tag and GitHub release. Only bump it when
the maintainer asks for a release.

## License

PolyForm Noncommercial 1.0.0 (`LICENSE.md`), same as the app.
