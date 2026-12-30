// Calendar helpers in the team's timezone (APP_TIMEZONE). Days are "YYYY-MM-DD" strings.

export const appTimeZone = () => process.env.APP_TIMEZONE || "UTC";

/** The calendar day `d` falls on in `tz`. */
export function dayKey(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

function offsetMs(at: Date, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at.getTime();
}

/** The instant local midnight starts on `ymd` in `tz`. */
export function startOfDay(ymd: string, tz: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetMs(new Date(guess), tz);
  const again = offsetMs(new Date(t), tz); // correct across DST changes
  if (guess - again !== t) t = guess - again;
  return new Date(t);
}

export function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday */
export const weekdayOf = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();

/** Monday of the week containing `ymd`. */
export const weekStart = (ymd: string) => addDays(ymd, -((weekdayOf(ymd) + 6) % 7));

export const isYmd = (s: string | null | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

export function formatDay(ymd: string, opts: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" }) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-GB", { ...opts, timeZone: "UTC" });
}

// ---------- shifts that cross midnight ----------
// A 22:00–06:00 shift belongs to the day it starts on. For those teams the day turns over halfway through their
// time off (14:00 here) instead of at midnight, so one shift is one EOD. For everyone else the offset is 0.

export const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Minutes after midnight at which this shift's day begins. */
export function dayOffset(shiftStart?: string | null, shiftEnd?: string | null) {
  if (!shiftStart || !shiftEnd || shiftStart <= shiftEnd) return 0;
  return Math.floor((minutesOf(shiftStart) + minutesOf(shiftEnd)) / 2);
}

/** Which working day `at` belongs to. */
export const workDayKey = (at: Date, tz: string, offset: number) => dayKey(new Date(at.getTime() - offset * 60_000), tz);

/** When that working day begins. */
export const workDayStart = (ymd: string, tz: string, offset: number) => new Date(startOfDay(ymd, tz).getTime() + offset * 60_000);

/** Minutes from the start of the shift's date to its end — over 24 h when it ends the next morning. */
export const shiftEndMinutes = (shiftStart: string | null | undefined, shiftEnd: string) =>
  minutesOf(shiftEnd) + (dayOffset(shiftStart, shiftEnd) ? 1440 : 0);

/** Where a team is in its working day: the date, and minutes since that date's midnight (can pass 1440). */
export function shiftClock(now: Date, tz: string, team: { shiftStart?: string | null; shiftEnd?: string | null }) {
  const ymd = workDayKey(now, tz, dayOffset(team.shiftStart, team.shiftEnd));
  return { ymd, weekday: weekdayOf(ymd), minute: Math.floor((now.getTime() - startOfDay(ymd, tz).getTime()) / 60_000) };
}

/** 1560 → "02:00" */
export const hhmmOf = (minutes: number) => `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
