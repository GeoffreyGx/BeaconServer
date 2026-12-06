// Builds the HTTP app: public API under /v1/<module>, the dashboard under /admin.
import { Hono } from 'hono';
import { getConnInfo, serveStatic } from 'hono/bun';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { createAuth, requireAdmin } from './lib/auth';
import { rateLimit } from './lib/rateLimit';
import type { Env, Module, ModuleContext } from './module';

export function createApp(modules: Module[], ctx: ModuleContext) {
  const auth = createAuth(ctx.config);
  const app = new Hono<Env>();

  // Client IP, only for rate limiting (never stored).
  app.use('*', async (c, next) => {
    const forwarded = ctx.config.trustProxy ? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() : undefined;
    let ip = forwarded;
    if (!ip) {
      try {
        ip = getConnInfo(c).remote.address;
      } catch {
        // No socket info (e.g. app.request() in tests).
      }
    }
    c.set('ip', ip || 'unknown');
    await next();
  });

  app.get('/health', (c) => c.json({ ok: true, modules: modules.map((m) => m.name) }));

  // ---- Public API -------------------------------------------------------------------------
  const v1 = new Hono<Env>();
  v1.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'PUT', 'DELETE'] }));
  for (const mod of modules) {
    if (!mod.public) continue;
    const sub = new Hono<Env>();
    mod.public(sub, ctx);
    v1.route(`/${mod.name}`, sub);
  }
  app.route('/v1', v1);

  // ---- Admin API --------------------------------------------------------------------------
  const admin = new Hono<Env>();
  admin.post('/login', rateLimit({ limit: 10, windowMs: 15 * 60_000 }), async (c) => {
    const body = await c.req.json().catch(() => null);
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!auth.checkPassword(password)) return c.json({ error: 'Wrong password' }, 401);
    auth.login(c);
    return c.json({ ok: true });
  });
  admin.post('/logout', (c) => {
    auth.logout(c);
    return c.json({ ok: true });
  });
  admin.get('/session', (c) => c.json({ loggedIn: auth.isLoggedIn(c) }));
  admin.use('*', requireAdmin(auth));
  admin.get('/modules', (c) => c.json({ modules: modules.map((m) => m.name) }));
  for (const mod of modules) {
    if (!mod.admin) continue;
    const sub = new Hono<Env>();
    mod.admin(sub, ctx);
    admin.route(`/${mod.name}`, sub);
  }

  // ---- Dashboard (static) -----------------------------------------------------------------
  app.use(
    '/admin/*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );
  app.route('/admin/api', admin);
  app.get('/admin', (c) => c.redirect('/admin/'));
  app.use(
    '/admin/*',
    serveStatic({
      root: './admin',
      rewriteRequestPath: (p) => p.replace(/^\/admin/, ''),
      onFound: (_path, c) => c.header('Cache-Control', 'no-cache'),
    }),
  );

  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: 'Internal error' }, 500);
  });
  return app;
}
