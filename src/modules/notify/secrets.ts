// At-rest encryption of timetable hashes and push tokens (AES-256-GCM). The key is generated once
// in DATA_DIR/notify-key (mode 0600, like session-secret); losing it makes the stored hashes and
// tokens unreadable (the subscriptions then die and the apps subscribe again).
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function loadKey(dataDir: string): Buffer {
  const file = join(dataDir, 'notify-key');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
  if (key.length !== 32) throw new Error(`${file} must hold 32 bytes in hex`);
  return key;
}

/** base64url(iv ‖ tag ‖ ciphertext). `aad` binds the value to its row and column. */
export function encrypt(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url');
}

export function decrypt(key: Buffer, blob: string, aad: string): string {
  const buf = Buffer.from(blob, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

export const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');

/** Constant-time check of a secret against its stored sha256 (hex). */
export function secretMatches(secret: string, storedSha256: string) {
  const a = createHash('sha256').update(secret).digest();
  const b = Buffer.from(storedSha256, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
