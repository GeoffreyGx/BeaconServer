import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  test('requires the CSRF header on writes', async () => {
    const res = await app.request('/admin/api/content/meta', { method: 'PUT', headers: { cookie }, body: '{}' });
    expect(res.status).toBe(403);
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
    const again = await app.request('/v1/content/files/news.json', { headers: { 'if-none-match': file.headers.get('etag')! } });
    expect(again.status).toBe(304);
  });
  test('rejects path traversal', async () => {
    expect((await admin('/content/files/..%2Fsession-secret')).status).toBe(400);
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
    expect((await upload('terms', 'x', 'application/zip')).status).toBe(415);
    expect((await upload('terms', 'not a pdf', 'application/pdf')).status).toBe(400);
    expect((await upload('terms', '')).status).toBe(400);
    expect((await app.request('/admin/api/legal/terms', { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: 'x' })).status).toBe(403);
    expect((await upload('terms', '%PDF-1.7 …', 'application/pdf')).status).toBe(201);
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
