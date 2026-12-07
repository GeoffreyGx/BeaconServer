import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pkg from '../package.json';

process.env.ADMIN_PASSWORD = 'test-password';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'beacon-test-'));

const { config } = await import('../src/config');
const { openDatabase, migrate } = await import('../src/db');
const { modules } = await import('../src/modules');
const { createApp } = await import('../src/app');

const db = openDatabase(config.dataDir);
migrate(db, modules);
const ctx = { db, config };
for (const m of modules) m.start?.(ctx);
const app = createApp(modules, ctx);

let cookie = '';
const admin = (path: string, init: RequestInit = {}) =>
  app.request(`/admin/api${path}`, { ...init, headers: { cookie, 'x-beacon-admin': '1', ...(init.headers ?? {}) } });

beforeAll(async () => {
  const res = await app.request('/admin/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'test-password' }),
  });
  expect(res.status).toBe(200);
  cookie = res.headers.get('set-cookie')!.split(';')[0]!;
});

describe('auth', () => {
  test('rejects a wrong password and anonymous admin calls', async () => {
    const bad = await app.request('/admin/api/login', { method: 'POST', body: JSON.stringify({ password: 'nope' }) });
    expect(bad.status).toBe(401);
    expect((await app.request('/admin/api/analytics/summary')).status).toBe(401);
  });

  test('every admin route needs a session, also with odd paths (Hono middleware-bypass advisories)', async () => {
    const paths = [
      '/admin/api/modules',
      '/admin/api/analytics/summary',
      '/admin/api/content/files',
      '/admin/api/content/meta',
      '/admin/api/legal',
      '/admin/api/notify/summary',
      '/admin/api/analytics/summary%0A',
      '/admin/api/analytics/summary%0D',
      '/admin/api/analytics/summary%E2%80%A8',
      '/admin/api//analytics/summary',
      '/admin/api/./analytics/summary',
      '/admin/api/ANALYTICS/summary',
    ];
    for (const path of paths) {
      const status = (await app.request(path)).status;
      expect([401, 404]).toContain(status);
    }
    for (const method of ['PUT', 'DELETE', 'POST']) {
      const res = await app.request('/admin/api/content/files/x.json', { method, body: '{}' });
      expect(res.status).toBe(401);
    }
  });

  test('the dashboard never serves files outside admin/', async () => {
    for (const path of [
      '/admin/../package.json',
      '/admin/%2e%2e/package.json',
      '/admin/..%2fpackage.json',
      '/admin/%2e%2e%5cpackage.json',
    ]) {
      const res = await app.request(path);
      expect(await res.text()).not.toContain('"beacon-server"');
    }
  });
  test('requires the CSRF header on writes', async () => {
    const res = await app.request('/admin/api/content/meta', { method: 'PUT', headers: { cookie }, body: '{}' });
    expect(res.status).toBe(403);
  });

  test('behind a proxy, a forged X-Forwarded-For does not get around the login limit', async () => {
    const proxied = createApp(modules, { db, config: { ...config, trustProxy: 1 } });
    const login = (forged: string) =>
      proxied.request('/admin/api/login', {
        method: 'POST',
        // The client sent the first address; our proxy appended the real one.
        headers: { 'x-forwarded-for': `${forged}, 203.0.113.7` },
        body: JSON.stringify({ password: 'nope' }),
      });
    for (let i = 0; i < 10; i++) expect((await login(`198.51.100.${i}`)).status).toBe(401);
    expect((await login('198.51.100.99')).status).toBe(429);
  });

  test('the session cookie is Secure over HTTPS, as told by a trusted proxy or PUBLIC_URL', async () => {
    const loginOn = async (overrides: Partial<typeof config>, headers: Record<string, string> = {}) => {
      const a = createApp(modules, { db, config: { ...config, ...overrides } });
      const res = await a.request('/admin/api/login', {
        method: 'POST',
        headers,
        body: JSON.stringify({ password: 'test-password' }),
      });
      return res.headers.get('set-cookie')!;
    };
    expect(await loginOn({ trustProxy: 0, publicUrl: '' }, { 'x-forwarded-proto': 'https' })).not.toContain('Secure');
    expect(await loginOn({ trustProxy: 1, publicUrl: '' }, { 'x-forwarded-proto': 'https' })).toContain('Secure');
    expect(await loginOn({ trustProxy: 0, publicUrl: 'https://beacon.example' })).toContain('Secure');
  });

  test('a signed-in admin sees the IP the server reads for them', async () => {
    expect(await (await app.request('/admin/api/session')).json()).toEqual({ loggedIn: false });
    const session = (await (await admin('/session')).json()) as Record<string, unknown>;
    expect(session).toMatchObject({ loggedIn: true, ip: 'unknown', version: pkg.version });
    expect(
      session.commit === null || (typeof session.commit === 'string' && /^[0-9a-f]{40}$/.test(session.commit)),
    ).toBe(true);
  });
});

describe('public API', () => {
  test('refuses large request bodies', async () => {
    const res = await app.request('/v1/analytics/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(100 * 1024) },
      body: 'x'.repeat(100 * 1024),
    });
    expect(res.status).toBe(413);
  });
});

describe('content', () => {
  test('write, list in manifest, serve with ETag', async () => {
    expect((await admin('/content/files/bad.json', { method: 'PUT', body: '{nope' })).status).toBe(400);
    expect((await admin('/content/files/news.json', { method: 'PUT', body: '{"a":1}' })).status).toBe(200);

    const manifest: any = await (await app.request('/v1/content/manifest.json')).json();
    const entry = manifest.files['news.json'];
    expect(entry.size).toBe(7);
    expect(manifest.meta.minAppVersion).toBe('1.0.0');

    const file = await app.request(entry.url);
    expect(await file.text()).toBe('{"a":1}');
    expect(file.headers.get('cache-control')).toContain('immutable');
    const again = await app.request('/v1/content/files/news.json', {
      headers: { 'if-none-match': file.headers.get('etag')! },
    });
    expect(again.status).toBe(304);
  });
  test('rejects path traversal', async () => {
    expect((await admin('/content/files/..%2Fsession-secret')).status).toBe(400);
  });

  test('HTML files are sandboxed, and a weakened ETag still revalidates', async () => {
    expect((await admin('/content/files/page.html', { method: 'PUT', body: '<script>alert(1)</script>' })).status).toBe(
      200,
    );
    for (const res of [await app.request('/v1/content/files/page.html'), await admin('/content/files/page.html')]) {
      expect(res.headers.get('content-security-policy')).toStartWith('sandbox;');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
    const etag = (await app.request('/v1/content/files/page.html')).headers.get('etag')!;
    // Cloudflare turns "x" into W/"x" when it compresses.
    const again = await app.request('/v1/content/files/page.html', { headers: { 'if-none-match': `W/${etag}` } });
    expect(again.status).toBe(304);
  });

  test('refuses files over 10 MB before reading them', async () => {
    const res = await admin('/content/files/big.bin', {
      method: 'PUT',
      headers: { 'content-length': String(11 * 1024 * 1024) },
      body: new Uint8Array(11 * 1024 * 1024),
    });
    expect(res.status).toBe(413);
  });

  test('never lists temporary files', async () => {
    writeFileSync(join(config.dataDir, 'content', '.news.json.0000.tmp'), 'half-written');
    const manifest: any = await (await app.request('/v1/content/manifest.json')).json();
    expect(Object.keys(manifest.files).some((n) => n.endsWith('.tmp'))).toBe(false);
    expect(readdirSync(join(config.dataDir, 'content')).filter((n) => n.endsWith('.tmp'))).toEqual([
      '.news.json.0000.tmp',
    ]);
    expect((await admin('/content/files/news.json', { method: 'PUT', body: '{"a":2}' })).status).toBe(200);
    // A write leaves no temporary file of its own.
    expect(readdirSync(join(config.dataDir, 'content')).filter((n) => n.endsWith('.tmp'))).toHaveLength(1);
  });
});

describe('analytics', () => {
  const ping = (id: string, version: string, platform = 'ios') =>
    app.request('/v1/analytics/ping', { method: 'POST', body: JSON.stringify({ id, version, platform, os: '19.1' }) });

  test('counts unique installs and version shares', async () => {
    const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    expect((await ping(a, '1.0.0')).status).toBe(204);
    await ping(a, '1.1.0'); // same install, updated: counted once, on its latest version
    await ping(b, '1.0.0', 'android');
    expect((await ping('short', '1.0.0')).status).toBe(400);

    const s: any = await (await admin('/analytics/summary?days=7')).json();
    expect(s.totalUsers).toBe(2);
    expect(s.active.day).toBe(2);
    expect(s.versions).toEqual([
      { key: '1.1.0', count: 1, pct: 50 },
      { key: '1.0.0', count: 1, pct: 50 },
    ]);
    expect(s.daily).toHaveLength(7);
    expect(s.daily.at(-1).new).toBe(2);

    const csv = await admin('/analytics/export.csv?kind=versions&days=7');
    expect(csv.headers.get('content-type')).toStartWith('text/csv');
    expect(csv.headers.get('content-disposition')).toContain('attachment');
    expect(await csv.text()).toBe('version,users,pct\r\n1.1.0,1,50\r\n1.0.0,1,50\r\n');
    const daily = (await (await admin('/analytics/export.csv?days=7')).text()).trim().split('\r\n');
    expect(daily[0]).toBe('day,active,new');
    expect(daily).toHaveLength(8);
    expect(daily.at(-1)).toEndWith(',2,2');
    expect((await admin('/analytics/export.csv?kind=installs')).status).toBe(400);
    expect((await app.request('/admin/api/analytics/export.csv')).status).toBe(401);

    expect((await app.request(`/v1/analytics/installs/${b}`, { method: 'DELETE' })).status).toBe(204);
    expect(((await (await admin('/analytics/summary')).json()) as any).totalUsers).toBe(1);
  });

  test('keeps watch platforms and buckets unknown ones as other', async () => {
    await ping('cccccccc-cccc-4ccc-8ccc-cccccccccccc', '1.0.0', 'watchos');
    await ping('dddddddd-dddd-4ddd-8ddd-dddddddddddd', '1.0.0', 'wearos');
    await ping('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', '1.0.0', 'tizen');
    const s: any = await (await admin('/analytics/summary?days=7')).json();
    const keys = s.platforms.map((p: any) => p.key);
    expect(keys).toEqual(expect.arrayContaining(['watchos', 'wearos', 'other']));
    expect(keys).not.toContain('tizen');
  });
});

describe('analytics retention', () => {
  test('activity after 400 days; installs unused for 400 days or 25 months after their first ping', async () => {
    const { pruneAnalytics } = await import('../src/modules/analytics');
    const local = openDatabase(mkdtempSync(join(tmpdir(), 'beacon-prune-')));
    migrate(local, modules);
    const install = local.query(
      `INSERT INTO installs (id, first_day, last_day, last_seen, app_version, platform) VALUES (?, ?, ?, 0, '1.0.0', 'ios')`,
    );
    const activity = local.query(
      `INSERT INTO activity (day, install_id, app_version, platform) VALUES (?, ?, '1.0.0', 'ios')`,
    );
    install.run('recent', '2026-01-10', '2026-12-01'); // kept
    install.run('unused', '2025-01-01', '2025-11-01'); // last ping 401 days ago
    install.run('too-old', '2024-11-06', '2026-12-01'); // first ping 761 days ago, still active
    activity.run('2026-12-01', 'recent');
    activity.run('2025-11-01', 'unused');
    activity.run('2026-12-01', 'too-old');
    activity.run('2025-12-01', 'recent'); // 371 days: kept
    activity.run('2025-11-30', 'recent'); // 372 days: kept
    activity.run('2025-10-01', 'recent'); // 432 days: dropped

    expect(pruneAnalytics(local, '2026-12-07', 400)).toEqual({ activity: 1, installs: 2 });
    expect(local.query('SELECT id FROM installs').all()).toEqual([{ id: 'recent' }]);
    expect(local.query('SELECT day FROM activity ORDER BY day').all()).toEqual([
      { day: '2025-11-30' },
      { day: '2025-12-01' },
      { day: '2026-12-01' },
    ]);
  });
});

describe('legal', () => {
  const upload = (doc: string, body: string, type = 'text/markdown') =>
    admin(`/legal/${doc}`, { method: 'POST', headers: { 'content-type': type }, body });

  test('versions uploads and serves the latest', async () => {
    expect((await app.request('/v1/legal/privacy')).status).toBe(404);
    expect(((await (await app.request('/v1/legal')).json()) as any).documents).toEqual({});

    expect((await upload('privacy', '# Privacy v1')).status).toBe(201);
    const second: any = await (await upload('privacy', '# Privacy v2')).json();
    expect(second.version).toBe(2);

    const cur = await app.request('/v1/legal/privacy');
    expect(await cur.text()).toBe('# Privacy v2');
    expect(cur.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(cur.headers.get('content-security-policy')).toContain('sandbox');
    expect(cur.headers.get('x-legal-version')).toBe('2');

    const index: any = await (await app.request('/v1/legal')).json();
    expect(index.documents.privacy.version).toBe(2);
    expect(index.documents.terms).toBeUndefined();
    const old = await app.request('/v1/legal/privacy/versions/1');
    expect(await old.text()).toBe('# Privacy v1');
    expect(old.headers.get('cache-control')).toContain('immutable');

    expect(index.documents.privacy.htmlUrl).toEndWith('/v1/legal/privacy/versions/2?format=html');

    const page = await app.request('/v1/legal/privacy?format=html');
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('content-security-policy')).toContain('sandbox');
    expect(page.headers.get('etag')).not.toBe(cur.headers.get('etag'));
    const html = await page.text();
    expect(html).toContain('<title>Privacy v2</title>');
    expect(html).toContain('<h1>Privacy v2</h1>');
    expect((await app.request('/v1/legal/privacy?format=pdf')).status).toBe(400);

    expect((await admin('/legal/privacy/versions/2', { method: 'DELETE' })).status).toBe(200);
    expect(await (await app.request('/v1/legal/privacy')).text()).toBe('# Privacy v1');
  });

  test('validates uploads', async () => {
    expect((await upload('cookies', 'x')).status).toBe(404);
    expect((await admin('/legal/cookies/versions/1')).status).toBe(404);
    expect((await upload('terms', '<script>alert(1)</script>', 'text/html')).status).toBe(201);
    expect((await admin('/legal/terms/versions/1')).headers.get('content-security-policy')).toStartWith('sandbox;');
    expect((await admin('/legal/cookies/versions/1', { method: 'DELETE' })).status).toBe(404);
    expect((await upload('terms', 'x', 'application/zip')).status).toBe(415);
    expect((await upload('terms', 'not a pdf', 'application/pdf')).status).toBe(400);
    expect((await upload('terms', '')).status).toBe(400);
    expect(
      (
        await app.request('/admin/api/legal/terms', {
          method: 'POST',
          headers: { cookie, 'content-type': 'text/plain' },
          body: 'x',
        })
      ).status,
    ).toBe(403);
    expect((await upload('terms', '%PDF-1.7 …', 'application/pdf')).status).toBe(201);
    // The dashboard itself keeps its own policy.
    expect((await app.request('/admin/')).headers.get('content-security-policy')).toContain("script-src 'self'");
    expect((await app.request('/v1/legal/terms')).headers.get('content-type')).toBe('application/pdf');
    // A PDF has no HTML rendering: ?format=html serves it as is.
    expect((await app.request('/v1/legal/terms?format=html')).headers.get('content-type')).toBe('application/pdf');
  });
});

describe('notify', () => {
  test('is off by default (NOTIFY_ENABLED=0)', async () => {
    const res = await app.request('/v1/notify/subscriptions', { method: 'POST', body: '{}' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'disabled' });
    const summary: any = await (await admin('/notify/summary')).json();
    expect(summary.enabled).toBe(false);
    expect(summary.subscriptions.total).toBe(0);
  });
});
