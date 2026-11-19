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

const dataDir = resolve(process.env.DATA_DIR || './data');
mkdirSync(dataDir, { recursive: true });

export const config = {
  port: int('PORT', 3000),
  dataDir,
  adminPassword,
  timeZone: process.env.TIME_ZONE || 'Europe/Paris',
  retentionDays: int('RETENTION_DAYS', 400),
  trustProxy: process.env.TRUST_PROXY === '1',
  publicUrl: (process.env.PUBLIC_URL ?? '').replace(/\/+$/, ''),
};

export type Config = typeof config;
