import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitHead } from '../src/lib/build';
import { clientIp, rateLimitKey } from '../src/lib/clientIp';
import { etagMatches } from '../src/lib/http';

describe('clientIp', () => {
  test('without a trusted proxy, uses the socket address and ignores X-Forwarded-For', () => {
    expect(clientIp('6.6.6.6', '1.2.3.4', 0)).toBe('1.2.3.4');
    expect(clientIp(undefined, undefined, 0)).toBe('unknown');
  });

  test('takes the entry written by our own proxies, not what the client sent', () => {
    // The client sent "X-Forwarded-For: 6.6.6.6"; our proxy appended the real address.
    expect(clientIp('6.6.6.6, 1.2.3.4', '10.0.0.1', 1)).toBe('1.2.3.4');
    expect(clientIp('1.2.3.4', '10.0.0.1', 1)).toBe('1.2.3.4');
    // Two proxies: the client is second from the right.
    expect(clientIp('6.6.6.6, 1.2.3.4, 10.0.0.2', '10.0.0.1', 2)).toBe('1.2.3.4');
    // Fewer entries than proxies: the leftmost one, written by our first proxy.
    expect(clientIp('1.2.3.4', '10.0.0.1', 2)).toBe('1.2.3.4');
    expect(clientIp(' , ', '10.0.0.1', 1)).toBe('10.0.0.1');
  });
});

describe('rateLimitKey', () => {
  test('an IPv6 address counts as its /64', () => {
    expect(rateLimitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:0db8:0001:0002::1')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey('[2001:db8:1:2::5]')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('fe80::1%en0')).toBe('fe80:0:0:0::/64');
  });

  test('IPv4 (mapped or not) and anything else is kept as is', () => {
    expect(rateLimitKey('1.2.3.4')).toBe('1.2.3.4');
    expect(rateLimitKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(rateLimitKey('unknown')).toBe('unknown');
    expect(rateLimitKey('1::2::3')).toBe('1::2::3');
    expect(rateLimitKey('1:2:3:4:5:6:7:8::9')).toBe('1:2:3:4:5:6:7:8::9'); // too many groups: no crash
    expect(rateLimitKey('1:2:3')).toBe('1:2:3');
  });
});

describe('etagMatches', () => {
  test('weak comparison, lists and *', () => {
    expect(etagMatches('"abc"', '"abc"')).toBe(true);
    expect(etagMatches('W/"abc"', '"abc"')).toBe(true); // weakened by a compressing proxy
    expect(etagMatches('"x", W/"abc"', '"abc"')).toBe(true);
    expect(etagMatches('*', '"abc"')).toBe(true);
    expect(etagMatches('"abcd"', '"abc"')).toBe(false);
    expect(etagMatches(undefined, '"abc"')).toBe(false);
    expect(etagMatches('', '"abc"')).toBe(false);
  });
});

describe('gitHead', () => {
  const sha = 'a'.repeat(40);
  const repo = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'beacon-git-'));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, '.git', name, '..'), { recursive: true });
      writeFileSync(join(root, '.git', name), text);
    }
    return root;
  };

  test('loose ref, packed ref, detached HEAD', () => {
    expect(gitHead(repo({ HEAD: 'ref: refs/heads/dev\n', 'refs/heads/dev': `${sha}\n` }))).toBe(sha);
    const packed = `# pack-refs with: peeled\n${'b'.repeat(40)} refs/heads/main\n${sha} refs/heads/dev\n`;
    expect(gitHead(repo({ HEAD: 'ref: refs/heads/dev\n', 'packed-refs': packed }))).toBe(sha);
    expect(gitHead(repo({ HEAD: `${sha}\n` }))).toBe(sha);
  });

  test('no repository or an unknown ref: null', () => {
    expect(gitHead(mkdtempSync(join(tmpdir(), 'beacon-git-')))).toBeNull();
    expect(gitHead(repo({ HEAD: 'ref: refs/heads/gone\n' }))).toBeNull();
  });
});
