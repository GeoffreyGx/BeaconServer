// Legal documents: privacy policy and terms of use, uploaded from the dashboard.
//
// Every upload is a new numbered version; older versions stay available, so the app can record
// (and show) which version a user accepted. Accepted formats: Markdown, plain text, HTML or PDF.
//
// Public:
//   GET /v1/legal                          → { documents: { privacy?, terms? } } — ETag'd
//        each: { version, url, htmlUrl, sha256, size, contentType, updatedAt }
//   GET /v1/legal/:doc                     → current version of `privacy` or `terms` (ETag = sha256)
//   GET /v1/legal/:doc/versions/:version   → a specific version (cacheable forever)
//   Both accept `?format=raw` (default: the file as uploaded) or `?format=html`: Markdown and text
//   are rendered as a standalone, mobile-friendly web page (HTML and PDF are served as they are).
// Admin:
//   GET    /admin/api/legal                          → { documents: { privacy: [versions…], terms: [...] } }
//   POST   /admin/api/legal/:doc                     body = file, Content-Type = its type → new version
//   GET    /admin/api/legal/:doc/versions/:version   → raw file
//   DELETE /admin/api/legal/:doc/versions/:version   → remove an uploaded-by-mistake version
import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { transaction } from '../../db';
import { etagMatches, SANDBOX_CSP } from '../../lib/http';
import { escapeHtml, renderMarkdown, renderText } from '../../lib/markdown';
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
export const legalContentType = (header: string | undefined) =>
  TYPES[(header ?? '').split(';')[0]!.trim().toLowerCase()] ?? null;

const FORMATS: readonly string[] = ['raw', 'html'];
const TITLES: Record<Doc, string> = { privacy: 'Privacy policy', terms: 'Terms of use' };

const PAGE_CSS = `
:root { color-scheme: light dark; --text: #1b1b1a; --muted: #6b6a66; --line: #e1e0d9; --link: #1f6fd0; --code: rgba(0,0,0,.05); }
@media (prefers-color-scheme: dark) { :root { --text: #ecebe8; --muted: #9a9993; --line: #33332f; --link: #6aa8f0; --code: rgba(255,255,255,.08); } }
* { box-sizing: border-box; }
body { margin: 0; color: var(--text); font: 16px/1.6 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; -webkit-text-size-adjust: 100%; }
main { max-width: 720px; margin: 0 auto; padding: 24px 20px 48px; overflow-wrap: break-word; }
h1 { font-size: 1.75em; line-height: 1.25; margin: 0 0 .6em; }
h2 { font-size: 1.3em; margin: 1.6em 0 .5em; } h3 { font-size: 1.1em; margin: 1.4em 0 .4em; } h4, h5, h6 { font-size: 1em; margin: 1.2em 0 .3em; }
p, ul, ol, blockquote, pre, .table { margin: 0 0 1em; } ul, ol { padding-left: 1.4em; } li + li { margin-top: .25em; }
a { color: var(--link); } hr { border: 0; border-top: 1px solid var(--line); margin: 2em 0; }
blockquote { padding-left: 1em; border-left: 3px solid var(--line); color: var(--muted); }
code { font: .9em ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); padding: .1em .3em; border-radius: 4px; }
pre { overflow-x: auto; background: var(--code); padding: 12px; border-radius: 8px; } pre code { background: none; padding: 0; }
.table { overflow-x: auto; } table { border-collapse: collapse; width: 100%; font-size: .95em; }
th, td { border-bottom: 1px solid var(--line); padding: 6px 10px; text-align: left; vertical-align: top; }
footer { margin-top: 3em; padding-top: 1em; border-top: 1px solid var(--line); color: var(--muted); font-size: .85em; }
`;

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
      const latest = db.query<Row, [string]>(
        `SELECT ${COLS} FROM legal_versions WHERE doc = ? ORDER BY version DESC LIMIT 1`,
      );
      const one = db.query<Row & { body: Uint8Array }, [string, number]>(
        `SELECT ${COLS}, body FROM legal_versions WHERE doc = ? AND version = ?`,
      );
      const bodyOf = db.query<{ body: Uint8Array }, [string, number]>(
        'SELECT body FROM legal_versions WHERE doc = ? AND version = ?',
      );

      // Rendered pages, by sha256 (a version never changes, so entries never go stale).
      const rendered = new Map<string, string>();

      function page(r: Row, body: Uint8Array) {
        let html = rendered.get(r.sha256);
        if (html === undefined) {
          const text = new TextDecoder().decode(body);
          const content = r.content_type.startsWith('text/markdown') ? renderMarkdown(text) : renderText(text);
          const h1 = /<h1>([\s\S]*?)<\/h1>/.exec(content)?.[1]?.replace(/<[^>]+>/g, '');
          const date = new Date(r.created_at).toISOString().slice(0, 10);
          html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h1 ?? escapeHtml(TITLES[r.doc])}</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
${content}
<footer>v${r.version} · ${date}</footer>
</main>
</body>
</html>
`;
          if (rendered.size > 50) rendered.clear();
          rendered.set(r.sha256, html);
        }
        return new TextEncoder().encode(html);
      }

      app.use('*', rateLimit({ limit: 120, windowMs: 60_000 }));

      app.get('/', (c) => {
        const documents: Record<string, unknown> = {};
        for (const doc of LEGAL_DOCS) {
          const r = latest.get(doc);
          if (!r) continue;
          documents[doc] = {
            version: r.version,
            url: `${config.publicUrl}/v1/legal/${doc}/versions/${r.version}`,
            htmlUrl: `${config.publicUrl}/v1/legal/${doc}/versions/${r.version}?format=html`,
            sha256: r.sha256,
            size: r.size,
            contentType: r.content_type,
            updatedAt: new Date(r.created_at).toISOString(),
          };
        }
        const etag = `"${createHash('sha256').update(JSON.stringify(documents)).digest('hex').slice(0, 16)}"`;
        c.header('ETag', etag);
        c.header('Cache-Control', 'no-cache');
        if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304);
        return c.json({ documents });
      });

      const serve = (c: Context, r: Row, getBody: () => Uint8Array, immutable: boolean) => {
        const format = c.req.query('format') ?? 'raw';
        if (!FORMATS.includes(format)) return c.json({ error: `format must be one of ${FORMATS.join(', ')}` }, 400);
        const render =
          format === 'html' && r.content_type.startsWith('text/') && !r.content_type.startsWith('text/html');
        const etag = render ? `"${r.sha256}-html"` : `"${r.sha256}"`;
        c.header('ETag', etag);
        c.header('Content-Type', render ? 'text/html; charset=utf-8' : r.content_type);
        c.header('X-Content-Type-Options', 'nosniff');
        // Served documents can't run scripts or reach the dashboard's origin, even if an HTML upload tries.
        c.header('Content-Security-Policy', SANDBOX_CSP);
        c.header('X-Legal-Version', String(r.version));
        c.header('Last-Modified', new Date(r.created_at).toUTCString());
        c.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
        if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304);
        const body = render ? page(r, getBody()) : getBody();
        return c.body(new Uint8Array(body).buffer);
      };

      app.get('/:doc', (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const r = latest.get(doc);
        if (!r) return c.json({ error: 'Not published yet' }, 404);
        return serve(c, r, () => bodyOf.get(doc, r.version)!.body, false);
      });

      app.get('/:doc/versions/:version{[0-9]{1,9}}', (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const r = one.get(doc, Number(c.req.param('version')));
        if (!r) return c.json({ error: 'Not found' }, 404);
        return serve(c, r, () => r.body, true);
      });
    },

    admin(app, { db }) {
      const all = db.query<Row, []>(`SELECT ${COLS} FROM legal_versions ORDER BY doc, version DESC`);
      const bodyOf = db.query<{ body: Uint8Array; content_type: string }, [string, number]>(
        'SELECT body, content_type FROM legal_versions WHERE doc = ? AND version = ?',
      );
      const nextVersion = db.query<{ v: number }, [string]>(
        'SELECT COALESCE(MAX(version), 0) + 1 AS v FROM legal_versions WHERE doc = ?',
      );
      const insert = db.query(
        'INSERT INTO legal_versions (doc, version, content_type, body, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const remove = db.query('DELETE FROM legal_versions WHERE doc = ? AND version = ?');

      app.get('/', (c) => {
        const documents = Object.fromEntries(LEGAL_DOCS.map((d) => [d, [] as unknown[]]));
        for (const r of all.all()) {
          documents[r.doc]?.push({
            version: r.version,
            contentType: r.content_type,
            sha256: r.sha256,
            size: r.size,
            updatedAt: r.created_at,
          });
        }
        return c.json({ documents });
      });

      const sizeLimit = bodyLimit({
        maxSize: MAX_BYTES,
        onError: (c) => c.json({ error: 'File too large (max 5 MB)' }, 413),
      });
      app.post('/:doc', sizeLimit, async (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const type = legalContentType(c.req.header('content-type'));
        if (!type) return c.json({ error: 'Upload Markdown, plain text, HTML or PDF' }, 415);
        const body = new Uint8Array(await c.req.arrayBuffer());
        if (body.byteLength === 0) return c.json({ error: 'Empty file' }, 400);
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
        const version = transaction(db, () => {
          const v = nextVersion.get(doc)!.v;
          insert.run(doc, v, type, body, sha256, body.byteLength, Date.now());
          return v;
        });
        return c.json({ doc, version, contentType: type, sha256, size: body.byteLength }, 201);
      });

      app.get('/:doc/versions/:version{[0-9]{1,9}}', (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const r = bodyOf.get(doc, Number(c.req.param('version')));
        if (!r) return c.json({ error: 'Not found' }, 404);
        c.header('Content-Type', r.content_type);
        c.header('X-Content-Type-Options', 'nosniff');
        c.header('Content-Security-Policy', SANDBOX_CSP);
        c.header('Cache-Control', 'no-store');
        return c.body(new Uint8Array(r.body).buffer);
      });

      app.delete('/:doc/versions/:version{[0-9]{1,9}}', (c) => {
        const doc = c.req.param('doc');
        if (!isDoc(doc)) return c.json({ error: 'Unknown document' }, 404);
        const res = remove.run(doc, Number(c.req.param('version')));
        if (res.changes === 0) return c.json({ error: 'Not found' }, 404);
        return c.json({ ok: true });
      });
    },
  };
}
