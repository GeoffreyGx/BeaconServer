// Static content for the app: files in DATA_DIR/content, listed with their hashes in a manifest.
//
// Public:
//   GET /v1/content/manifest.json   → { schema, revision, generatedAt, meta, files: { name: { url, sha256, size, contentType, updatedAt } } }
//   GET /v1/content/files/:name     → the file (ETag = sha256; `?v=<sha256>` makes it cacheable forever)
// The app can poll the manifest (cheap, ETag'd), compare `revision` / each file's sha256 with its
// cache and download only what changed. `meta` is free-form JSON edited in the dashboard
// (e.g. minimum app version, announcements, feature flags).
//
// HTML, SVG and XML files are served with a sandbox CSP: they can't run scripts on this origin.
//
// Admin: list / read / write / delete files, read / write `meta`.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { etagMatches, SANDBOX_CSP } from '../../lib/http';
import { rateLimit } from '../../lib/rateLimit';
import type { Module } from '../../module';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_BYTES = 10 * 1024 * 1024;

const TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml': 'application/yaml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};
const contentType = (name: string) => TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
/** Types a browser opens as a document that can run scripts. */
const scriptable = (type: string) => /^(text\/html|image\/svg\+xml|application\/xml)\b/.test(type);
const isText = (name: string) => /charset=utf-8|svg/.test(contentType(name));

type FileInfo = { name: string; sha256: string; size: number; contentType: string; updatedAt: number };

export function contentModule(): Module {
  let dir = '';
  let metaFile = '';
  const hashCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

  function info(name: string): FileInfo | null {
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    let cached = hashCache.get(name);
    if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
      cached = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
      };
      hashCache.set(name, cached);
    }
    return {
      name,
      sha256: cached.sha256,
      size: st.size,
      contentType: contentType(name),
      updatedAt: Math.round(st.mtimeMs),
    };
  }

  const list = () =>
    readdirSync(dir)
      .filter((n) => NAME_RE.test(n))
      .sort()
      .map(info)
      .filter((f): f is FileInfo => f !== null);

  const readMeta = (): Record<string, unknown> => {
    try {
      return JSON.parse(readFileSync(metaFile, 'utf8')) as Record<string, unknown>;
    } catch {
      return {};
    }
  };

  /**
   * Atomic write: a reader never sees a half-written file. The temporary file starts with a dot,
   * so NAME_RE keeps it out of the listings even if a crash leaves it behind.
   */
  function writeAtomic(path: string, data: Uint8Array | string) {
    const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, data);
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  const badName = (c: Context) => c.json({ error: 'Invalid file name (letters, digits, . _ -, max 100 chars)' }, 400);

  return {
    name: 'content',

    start({ config }) {
      dir = join(config.dataDir, 'content');
      metaFile = join(config.dataDir, 'manifest-meta.json');
      mkdirSync(dir, { recursive: true });
      // Leftovers of writes interrupted by a crash.
      for (const n of readdirSync(dir))
        if (n.startsWith('.') && n.endsWith('.tmp')) rmSync(join(dir, n), { force: true });
      if (!existsSync(metaFile))
        writeAtomic(metaFile, JSON.stringify({ minAppVersion: '1.0.0', announcement: null }, null, 2));
    },

    public(app, { config }) {
      // Generous: the app polls the manifest, and many students can share one campus IP.
      app.use('*', rateLimit({ limit: 600, windowMs: 60_000 }));

      app.get('/manifest.json', (c) => {
        const files = list();
        const meta = readMeta();
        const revision = createHash('sha256')
          .update(JSON.stringify(meta))
          .update(files.map((f) => `${f.name}:${f.sha256}`).join('\n'))
          .digest('hex')
          .slice(0, 16);
        const etag = `"${revision}"`;
        c.header('ETag', etag);
        c.header('Cache-Control', 'no-cache');
        if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304);
        return c.json({
          schema: 1,
          revision,
          generatedAt: new Date().toISOString(),
          meta,
          files: Object.fromEntries(
            files.map((f) => [
              f.name,
              {
                url: `${config.publicUrl}/v1/content/files/${encodeURIComponent(f.name)}?v=${f.sha256}`,
                sha256: f.sha256,
                size: f.size,
                contentType: f.contentType,
                updatedAt: new Date(f.updatedAt).toISOString(),
              },
            ]),
          ),
        });
      });

      app.get('/files/:name', async (c) => {
        const name = c.req.param('name');
        if (!NAME_RE.test(name)) return badName(c);
        const f = info(name);
        if (!f) return c.json({ error: 'Not found' }, 404);
        const etag = `"${f.sha256}"`;
        c.header('ETag', etag);
        c.header('Content-Type', f.contentType);
        c.header('X-Content-Type-Options', 'nosniff');
        if (scriptable(f.contentType)) c.header('Content-Security-Policy', SANDBOX_CSP);
        // A request pinned to the current hash can be cached forever; otherwise revalidate.
        c.header('Cache-Control', c.req.query('v') === f.sha256 ? 'public, max-age=31536000, immutable' : 'no-cache');
        if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304);
        return c.body(await Bun.file(join(dir, name)).arrayBuffer());
      });
    },

    admin(app) {
      app.get('/files', (c) => c.json({ files: list().map((f) => ({ ...f, text: isText(f.name) })) }));

      app.get('/files/:name', async (c) => {
        const name = c.req.param('name');
        if (!NAME_RE.test(name)) return badName(c);
        const f = info(name);
        if (!f) return c.json({ error: 'Not found' }, 404);
        c.header('Content-Type', f.contentType);
        c.header('X-Content-Type-Options', 'nosniff');
        if (scriptable(f.contentType)) c.header('Content-Security-Policy', SANDBOX_CSP);
        c.header('Cache-Control', 'no-store');
        return c.body(await Bun.file(join(dir, name)).arrayBuffer());
      });

      const sizeLimit = bodyLimit({
        maxSize: MAX_BYTES,
        onError: (c) => c.json({ error: 'File too large (max 10 MB)' }, 413),
      });
      app.put('/files/:name', sizeLimit, async (c) => {
        const name = c.req.param('name');
        if (!NAME_RE.test(name)) return badName(c);
        const body = new Uint8Array(await c.req.arrayBuffer());
        if (extname(name).toLowerCase() === '.json') {
          try {
            JSON.parse(new TextDecoder().decode(body));
          } catch (e) {
            return c.json({ error: `Invalid JSON: ${(e as Error).message}` }, 400);
          }
        }
        writeAtomic(join(dir, name), body);
        return c.json(info(name));
      });

      app.delete('/files/:name', (c) => {
        const name = c.req.param('name');
        if (!NAME_RE.test(name)) return badName(c);
        if (!info(name)) return c.json({ error: 'Not found' }, 404);
        rmSync(join(dir, name));
        hashCache.delete(name);
        return c.json({ ok: true });
      });

      app.get('/meta', (c) => c.json(readMeta()));

      app.put('/meta', async (c) => {
        let meta: Record<string, unknown>;
        try {
          meta = await c.req.json();
        } catch {
          return c.json({ error: 'Invalid JSON' }, 400);
        }
        if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
          return c.json({ error: 'Manifest metadata must be a JSON object' }, 400);
        }
        writeAtomic(metaFile, JSON.stringify(meta, null, 2));
        return c.json(meta);
      });
    },
  };
}
