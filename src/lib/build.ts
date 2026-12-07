// What the running server was built from, shown in the dashboard's top bar: the package.json
// version and the git commit. Docker images get the commit from CI (build arg BEACON_COMMIT, see
// the Dockerfile and .github/workflows/docker.yml); a checkout (bun dev) reads it from .git.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../../package.json';

const SHA_RE = /^[0-9a-f]{40}$/;

/** The commit .git/HEAD points to (loose or packed ref), without running git; null if unknown. */
export function gitHead(root = process.cwd()): string | null {
  try {
    const head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
    if (SHA_RE.test(head)) return head; // detached HEAD
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    if (!ref) return null;
    const loose = join(root, '.git', ref);
    if (existsSync(loose)) {
      const sha = readFileSync(loose, 'utf8').trim();
      return SHA_RE.test(sha) ? sha : null;
    }
    const packed = readFileSync(join(root, '.git', 'packed-refs'), 'utf8');
    const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
    const sha = line?.split(' ')[0] ?? '';
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function commit(): string | null {
  const env = process.env.BEACON_COMMIT?.trim().toLowerCase() ?? '';
  return SHA_RE.test(env) ? env : gitHead();
}

export const build = { version: pkg.version, commit: commit() };
