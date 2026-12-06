// Push delivery, directly to Apple (APNs, HTTP/2 + ES256 token auth) and Google (FCM HTTP v1 +
// OAuth2 service account). No SDK, only node:crypto, node:http2 and fetch. Nothing here logs a token.
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import { MINUTE } from './time';

export type PushType = 'edt-change' | 'edt-refresh';
export type PushMessage = { type: PushType; title: string; body: string };
export type PushTarget =
  | { platform: 'ios'; token: string; apnsEnv: 'production' | 'sandbox'; bundleId: string }
  | { platform: 'android'; token: string };
/** ok; dead = the token will never work again (delete the subscription); retry = try later; error = give up. */
export type PushResult = 'ok' | 'dead' | 'retry' | 'error';

export interface PushSender {
  /** `report`, if given, receives Apple's / Google's last answer (e.g. "HTTP 400 BadDeviceToken"), never a token. */
  send(target: PushTarget, msg: PushMessage, report?: (detail: string) => void): Promise<PushResult>;
  close(): void;
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries `attempt` while it says 'retry', waiting `delays[i]` before attempt i + 1. */
async function withRetries(attempt: () => Promise<PushResult>, delays: number[]): Promise<PushResult> {
  let result = await attempt();
  for (const delay of delays) {
    if (result !== 'retry') break;
    await sleep(delay);
    result = await attempt();
  }
  return result;
}

// ---- APNs ---------------------------------------------------------------------------------------

export type ApnsOptions = {
  keyPem: string;
  keyId: string;
  teamId: string;
  hosts?: { production: string; sandbox: string };
  retryDelays?: number[];
  timeoutMs?: number;
};

export const APNS_HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };

export class Apns implements PushSender {
  private readonly key: KeyObject;
  private jwt: { token: string; at: number } | null = null;
  private sessions = new Map<string, http2.ClientHttp2Session>();
  private readonly hosts: { production: string; sandbox: string };

  constructor(private readonly opts: ApnsOptions) {
    this.key = createPrivateKey(opts.keyPem);
    if (this.key.asymmetricKeyType !== 'ec') throw new Error('APNS_KEY_P8 must be an EC (ES256) key');
    this.hosts = opts.hosts ?? APNS_HOSTS;
  }

  /** Provider token, renewed every 50 min (Apple refuses tokens older than 1 h). */
  private token(force = false) {
    const now = Date.now();
    if (!force && this.jwt && now - this.jwt.at < 50 * MINUTE) return this.jwt.token;
    const header = b64url(JSON.stringify({ alg: 'ES256', kid: this.opts.keyId }));
    const claims = b64url(JSON.stringify({ iss: this.opts.teamId, iat: Math.floor(now / 1000) }));
    const sig = sign('sha256', Buffer.from(`${header}.${claims}`), { key: this.key, dsaEncoding: 'ieee-p1363' });
    this.jwt = { token: `${header}.${claims}.${b64url(sig)}`, at: now };
    return this.jwt.token;
  }

  private session(origin: string) {
    const existing = this.sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = http2.connect(origin);
    const drop = () => {
      if (this.sessions.get(origin) === s) this.sessions.delete(origin);
    };
    s.on('error', drop);
    s.on('close', drop);
    s.on('goaway', drop);
    s.unref?.();
    this.sessions.set(origin, s);
    return s;
  }

  private post(origin: string, path: string, headers: Record<string, string>, body: string) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      let req: http2.ClientHttp2Stream;
      try {
        req = this.session(origin).request({ ':method': 'POST', ':path': path, ...headers });
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      let status = 0;
      let data = '';
      req.setEncoding('utf8');
      req.setTimeout(this.opts.timeoutMs ?? 10_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on('response', (h) => (status = Number(h[':status'])));
      req.on('data', (d: string) => (data += d));
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        if (status) resolve({ status, body: data });
        else reject(new Error('no response'));
      };
      req.on('end', settle);
      req.on('close', settle); // also after a timeout or a reset, which may not emit 'end'
      req.on('error', (e) => {
        if (!settled) {
          settled = true;
          reject(e);
        }
      });
      req.end(body);
    });
  }

  async send(target: PushTarget, msg: PushMessage, report?: (detail: string) => void): Promise<PushResult> {
    if (target.platform !== 'ios') return 'error';
    const origin = this.hosts[target.apnsEnv];
    const payload = JSON.stringify({
      aps: { alert: { title: msg.title, body: msg.body }, sound: 'default', 'thread-id': 'timetable' },
      type: msg.type,
    });
    let renewed = false;
    const attempt = async (): Promise<PushResult> => {
      let res: { status: number; body: string };
      try {
        res = await this.post(
          origin,
          `/3/device/${target.token}`,
          {
            authorization: `bearer ${this.token()}`,
            'apns-topic': target.bundleId,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'apns-collapse-id': msg.type,
            'apns-expiration': String(Math.floor(Date.now() / 1000) + 24 * 3600),
          },
          payload,
        );
      } catch (e) {
        report?.(`no answer from APNs (${e instanceof Error ? e.message : 'connection failed'})`);
        this.sessions.get(origin)?.destroy();
        this.sessions.delete(origin);
        return 'retry';
      }
      report?.(`HTTP ${res.status}`);
      if (res.status === 200) return 'ok';
      let reason = '';
      try {
        const parsed = (JSON.parse(res.body) as { reason?: unknown }).reason;
        if (typeof parsed === 'string') reason = parsed;
      } catch {
        // no JSON body
      }
      report?.(`HTTP ${res.status} ${reason}`.trim());
      if (
        res.status === 410 ||
        reason === 'Unregistered' ||
        reason === 'BadDeviceToken' ||
        reason === 'DeviceTokenNotForTopic'
      )
        return 'dead';
      if (res.status === 403 && (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') && !renewed) {
        renewed = true;
        this.token(true);
        return attempt();
      }
      if (res.status === 429 || res.status >= 500) return 'retry';
      console.warn(`[notify] APNs refused a push: HTTP ${res.status} ${reason}`);
      return 'error';
    };
    return withRetries(attempt, this.opts.retryDelays ?? [1000, 3000]);
  }

  close() {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}

// ---- FCM ----------------------------------------------------------------------------------------

export type ServiceAccount = { project_id: string; client_email: string; private_key: string };

export type FcmOptions = {
  serviceAccount: ServiceAccount;
  tokenUrl?: string;
  sendBaseUrl?: string;
  retryDelays?: number[];
  timeoutMs?: number;
};

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_BASE_URL = 'https://fcm.googleapis.com';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

export function readServiceAccount(path: string): ServiceAccount {
  let sa: Partial<Record<keyof ServiceAccount, unknown>> | null;
  try {
    sa = JSON.parse(readFileSync(path, 'utf8')) as typeof sa;
  } catch (e) {
    // Neither the parser's message nor the error as cause: they can quote part of the private key.
    // eslint-disable-next-line preserve-caught-error
    if (e instanceof SyntaxError) throw new Error('FCM_SERVICE_ACCOUNT: not a JSON file');
    throw e;
  }
  for (const k of ['project_id', 'client_email', 'private_key'] as const) {
    if (typeof sa?.[k] !== 'string' || !sa[k]) throw new Error(`FCM_SERVICE_ACCOUNT: missing "${k}"`);
  }
  return sa as ServiceAccount;
}

export class Fcm implements PushSender {
  private readonly key: KeyObject;
  private access: { token: string; expiresAt: number } | null = null;
  /** In-flight token request, shared by concurrent sends. */
  private pending: Promise<string> | null = null;
  private readonly tokenUrl: string;
  private readonly sendUrl: string;

  constructor(private readonly opts: FcmOptions) {
    this.key = createPrivateKey(opts.serviceAccount.private_key);
    this.tokenUrl = opts.tokenUrl ?? GOOGLE_TOKEN_URL;
    this.sendUrl = `${opts.sendBaseUrl ?? FCM_BASE_URL}/v1/projects/${encodeURIComponent(opts.serviceAccount.project_id)}/messages:send`;
  }

  /** OAuth2 access token (JWT bearer grant), cached until a minute before it expires. */
  private accessToken(force = false): Promise<string> {
    if (!force && this.access && Date.now() < this.access.expiresAt) return Promise.resolve(this.access.token);
    if (force) this.access = null;
    this.pending ??= this.requestToken().finally(() => (this.pending = null));
    return this.pending;
  }

  private async requestToken(): Promise<string> {
    const now = Date.now();
    const iat = Math.floor(now / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: this.opts.serviceAccount.client_email,
        scope: FCM_SCOPE,
        aud: this.tokenUrl,
        iat,
        exp: iat + 3600,
      }),
    );
    const sig = sign('sha256', Buffer.from(`${header}.${claims}`), this.key);
    const res = await fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claims}.${b64url(sig)}`,
      }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`OAuth token request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('OAuth token response without access_token');
    this.access = { token: body.access_token, expiresAt: now + Math.max(60, (body.expires_in ?? 3600) - 60) * 1000 };
    return this.access.token;
  }

  async send(target: PushTarget, msg: PushMessage, report?: (detail: string) => void): Promise<PushResult> {
    if (target.platform !== 'android') return 'error';
    const payload = JSON.stringify({
      message: {
        token: target.token,
        notification: { title: msg.title, body: msg.body },
        data: { type: msg.type },
        android: { priority: 'HIGH', collapse_key: msg.type, notification: { channel_id: 'timetable' } },
      },
    });
    let renewed = false;
    const attempt = async (): Promise<PushResult> => {
      let res: Response;
      try {
        res = await fetch(this.sendUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${await this.accessToken(renewed)}`, 'Content-Type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
        });
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('OAuth')) console.warn(`[notify] FCM: ${e.message}`);
        report?.(`no answer from FCM (${e instanceof Error ? e.message : 'connection failed'})`);
        return 'retry';
      }
      report?.(`HTTP ${res.status}`);
      if (res.ok) {
        await res.body?.cancel();
        return 'ok';
      }
      const err = ((await res.json().catch(() => null)) as { error?: FcmError } | null)?.error;
      const codes = (err?.details ?? []).map((d) => d.errorCode).filter(Boolean);
      report?.([`HTTP ${res.status}`, err?.status, ...codes, err?.message].filter(Boolean).join(' '));
      if (isDeadToken(res.status, err)) return 'dead';
      if (res.status === 401 && !renewed) {
        renewed = true;
        return attempt();
      }
      if (res.status === 429 || res.status >= 500) return 'retry';
      console.warn(`[notify] FCM refused a push: HTTP ${res.status} ${err?.status ?? ''}`);
      return 'error';
    };
    return withRetries(attempt, this.opts.retryDelays ?? [1000, 3000]);
  }

  close() {}
}

type FcmError = {
  status?: string;
  message?: string;
  details?: { '@type'?: string; errorCode?: string; fieldViolations?: { field?: string }[] }[];
};

/** UNREGISTERED / 404, or INVALID_ARGUMENT about the token itself (not about the payload). */
function isDeadToken(status: number, err: FcmError | undefined) {
  if (status === 404 || err?.status === 'NOT_FOUND') return true;
  const codes = (err?.details ?? []).map((d) => d.errorCode);
  if (codes.includes('UNREGISTERED')) return true;
  const invalid = err?.status === 'INVALID_ARGUMENT' || codes.includes('INVALID_ARGUMENT');
  if (!invalid) return false;
  const aboutToken = (err?.details ?? []).some((d) => d.fieldViolations?.some((v) => v.field === 'message.token'));
  return aboutToken || /registration token/i.test(err?.message ?? '');
}
