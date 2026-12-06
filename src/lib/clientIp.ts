// The client's IP address, only for rate limiting: never stored, never logged.
//
// Each reverse proxy appends the address it received the request from to X-Forwarded-For, so only
// the right end of the header was written by our own proxies; the left part is whatever the client
// sent and can't be trusted. TRUST_PROXY is the number of proxies in front of the server (0 = none,
// use the socket address): the client is the entry that many places from the right.
//
//   client → proxy A → server             TRUST_PROXY=1   X-Forwarded-For: <client>
//   client → proxy A → proxy B → server   TRUST_PROXY=2   X-Forwarded-For: <client>, <A>

export function clientIp(forwardedFor: string | undefined, socketIp: string | undefined, trustedProxies: number) {
  if (trustedProxies > 0 && forwardedFor) {
    const hops = forwardedFor
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // Fewer entries than proxies: the leftmost one was written by our first proxy.
    const ip = hops[Math.max(0, hops.length - trustedProxies)];
    if (ip) return ip;
  }
  return socketIp || 'unknown';
}

/**
 * Rate-limit key for an address. An IPv6 address counts as its /64 (what one subscriber usually
 * gets, so rotating addresses inside it doesn't bypass the limits); an IPv4-mapped IPv6 address as
 * the IPv4 address.
 */
export function rateLimitKey(ip: string) {
  const addr = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!addr.includes(':')) return addr;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  if (mapped) return mapped[1]!;
  const [head = '', tail, ...extra] = addr.split('::');
  if (extra.length) return addr; // more than one "::": not an address
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0');
  const groups = tail === undefined ? left : [...left, ...zeros, ...right];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return addr;
  const prefix = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));
  return `${prefix.join(':')}::/64`;
}
