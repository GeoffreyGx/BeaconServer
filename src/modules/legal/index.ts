// Legal documents: privacy policy and terms of use, uploaded from the dashboard.
//
// Every upload is a new numbered version; older versions stay available, so the app can record
// (and show) which version a user accepted. Accepted formats: Markdown, plain text, HTML or PDF.
//
// Public:
//   GET /v1/legal                          → { documents: { privacy?, terms? } } — ETag'd
//        each: { version, url, sha256, size, contentType, updatedAt }
//   GET /v1/legal/:doc                     → current version of `privacy` or `terms` (ETag = sha256)
//   GET /v1/legal/:doc/versions/:version   → a specific version (cacheable forever)
// Admin:
//   GET    /admin/api/legal                          → { documents: { privacy: [versions…], terms: [...] } }
//   POST   /admin/api/legal/:doc                     body = file, Content-Type = its type → new version
//   GET    /admin/api/legal/:doc/versions/:version   → raw file
//   DELETE /admin/api/legal/:doc/versions/:version   → remove an uploaded-by-mistake version
import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { rateLimit } from '../../lib/rateLimit';
import type { Module } from '../../module';

export const LEGAL_DOCS = ['privacy', 'terms'] as const;
type Doc = (typeof LEGAL_DOCS)[number];
const isDoc = (s: string): s is Doc => (LEGAL_DOCS as readonly string[]).includes(s);

const MAX_BYTES = 5 * 1024 * 1024;
const TYPES: Record<string, string> = {
  'text/markdown': 'text/markdown; charset=utf-8',
  'text/plain': 'text/plain; charset=utf-8',
  'text/html': 'text/html; charset=utf-8',
  'application/pdf': 'application/pdf',
};
/** Normalizes an upload's Content-Type to an allowed one, or null. */
export const legalContentType = (header: string | undefined) => TYPES[(header ?? '').split(';')[0]!.trim().toLowerCase()] ?? null;

// Served documents can't run scripts or reach the dashboard's origin, even if an HTML upload tries.
const SANDBOX_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https: data:";

type Row = { doc: Doc; version: number; content_type: string; sha256: string; size: number; created_at: number };
const COLS = 'doc, version, content_type, sha256, size, created_at';

export function legalModule(): Module {
  return {
    name: 'legal',

    migrations: [
      `CREATE TABLE legal_versions (
        doc TEXT NOT NULL,
        version INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        body BLOB NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (doc, version)
      )`,
    ],

    public(app, { db, config }) {
      const latest = db.query<Row, [string]>(`SELECT ${COLS} FROM legal_versions WHERE doc = ? ORDER BY version DESC LIMIT 1`);
      const one = db.query<Row & { body: Uint8Array }, [string, number]>(`SELECT ${COLS}, body FROM legal_versions WHERE doc = ? AND version = ?`);
      const bodyOf = db.query<{ body: Uint8Array }, [string, number]>('SELECT body FROM legal_versions WHERE doc = ? AND version = ?');

      app.use('*', rateLimit({ limit: 120, windowMs: 60_000 }));

      app.get('/', (c) => {
        const documents: Record<string, unknown> = {};
        for (const doc of LEGAL_DOCS) {
          const r = latest.get(doc);
          if (!r) continue;
          documents[doc] = {
            version: r.version,
            url: `${config.publicUrl}/v1/legal/${doc}/versions/${r.version}`,
            sha256: r.sha256,
            size: r.size,
            contentType: r.content_type,
            updatedAt: new Date(r.created_at).toISOString(),
          };
        }
        const etag = `"${createHash('sha256').update(JSON.stringify(documents)).digest('hex').slice(0, 16)}"`;
        c.header('ETag', etag);
        c.header('Cache-Control', 'no-cache');
        if (c.req.header('if-none-match') === etag) return c.body(null, 304);
        return c.json({ documents });
      });

      const serve = (c: Context, r: Row, body: Uint8Array, immutable: boolean) => {
        const etag = `"${r.sha256}"`;
        c.header('ETag', etag);
        c.header('Content-Type', r.content_type);
        c.header('X-Content-Type-Options', 'nosniff');
        c.header('Content-Security-Policy', SANDBOX_CSP);
        c.header('X-Legal-Version', String(r.version));
        c.header('Last-Modified', new Date(r.created_at).toUTCString());
        c.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
        if (c.req.header('if-none-match') === etag) return c.body(null, 304);
        return c.body(new Uint8Array(body).buffer as ArrayBuffer);
      };

      app.get('/:doc', (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const r = latest.get(doc);
        if (!r) return c.json({ error: 'Not published yet' }, 404);
        return serve(c, r, bodyOf.get(doc, r.version)!.body, false);
      });

      app.get('/:doc/versions/:version{[0-9]{1,9}}', (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const r = one.get(doc, Number(c.req.param('version')));
        if (!r) return c.json({ error: 'Not found' }, 404);
        return serve(c, r, r.body, true);
      });
    },

    admin(app, { db }) {
      const all = db.query<Row, []>(`SELECT ${COLS} FROM legal_versions ORDER BY doc, version DESC`);
      const bodyOf = db.query<{ body: Uint8Array; content_type: string }, [string, number]>(
        'SELECT body, content_type FROM legal_versions WHERE doc = ? AND version = ?',
      );
      const nextVersion = db.query<{ v: number }, [string]>('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM legal_versions WHERE doc = ?');
      const insert = db.query(
        'INSERT INTO legal_versions (doc, version, content_type, body, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const remove = db.query('DELETE FROM legal_versions WHERE doc = ? AND version = ?');

      app.get('/', (c) => {
        const documents = Object.fromEntries(LEGAL_DOCS.map((d) => [d, [] as unknown[]]));
        for (const r of all.all()) {
          documents[r.doc]?.push({ version: r.version, contentType: r.content_type, sha256: r.sha256, size: r.size, updatedAt: r.created_at });
        }
        return c.json({ documents });
      });

      app.post('/:doc', async (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const type = legalContentType(c.req.header('content-type'));
        if (!type) return c.json({ error: 'Upload Markdown, plain text, HTML or PDF' }, 415);
        const body = new Uint8Array(await c.req.arrayBuffer());
        if (body.byteLength === 0) return c.json({ error: 'Empty file' }, 400);
        if (body.byteLength > MAX_BYTES) return c.json({ error: 'File too large (max 5 MB)' }, 413);
        if (type.includes('charset=utf-8')) {
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(body);
          } catch {
            return c.json({ error: 'Text files must be UTF-8' }, 400);
          }
        } else if (new TextDecoder().decode(body.subarray(0, 5)) !== '%PDF-') {
          return c.json({ error: 'Not a PDF file' }, 400);
        }
        const sha256 = createHash('sha256').update(body).digest('hex');
        const version = db.transaction(() => {
          const v = nextVersion.get(doc)!.v;
          insert.run(doc, v, type, body, sha256, body.byteLength, Date.now());
          return v;
        })();
        return c.json({ doc, version, contentType: type, sha256, size: body.byteLength }, 201);
      });

      app.get('/:doc/versions/:version{[0-9]{1,9}}', (c) => {
        const r = bodyOf.get(c.req.param('doc'), Number(c.req.param('version')));
        if (!r) return c.json({ error: 'Not found' }, 404);
        c.header('Content-Type', r.content_type);
        c.header('Content-Security-Policy', SANDBOX_CSP);
        c.header('Cache-Control', 'no-store');
        return c.body(new Uint8Array(r.body).buffer as ArrayBuffer);
      });

      app.delete('/:doc/versions/:version{[0-9]{1,9}}', (c) => {
        const res = remove.run(c.req.param('doc'), Number(c.req.param('version')));
        if (res.changes === 0) return c.json({ error: 'Not found' }, 404);
        return c.json({ ok: true });
      });
    },
  };
}
