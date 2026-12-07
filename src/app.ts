// Builds the HTTP app: public API under /v1/<module>, the dashboard under /admin.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getConnInfo, serveStatic } from 'hono/bun';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { createAuth, requireAdmin } from './lib/auth';
import { build } from './lib/build';
import { clientIp } from './lib/clientIp';
import { rateLimit } from './lib/rateLimit';
import type { Env, Module, ModuleContext } from './module';

/** Largest request Bun accepts: content uploads are up to 10 MB. */
export const MAX_REQUEST_BYTES = 12 * 1024 * 1024;

export function createApp(modules: Module[], ctx: ModuleContext) {
  const auth = createAuth(ctx.config);
  const app = new Hono<Env>();

  // Client IP, only for rate limiting (never stored).
  app.use('*', async (c, next) => {
    let socketIp: string | undefined;
    try {
      socketIp = getConnInfo(c as Context).remote.address;
    } catch {
      // No socket info (e.g. app.request() in tests).
    }
    c.set('ip', clientIp(c.req.header('x-forwarded-for'), socketIp, ctx.config.trustProxy));
    await next();
  });

  app.get('/health', (c) => c.json({ ok: true, modules: modules.map((m) => m.name) }));

  // ---- Public API -------------------------------------------------------------------------
  const v1 = new Hono<Env>();
  v1.use('*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'PUT', 'DELETE'] }));
  // No public request needs more (Bun itself accepts up to MAX_REQUEST_BYTES, for admin uploads).
  v1.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'Request body too large' }, 413) }));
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
    const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!auth.checkPassword(password)) return c.json({ error: 'Wrong password' }, 401);
    auth.login(c);
    return c.json({ ok: true });
  });
  admin.post('/logout', (c) => {
    auth.logout(c);
    return c.json({ ok: true });
  });
  // A signed-in admin also sees the IP the server reads for them (to check TRUST_PROXY) and what the
  // server was built from.
  admin.get('/session', (c) =>
    auth.isLoggedIn(c)
      ? c.json({ loggedIn: true, ip: c.get('ip'), version: build.version, commit: build.commit })
      : c.json({ loggedIn: false }),
  );
  admin.use('*', requireAdmin(auth));
  admin.get('/modules', (c) => c.json({ modules: modules.map((m) => m.name) }));
  for (const mod of modules) {
    if (!mod.admin) continue;
    const sub = new Hono<Env>();
    mod.admin(sub, ctx);
    admin.route(`/${mod.name}`, sub);
  }

  // ---- Dashboard (static) -----------------------------------------------------------------
  // The dashboard's CSP goes on its pages only: secureHeaders overwrites the header, and admin
  // routes that return an uploaded file set a stricter, sandboxed one (src/lib/http.ts).
  const pageHeaders = secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
    },
  });
  const apiHeaders = secureHeaders();
  app.use('/admin/*', (c, next) =>
    c.req.path.startsWith('/admin/api/')
      ? apiHeaders(c as Context<Env, string>, next)
      : pageHeaders(c as Context<Env, string>, next),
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
