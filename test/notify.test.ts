// Tests for the notify module. Everything runs against local fake servers (ICS export, APNs over
// h2c, FCM + OAuth) with a fake clock: no request ever leaves the machine.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Same values as api.test.ts: bun runs every test file in one process, and config is read once.
process.env.ADMIN_PASSWORD = 'test-password';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'beacon-test-'));

const { config, keyFilePath } = await import('../src/config');
const { openDatabase, migrate } = await import('../src/db');
const { createApp } = await import('../src/app');
const { notifyModule } = await import('../src/modules/notify');
const { parseIcs, parseCaldesc, frenchMonth } = await import('../src/modules/notify/ics');
const { toSnapshot, sameOnSharedWindow, isIgnored } = await import('../src/modules/notify/snapshot');
import type { SnapEvent } from '../src/modules/notify/snapshot';
const { Apns, Fcm } = await import('../src/modules/notify/push');
const { Gate } = await import('../src/modules/notify/upstream');
import type { NotifyModuleOptions } from '../src/modules/notify';
import type { PushMessage, PushResult, PushSender, PushTarget } from '../src/modules/notify/push';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Monday 7 December 2026, 10:00 in Paris (UTC+1 in winter). */
const MON_10H = Date.UTC(2026, 11, 7, 9, 0, 0);
const paris = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour - 1, minute, 0);

// ---- Log capture: nothing secret may ever be printed -----------------------------------------------
const logs: string[] = [];
const originals = { log: console.log, warn: console.warn, error: console.error };
for (const k of ['log', 'warn', 'error'] as const) {
  console[k] = (...args: unknown[]) => {
    logs.push(args.map((a) => (a instanceof Error ? `${a.name} ${a.message} ${a.stack}` : String(a))).join(' '));
  };
}
const secretsSeen = new Set<string>();

// ---- ICS fixtures -----------------------------------------------------------------------------------
const icsDate = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
const escText = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
const foldLine = (line: string) => {
  const out: string[] = [];
  let s = line;
  while (s.length > 74) {
    out.push(s.slice(0, 74));
    s = ` ${s.slice(74)}`;
  }
  out.push(s);
  return out.join('\n');
};
type Ev = { start: number; end?: number; desc: string; summary?: string };
/**
 * Shaped like the real export (2026-12-06): LF line endings, folded lines, X-CALSTART / X-CALEND
 * (the validity the server uses), X-WR-CALNAME, X-WR-CALDESC. `until` is only CALDESC's French date.
 */
function ics({
  name = 'L1 INFORMATIQUE',
  until = '24 janvier 2027',
  calEnd = Date.UTC(2027, 0, 24),
  events,
  stamp = '20261206T133358Z',
}: {
  name?: string;
  until?: string;
  calEnd?: number;
  events: Ev[];
  stamp?: string;
}) {
  const desc = `Emploi du temps de <${name}> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI) généré par le logiciel HP (©INDEX ÉDUCATION) le 06 déc. 2026 - Avignon Université - valable sur la période du 29 juin 2026 au ${until} - Semaines : semaine 27 - 3`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID;LANGUAGE=fr:Copyright Index-Education - HYPERPLANNING 2026',
    'METHOD:PUBLISH',
    'X-CALSTART:20260629T000000Z',
    `X-CALEND:${icsDate(calEnd)}`,
    `X-WR-CALNAME;LANGUAGE=fr:HYP - <${name}> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI) - du 29 juin 2026 au ${until}`,
    `X-WR-CALDESC;LANGUAGE=fr:${escText(desc)}`,
  ];
  events.forEach((e, i) =>
    lines.push(
      'BEGIN:VEVENT',
      `DTSTAMP:${stamp}`,
      `UID:Cours-${i}-Index-Education`,
      `DTSTART:${icsDate(e.start)}`,
      `DTEND:${icsDate(e.end ?? e.start + 2 * HOUR)}`,
      `SUMMARY;LANGUAGE=fr:${escText(e.summary ?? e.desc.split('\n')[0]!)}`,
      `DESCRIPTION;LANGUAGE=fr:${escText(e.desc)}`,
      'END:VEVENT',
    ),
  );
  lines.push('END:VCALENDAR');
  return `${lines.map(foldLine).join('\n')}\n`;
}
/** A few classes over the next weeks, relative to t0, plus one beyond the 4-week window. */
const classes = (t0: number, tag = 'A'): Ev[] => [
  { start: t0 + DAY + 2 * HOUR, desc: `Matière : RÉSEAUX ${tag}\nSalle : S3\nType : CM\n` },
  { start: t0 + 2 * DAY, desc: `Matière : ALGORITHMIQUE\\, SU ${tag}\nSalle : C 022\nType : TD\n` },
  { start: t0 + 8 * DAY, desc: `Matière : SYSTÈMES ${tag}\nSalle : S6\nType : TP\n` },
  { start: t0 + 15 * DAY, desc: `Matière : ANGLAIS ${tag}\nSalle : S1\nType : TD\n` },
  { start: t0 + 40 * DAY, desc: `Matière : PROJET ${tag}\nSalle : S2\nType : TD\n` },
];

// ---- Fake ICS server ----------------------------------------------------------------------------
type FeedState = { status?: number; body?: string; etag?: string; contentType?: string };
const feeds = new Map<string, FeedState>();
const hits: { hash: string; at: number; ifNoneMatch: string | null; ua: string | null }[] = [];
let active = 0;
let maxActive = 0;
let delayMs = 0;
const icsServer = Bun.serve({
  port: 0,
  async fetch(req) {
    const hash = decodeURIComponent(new URL(req.url).pathname.split('/').pop()!);
    hits.push({
      hash,
      at: performance.now(),
      ifNoneMatch: req.headers.get('if-none-match'),
      ua: req.headers.get('user-agent'),
    });
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      if (delayMs) await Bun.sleep(delayMs);
      const f = feeds.get(hash);
      if (!f) return new Response('Not found', { status: 404 });
      if (f.etag && req.headers.get('if-none-match') === f.etag) return new Response(null, { status: 304 });
      return new Response(f.body ?? '', {
        status: f.status ?? 200,
        headers: { 'content-type': f.contentType ?? 'text/calendar', ...(f.etag ? { etag: f.etag } : {}) },
      });
    } finally {
      active--;
    }
  },
});
const feedBaseUrl = `http://127.0.0.1:${icsServer.port}/api/exportAgenda/tdoption/`;
const hitsFor = (hash: string) => hits.filter((h) => h.hash === hash).length;

// ---- Harness ------------------------------------------------------------------------------------
const TEXTS = {
  changedTitle: 'Emploi du temps modifié',
  changedBody: 'Votre emploi du temps a changé',
  refreshTitle: 'Ouvrez Beacon',
  refreshBody: 'Pour garder vos notifications',
};
let tokenSeq = 0;
const iosToken = () => {
  const t = (++tokenSeq).toString(16).padStart(64, 'a');
  secretsSeen.add(t);
  return t;
};
const androidToken = (prefix = 'tok') => {
  const t = `${prefix}${++tokenSeq}:APA91b${'x'.repeat(60)}`;
  secretsSeen.add(t);
  return t;
};
let hashSeq = 0;
const newHash = (content: string | null) => {
  // Shaped like the real ones: "def50200" + lowercase hex, 176 characters.
  const h = `def50200${(++hashSeq).toString(16).padStart(168, '0')}`;
  secretsSeen.add(h);
  if (content !== null) feeds.set(h, { body: content });
  return h;
};
const subBody = (hash: string, extra: Record<string, unknown> = {}) => ({
  platform: 'ios',
  pushToken: iosToken(),
  apnsEnv: 'sandbox',
  bundleId: 'com.geoffreygx.beacon-au.dev',
  hash,
  lang: 'fr',
  texts: TEXTS,
  appVersion: '1.4.0',
  ...extra,
});

type Sent = { target: PushTarget; msg: PushMessage };
function stubSender(sent: Sent[], results: Map<string, PushResult>): PushSender {
  return {
    send(target, msg) {
      sent.push({ target, msg });
      return Promise.resolve(results.get(target.token) ?? 'ok');
    },
    close() {},
  };
}

let ipSeq = 0;
function setup(
  o: NotifyModuleOptions = {},
  shared?: { dataDir: string },
  notifyConfig: Partial<(typeof config)['notify']> = {},
) {
  const dataDir = shared?.dataDir ?? mkdtempSync(join(tmpdir(), 'beacon-notify-'));
  const db = openDatabase(dataDir);
  const clock = { t: MON_10H };
  const rand = { v: 0.5 };
  const sent: Sent[] = [];
  const results = new Map<string, PushResult>();
  const mod = notifyModule({
    enabled: true,
    timers: false,
    feedBaseUrl,
    now: () => clock.t,
    random: () => rand.v,
    minSpacingMs: 0,
    timeoutMs: 3000,
    apns: stubSender(sent, results),
    fcm: stubSender(sent, results),
    iosBundleIds: ['com.geoffreygx.beacon-au', 'com.geoffreygx.beacon-au.dev'],
    ...o,
  });
  migrate(db, [mod]);
  const ctx = { db, config: { ...config, dataDir, trustProxy: 1, notify: { ...config.notify, ...notifyConfig } } };
  const app = createApp([mod], ctx);
  const engine = mod.engine(ctx);
  const ip = () => `10.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
  const post = (body: unknown, from = ip()) =>
    app.request('/v1/notify/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
      body: JSON.stringify(body),
    });
  const put = (id: string, secret: string | null, body: unknown) =>
    app.request(`/v1/notify/subscriptions/${id}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip(),
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const del = (id: string, secret: string | null) =>
    app.request(`/v1/notify/subscriptions/${id}`, {
      method: 'DELETE',
      headers: { 'x-forwarded-for': ip(), ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
    });
  const subscribe = async (hash: string, extra: Record<string, unknown> = {}) => {
    const res = await post(subBody(hash, extra));
    expect(res.status).toBe(201);
    const out = (await res.json()) as { id: string; secret: string; status: string };
    secretsSeen.add(out.secret);
    return out;
  };
  const feedRows = () => db.query<any, []>('SELECT * FROM notify_feeds').all();
  const subRow = (id: string) => db.query<any, [string]>('SELECT * FROM notify_subscriptions WHERE id = ?').get(id);
  /** Advances the clock and runs one scheduler tick. */
  const tickAt = async (t: number) => {
    clock.t = t;
    await engine.tick();
  };
  return { app, db, engine, clock, rand, sent, results, post, put, del, subscribe, feedRows, subRow, tickAt, dataDir };
}

afterAll(() => {
  void icsServer.stop(true);
  Object.assign(console, originals);
});

// =====================================================================================================
describe('ICS parser', () => {
  const SAMPLE = [
    'BEGIN:VCALENDAR',
    'X-WR-CALDESC;LANGUAGE=fr:Emploi du temps de <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI ',
    ' - I 1 (+CMI) généré par le logiciel HP (©INDEX ÉDUCATION) le 06 déc. 2026 - A',
    ' vignon Université - valable sur la période du 29 juin 2026 au 24 janvier 202',
    ' 7 - Semaines : semaine 27 - 3',
    'BEGIN:VEVENT',
    'DTSTAMP:20261206T133358Z',
    'LAST-MODIFIED:20260819T065908Z',
    'UID:Cours-47615-23-MI_-_I_1_(+CMI)-Index-Education',
    'DTSTART:20261201T120000Z',
    'DTEND:20261201T150000Z',
    'SUMMARY;LANGUAGE=fr:BASES DE LA PROGRAMMATION\\, SU - BONNEFOY Ludovic - MI ',
    ' - I 1 (+CMI) - TD',
    'LOCATION;LANGUAGE=fr:S6 = C 022',
    'DESCRIPTION;LANGUAGE=fr:Matière : BASES DE LA PROGRAMMATION\\, SU\\nEnseignan',
    ' t : BONNEFOY Ludovic\\nTD : MI - I 1 (+CMI)\\nSalle : S6 = C 022\\nType : TD\\',
    ' n',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  test('unfolds and unescapes: the title is the JSON API title', () => {
    const cal = parseIcs(SAMPLE, 'Europe/Paris')!;
    expect(cal.events).toHaveLength(1);
    const e = cal.events[0]!;
    expect(e.title).toBe(
      'Matière : BASES DE LA PROGRAMMATION, SU\nEnseignant : BONNEFOY Ludovic\nTD : MI - I 1 (+CMI)\nSalle : S6 = C 022\nType : TD\n',
    );
    expect(e.summary).toBe('BASES DE LA PROGRAMMATION, SU - BONNEFOY Ludovic - MI - I 1 (+CMI) - TD');
    expect(e.start).toBe(Date.UTC(2026, 11, 1, 12));
    expect(e.end).toBe(Date.UTC(2026, 11, 1, 15));
  });

  test('name, and end of validity from X-WR-CALDESC when X-CALEND is missing', () => {
    const cal = parseIcs(SAMPLE, 'Europe/Paris')!;
    expect(cal.name).toBe('Emploi du temps de <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI)');
    // Valid through 24 January 2027 (Paris): ends at midnight after it.
    expect(cal.validUntil).toBe(Date.UTC(2027, 0, 24, 23));
  });

  // The app's own fixture, verbatim (../Beacon/src/lib/__tests__/ics.test.ts, FEED): both parsers
  // read the same text. Its CALDESC has no validity period: only X-CALEND gives it.
  const APP_FEED = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID;LANGUAGE=fr:Copyright Index-Education - HYPERPLANNING 2026',
    'METHOD:PUBLISH',
    'X-CALSTART:20260629T000000Z',
    'X-CALEND:20270124T000000Z',
    'X-WR-CALNAME;LANGUAGE=fr:HYP - <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI) - du 29 juin 2026 au 24 janvier 2027',
    'X-WR-CALDESC;LANGUAGE=fr:Emploi du temps de <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI)',
    ' généré par le logiciel HP (©INDEX ÉDUCATION) le 06 déc. 2026',
    'BEGIN:VEVENT',
    'CATEGORIES:HYPERPLANNING',
    'DTSTAMP:20261206T133358Z',
    'LAST-MODIFIED:20260819T065908Z',
    'UID:Cours-47615-23-MI_-_I_1_(+CMI)-Index-Education',
    'DTSTART:20261201T120000Z',
    'DTEND:20261201T150000Z',
    'SUMMARY;LANGUAGE=fr:BASES DE LA PROGRAMMATION\\, SU - LOVELACE Ada - MI ',
    ' - I 1 (+CMI) - TD',
    'LOCATION;LANGUAGE=fr:S6 = C 022',
    'DESCRIPTION;LANGUAGE=fr:Matière : BASES DE LA PROGRAMMATION\\, SU\\nEnseignan',
    ' te : LOVELACE Ada\\nTD : MI - I 1 (+CMI)\\nSalle : S6 = C 022\\nType : TD\\',
    ' n',
    'X-ALT-DESC;FMTTYPE=text/html:Matière : BASES DE LA PROGRAMMATION\\, SU<br/>',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'CATEGORIES:HYPERPLANNING',
    'DTSTAMP:20261206T140009Z',
    'UID:Ferie-65-MI_-_I_1_(+CMI)-Index-Education',
    'DTSTART;VALUE=DATE:20261225',
    'DTEND;VALUE=DATE:20261226',
    'SUMMARY;LANGUAGE=fr:Férié',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\n');
  const APP_JSON_TITLE =
    'Matière : BASES DE LA PROGRAMMATION, SU\nEnseignante : LOVELACE Ada\nTD : MI - I 1 (+CMI)\nSalle : S6 = C 022\nType : TD\n';

  test("the app's fixture: same title, validity from X-CALSTART / X-CALEND", () => {
    const cal = parseIcs(APP_FEED, 'Europe/Paris')!;
    expect(cal.name).toBe('Emploi du temps de <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI)');
    expect(cal.validFrom).toBe(Date.UTC(2026, 5, 29)); // same values as the app's parser
    expect(cal.validUntil).toBe(Date.UTC(2027, 0, 24));
    expect(cal.events.map((e) => e.title)).toEqual([APP_JSON_TITLE, 'Férié']);
    expect(cal.events.map(isIgnored)).toEqual([false, true]);
    // The same text with CRLF and a BOM reads the same.
    expect(parseIcs(`\uFEFF${APP_FEED.replace(/\n/g, '\r\n')}`, 'Europe/Paris')).toEqual(cal);
  });

  // Shaped like the real export of 2026-12-06: LF, full folded CALDESC, a class with "\," in its
  // title, a holiday without DESCRIPTION, a travel slot titled without the accent, a class
  // without LOCATION nor "Type :" line.
  const REAL_FEED = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID;LANGUAGE=fr:Copyright Index-Education - HYPERPLANNING 2026',
    'METHOD:PUBLISH',
    'X-CALSTART:20260629T000000Z',
    'X-CALEND:20270124T000000Z',
    'X-WR-CALNAME;LANGUAGE=fr:HYP - <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI) - du 29 juin 2026 au 24 janvier 2027',
    'X-WR-CALDESC;LANGUAGE=fr:Emploi du temps de <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI) généré par le',
    ' logiciel HP (©INDEX ÉDUCATION) le 06 déc. 2026 - Avignon Université - valable sur la période du 29 juin 2026 au',
    ' 24 janvier 2027 - Semaines : semaine 27 - 3',
    'BEGIN:VEVENT',
    'CATEGORIES:HYPERPLANNING',
    'DTSTAMP:20261206T133358Z',
    'UID:Cours-47615-23-MI_-_I_1_(+CMI)-Index-Education',
    'DTSTART:20261201T120000Z',
    'DTEND:20261201T150000Z',
    'SUMMARY;LANGUAGE=fr:BASES DE LA PROGRAMMATION\\, SU - LOVELACE Ada - MI ',
    ' - I 1 (+CMI) - TD',
    'LOCATION;LANGUAGE=fr:S6 = C 022',
    'DESCRIPTION;LANGUAGE=fr:Matière : BASES DE LA PROGRAMMATION\\, SU\\nEnseignan',
    ' te : LOVELACE Ada\\nTD : MI - I 1 (+CMI)\\nSalle : S6 = C 022\\nType : TD\\',
    ' n',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'DTSTAMP:20261206T133358Z',
    'UID:Cours-47700-4-MI_-_I_1_(+CMI)-Index-Education',
    'DTSTART:20261201T150000Z',
    'DTEND:20261201T153000Z',
    'SUMMARY;LANGUAGE=fr:Temps de deplacement - MI - I 1 (+CMI)',
    'DESCRIPTION;LANGUAGE=fr:Matière : Temps de deplacement\\nType : Autre\\n',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'DTSTAMP:20261206T133358Z',
    'UID:Cours-47801-2-MI_-_I_1_(+CMI)-Index-Education',
    'DTSTART:20261202T080000Z',
    'DTEND:20261202T100000Z',
    'SUMMARY;LANGUAGE=fr:PROJET TUTORÉ - MI - I 1 (+CMI)',
    'DESCRIPTION;LANGUAGE=fr:Matière : PROJET TUTORÉ\\nTD : MI - I 1 (+CMI)\\n',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'DTSTAMP:20261206T140009Z',
    'UID:Ferie-65-MI_-_I_1_(+CMI)-Index-Education',
    'DTSTART;VALUE=DATE:20261225',
    'DTEND;VALUE=DATE:20261226',
    'SUMMARY;LANGUAGE=fr:Férié',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\n');

  test('a feed shaped like the real export', () => {
    const cal = parseIcs(REAL_FEED, 'Europe/Paris')!;
    expect(cal.name).toBe('Emploi du temps de <L1 INFORMATIQUE> <TD> 6-L1IN-P2-G1 MI - I 1 (+CMI)');
    expect(cal.validFrom).toBe(Date.UTC(2026, 5, 29));
    expect(cal.validUntil).toBe(Date.UTC(2027, 0, 24)); // X-CALEND, not CALDESC's "au 24 janvier 2027"
    expect(cal.events.map((e) => e.title)).toEqual([
      APP_JSON_TITLE,
      'Matière : Temps de deplacement\nType : Autre\n',
      'Matière : PROJET TUTORÉ\nTD : MI - I 1 (+CMI)\n',
      'Férié',
    ]);
    // The travel slot (no accent) and the holiday are not classes.
    expect(cal.events.map(isIgnored)).toEqual([false, true, false, true]);
    const snap = toSnapshot(cal.events, Date.UTC(2026, 11, 1), 'Europe/Paris');
    expect(snap.events.map((e) => e[0])).toEqual([Date.UTC(2026, 11, 1, 12), Date.UTC(2026, 11, 2, 8)]);
  });

  test('travel slots are ignored whatever their accents and spacing', () => {
    for (const title of [
      'Matière : Temps de deplacement\nType : Autre\n',
      'Matière : Temps de déplacement\n',
      'Matière : TEMPS DE  DEPLACEMENT',
    ])
      expect(isIgnored({ title, summary: '' })).toBe(true);
    expect(isIgnored({ title: 'Matière : DÉPLACEMENTS ET TEMPS\n', summary: '' })).toBe(false);
  });

  test('French months, full or abbreviated', () => {
    expect(
      [
        'janv.',
        'janvier',
        'févr',
        'fevrier',
        'mars',
        'avr.',
        'mai',
        'juin',
        'juil.',
        'août',
        'sept.',
        'oct',
        'nov.',
        'déc.',
        'décembre',
      ].map(frenchMonth),
    ).toEqual([1, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 12]);
    const { validUntil } = parseCaldesc(
      'Emploi du temps de X généré le 1 déc. - valable sur la période du 1er sept. 2026 au 3 juil. 2027',
      'Europe/Paris',
    );
    expect(validUntil).toBe(Date.UTC(2027, 6, 3, 22)); // summer time: UTC+2
    expect(parseCaldesc('Emploi du temps de X', 'Europe/Paris')).toEqual({
      name: 'Emploi du temps de X',
      validUntil: null,
    });
  });

  test('local and all-day times, cancelled events, holidays and travel times', () => {
    const cal = parseIcs(
      [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'DTSTART;TZID=Europe/Paris:20261208T100000',
        'DTEND;TZID=Europe/Paris:20261208T120000',
        'DESCRIPTION:A',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'DTSTART;VALUE=DATE:20261225',
        'DESCRIPTION:Férié',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'DTSTART:20261209T080000Z',
        'STATUS:CANCELLED',
        'DESCRIPTION:B',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'DTSTART:20261209T090000Z',
        'SUMMARY:Temps de déplacement',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'DTSTART:20261209T100000Z',
        'DESCRIPTION:C',
        'BEGIN:VALARM',
        'DESCRIPTION:alarm',
        'END:VALARM',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\n'),
      'Europe/Paris',
    )!;
    expect(cal.caldesc).toBeNull();
    expect(cal.events.map((e) => e.title)).toEqual(['A', 'Férié', 'Temps de déplacement', 'C']);
    expect(cal.events[0]!.start).toBe(Date.UTC(2026, 11, 8, 9));
    expect(cal.events[1]!.start).toBe(Date.UTC(2026, 11, 24, 23));
    expect(cal.events.map(isIgnored)).toEqual([false, true, true, false]);
  });

  test('not a calendar', () => {
    expect(parseIcs('<html>Maintenance</html>', 'Europe/Paris')).toBeNull();
    expect(parseIcs('\uFEFFBEGIN:VCALENDAR\r\nEND:VCALENDAR', 'Europe/Paris')).not.toBeNull();
  });
});

// =====================================================================================================
describe('change detection', () => {
  const TZ = 'Europe/Paris';
  const t0 = MON_10H;
  const snap = (events: Ev[], at: number, stamp?: string) =>
    toSnapshot(parseIcs(ics({ events, stamp }), 'Europe/Paris')!.events, at, 'Europe/Paris');

  test('only DTSTAMP changed: no change', () => {
    expect(
      sameOnSharedWindow(
        snap(classes(t0), t0),
        snap(classes(t0), t0 + 10 * MINUTE, '20261207T101010Z'),
        t0 + 10 * MINUTE,
        TZ,
      ),
    ).toBe(true);
  });

  test('the window moving forward is not a change', () => {
    const before = snap(classes(t0), t0);
    // 3 days later: the first two classes are over, and a new one entered the far end of the window.
    const later = t0 + 3 * DAY;
    const after = snap([...classes(t0), { start: t0 + 29 * DAY, desc: 'Matière : NOUVEAU' }], later);
    expect(before.events).toHaveLength(4);
    expect(after.events).toHaveLength(3);
    expect(sameOnSharedWindow(before, after, later, TZ)).toBe(true);
  });

  test('a class moved, removed or added within 4 weeks is a change; beyond is not', () => {
    const base = classes(t0);
    const before = snap(base, t0);
    const now = t0 + 10 * MINUTE;
    const moved = base.map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e));
    const roomChanged = base.map((e, i) => (i === 3 ? { ...e, desc: e.desc.replace('S1', 'S9') } : e));
    expect(sameOnSharedWindow(before, snap(moved, now), now, TZ)).toBe(false);
    expect(sameOnSharedWindow(before, snap(roomChanged, now), now, TZ)).toBe(false);
    expect(sameOnSharedWindow(before, snap(base.slice(1), now), now, TZ)).toBe(false);
    expect(
      sameOnSharedWindow(before, snap([...base, { start: t0 + 21 * DAY, desc: 'Matière : EN PLUS' }], now), now, TZ),
    ).toBe(false);
    expect(
      sameOnSharedWindow(before, snap([...base, { start: t0 + 30 * DAY, desc: 'Matière : LOIN' }], now), now, TZ),
    ).toBe(true);
    expect(
      sameOnSharedWindow(
        before,
        snap(
          base.map((e, i) => (i === 4 ? { ...e, start: e.start + DAY } : e)),
          now,
        ),
        now,
        TZ,
      ),
    ).toBe(true);
    // The same class twice in a slot is not the same as once (multisets).
    expect(sameOnSharedWindow(before, snap([...base, base[2]!], now), now, TZ)).toBe(false);
  });

  test('weekend classes (planning mistakes, the university is closed) are never a change', () => {
    const base = classes(t0);
    const before = snap(base, t0);
    const now = t0 + 10 * MINUTE;
    const saturday = { start: t0 + 5 * DAY, desc: 'Matière : SAMEDI' };
    const sunday = { start: t0 + 13 * DAY, desc: 'Matière : DIMANCHE' };
    const after = snap([...base, saturday, sunday], now);
    expect(after.events).toHaveLength(before.events.length);
    expect(sameOnSharedWindow(before, after, now, TZ)).toBe(true);
    // A snapshot saved before this rule, with a weekend class in it, doesn't report it as removed.
    const legacy = { ...before, events: [...before.events, [t0 + 5 * DAY, t0 + 5 * DAY + HOUR, 'x'] as SnapEvent] };
    expect(sameOnSharedWindow(legacy, snap(base, now), now, TZ)).toBe(true);
  });
});

// =====================================================================================================
describe('API', () => {
  test('disabled → 503, no request to the university', async () => {
    const h = setup({ enabled: false });
    const before = hits.length;
    const res = await h.post(subBody(newHash(ics({ events: classes(MON_10H) }))));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'disabled' });
    expect((await h.put('00000000-0000-4000-8000-000000000000', null, {})).status).toBe(503);
    await h.engine.tick();
    expect(hits.length).toBe(before);
  });

  test('GET /v1/notify says whether instant mode can be offered, and on which platforms', async () => {
    const get = async (h: ReturnType<typeof setup>) => (await h.app.request('/v1/notify')).json();
    expect(await get(setup())).toEqual({ enabled: true, platforms: ['ios', 'android'] });
    expect(await get(setup({ enabled: false }))).toEqual({ enabled: false, platforms: [] });
    expect(await get(setup({ apns: null }))).toEqual({ enabled: true, platforms: ['android'] });
    expect(await get(setup({ iosBundleIds: [] }))).toEqual({ enabled: true, platforms: ['android'] });
  });

  test('validation', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const bad = async (body: unknown, field: string) => {
      const res = await h.post(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid', field });
    };
    await bad(subBody(hash, { platform: 'web' }), 'platform');
    await bad(subBody(hash, { pushToken: 'not-hex' }), 'pushToken');
    await bad(subBody(hash, { hash: 'short' }), 'hash');
    await bad(subBody(hash, { hash: '../../etc/passwd' }), 'hash');
    await bad(subBody(hash, { hash: 'https://evil.example/x' }), 'hash');
    await bad(subBody(hash, { hash: hash.toUpperCase() }), 'hash');
    await bad(subBody(hash, { hash: `def50300${hash.slice(8)}` }), 'hash');
    await bad(subBody(hash, { hash: 'def50200' + 'a'.repeat(63) }), 'hash');
    await bad(subBody(hash, { apnsEnv: 'staging' }), 'apnsEnv');
    await bad(subBody(hash, { bundleId: 'com.evil.app' }), 'bundleId');
    await bad(subBody(hash, { lang: 'fr; DROP' }), 'lang');
    await bad(subBody(hash, { appVersion: '' }), 'appVersion');
    await bad(subBody(hash, { texts: { ...TEXTS, changedBody: 'x'.repeat(201) } }), 'texts.changedBody');
    await bad(subBody(hash, { texts: { ...TEXTS, refreshTitle: 'a\u0007b' } }), 'texts.refreshTitle');
    await bad(subBody(hash, { texts: { changedTitle: 'a' } }), 'texts.changedBody');
    const { hash: _, ...noHash } = subBody(hash);
    await bad(noHash, 'hash');
    await bad([1, 2], 'body');
    // 200 characters (counted as characters, not UTF-16 units) is fine.
    expect((await h.post(subBody(hash, { texts: { ...TEXTS, changedBody: 'é'.repeat(199) + '😀' } }))).status).toBe(
      201,
    );
    expect(hitsFor(hash)).toBe(1); // invalid requests never reach the university
  });

  test('unconfigured platform → 422 platform', async () => {
    const h = setup({ fcm: null });
    const res = await h.post(
      subBody(newHash(ics({ events: classes(MON_10H) })), {
        platform: 'android',
        pushToken: androidToken(),
        apnsEnv: undefined,
        bundleId: undefined,
      }),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'platform' });
  });

  test('no iOS bundle ID configured → iOS refused (no default)', async () => {
    const h = setup({ iosBundleIds: [] });
    const res = await h.post(subBody(newHash(ics({ events: classes(MON_10H) }))));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'platform' });
    expect(h.engine.summary().configured).toEqual({ ios: false, android: true });
  });

  test('push key settings are file names in ./keys (absolute paths kept)', () => {
    expect(keyFilePath('AuthKey_ABC123.p8')).toBe(join(process.cwd(), 'keys', 'AuthKey_ABC123.p8'));
    expect(keyFilePath(' firebase.json ')).toBe(join(process.cwd(), 'keys', 'firebase.json'));
    expect(keyFilePath('/run/secrets/apns.p8')).toBe('/run/secrets/apns.p8');
    expect(keyFilePath('')).toBe('');
    expect(keyFilePath(undefined)).toBe('');
  });

  test('the feed is checked once: 422 feed / 502 upstream', async () => {
    const h = setup();
    const expectError = async (hash: string, status: number, error: string) => {
      const res = await h.post(subBody(hash));
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
    };
    await expectError(newHash(null), 422, 'feed'); // 404
    const html = newHash('<html>Erreur</html>');
    await expectError(html, 422, 'feed');
    await expectError(newHash('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'), 422, 'feed'); // no X-WR-CALDESC
    const down = newHash('');
    feeds.set(down, { status: 503 });
    await expectError(down, 502, 'upstream');
    expect(hitsFor(html)).toBe(1);
    expect(hits.find((x) => x.hash === html)!.ua).toMatch(/^BeaconServer\/\d/);
  });

  test('create: 201 with id and secret; nothing readable is stored', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const body = subBody(hash);
    const res = await h.post(body);
    expect(res.status).toBe(201);
    const out = (await res.json()) as any;
    secretsSeen.add(out.secret);
    expect(out.status).toBe('active');
    expect(out.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = h.subRow(out.id);
    expect(row.secret_sha256).toBe(createHash('sha256').update(out.secret).digest('hex'));
    const dump = JSON.stringify([
      h.db.query('SELECT * FROM notify_subscriptions').all(),
      h.db.query('SELECT * FROM notify_feeds').all(),
    ]);
    for (const secret of [
      hash,
      body.pushToken,
      out.secret,
      'L1 INFORMATIQUE',
      'INFORMATIQUE',
      'RÉSEAUX',
      'Matière',
      'Salle',
    ])
      expect(dump).not.toContain(secret);
    expect(h.feedRows()).toHaveLength(1);
  });

  test('rate limit: 5 creations / hour / IP', async () => {
    const h = setup();
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await h.post({ nope: true }, '192.0.2.1')).status);
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect((await h.post({ nope: true }, '192.0.2.2')).status).toBe(400);
  });

  test('rate limits come from the config (NOTIFY_CREATE_LIMIT, NOTIFY_MANAGE_LIMIT; 0 = no limit)', async () => {
    const h = setup({}, undefined, { createLimit: 2, manageLimit: 0 });
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await h.post({ nope: true }, '192.0.2.3')).status);
    expect(statuses).toEqual([400, 400, 429]);
    for (let i = 0; i < 70; i++)
      expect((await h.del('0f8fad5b-d9cb-469f-a165-70867728950e', null)).status).not.toBe(429);
  });

  test('cap → 503 full', async () => {
    const h = setup({ maxSubscriptions: 1 });
    await h.subscribe(newHash(ics({ events: classes(MON_10H) })));
    const res = await h.post(subBody(newHash(ics({ events: classes(MON_10H) }))));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'full' });
  });

  test('one subscription per device: the same push token replaces the old one', async () => {
    const h = setup();
    const token = iosToken();
    const a = await h.subscribe(newHash(ics({ events: classes(MON_10H), name: 'A' })), { pushToken: token });
    const b = await h.subscribe(newHash(ics({ events: classes(MON_10H), name: 'B' })), { pushToken: token });
    expect(h.subRow(a.id)).toBeNull();
    expect(h.subRow(b.id)).not.toBeNull();
    expect(h.feedRows()).toHaveLength(1);
  });

  test('PUT and DELETE need the secret; heartbeat; deletion cascade', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const { id, secret } = await h.subscribe(hash);
    const other = await h.subscribe(newHash(ics({ events: classes(MON_10H), name: 'AUTRE' })));

    expect((await h.put(id, null, {})).status).toBe(401);
    expect((await h.put(id, other.secret, {})).status).toBe(401);
    expect((await h.put(id, 'x'.repeat(43), {})).status).toBe(401);
    expect((await h.put('00000000-0000-4000-8000-000000000000', secret, {})).status).toBe(404);
    expect((await h.put('not-a-uuid', secret, {})).status).toBe(404);

    h.clock.t += DAY;
    const before = hitsFor(hash);
    const beat = await h.put(id, secret, {});
    expect(beat.status).toBe(200);
    expect(await beat.json()).toEqual({ status: 'active' });
    expect(h.subRow(id).last_seen).toBe(h.clock.t);
    // Same hash again: no request.
    expect((await h.put(id, secret, { hash, appVersion: '1.5.0', lang: 'en' })).status).toBe(200);
    expect(hitsFor(hash)).toBe(before);
    expect(h.subRow(id).app_version).toBe('1.5.0');
    expect((await h.put(id, secret, { lang: 'x' })).status).toBe(400);
    // A new hash that doesn't work: refused, nothing changes.
    const res = await h.put(id, secret, { hash: newHash(null) });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'feed' });

    expect((await h.del(id, other.secret)).status).toBe(401);
    expect((await h.del(id, secret)).status).toBe(204);
    expect((await h.del(id, secret)).status).toBe(404);
    expect(h.feedRows()).toHaveLength(1); // the other subscription's feed only
    expect((await h.del(other.id, other.secret)).status).toBe(204);
    expect(h.feedRows()).toHaveLength(0);
  });

  test('DELETE works even when the module is turned off', async () => {
    const h = setup();
    const { id, secret } = await h.subscribe(newHash(ics({ events: classes(MON_10H) })));
    const off = setup({ enabled: false }, { dataDir: h.dataDir });
    expect((await off.del(id, secret)).status).toBe(204);
  });

  test('a hash that keeps failing → refresh, one edt-refresh push, then a new hash brings it back', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const { id, secret } = await h.subscribe(hash);
    feeds.delete(hash); // now 404
    for (let i = 0; i < 6; i++) await h.tickAt(h.feedRows()[0].next_poll_at);
    expect(hitsFor(hash)).toBe(4); // validation + 3 strikes, then it stops
    expect(h.feedRows()[0].state).toBe('dead');
    expect(h.subRow(id).status).toBe('refresh');
    expect(h.sent.map((s) => s.msg)).toEqual([
      { type: 'edt-refresh', title: TEXTS.refreshTitle, body: TEXTS.refreshBody },
    ]);
    await h.tickAt(h.clock.t + HOUR);
    expect(h.sent).toHaveLength(1);

    const beat = await h.put(id, secret, {});
    expect(await beat.json()).toEqual({ status: 'refresh' });
    const fresh = newHash(ics({ events: classes(MON_10H) }));
    const res = await h.put(id, secret, { hash: fresh });
    expect(await res.json()).toEqual({ status: 'active' });
    expect(h.feedRows()).toHaveLength(1); // the dead feed was left empty and deleted
    expect(h.feedRows()[0].state).toBe('ok');
  });

  test('end of validity → refresh', async () => {
    const h = setup();
    const { id } = await h.subscribe(newHash(ics({ events: classes(MON_10H), calEnd: Date.UTC(2026, 11, 9) })));
    await h.tickAt(MON_10H + 11 * MINUTE);
    expect(h.subRow(id).status).toBe('active');
    await h.tickAt(paris(10, 10)); // X-CALEND (9 Dec, 00:00 UTC) has passed; CALDESC's "24 janvier 2027" doesn't count
    expect(h.subRow(id).status).toBe('refresh');
    expect(h.sent.map((s) => s.msg.type)).toEqual(['edt-refresh']);
  });

  test('automatic deletion: 30 days in refresh, 60 days without heartbeat', async () => {
    const h = setup();
    const expired = await h.subscribe(newHash(ics({ events: classes(MON_10H), calEnd: Date.UTC(2026, 11, 1) })));
    expect(expired.status).toBe('refresh');
    const quiet = await h.subscribe(newHash(ics({ events: classes(MON_10H), name: 'SILENCIEUX' })));
    const alive = await h.subscribe(newHash(ics({ events: classes(MON_10H), name: 'VIVANT' })));

    h.clock.t = MON_10H + 31 * DAY;
    await h.put(alive.id, alive.secret, {});
    h.engine.cleanup();
    expect(h.subRow(expired.id)).toBeNull();
    expect(h.subRow(quiet.id)).not.toBeNull();

    h.clock.t = MON_10H + 61 * DAY;
    h.engine.cleanup();
    expect(h.subRow(quiet.id)).toBeNull();
    expect(h.subRow(alive.id)).not.toBeNull();
    expect(h.feedRows()).toHaveLength(1);
  });
});

// =====================================================================================================
describe('grouping', () => {
  test('two hashes of the same timetable share one feed, polled once', async () => {
    const h = setup();
    const content = ics({ events: classes(MON_10H) });
    const h1 = newHash(content);
    const h2 = newHash(ics({ events: classes(MON_10H), stamp: '20261207T080000Z' })); // other download
    const a = await h.subscribe(h1);
    const b = await h.subscribe(h2);
    expect(h.feedRows()).toHaveLength(1);
    expect(h.subRow(a.id).feed_id).toBe(h.subRow(b.id).feed_id);

    const before = hitsFor(h1) + hitsFor(h2);
    await h.tickAt(MON_10H + 11 * MINUTE);
    await h.tickAt(MON_10H + 22 * MINUTE);
    expect(hitsFor(h1) + hitsFor(h2) - before).toBe(2); // one request per poll, not one per subscriber

    // Same name, different classes: not merged.
    await h.subscribe(newHash(ics({ events: classes(MON_10H, 'B') })));
    expect(h.feedRows()).toHaveLength(2);
  });

  test('an extra hash is re-checked once a day; diverging content is split off', async () => {
    const h = setup();
    const h1 = newHash(ics({ events: classes(MON_10H) }));
    const h2 = newHash(ics({ events: classes(MON_10H) }));
    const a = await h.subscribe(h1);
    const b = await h.subscribe(h2);
    await h.tickAt(MON_10H + 11 * MINUTE);
    const pollSub = h.feedRows()[0].poll_sub_id;
    const [extra, extraHash] = pollSub === a.id ? [b, h2] : [a, h1];

    // Within the day: no re-check.
    const n0 = hitsFor(extraHash);
    await h.tickAt(MON_10H + 3 * HOUR);
    expect(hitsFor(extraHash)).toBe(n0);

    // A day later: 1 request; the extra hash now shows another timetable's classes.
    feeds.set(extraHash, { body: ics({ events: classes(MON_10H, 'Z') }) });
    await h.tickAt(MON_10H + DAY + HOUR);
    expect(hitsFor(extraHash)).toBe(n0 + 1);
    expect(h.feedRows()).toHaveLength(1); // one divergence isn't enough
    await h.tickAt(MON_10H + DAY + 2 * HOUR + MINUTE);
    expect(hitsFor(extraHash)).toBe(n0 + 2);
    expect(h.feedRows()).toHaveLength(2);
    expect(h.subRow(extra.id).feed_id).not.toBe(h.subRow(pollSub).feed_id);
    expect(h.feedRows().every((f: any) => f.poll_sub_id === null || f.state === 'ok')).toBe(true);
  });

  test('a failing hash rotates to another one of the feed', async () => {
    const h = setup();
    const h1 = newHash(ics({ events: classes(MON_10H) }));
    const h2 = newHash(ics({ events: classes(MON_10H) }));
    const a = await h.subscribe(h1);
    const b = await h.subscribe(h2);
    await h.tickAt(MON_10H + 11 * MINUTE);
    const first = h.feedRows()[0].poll_sub_id as string;
    feeds.delete(first === a.id ? h1 : h2);
    await h.tickAt(MON_10H + 22 * MINUTE); // fails, switches hash
    expect(h.feedRows()[0].poll_sub_id).toBe(first === a.id ? b.id : a.id);
    await h.tickAt(MON_10H + 24 * MINUTE);
    expect(h.feedRows()[0].last_ok_at).toBe(MON_10H + 24 * MINUTE);
    expect(h.subRow(a.id).status).toBe('active');
    expect(h.subRow(b.id).status).toBe('active');
  });
});

// =====================================================================================================
describe('notifications', () => {
  test('debounce over 2 polls, then one push; 30-minute collapse', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const { id } = await h.subscribe(hash);
    await h.tickAt(MON_10H + 11 * MINUTE);
    feeds.set(hash, { body: ics({ events: classes(MON_10H), stamp: '20261207T091100Z' }) });
    await h.tickAt(MON_10H + 22 * MINUTE);
    expect(h.feedRows()[0].pending_json).toBeNull(); // DTSTAMP only: nothing

    const moved = classes(MON_10H).map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: moved }) });
    await h.tickAt(MON_10H + 33 * MINUTE);
    expect(h.feedRows()[0].pending_json).not.toBeNull();
    expect(h.sent).toHaveLength(0);
    await h.tickAt(MON_10H + 44 * MINUTE);
    expect(h.sent.map((s) => s.msg)).toEqual([
      { type: 'edt-change', title: TEXTS.changedTitle, body: TEXTS.changedBody },
    ]);
    expect(h.subRow(id).change_due).toBe(0);

    // Flapping back and forth is never confirmed.
    feeds.set(hash, { body: ics({ events: classes(MON_10H) }) });
    await h.tickAt(MON_10H + 55 * MINUTE);
    feeds.set(hash, { body: ics({ events: moved }) });
    await h.tickAt(MON_10H + 66 * MINUTE);
    expect(h.subRow(id).change_due).toBe(0);

    // Two changes 11 min apart: the second waits for the 30 min, then both go out as one push.
    const again = moved.map((e, i) => (i === 3 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: again }) });
    await h.tickAt(MON_10H + 77 * MINUTE); // pending
    await h.tickAt(MON_10H + 88 * MINUTE); // confirmed, sent (44 min after the last push)
    expect(h.sent).toHaveLength(2);
    const third = again.map((e, i) => (i === 1 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: third }) });
    await h.tickAt(MON_10H + 99 * MINUTE);
    await h.tickAt(MON_10H + 110 * MINUTE); // confirmed, but only 22 min since the last push
    expect(h.sent).toHaveLength(2);
    expect(h.subRow(id).change_due).toBe(1);
    await h.tickAt(MON_10H + 121 * MINUTE);
    expect(h.sent).toHaveLength(3);
  });

  test('changes beyond 4 weeks are ignored', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    await h.subscribe(hash);
    feeds.set(hash, {
      body: ics({ events: [...classes(MON_10H), { start: MON_10H + 33 * DAY, desc: 'Matière : LOIN' }] }),
    });
    await h.tickAt(MON_10H + 11 * MINUTE);
    await h.tickAt(MON_10H + 22 * MINUTE);
    expect(h.feedRows()[0].pending_json).toBeNull();
    expect(h.sent).toHaveLength(0);
  });

  test('quiet hours: confirmed at night, sent once at 7:00', async () => {
    const h = setup();
    h.clock.t = paris(7, 21, 30);
    const hash = newHash(ics({ events: classes(paris(7, 21, 30)) }));
    const { id } = await h.subscribe(hash);
    const changed = classes(paris(7, 21, 30)).map((e, i) => (i === 1 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: changed }) });
    await h.tickAt(h.feedRows()[0].next_poll_at); // 22:30, hourly at night: pending
    await h.tickAt(h.feedRows()[0].next_poll_at); // 23:30: confirmed
    expect(h.subRow(id).change_due).toBe(1);
    const more = changed.map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: more }) });
    await h.tickAt(h.feedRows()[0].next_poll_at); // 00:30 pending
    await h.tickAt(h.feedRows()[0].next_poll_at); // 01:30 confirmed
    await h.tickAt(paris(8, 6, 59));
    expect(h.sent).toHaveLength(0);
    await h.tickAt(paris(8, 7, 0));
    expect(h.sent.map((s) => s.msg.type)).toEqual(['edt-change']);
    await h.tickAt(paris(8, 7, 31));
    expect(h.sent).toHaveLength(1);
  });

  test('ETag: conditional request, and a 304 confirms a pending change', async () => {
    const h = setup();
    const hash = newHash(null);
    feeds.set(hash, { body: ics({ events: classes(MON_10H) }), etag: '"v1"' });
    await h.subscribe(hash);
    await h.tickAt(MON_10H + 11 * MINUTE); // 200, stores the ETag
    await h.tickAt(MON_10H + 22 * MINUTE); // 304
    const mine = hits.filter((x) => x.hash === hash);
    expect(mine.at(-1)!.ifNoneMatch).toBe('"v1"');
    const moved = classes(MON_10H).map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: moved }), etag: '"v2"' });
    await h.tickAt(MON_10H + 33 * MINUTE); // 200 → pending
    await h.tickAt(MON_10H + 44 * MINUTE); // 304 → confirmed
    expect(hits.filter((x) => x.hash === hash).at(-1)!.ifNoneMatch).toBe('"v2"');
    expect(h.sent.map((s) => s.msg.type)).toEqual(['edt-change']);
  });
});

// =====================================================================================================
describe('detailed notifications', () => {
  const DETAILS = {
    added: '➕ {day} · Nouveau : {subject}, {time}, {room}',
    removed: '❌ {day} · Annulé ou retiré : {subject}, {time}',
    moved: '🔁 {day} · {subject} : {from} → {to}',
    more: '+{count} autres changements',
    locale: 'fr-FR',
  };
  /** Changes the feed, then polls twice (pending, confirmed) and dispatches. */
  const change = async (h: ReturnType<typeof setup>, hash: string, events: Ev[], at: number) => {
    feeds.set(hash, { body: ics({ events }) });
    await h.tickAt(at);
    await h.tickAt(at + 11 * MINUTE);
  };

  test('a move, a removal and an addition, one line each, oldest class first', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const { id } = await h.subscribe(hash, { details: DETAILS });
    expect(h.feedRows()[0].details_enc).not.toBeNull();
    const next = classes(MON_10H);
    next[2] = { ...next[2]!, start: next[2]!.start + HOUR }; // SYSTÈMES, Tue 15, 10:00 → 11:00
    next[1] = { ...next[1]!, desc: next[1]!.desc.replace('C 022', 'C 024') }; // room only
    next.splice(3, 1); // ANGLAIS, Tue 22 at 10:00: gone
    next.push({ start: MON_10H + 3 * DAY, desc: 'Matière : SOUTIEN\nSalle : S9\nType : TD\n' });
    await change(h, hash, next, MON_10H + 11 * MINUTE);
    expect(h.sent.map((s) => s.msg)).toEqual([
      {
        type: 'edt-change',
        title: TEXTS.changedTitle,
        body: [
          '🔁 Mer. 9 déc. · ALGORITHMIQUE\\, SU A : C 022 → C 024', // the fixture's own escaping
          '➕ Jeu. 10 déc. · Nouveau : SOUTIEN, 10:00, S9',
          '🔁 Mar. 15 déc. · SYSTÈMES A : 10:00 → 11:00',
          '❌ Mar. 22 déc. · Annulé ou retiré : ANGLAIS A, 10:00',
        ].join('\n'),
      },
    ]);
    expect(h.subRow(id).base_enc).toBeNull();
    // Stored encrypted only.
    const dump = JSON.stringify([h.db.query('SELECT * FROM notify_feeds').all(), h.subRow(id)]);
    for (const word of ['RÉSEAUX', 'SOUTIEN', 'ANGLAIS', 'C 024']) expect(dump).not.toContain(word);
  });

  test('changes add up while a push waits; a change undone sends nothing', async () => {
    const h = setup();
    h.clock.t = paris(7, 21, 30);
    const t0 = paris(7, 21, 30);
    const hash = newHash(ics({ events: classes(t0) }));
    const { id } = await h.subscribe(hash, { details: DETAILS });
    const moved = classes(t0).map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: moved }) });
    await h.tickAt(h.feedRows()[0].next_poll_at); // pending
    await h.tickAt(h.feedRows()[0].next_poll_at); // confirmed during quiet hours
    expect(h.subRow(id).base_enc).not.toBeNull();
    const twice = moved.map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: twice }) });
    await h.tickAt(h.feedRows()[0].next_poll_at);
    await h.tickAt(h.feedRows()[0].next_poll_at);
    await h.tickAt(paris(8, 7, 0));
    // One line from the state last notified: 21:30 → 23:30, not two moves.
    expect(h.sent.map((s) => s.msg.body)).toEqual(['🔁 Mar. 15 déc. · SYSTÈMES A : 21:30 → 23:30']);
  });

  test('a change undone before the push could go out sends nothing', async () => {
    const h = setup();
    const t0 = paris(7, 21, 30);
    h.clock.t = t0;
    const hash = newHash(ics({ events: classes(t0) }));
    const { id } = await h.subscribe(hash, { details: DETAILS });
    const poll = () => h.tickAt(h.feedRows()[0].next_poll_at);
    feeds.set(hash, {
      body: ics({ events: classes(t0).map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e)) }),
    });
    await poll();
    await poll(); // confirmed at night
    expect(h.subRow(id).change_due).toBe(1);
    feeds.set(hash, { body: ics({ events: classes(t0) }) });
    await poll();
    await poll(); // back to how it was
    await h.tickAt(paris(8, 7, 0));
    expect(h.sent).toHaveLength(0);
    expect(h.subRow(id).change_due).toBe(0);
    expect(h.subRow(id).base_enc).toBeNull();
  });

  test('too many changes: 4 lines and a count; Latin day names; generic without details', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const latin = await h.subscribe(hash, {
      details: {
        ...DETAILS,
        locale: 'la',
        weekdays: ['Sol.', 'Lun.', 'Mart.', 'Merc.', 'Iov.', 'Ven.', 'Sat.'],
        months: ['Ian.', 'Feb.', 'Mart.', 'Apr.', 'Mai.', 'Iun.', 'Iul.', 'Aug.', 'Sept.', 'Oct.', 'Nov.', 'Dec.'],
      },
    });
    const plain = await h.subscribe(hash);
    // Weekdays only (weekend classes are never notified).
    const extra = [1, 2, 3, 4, 7, 8].map((d) => ({
      start: MON_10H + d * DAY + 4 * HOUR,
      desc: `Matière : EXTRA ${d}`,
    }));
    await change(h, hash, [...classes(MON_10H), ...extra], MON_10H + 11 * MINUTE);
    const bodies = new Map(h.sent.map((s) => [s.target.token, s.msg.body]));
    const lines = [...bodies.values()].find((b) => b.includes('EXTRA'))!.split('\n');
    expect(lines).toEqual([
      '➕ Mart. 8 Dec. · Nouveau : EXTRA 1, 14:00, —',
      '➕ Merc. 9 Dec. · Nouveau : EXTRA 2, 14:00, —',
      '➕ Iov. 10 Dec. · Nouveau : EXTRA 3, 14:00, —',
      '➕ Ven. 11 Dec. · Nouveau : EXTRA 4, 14:00, —',
      '+2 autres changements',
    ]);
    expect([...bodies.values()]).toContain(TEXTS.changedBody);
    expect(h.sent).toHaveLength(2);
    expect(h.subRow(latin.id)).toBeTruthy();
    expect(h.subRow(plain.id)).toBeTruthy();
  });

  test('details on and off: the feed keeps readable info only while someone wants it', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const { id, secret } = await h.subscribe(hash);
    expect(h.feedRows()[0].details_enc).toBeNull();
    expect((await h.put(id, secret, { details: DETAILS })).status).toBe(200);
    await h.tickAt(MON_10H + 11 * MINUTE);
    expect(h.feedRows()[0].details_enc).not.toBeNull();
    expect((await h.put(id, secret, { details: null })).status).toBe(200);
    expect(h.feedRows()[0].details_enc).toBeNull();
    expect(h.subRow(id).details_json).toBeNull();
  });

  test('validation of details', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const bad = async (details: unknown, field: string) => {
      const res = await h.post(subBody(hash, { details }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid', field });
    };
    await bad('x', 'details');
    await bad({ ...DETAILS, added: '' }, 'details.added');
    await bad({ ...DETAILS, more: 'a\nb' }, 'details.more');
    await bad({ ...DETAILS, moved: 'x'.repeat(201) }, 'details.moved');
    await bad({ ...DETAILS, locale: 'fr FR' }, 'details.locale');
    await bad({ ...DETAILS, weekdays: ['a'] }, 'details.weekdays');
    await bad({ ...DETAILS, months: Array(12).fill('') }, 'details.months');
    expect((await h.post(subBody(hash, { details: null }))).status).toBe(201);
  });
});

// =====================================================================================================
describe('poller', () => {
  test('an export without ETag / Last-Modified (the real one): full download at the normal cadence, no error', async () => {
    const h = setup();
    const hash = newHash(null);
    // What the real export answers: 200, text/plain, no validators.
    feeds.set(hash, { body: ics({ events: classes(MON_10H) }), contentType: 'text/plain;charset=UTF-8' });
    await h.subscribe(hash);
    for (const minutes of [11, 22, 33]) {
      await h.tickAt(MON_10H + minutes * MINUTE);
      expect(h.feedRows()[0].next_poll_at - h.clock.t).toBe(10 * MINUTE);
    }
    expect(hits.filter((x) => x.hash === hash).map((x) => x.ifNoneMatch)).toEqual([null, null, null, null]);
    const s = h.engine.summary();
    expect(s.requests24h).toEqual({ total: 4, failed: 0, errorRate: 0 });
    expect(s.lastOkPollAt).toBe(MON_10H + 33 * MINUTE);
    expect(s.pause.paused).toBe(false);
    expect(h.feedRows()[0].failures).toBe(0);
    // A change is still confirmed by the second identical 200, with no 304 involved.
    const moved = classes(MON_10H).map((e, i) => (i === 2 ? { ...e, start: e.start + HOUR } : e));
    feeds.set(hash, { body: ics({ events: moved }), contentType: 'text/plain;charset=UTF-8' });
    await h.tickAt(MON_10H + 44 * MINUTE);
    await h.tickAt(MON_10H + 55 * MINUTE);
    expect(h.sent.map((x) => x.msg.type)).toEqual(['edt-change']);
  });

  test('cadence: 10 min on weekdays 7–20, hourly otherwise, ±20 % jitter', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    await h.subscribe(hash);
    const feedId = h.feedRows()[0].id;
    const delayAt = async (t: number, r = 0.5) => {
      h.clock.t = t;
      h.rand.v = r;
      await h.engine.pollFeed(feedId);
      return (h.feedRows()[0].next_poll_at - t) / MINUTE;
    };
    expect(await delayAt(paris(8, 10))).toBe(10); // Tuesday 10:00
    expect(await delayAt(paris(8, 19, 59))).toBe(10);
    expect(await delayAt(paris(8, 20, 0))).toBe(60);
    expect(await delayAt(paris(9, 6, 59))).toBe(60);
    expect(await delayAt(paris(12, 10))).toBe(60); // Saturday
    expect(await delayAt(paris(13, 15))).toBe(60); // Sunday
    expect(await delayAt(paris(14, 10), 0)).toBe(8);
    expect(await delayAt(paris(14, 10), 0.999)).toBeCloseTo(12, 1);
  });

  test('exponential backoff on errors, up to 6 h', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    await h.subscribe(hash);
    feeds.set(hash, { status: 500 });
    const feedId = h.feedRows()[0].id;
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      h.engine.setAdminPause(false); // keep the watchdog out of this test
      await h.engine.pollFeed(feedId);
      delays.push((h.feedRows()[0].next_poll_at - h.clock.t) / MINUTE);
    }
    expect(delays).toEqual([10, 20, 40, 80, 160, 320, 360, 360]);
    feeds.set(hash, { body: ics({ events: classes(MON_10H) }) });
    await h.engine.pollFeed(feedId);
    expect(h.feedRows()[0].failures).toBe(0);
  });

  test('watchdog: more than half failing → everything paused 30 min', async () => {
    const h = setup();
    const hashes: string[] = [];
    for (let i = 0; i < 10; i++) {
      const hash = newHash(ics({ events: classes(MON_10H), name: `GROUPE ${i}` }));
      hashes.push(hash);
      await h.subscribe(hash);
    }
    for (const x of hashes) feeds.set(x, { status: 500 });
    const count = () => hashes.reduce((n, x) => n + hitsFor(x), 0);
    const before = count();
    await h.tickAt(MON_10H + 11 * MINUTE);
    expect(count() - before).toBeLessThan(10);
    const s = h.engine.summary();
    expect(s.pause.paused).toBe(true);
    expect(s.pause.reason).toContain('failed');
    const during = count();
    await h.tickAt(MON_10H + 40 * MINUTE);
    expect(count()).toBe(during);
    // Subscriptions are refused while paused (no request).
    const res = await h.post(subBody(newHash(ics({ events: classes(MON_10H) }))));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'paused' });
    await h.tickAt(MON_10H + 42 * MINUTE);
    expect(count()).toBeGreaterThan(during);
  });

  test('a 429 pauses at once', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    await h.subscribe(hash);
    feeds.set(hash, { status: 429 });
    await h.tickAt(MON_10H + 11 * MINUTE);
    expect(h.engine.summary().pause.reason).toContain('429');
  });

  test('the dashboard switch pauses polling', async () => {
    const h = setup();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    await h.subscribe(hash);
    h.engine.setAdminPause(true);
    const n = hitsFor(hash);
    await h.tickAt(MON_10H + 11 * MINUTE);
    expect(hitsFor(hash)).toBe(n);
    h.engine.setAdminPause(false);
    await h.tickAt(MON_10H + 12 * MINUTE);
    expect(hitsFor(hash)).toBe(n + 1);
  });

  test('concurrency limit and 250 ms between requests', async () => {
    const h = setup({ concurrency: 3, minSpacingMs: 250 });
    const hashes: string[] = [];
    for (let i = 0; i < 7; i++) {
      const hash = newHash(ics({ events: classes(MON_10H), name: `CONC ${i}` }));
      hashes.push(hash);
      await h.subscribe(hash);
    }
    delayMs = 600;
    maxActive = 0;
    const start = hits.length;
    try {
      await h.tickAt(MON_10H + 11 * MINUTE);
    } finally {
      delayMs = 0;
    }
    const mine = hits.slice(start);
    expect(mine).toHaveLength(7);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < mine.length; i++) expect(mine[i]!.at - mine[i - 1]!.at).toBeGreaterThanOrEqual(240);
  }, 15_000);

  test('Gate: never more than `concurrency` at once', async () => {
    const gate = new Gate(2, 0);
    let now = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        gate.run(async () => {
          peak = Math.max(peak, ++now);
          await Bun.sleep(20);
          now--;
        }),
      ),
    );
    expect(peak).toBe(2);
  });
});

// =====================================================================================================
describe('push (fake APNs and FCM servers)', () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const verifyJwt = (jwt: string, key: KeyObject, alg: 'ES256' | 'RS256') => {
    const [h, c, s] = jwt.split('.');
    const ok = verify(
      'sha256',
      Buffer.from(`${h}.${c}`),
      alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key,
      Buffer.from(s!, 'base64url'),
    );
    return {
      ok,
      header: JSON.parse(Buffer.from(h!, 'base64url').toString()),
      claims: JSON.parse(Buffer.from(c!, 'base64url').toString()),
    };
  };

  // APNs over cleartext HTTP/2.
  const apnsRequests: { headers: http2.IncomingHttpHeaders; body: any }[] = [];
  const apnsServer = http2.createServer();
  apnsServer.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (d: string) => (data += d));
    stream.on('end', () => {
      apnsRequests.push({ headers, body: JSON.parse(data) });
      const token = String(headers[':path']).split('/').pop()!;
      const jwt = verifyJwt(String(headers.authorization).replace(/^bearer /, ''), ec.publicKey, 'ES256');
      if (!jwt.ok || jwt.header.kid !== 'KEY1234567' || jwt.claims.iss !== 'TEAM123456') {
        stream.respond({ ':status': 403 });
        return stream.end(JSON.stringify({ reason: 'InvalidProviderToken' }));
      }
      if (token.startsWith('beef')) return; // never answers
      if (token.startsWith('dead')) {
        stream.respond({ ':status': 410 });
        return stream.end(JSON.stringify({ reason: 'Unregistered' }));
      }
      stream.respond({ ':status': 200, 'apns-id': 'x' });
      stream.end();
    });
  });

  // FCM + OAuth token endpoint.
  const fcmRequests: { auth: string | null; body: any }[] = [];
  let tokenRequests = 0;
  const flaky = new Set<string>();
  const fcmServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/token') {
        tokenRequests++;
        const form = new URLSearchParams(await req.text());
        const jwt = verifyJwt(form.get('assertion')!, rsa.publicKey, 'RS256');
        if (
          !jwt.ok ||
          form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' ||
          jwt.claims.iss !== 'push@demo.iam.gserviceaccount.com'
        )
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        expect(jwt.claims.scope).toBe('https://www.googleapis.com/auth/firebase.messaging');
        return Response.json({ access_token: 'access-1', expires_in: 3600 });
      }
      if (url.pathname === '/v1/projects/demo-project/messages:send') {
        const body = (await req.json()) as any;
        fcmRequests.push({ auth: req.headers.get('authorization'), body });
        const token: string = body.message.token;
        if (token.startsWith('dead'))
          return Response.json(
            {
              error: {
                code: 404,
                status: 'NOT_FOUND',
                details: [
                  { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' },
                ],
              },
            },
            { status: 404 },
          );
        if (token.startsWith('badarg'))
          return Response.json(
            {
              error: {
                code: 400,
                status: 'INVALID_ARGUMENT',
                message: 'The registration token is not a valid FCM registration token',
              },
            },
            { status: 400 },
          );
        if (token.startsWith('flaky') && !flaky.has(token)) {
          flaky.add(token);
          return Response.json({ error: { code: 503, status: 'UNAVAILABLE' } }, { status: 503 });
        }
        return Response.json({ name: 'projects/demo-project/messages/1' });
      }
      return new Response('?', { status: 404 });
    },
  });

  let apnsUrl = '';
  beforeAll(async () => {
    await new Promise<void>((r) => apnsServer.listen(0, '127.0.0.1', r));
    apnsUrl = `http://127.0.0.1:${(apnsServer.address() as any).port}`;
  });
  const senders: { close(): void }[] = [];
  afterAll(() => {
    for (const s of senders) s.close();
    apnsServer.close();
    void fcmServer.stop(true);
  });

  const harness = () => {
    const apns = new Apns({
      keyPem: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      keyId: 'KEY1234567',
      teamId: 'TEAM123456',
      hosts: { production: apnsUrl, sandbox: apnsUrl },
      retryDelays: [0, 0],
    });
    const fcm = new Fcm({
      serviceAccount: {
        project_id: 'demo-project',
        client_email: 'push@demo.iam.gserviceaccount.com',
        private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      },
      tokenUrl: `http://127.0.0.1:${fcmServer.port}/token`,
      sendBaseUrl: `http://127.0.0.1:${fcmServer.port}`,
      retryDelays: [0, 0],
    });
    senders.push(apns, fcm);
    const h = setup({ apns, fcm });
    const due = (id: string) => h.db.query('UPDATE notify_subscriptions SET change_due = 1 WHERE id = ?').run(id);
    return { h, due };
  };

  test('APNs: headers, payload, ES256 token; a dead token deletes the subscription', async () => {
    const { h, due } = harness();
    const hash = newHash(ics({ events: classes(MON_10H) }));
    const token = iosToken();
    const ok = await h.subscribe(hash, { pushToken: token });
    const deadToken = `dead${iosToken().slice(4)}`;
    secretsSeen.add(deadToken);
    const dead = await h.subscribe(newHash(ics({ events: classes(MON_10H) })), {
      pushToken: deadToken,
      apnsEnv: 'production',
      bundleId: 'com.geoffreygx.beacon-au',
    });
    due(ok.id);
    due(dead.id);
    await h.engine.dispatch();

    const req = apnsRequests.find((r) => r.headers[':path'] === `/3/device/${token}`)!;
    expect(req.headers[':method']).toBe('POST');
    expect(req.headers['apns-topic']).toBe('com.geoffreygx.beacon-au.dev');
    expect(req.headers['apns-push-type']).toBe('alert');
    expect(req.headers['apns-priority']).toBe('10');
    expect(req.headers['apns-collapse-id']).toBe('edt-change');
    expect(req.body).toEqual({
      aps: {
        alert: { title: TEXTS.changedTitle, body: TEXTS.changedBody },
        sound: 'default',
        'thread-id': 'timetable',
      },
      type: 'edt-change',
    });
    expect(h.subRow(ok.id).change_due).toBe(0);
    expect(h.subRow(dead.id)).toBeNull();
    expect(h.engine.summary().pushes24h).toEqual({ sent: 1, failed: 1 });
  });

  test("dashboard test notification: one push, Apple's / Google's answer, nothing stored", async () => {
    const { h } = harness();
    const msg = { type: 'edt-refresh', title: 'Test', body: 'Hello' };
    const iosOk = iosToken();
    const iosDead = `dead${iosToken().slice(4)}`;
    for (const t of [iosOk, iosDead]) secretsSeen.add(t);

    // Pasted the way Xcode prints it.
    const sent = await h.engine.testPush({
      platform: 'ios',
      pushToken: `<${iosOk.slice(0, 8)} ${iosOk.slice(8)}>`,
      bundleId: 'com.geoffreygx.beacon-au',
      apnsEnv: 'sandbox',
      ...msg,
    });
    expect(sent).toEqual({ status: 200, body: { result: 'ok', detail: 'HTTP 200' } });
    const req = apnsRequests.find((r) => r.headers[':path'] === `/3/device/${iosOk}`)!;
    expect(req.headers['apns-topic']).toBe('com.geoffreygx.beacon-au');
    expect(req.body.type).toBe('edt-refresh');
    expect(req.body.aps.alert).toEqual({ title: 'Test', body: 'Hello' });

    const dead = await h.engine.testPush({ platform: 'ios', pushToken: iosDead, apnsEnv: 'production', ...msg });
    expect(dead.body).toEqual({ result: 'dead', detail: 'HTTP 410 Unregistered' });

    const android = await h.engine.testPush({ platform: 'android', pushToken: androidToken('badarg'), ...msg });
    expect(android.body).toEqual({
      result: 'dead',
      detail: 'HTTP 400 INVALID_ARGUMENT The registration token is not a valid FCM registration token',
    });
    expect((await h.engine.testPush({ platform: 'android', pushToken: androidToken('fine'), ...msg })).body).toEqual({
      result: 'ok',
      detail: 'HTTP 200',
    });

    // Nothing stored, not counted as a real push.
    expect(h.db.query('SELECT COUNT(*) AS n FROM notify_subscriptions').get()).toEqual({ n: 0 });
    expect(h.engine.summary().pushes24h).toEqual({ sent: 0, failed: 0 });
  });

  test('dashboard test notification: validation, unconfigured platform, admin route', async () => {
    const h = setup({ apns: null });
    const msg = {
      platform: 'ios',
      pushToken: iosToken(),
      apnsEnv: 'sandbox',
      type: 'edt-change',
      title: 'T',
      body: 'B',
    };
    const send = (patch: Record<string, unknown>) => h.engine.testPush({ ...msg, ...patch });
    expect((await send({})).status).toBe(422);
    expect((await send({ platform: 'android', pushToken: 'short' })).body).toEqual({ error: 'Invalid pushToken' });
    expect((await send({ bundleId: 'com.other.app' })).body).toEqual({ error: 'Invalid bundleId' });
    expect((await send({ type: 'other' })).body).toEqual({ error: 'Invalid type' });
    expect((await send({ title: 'a\u0000b' })).body).toEqual({ error: 'Invalid title' });
    expect((await send({ body: 'x'.repeat(201) })).body).toEqual({ error: 'Invalid body' });
    expect((await h.engine.testPush(null)).status).toBe(400);
    // Admin only.
    const res = await h.app.request('/admin/api/notify/test-push', { method: 'POST', body: JSON.stringify(msg) });
    expect(res.status).toBe(401);
  });

  test('APNs: a server that never answers times out (retry), it does not hang', async () => {
    const apns = new Apns({
      keyPem: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      keyId: 'KEY1234567',
      teamId: 'TEAM123456',
      hosts: { production: apnsUrl, sandbox: apnsUrl },
      retryDelays: [],
      timeoutMs: 200,
    });
    senders.push(apns);
    const started = performance.now();
    const result = await apns.send(
      { platform: 'ios', token: `beef${'0'.repeat(60)}`, apnsEnv: 'sandbox', bundleId: 'com.geoffreygx.beacon-au.dev' },
      { type: 'edt-change', title: 't', body: 'b' },
    );
    expect(result).toBe('retry');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('FCM: OAuth (RS256, cached), payload, retry, dead tokens', async () => {
    const tokenRequestsBefore = tokenRequests;
    const { h, due } = harness();
    const android = (pushToken: string) => ({
      platform: 'android',
      pushToken,
      apnsEnv: undefined,
      bundleId: undefined,
    });
    const token = androidToken();
    const subs = {
      ok: await h.subscribe(newHash(ics({ events: classes(MON_10H) })), android(token)),
      flaky: await h.subscribe(newHash(ics({ events: classes(MON_10H) })), android(androidToken('flaky'))),
      dead: await h.subscribe(newHash(ics({ events: classes(MON_10H) })), android(androidToken('dead'))),
      badarg: await h.subscribe(newHash(ics({ events: classes(MON_10H) })), android(androidToken('badarg'))),
    };
    for (const s of Object.values(subs)) due(s.id);
    await h.engine.dispatch();

    expect(tokenRequests - tokenRequestsBefore).toBe(1);
    const req = fcmRequests.find((r) => r.body.message.token === token)!;
    expect(req.auth).toBe('Bearer access-1');
    expect(req.body).toEqual({
      message: {
        token,
        notification: { title: TEXTS.changedTitle, body: TEXTS.changedBody },
        data: { type: 'edt-change' },
        android: { priority: 'HIGH', collapse_key: 'edt-change', notification: { channel_id: 'timetable' } },
      },
    });
    expect(h.subRow(subs.ok.id).change_due).toBe(0);
    expect(h.subRow(subs.flaky.id).change_due).toBe(0); // 503 then retried
    expect(h.subRow(subs.dead.id)).toBeNull();
    expect(h.subRow(subs.badarg.id)).toBeNull();
  });
});

// =====================================================================================================
describe('privacy', () => {
  test('no hash, push token or secret ever appears in the logs', () => {
    expect(logs.length).toBeGreaterThan(0);
    const all = logs.join('\n');
    expect(secretsSeen.size).toBeGreaterThan(10);
    for (const s of secretsSeen) expect(all).not.toContain(s);
    expect(all).not.toContain('tdoption');
  });
});
