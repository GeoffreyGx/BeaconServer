// In-memory fixed-window rate limiter, keyed by client IP (an IPv6 /64 counts as one). Good
// enough for a single instance.
import { createMiddleware } from 'hono/factory';
import { rateLimitKey } from './clientIp';
import type { Env } from '../module';

/** `limit` requests per `windowMs` per client; 0 = no limit. */
export function rateLimit({ limit, windowMs }: { limit: number; windowMs: number }) {
  if (limit <= 0) return createMiddleware<Env>(async (_c, next) => next());
  const hits = new Map<string, { count: number; resetAt: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, windowMs).unref();

  return createMiddleware<Env>(async (c, next) => {
    const now = Date.now();
    const key = rateLimitKey(c.get('ip'));
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > limit) {
      c.header('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return c.json({ error: 'Too many requests' }, 429);
    }
    await next();
  });
}
