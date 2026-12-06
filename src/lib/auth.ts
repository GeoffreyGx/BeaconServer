// Admin authentication: one password (ADMIN_PASSWORD), exchanged for a signed session cookie.
// The signing secret is generated once and kept in DATA_DIR, so sessions survive restarts;
// delete that file (or change the password) to log every session out.
import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import type { Config } from '../config';
import type { Env } from '../module';

const COOKIE = 'beacon_admin';
const SESSION_MS = 7 * 24 * 3600_000;

export function createAuth(config: Config) {
  const secretFile = join(config.dataDir, 'session-secret');
  if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  // Mixing in the password invalidates existing sessions when it changes.
  const key = createHash('sha256')
    .update(readFileSync(secretFile, 'utf8').trim())
    .update('\0')
    .update(config.adminPassword)
    .digest();

  const sign = (payload: string) => createHmac('sha256', key).update(payload).digest('base64url');
  const sha = (s: string) => createHash('sha256').update(s).digest();
  // HTTPS if the public URL says so, or the request came over it (as told by our own proxy).
  const isHttps = (c: Context) =>
    config.publicUrl.startsWith('https:') ||
    new URL(c.req.url).protocol === 'https:' ||
    (config.trustProxy > 0 && /(^|,)\s*https\s*$/i.test(c.req.header('x-forwarded-proto') ?? ''));

  return {
    checkPassword: (password: string) => timingSafeEqual(sha(password), sha(config.adminPassword)),

    login(c: Context) {
      const exp = Date.now() + SESSION_MS;
      const payload = `${exp}.${randomBytes(9).toString('base64url')}`;
      setCookie(c, COOKIE, `${payload}.${sign(payload)}`, {
        httpOnly: true,
        sameSite: 'Strict',
        secure: isHttps(c),
        path: '/admin',
        maxAge: SESSION_MS / 1000,
      });
    },

    logout: (c: Context) => deleteCookie(c, COOKIE, { path: '/admin' }),

    isLoggedIn(c: Context) {
      const value = getCookie(c, COOKIE);
      if (!value) return false;
      const i = value.lastIndexOf('.');
      const payload = value.slice(0, i);
      const mac = Buffer.from(value.slice(i + 1));
      const expected = Buffer.from(sign(payload));
      if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return false;
      return Number(payload.split('.')[0]) > Date.now();
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Requires a valid session. Mutating requests must also carry `X-Beacon-Admin: 1`, which a
 * cross-site form can't send (on top of the SameSite=Strict cookie) — the dashboard always sets it.
 */
export const requireAdmin = (auth: Auth) =>
  createMiddleware<Env>(async (c, next) => {
    if (!auth.isLoggedIn(c)) return c.json({ error: 'Unauthorized' }, 401);
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.header('x-beacon-admin') !== '1') {
      return c.json({ error: 'Missing X-Beacon-Admin header' }, 403);
    }
    await next();
  });
