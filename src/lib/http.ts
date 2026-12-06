// Small HTTP helpers shared by the modules.

/**
 * Content-Security-Policy for files served from this origin that a browser could render (HTML,
 * SVG, PDF…): no scripts, no forms, no access to the dashboard's origin, even if a file tries.
 */
export const SANDBOX_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https: data:";

/**
 * Whether an If-None-Match header matches `etag` (weak comparison, RFC 9110 §13.1.2): a list is
 * accepted, and so is a W/ prefix, which proxies such as Cloudflare add when they compress.
 */
export function etagMatches(ifNoneMatch: string | undefined, etag: string) {
  if (!ifNoneMatch) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, '');
  return ifNoneMatch.split(',').some((tag) => tag.trim() === '*' || opaque(tag) === opaque(etag));
}
