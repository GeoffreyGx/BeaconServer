// Configuration, read once from the environment (Bun loads .env automatically).
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

function int(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
}

const adminPassword = process.env.ADMIN_PASSWORD ?? '';
if (adminPassword.length < 8) {
  throw new Error('ADMIN_PASSWORD must be set (at least 8 characters). See .env.example.');
}

const list = (name: string) =>
  (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** Push key files live in ./keys: a file name is looked up there, an absolute path is used as is. */
export const keyFilePath = (value: string | undefined) => (value?.trim() ? resolve('keys', value.trim()) : '');

// The export hash looks like a defuse/php-encryption ciphertext: 'def50200' + lowercase hex
// (176 characters seen), a new one at every login.
const hashPattern = process.env.NOTIFY_HASH_PATTERN || '^def50200[0-9a-f]{64,4088}$';
try {
  new RegExp(hashPattern);
} catch {
  throw new Error(`NOTIFY_HASH_PATTERN is not a valid regular expression: "${hashPattern}"`);
}

const dataDir = resolve(process.env.DATA_DIR || './data');
mkdirSync(dataDir, { recursive: true });

export const config = {
  port: int('PORT', 3000),
  dataDir,
  adminPassword,
  timeZone: process.env.TIME_ZONE || 'Europe/Paris',
  retentionDays: int('RETENTION_DAYS', 400),
  /** Number of reverse proxies in front of the server (src/lib/clientIp.ts); 0 = none. */
  trustProxy: int('TRUST_PROXY', 0),
  publicUrl: (process.env.PUBLIC_URL ?? '').replace(/\/+$/, ''),
  /** Push notifications for timetable changes (src/modules/notify). Off until NOTIFY_ENABLED=1. */
  notify: {
    enabled: process.env.NOTIFY_ENABLED === '1',
    hashPattern,
    concurrency: Math.max(1, int('NOTIFY_CONCURRENCY', 4)),
    maxSubscriptions: int('NOTIFY_MAX_SUBSCRIPTIONS', 5000),
    /** New subscriptions per hour per IP (each one downloads an export from the university); 0 = no limit. */
    createLimit: int('NOTIFY_CREATE_LIMIT', 5),
    /** Updates and deletions (PUT / DELETE) per hour per IP; 0 = no limit. */
    manageLimit: int('NOTIFY_MANAGE_LIMIT', 60),
    /** iOS apps allowed as APNs topic; empty = iOS subscriptions refused. */
    iosBundleIds: list('NOTIFY_IOS_BUNDLE_IDS'),
    apnsKeyP8: keyFilePath(process.env.APNS_KEY_P8),
    apnsKeyId: process.env.APNS_KEY_ID ?? '',
    apnsTeamId: process.env.APNS_TEAM_ID ?? '',
    fcmServiceAccount: keyFilePath(process.env.FCM_SERVICE_ACCOUNT),
  },
};

export type Config = typeof config;
