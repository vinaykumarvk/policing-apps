// IST time helpers for FR-011 (LLD FR-011 §4 "time.ts"; A-10: IST Monday weeks everywhere in FR-011; AMB-29 shifts).
// Asia/Kolkata = UTC+05:30, no daylight saving, so fixed-offset arithmetic is exact.

export const IST_OFFSET_MS = 19_800_000;
const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** IST calendar date (YYYY-MM-DD) of an instant. */
export function istDate(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** true when `s` is a real calendar date YYYY-MM-DD. */
export function isIsoDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(t).toISOString().slice(0, 10) === s;
}

/** The UTC instant of 00:00 IST on the IST date `date` (YYYY-MM-DD). */
export function istMidnight(date: string): Date {
  if (!isIsoDate(date)) throw new Error("istMidnight: expected YYYY-MM-DD");
  return new Date(Date.parse(`${date}T00:00:00.000Z`) - IST_OFFSET_MS);
}

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Days from `a` to `b` (both YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00.000Z`) - Date.parse(`${a}T00:00:00.000Z`)) / DAY_MS);
}

/** Monday (YYYY-MM-DD) of the IST week containing the IST date `date`. */
export function mondayOf(date: string): string {
  const dow = new Date(`${date}T00:00:00.000Z`).getUTCDay(); // 0 = Sunday
  return addDays(date, -((dow + 6) % 7));
}

/** Monday 00:00 IST of the IST week of `d`, as the IST date YYYY-MM-DD. */
export function istWeekStart(d: Date): string {
  return mondayOf(istDate(d));
}

/** [from 00:00 IST, (to + 1 day) 00:00 IST) as UTC instants. */
export function periodToUtc(from: string, to: string): { F: Date; T: Date } {
  return { F: istMidnight(from), T: istMidnight(addDays(to, 1)) };
}

export type Shift = "MORNING" | "EVENING" | "NIGHT";

/** AMB-29: 06–13 MORNING, 14–21 EVENING, 22–23 NIGHT (same date), 00–05 NIGHT of the previous IST date. */
export function currentShift(now: Date): { shiftDate: string; shift: Shift } {
  const local = new Date(now.getTime() + IST_OFFSET_MS);
  const h = local.getUTCHours();
  const date = local.toISOString().slice(0, 10);
  if (h >= 6 && h <= 13) return { shiftDate: date, shift: "MORNING" };
  if (h >= 14 && h <= 21) return { shiftDate: date, shift: "EVENING" };
  if (h >= 22) return { shiftDate: date, shift: "NIGHT" };
  return { shiftDate: addDays(date, -1), shift: "NIGHT" };
}
