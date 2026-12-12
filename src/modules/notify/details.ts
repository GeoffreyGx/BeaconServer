// Detailed change notifications: what a push says when the app asked for details (`details` in the
// subscription) instead of the generic text. Pure logic, no storage, no network.
//
// The feed's snapshot only has [start, end, digest of the title]; the readable part of each class
// (subject, room, group: `ClassInfo`) is kept next to it, encrypted, only for feeds that have a
// subscription asking for details (engine.ts). When a change is confirmed, each such subscription
// keeps the state it was last notified about (`Base`), so the push describes the net change since
// then, however many confirmations happened during quiet hours or the 30-min collapse.
//
// The diff mirrors the app's (Beacon src/lib/edtDiff.ts, diffEvents on the ICS export): unchanged
// classes, then pairs of the same subject + group less than a week apart (moved: other time or room),
// then whatever is left was removed or added. Cancelled classes are absent from the export, so a
// cancellation is a removal. The lines are built from templates the app sends, already translated
// (the same texts as its change history, with an emoji in front).
import type { IcsEvent } from './ics';
import { onWeekend, WINDOW_MS, type SnapEvent, type Snapshot } from './snapshot';
import { DAY, zonedParts } from './time';

/** [subject, room, group] of a class, read from its title like the app does. */
export type ClassInfo = [string, string, string];
/** Title digest → readable info. */
export type InfoMap = Record<string, ClassInfo>;
/** What a subscription was last notified about: the old reference with its readable info. */
export type Base = Snapshot & { info: InfoMap };

export type DetailTexts = {
  /** Placeholders: {day} {time} {subject} {room}. */
  added: string;
  /** Placeholders: {day} {time} {subject} {room}. */
  removed: string;
  /** Placeholders: {day} {subject} {from} {to}. */
  moved: string;
  /** Last line when there are too many changes. Placeholder: {count} (always ≥ 2). */
  more: string;
  /** BCP 47 locale for the day labels ("Lun. 9 nov."). */
  locale: string;
  /** Short weekday (Sunday first) and month names, for languages Intl doesn't know (Latin…). */
  weekdays?: string[];
  months?: string[];
};

/** A class reappearing further away than this is a removal plus an addition, not a move. */
const MAX_MOVE_MS = 7 * DAY;
/** Lines in one push: all of them up to this, else one less and a "+N more" line. */
export const MAX_LINES = 5;
const MAX_FIELD = 80;
const MAX_LINE = 200;

const clip = (s: string, max: number) => ([...s].length > max ? `${[...s].slice(0, max - 1).join('')}…` : s);

/** "Key : value" lines of a title (same rule as the app's parseTitle). */
function fields(title: string) {
  return title
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(' : ');
      return i === -1 ? { key: line, value: '' } : { key: line.slice(0, i), value: line.slice(i + 3) };
    });
}

export function classInfo(title: string): ClassInfo {
  const f = fields(title);
  const get = (...keys: string[]) => f.find((x) => keys.includes(x.key))?.value;
  const subject = get('Matière') ?? title.split('\n')[0] ?? '';
  return [
    clip(subject.trim(), MAX_FIELD),
    clip(get('Salle', 'Salles') ?? '', MAX_FIELD),
    clip(get('TD', 'Promotion', 'Promotions') ?? '', MAX_FIELD),
  ];
}

export type Change =
  { kind: 'added' | 'removed'; event: SnapEvent } | { kind: 'moved'; before: SnapEvent; after: SnapEvent };

/**
 * Net changes from `base` to `ref` among classes that haven't started, on the window both cover
 * (weekend classes left out).
 * null when a class has no readable info (then the push stays generic).
 */
export function diffDetails(
  base: Base,
  ref: Snapshot,
  refInfo: InfoMap,
  now: number,
  timeZone: string,
): Change[] | null {
  const end = Math.min(base.at, ref.at, now) + WINDOW_MS;
  const inRange = (e: SnapEvent) => e[0] >= now && e[0] < end && !onWeekend(e[0], timeZone);
  let old = base.events.filter(inRange);
  let next = ref.events.filter(inRange);
  const info = (e: SnapEvent, map: InfoMap) => map[e[2]] ?? null;
  if (old.some((e) => !info(e, base.info)) || next.some((e) => !info(e, refInfo))) return null;
  const oldInfo = (e: SnapEvent) => info(e, base.info)!;
  const newInfo = (e: SnapEvent) => info(e, refInfo)!;

  // 1. Unchanged classes.
  const unchanged = new Set<SnapEvent>();
  for (const n of next) {
    const o = old.find((o) => !unchanged.has(o) && o[0] === n[0] && o[1] === n[1] && o[2] === n[2]);
    if (o) {
      unchanged.add(o);
      unchanged.add(n);
    }
  }
  old = old.filter((e) => !unchanged.has(e));
  next = next.filter((e) => !unchanged.has(e));

  // 2. Same subject + group less than a week apart, closest first.
  const changes: Change[] = [];
  const key = (i: ClassInfo) => `${i[0]}|${i[2]}`;
  const pairs: [SnapEvent, SnapEvent, number][] = [];
  for (const o of old)
    for (const n of next) {
      const gap = Math.abs(o[0] - n[0]);
      if (key(oldInfo(o)) === key(newInfo(n)) && gap < MAX_MOVE_MS) pairs.push([o, n, gap]);
    }
  pairs.sort((a, b) => a[2] - b[2]);
  const paired = new Set<SnapEvent>();
  for (const [o, n] of pairs) {
    if (paired.has(o) || paired.has(n)) continue;
    paired.add(o);
    paired.add(n);
    if (o[0] !== n[0] || o[1] !== n[1] || oldInfo(o)[1] !== newInfo(n)[1])
      changes.push({ kind: 'moved', before: o, after: n });
    // Otherwise only details changed (teacher…): not worth a line.
  }

  // 3. Whatever is left disappeared or appeared.
  for (const o of old) if (!paired.has(o)) changes.push({ kind: 'removed', event: o });
  for (const n of next) if (!paired.has(n)) changes.push({ kind: 'added', event: n });

  const start = (c: Change) => (c.kind === 'moved' ? c.after[0] : c.event[0]);
  return changes.sort((a, b) => start(a) - start(b));
}

// ---- Text -------------------------------------------------------------------------------------

const fill = (template: string, params: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => params[k] ?? m);

const formatters = new Map<string, Intl.DateTimeFormat>();
function dayFormatter(locale: string, timeZone: string) {
  const key = `${locale}|${timeZone}`;
  let f = formatters.get(key);
  if (!f) {
    const options = { timeZone, weekday: 'short', day: 'numeric', month: 'short' } as const;
    try {
      f = new Intl.DateTimeFormat(locale, options);
    } catch {
      f = new Intl.DateTimeFormat('fr', options);
    }
    formatters.set(key, f);
  }
  return f;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Text builders for one subscription's language. */
export function formatter(texts: DetailTexts, timeZone: string) {
  const day = (ms: number) => {
    if (texts.weekdays?.length === 7 && texts.months?.length === 12) {
      const p = zonedParts(ms, timeZone);
      return `${texts.weekdays[p.weekday]} ${p.day} ${texts.months[p.month - 1]}`;
    }
    const s = dayFormatter(texts.locale, timeZone).format(ms);
    return s.charAt(0).toLocaleUpperCase(texts.locale) + s.slice(1);
  };
  const time = (ms: number) => {
    const p = zonedParts(ms, timeZone);
    return `${pad(p.hour)}:${pad(p.minute)}`;
  };
  const dayKey = (ms: number) => {
    const p = zonedParts(ms, timeZone);
    return `${p.year}-${p.month}-${p.day}`;
  };
  return { day, time, dayKey };
}

/** The push body: one line per change (at most MAX_LINES), oldest class first. */
export function describeChanges(
  changes: Change[],
  baseInfo: InfoMap,
  refInfo: InfoMap,
  texts: DetailTexts,
  timeZone: string,
): string {
  const f = formatter(texts, timeZone);
  const line = (c: Change) => {
    if (c.kind !== 'moved') {
      const [subject, room] = (c.kind === 'added' ? refInfo : baseInfo)[c.event[2]]!;
      return fill(texts[c.kind], { day: f.day(c.event[0]), time: f.time(c.event[0]), subject, room: room || '—' });
    }
    const [, oldRoom] = baseInfo[c.before[2]]!;
    const [subject, newRoom] = refInfo[c.after[2]]!;
    const timeChanged = c.before[0] !== c.after[0] || c.before[1] !== c.after[1];
    const otherDay = f.dayKey(c.before[0]) !== f.dayKey(c.after[0]);
    const side = (e: SnapEvent, room: string) =>
      [
        timeChanged ? (otherDay ? `${f.day(e[0])} ${f.time(e[0])}` : f.time(e[0])) : null,
        oldRoom !== newRoom ? room || '—' : null,
      ]
        .filter(Boolean)
        .join(' · ');
    return fill(texts.moved, {
      day: f.day(c.after[0]),
      subject,
      from: side(c.before, oldRoom),
      to: side(c.after, newRoom),
    });
  };
  const shown = changes.length <= MAX_LINES ? changes : changes.slice(0, MAX_LINES - 1);
  const lines = shown.map((c) => clip(line(c), MAX_LINE));
  if (shown.length < changes.length) lines.push(fill(texts.more, { count: String(changes.length - shown.length) }));
  return lines.join('\n');
}

/** Readable info of the classes whose digest is in `digests`, from a parsed export. */
export function infoOf(events: IcsEvent[], digests: Set<string>, digest: (title: string) => string): InfoMap {
  const map: InfoMap = {};
  for (const e of events) {
    const d = digest(e.title);
    if (digests.has(d) && !map[d]) map[d] = classInfo(e.title);
  }
  return map;
}
