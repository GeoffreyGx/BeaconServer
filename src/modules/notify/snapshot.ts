// What the server keeps of a timetable: for the next 4 weeks, each class's start, end and a digest
// of its title, sorted. No readable content. Changes are detected by comparing two snapshots on the
// window they share, ignoring classes that have already started.
import { createHash } from 'node:crypto';
import type { IcsEvent } from './ics';
import { DAY, zonedParts } from './time';

export const WINDOW_MS = 28 * DAY;

/** [start ms, end ms, digest of the title]. */
export type SnapEvent = [number, number, string];
export type Snapshot = { at: number; events: SnapEvent[] };

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** 128 bits are plenty to tell titles apart. */
export const titleDigest = (title: string) => sha256(title).slice(0, 32);

/** Same rule as the app's normalizeSearch (src/lib/events.ts): lowercase, no accents, no spaces. */
export const normalizeSearch = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, '');

/**
 * Holidays ("Férié", isHoliday in the app) and travel times ("Temps de déplacement", isTravelTime)
 * aren't classes. The app tests the title; the summary is tested too in case the export puts the
 * marker only there.
 */
export function isIgnored(e: Pick<IcsEvent, 'title' | 'summary'>) {
  return [e.title, e.summary].some((t) => {
    const n = normalizeSearch(t);
    return n.startsWith('ferie') || n.includes('tempsdedeplacement');
  });
}

/**
 * Starts on a Saturday or Sunday (local time): the university is closed then, so these are mistakes of
 * the planning software, never notified (like the app's isWeekendEvent). Also applied to snapshots
 * saved before this rule, so they don't report those classes as removed.
 */
export function onWeekend(start: number, timeZone: string) {
  const day = zonedParts(start, timeZone).weekday;
  return day === 0 || day === 6;
}

/** Normalized timetable name, hashed (the only form in which it's stored). */
export const nameDigest = (name: string) => sha256(name.normalize('NFC').replace(/\s+/g, ' ').trim());

const cmp = (a: SnapEvent, b: SnapEvent) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);

/** Classes starting in [now, now + 4 weeks), holidays, travel times and weekend classes left out. */
export function toSnapshot(events: IcsEvent[], now: number, timeZone: string): Snapshot {
  const list: SnapEvent[] = events
    .filter((e) => e.start >= now && e.start < now + WINDOW_MS && !isIgnored(e) && !onWeekend(e.start, timeZone))
    .map((e) => [e.start, e.end, titleDigest(e.title)]);
  return { at: now, events: list.sort(cmp) };
}

/**
 * Whether two snapshots hold the same classes (as multisets) on the window they share:
 * [now, min(a.at, b.at, now) + 4 weeks). Classes that have started are ignored, so the window
 * moving forward is never a change, and nothing beyond 4 weeks (or on a weekend) counts.
 */
export function sameOnSharedWindow(a: Snapshot, b: Snapshot, now: number, timeZone: string) {
  const end = Math.min(a.at, b.at, now) + WINDOW_MS;
  const pick = (s: Snapshot) =>
    s.events.filter(([start]) => start >= now && start < end && !onWeekend(start, timeZone));
  const x = pick(a);
  const y = pick(b);
  return x.length === y.length && x.every((e, i) => cmp(e, y[i]!) === 0);
}

export function parseSnapshot(json: string | null): Snapshot | null {
  if (!json) return null;
  try {
    const s = JSON.parse(json) as Snapshot;
    return typeof s?.at === 'number' && Array.isArray(s.events) ? s : null;
  } catch {
    return null;
  }
}
