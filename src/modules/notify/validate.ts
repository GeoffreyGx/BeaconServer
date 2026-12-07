// Validation of the public API's input (POST / PUT /v1/notify/subscriptions) and of the dashboard's
// test notification: lengths, formats, allow-lists. Nothing here touches the database or the network.
import type { DetailTexts } from './details';
import type { PushMessage, PushTarget } from './push';

export type Texts = { changedTitle: string; changedBody: string; refreshTitle: string; refreshBody: string };
export type Fields = {
  platform: 'ios' | 'android';
  pushToken: string;
  apnsEnv: 'production' | 'sandbox' | null;
  bundleId: string | null;
  hash: string;
  lang: string;
  texts: Texts;
  appVersion: string;
  /** Detailed pushes (optional; null turns them off). */
  details: DetailTexts | null;
};

const TEXT_KEYS = ['changedTitle', 'changedBody', 'refreshTitle', 'refreshBody'] as const;
const DETAIL_KEYS = ['added', 'removed', 'moved', 'more'] as const;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LANG_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,3}$/;
const VERSION_RE = /^[0-9A-Za-z.+-]{1,32}$/;
const BUNDLE_RE = /^[A-Za-z0-9.-]{1,155}$/;
const APNS_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;
const FCM_TOKEN_RE = /^[A-Za-z0-9_:.-]{32,1024}$/;
export const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
export const REQUIRED = ['platform', 'pushToken', 'hash', 'lang', 'texts', 'appVersion'] as const;

/** Each field present in `body` is checked; absent ones stay undefined. */
export function parseFields(body: unknown, hashRe: RegExp): { fields: Partial<Fields> } | { invalid: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { invalid: 'body' };
  const b = body as Record<string, unknown>;
  const f: Partial<Fields> = {};
  const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;

  if (b.platform !== undefined) {
    if (b.platform !== 'ios' && b.platform !== 'android') return { invalid: 'platform' };
    f.platform = b.platform;
  }
  if (b.pushToken !== undefined) {
    if (!str(b.pushToken, 1024)) return { invalid: 'pushToken' };
    f.pushToken = b.pushToken as string;
  }
  if (b.apnsEnv !== undefined && b.apnsEnv !== null) {
    if (b.apnsEnv !== 'production' && b.apnsEnv !== 'sandbox') return { invalid: 'apnsEnv' };
    f.apnsEnv = b.apnsEnv;
  }
  if (b.bundleId !== undefined && b.bundleId !== null) {
    if (!str(b.bundleId, 155) || !BUNDLE_RE.test(b.bundleId as string)) return { invalid: 'bundleId' };
    f.bundleId = b.bundleId as string;
  }
  if (b.hash !== undefined) {
    if (!str(b.hash, 4096) || !hashRe.test(b.hash as string)) return { invalid: 'hash' };
    f.hash = b.hash as string;
  }
  if (b.lang !== undefined) {
    if (!str(b.lang, 35) || !LANG_RE.test(b.lang as string)) return { invalid: 'lang' };
    f.lang = b.lang as string;
  }
  if (b.appVersion !== undefined) {
    if (!str(b.appVersion, 32) || !VERSION_RE.test(b.appVersion as string)) return { invalid: 'appVersion' };
    f.appVersion = b.appVersion as string;
  }
  if (b.texts !== undefined) {
    const t = b.texts as Record<string, unknown>;
    if (typeof t !== 'object' || t === null || Array.isArray(t)) return { invalid: 'texts' };
    const texts = {} as Texts;
    for (const k of TEXT_KEYS) {
      const v = t[k];
      if (typeof v !== 'string' || v.trim() === '' || [...v].length > 200 || CONTROL_RE.test(v))
        return { invalid: `texts.${k}` };
      texts[k] = v;
    }
    f.texts = texts;
  }
  if (b.details !== undefined) {
    const details = parseDetails(b.details);
    if (typeof details === 'string') return { invalid: details };
    f.details = details;
  }
  return { fields: f };
}

const text = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() !== '' && [...v].length <= max && !CONTROL_RE.test(v);

/** The `details` templates, or the name of the invalid field. */
function parseDetails(v: unknown): DetailTexts | null | string {
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return 'details';
  const d = v as Record<string, unknown>;
  const out = {} as DetailTexts;
  for (const k of DETAIL_KEYS) {
    if (!text(d[k], 200)) return `details.${k}`;
    out[k] = d[k] as string;
  }
  if (typeof d.locale !== 'string' || !LANG_RE.test(d.locale)) return 'details.locale';
  out.locale = d.locale;
  const names = (k: 'weekdays' | 'months', n: number) => {
    const list = d[k];
    if (list === undefined) return true;
    if (!Array.isArray(list) || list.length !== n || !list.every((x) => text(x, 24))) return false;
    out[k] = list as string[];
    return true;
  };
  if (!names('weekdays', 7)) return 'details.weekdays';
  if (!names('months', 12)) return 'details.months';
  return out;
}

/** Platform-specific checks and defaults, once every required field is there. */
export function completeFields(f: Partial<Fields>, iosBundleIds: string[]): { fields: Fields } | { invalid: string } {
  const platform = f.platform!;
  const token = f.pushToken!;
  if (!(platform === 'ios' ? APNS_TOKEN_RE : FCM_TOKEN_RE).test(token)) return { invalid: 'pushToken' };
  if (platform === 'android')
    return { fields: { ...(f as Fields), apnsEnv: null, bundleId: null, details: f.details ?? null } };
  const bundleId = f.bundleId ?? iosBundleIds[0] ?? null;
  if (bundleId && !iosBundleIds.includes(bundleId)) return { invalid: 'bundleId' };
  return { fields: { ...(f as Fields), apnsEnv: f.apnsEnv ?? 'production', bundleId, details: f.details ?? null } };
}

/** A test notification sent from the dashboard: one device, nothing stored. */
export type TestPush = { target: PushTarget; msg: PushMessage };

export function parseTestPush(body: unknown, iosBundleIds: string[]): TestPush | { invalid: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { invalid: 'body' };
  const b = body as Record<string, unknown>;
  const text = (v: unknown) => typeof v === 'string' && v.trim() !== '' && [...v].length <= 200 && !CONTROL_RE.test(v);
  if (b.type !== 'edt-change' && b.type !== 'edt-refresh') return { invalid: 'type' };
  if (!text(b.title)) return { invalid: 'title' };
  if (!text(b.body)) return { invalid: 'body' };
  const msg: PushMessage = { type: b.type, title: b.title as string, body: b.body as string };
  // Tokens are often copied with spaces or Xcode's <…> around them.
  const token = typeof b.pushToken === 'string' ? b.pushToken.replace(/[\s<>]/g, '') : '';
  if (b.platform === 'android') {
    if (!FCM_TOKEN_RE.test(token)) return { invalid: 'pushToken' };
    return { target: { platform: 'android', token }, msg };
  }
  if (b.platform !== 'ios') return { invalid: 'platform' };
  if (!APNS_TOKEN_RE.test(token)) return { invalid: 'pushToken' };
  const bundleId = b.bundleId ?? iosBundleIds[0];
  if (typeof bundleId !== 'string' || !iosBundleIds.includes(bundleId)) return { invalid: 'bundleId' };
  if (b.apnsEnv !== 'production' && b.apnsEnv !== 'sandbox') return { invalid: 'apnsEnv' };
  return { target: { platform: 'ios', token, apnsEnv: b.apnsEnv, bundleId }, msg };
}
