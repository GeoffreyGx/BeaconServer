// Parser for the university's ICS timetable export (HP / INDEX ÉDUCATION), only as far as the
// notify module needs: events (start, end, title), the timetable name (X-WR-CALDESC) and the
// validity period (X-CALSTART / X-CALEND, UTC, the same fields the app reads; the French date in
// X-WR-CALDESC is only a fallback). RFC 5545 folding and text escaping are handled (LF or CRLF,
// with or without a BOM, as the export sends LF); RRULE is not (the export lists
// every class as its own event).
import { isValidTimeZone, zonedToUtc } from './time';

export type IcsEvent = {
  start: number;
  end: number;
  /** Unescaped DESCRIPTION: the same text as the `title` of the JSON API. SUMMARY if there's none. */
  title: string;
  summary: string;
};

export type Calendar = {
  /** Unescaped X-WR-CALDESC, null if missing. */
  caldesc: string | null;
  /** Timetable name: the part of CALDESC before "généré", whitespace collapsed. */
  name: string | null;
  /** Start of validity: X-CALSTART, null if missing. */
  validFrom: number | null;
  /**
   * End of validity: X-CALEND (as the app uses it); if missing, midnight after the "au <date>" day
   * of CALDESC; null if neither is there.
   */
  validUntil: number | null;
  events: IcsEvent[];
};

type Prop = { name: string; params: Record<string, string>; value: string };

/** RFC 5545 §3.1: a line starting with a space or a tab continues the previous one. */
export function unfold(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n');
}

/** RFC 5545 §3.3.11: \\ \; \, \n (or \N). */
export function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

function parseLine(line: string): Prop | null {
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ':' && !inQuote) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const [name = '', ...rawParams] = line.slice(0, colon).split(';');
  const params: Record<string, string> = {};
  for (const p of rawParams) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

const DATE_RE = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/;

/** DATE-TIME (UTC, TZID or floating) or DATE value → UTC ms. Local times are read in `timeZone`. */
function parseDate(prop: Prop, timeZone: string): number | null {
  const m = DATE_RE.exec(prop.value.trim());
  if (!m) return null;
  const n = m.slice(1, 7).map((x) => Number(x ?? 0)) as [number, number, number, number, number, number];
  if (m[7] === 'Z') return Date.UTC(n[0], n[1] - 1, n[2], n[3], n[4], n[5]);
  const tzid = prop.params.TZID;
  return zonedToUtc(...n, tzid && isValidTimeZone(tzid) ? tzid : timeZone);
}

const MONTHS: [string, number][] = [
  ['jan', 1],
  ['fev', 2],
  ['mar', 3],
  ['avr', 4],
  ['mai', 5],
  ['juin', 6],
  ['juil', 7],
  ['aou', 8],
  ['sep', 9],
  ['oct', 10],
  ['nov', 11],
  ['dec', 12],
];

const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** French month name, full or abbreviated ("janv.", "févr", "décembre"…) → 1–12. */
export function frenchMonth(word: string): number | null {
  const w = fold(word).replace(/\.$/, '');
  return MONTHS.find(([prefix]) => w.startsWith(prefix))?.[1] ?? null;
}

/** Name and end of validity from X-WR-CALDESC. */
export function parseCaldesc(caldesc: string, timeZone: string): { name: string; validUntil: number | null } {
  const text = caldesc.replace(/\s+/g, ' ').trim();
  const generated = /g[ée]n[ée]r[ée]/i.exec(text);
  const name = (generated ? text.slice(0, generated.index) : text).trim();

  // "… valable sur la période du 29 juin 2026 au 24 janvier 2027 - …"
  const period = text.search(/p[ée]riode/i);
  const tail = period >= 0 ? text.slice(period) : text;
  const m = /\bau\s+(\d{1,2})(?:er)?\s+([^\s\d]+)\s+(\d{4})/i.exec(tail);
  let validUntil: number | null = null;
  const month = m ? frenchMonth(m[2]!) : null;
  if (m && month) validUntil = zonedToUtc(Number(m[3]), month, Number(m[1]) + 1, 0, 0, 0, timeZone);
  return { name, validUntil };
}

/** Whether the body looks like an ICS file (it may start with a BOM or blank lines). */
export const looksLikeIcs = (text: string) => /^\uFEFF?\s*BEGIN:VCALENDAR/i.test(text);

/** Parses an ICS export; null if the text isn't a calendar. */
export function parseIcs(text: string, timeZone: string): Calendar | null {
  if (!looksLikeIcs(text)) return null;
  let caldesc: string | null = null;
  let calStart: number | null = null;
  let calEnd: number | null = null;
  const events: IcsEvent[] = [];
  let event: Map<string, Prop> | null = null;
  let nested = 0; // VALARM and other components inside an event

  for (const line of unfold(text.replace(/^\uFEFF/, ''))) {
    const prop = parseLine(line);
    if (!prop) continue;
    if (prop.name === 'BEGIN') {
      const what = prop.value.trim().toUpperCase();
      if (event) nested++;
      else if (what === 'VEVENT') event = new Map();
      continue;
    }
    if (prop.name === 'END') {
      if (event && nested > 0) nested--;
      else if (event && prop.value.trim().toUpperCase() === 'VEVENT') {
        const e = toEvent(event, timeZone);
        if (e) events.push(e);
        event = null;
      }
      continue;
    }
    if (event) {
      if (nested === 0 && !event.has(prop.name)) event.set(prop.name, prop);
    } else if (prop.name === 'X-WR-CALDESC' && caldesc === null) {
      caldesc = unescapeText(prop.value);
    } else if (prop.name === 'X-CALSTART' && calStart === null) {
      calStart = parseDate(prop, timeZone);
    } else if (prop.name === 'X-CALEND' && calEnd === null) {
      calEnd = parseDate(prop, timeZone);
    }
  }

  const header = caldesc === null ? null : parseCaldesc(caldesc, timeZone);
  return {
    caldesc,
    name: header?.name ?? null,
    validFrom: calStart,
    validUntil: calEnd ?? header?.validUntil ?? null,
    events,
  };
}

function toEvent(props: Map<string, Prop>, timeZone: string): IcsEvent | null {
  if (props.get('STATUS')?.value.trim().toUpperCase() === 'CANCELLED') return null;
  const startProp = props.get('DTSTART');
  const start = startProp ? parseDate(startProp, timeZone) : null;
  if (start === null) return null;
  const endProp = props.get('DTEND');
  const end = (endProp ? parseDate(endProp, timeZone) : null) ?? start;
  const summary = unescapeText(props.get('SUMMARY')?.value ?? '');
  const description = props.get('DESCRIPTION');
  return { start, end, title: description ? unescapeText(description.value) : summary, summary };
}
