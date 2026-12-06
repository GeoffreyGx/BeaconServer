// Wall-clock helpers in a time zone (Europe/Paris by default): polling cadence, quiet hours, and
// converting the ICS's local times to UTC.

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Local date and time of `ms` in `timeZone`. weekday: 0 = Sunday … 6 = Saturday. */
export function zonedParts(ms: number, timeZone: string) {
  const p: Record<string, string> = {};
  for (const { type, value } of formatter(timeZone).formatToParts(ms)) p[type] = value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAYS[p.weekday ?? ''] ?? 0,
  };
}

/** UTC timestamp of a local time in `timeZone` (out-of-range fields roll over, like Date.UTC). */
export function zonedToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
) {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetAt = (t: number) => {
    const p = zonedParts(t, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
  };
  let t = asUtc - offsetAt(asUtc);
  t = asUtc - offsetAt(t); // second pass: right across DST changes
  return t;
}

export function isValidTimeZone(timeZone: string) {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** No push between 22:00 and 07:00 local time. */
export function isQuietHours(ms: number, timeZone: string) {
  const { hour } = zonedParts(ms, timeZone);
  return hour >= 22 || hour < 7;
}

/** Polling interval before jitter: 10 min Monday–Friday 07:00–20:00, 60 min otherwise. */
export function pollInterval(ms: number, timeZone: string) {
  const { weekday, hour } = zonedParts(ms, timeZone);
  return weekday >= 1 && weekday <= 5 && hour >= 7 && hour < 20 ? 10 * MINUTE : 60 * MINUTE;
}
