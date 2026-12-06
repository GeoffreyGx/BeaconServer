// Every request to the university goes through here: at most `concurrency` at a time, at least
// `minSpacingMs` between two starts, a timeout, a plain User-Agent, conditional headers if the
// export ever gives validators (the real one sends no ETag / Last-Modified: nothing relies on a
// 304), and a watchdog that pauses everything for 30 min when more than half the requests of the
// last 10 min failed (or on a 429).
//
// The URL is built from a fixed base and a hash that already matched NOTIFY_HASH_PATTERN; it never
// comes from a client. Nothing here logs a hash or a URL.
import { MINUTE } from './time';

export type FetchResult =
  | { kind: 'ok'; text: string; etag: string | null; lastModified: string | null }
  | { kind: 'not-modified' }
  /** 404 / 410, or a 200 that isn't an ICS: this hash may be dead. */
  | { kind: 'gone'; status: number }
  /** Network error, timeout, 5xx, 429…: the university's problem, not the hash's. */
  | { kind: 'error'; status: number | null }
  /** Polling is paused (admin switch or watchdog): no request was made. */
  | { kind: 'paused' };

export type UpstreamOptions = {
  baseUrl: string;
  concurrency: number;
  minSpacingMs: number;
  timeoutMs: number;
  userAgent: string;
  maxBytes?: number;
  now: () => number;
  /** Whether requests are allowed right now (admin pause, watchdog). */
  isPaused: () => boolean;
  /** Called after every request (stats, watchdog). */
  onResult: (ok: boolean, status: number | null) => void;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Concurrency limit + minimum spacing between request starts (real time). */
export class Gate {
  private active = 0;
  private lastStart = -Infinity;
  private waiting: (() => void)[] = [];
  constructor(
    private readonly concurrency: number,
    private readonly spacingMs: number,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  private async acquire() {
    for (;;) {
      if (this.active < this.concurrency) {
        const wait = this.lastStart + this.spacingMs - performance.now();
        if (wait <= 0) {
          this.active++;
          this.lastStart = performance.now();
          return;
        }
        await sleep(wait);
      } else {
        await new Promise<void>((r) => this.waiting.push(r));
      }
    }
  }
}

export class Upstream {
  private readonly gate: Gate;
  constructor(private readonly opts: UpstreamOptions) {
    this.gate = new Gate(Math.max(1, opts.concurrency), opts.minSpacingMs);
  }

  fetchFeed(
    hash: string,
    validators: { etag?: string | null; lastModified?: string | null } = {},
  ): Promise<FetchResult> {
    return this.gate.run(async () => {
      // Checked once our turn comes: the watchdog may have tripped while we waited.
      if (this.opts.isPaused()) return { kind: 'paused' } as const;
      const result = await this.request(hash, validators);
      const ok = result.kind === 'ok' || result.kind === 'not-modified';
      this.opts.onResult(ok, 'status' in result ? result.status : 200);
      return result;
    });
  }

  private async request(
    hash: string,
    validators: { etag?: string | null; lastModified?: string | null },
  ): Promise<FetchResult> {
    const headers: Record<string, string> = { 'User-Agent': this.opts.userAgent, Accept: 'text/calendar, */*;q=0.5' };
    if (validators.etag) headers['If-None-Match'] = validators.etag;
    if (validators.lastModified) headers['If-Modified-Since'] = validators.lastModified;
    try {
      const res = await fetch(this.opts.baseUrl + encodeURIComponent(hash), {
        headers,
        signal: AbortSignal.timeout(this.opts.timeoutMs), // also covers reading the body
        redirect: 'manual', // a redirect is not an ICS: never follow it somewhere else
      });
      if (res.status === 304) return { kind: 'not-modified' };
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel();
        return { kind: 'gone', status: res.status };
      }
      if (res.status !== 200) {
        await res.body?.cancel();
        return { kind: 'error', status: res.status };
      }
      const text = await readCapped(res, this.opts.maxBytes ?? 5 * 1024 * 1024);
      if (text === null) return { kind: 'error', status: 200 };
      if (!/^\uFEFF?\s*BEGIN:VCALENDAR/i.test(text)) return { kind: 'gone', status: 200 };
      return { kind: 'ok', text, etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified') };
    } catch {
      return { kind: 'error', status: null };
    }
  }
}

/** Body as text, or null past `max` bytes. */
async function readCapped(res: Response, max: number): Promise<string | null> {
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Failure-rate watchdog over a sliding window. */
export class Watchdog {
  private samples: { t: number; ok: boolean }[] = [];
  constructor(
    private readonly now: () => number,
    private readonly opts = { windowMs: 10 * MINUTE, minSamples: 4 },
  ) {}

  /** Records a result; returns a reason when polling should pause. */
  record(ok: boolean, status: number | null): string | null {
    const now = this.now();
    this.samples.push({ t: now, ok });
    this.samples = this.samples.filter((s) => s.t > now - this.opts.windowMs);
    if (status === 429) return 'the university answered 429 (too many requests)';
    const failed = this.samples.filter((s) => !s.ok).length;
    if (this.samples.length >= this.opts.minSamples && failed * 2 > this.samples.length) {
      return `${failed} of the last ${this.samples.length} requests failed`;
    }
    return null;
  }

  reset() {
    this.samples = [];
  }
}
