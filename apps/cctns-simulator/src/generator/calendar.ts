/**
 * Calendar helpers (LLD FR-002 §5.3 step 2, D-5). All CCTNS times are IST wall-clock values stored as
 * `timestamp without time zone`; here they are "naive seconds" = seconds since 1970-01-01 00:00 of the wall clock
 * (no zone arithmetic, so the output is independent of the host time zone).
 */
export const DAY = 86400;

export type Profile = "train" | "holdout";

export interface Period {
  startDay: number; // day number (naive days since epoch) of the first day
  endDay: number; // day number of the last day (inclusive)
  start: number; // naive seconds of startDay 00:00:00
  end: number; // naive seconds of endDay 23:59:59
}

export function dayOf(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 1000 / DAY;
}

/** D-5: train 2022-01-01 … 2024-12-31, holdout 2025-01-01 … 2025-12-31 (IST). */
export function periodOf(profile: Profile): Period {
  const [a, b] = profile === "train" ? ["2022-01-01", "2024-12-31"] : ["2025-01-01", "2025-12-31"];
  const startDay = dayOf(a);
  const endDay = dayOf(b);
  return { startDay, endDay, start: startDay * DAY, end: endDay * DAY + DAY - 1 };
}

export interface Week {
  index: number;
  startDay: number; // Monday
  days: number; // 7, or fewer for the truncated last week
  thursdayDay: number;
}

/** Profile weeks: Monday IST, first Monday on/after period start; last week truncated at period end. */
export function weeksOf(p: Period): Week[] {
  let d = p.startDay;
  while (new Date(d * DAY * 1000).getUTCDay() !== 1) d++;
  const weeks: Week[] = [];
  for (let i = 0; d <= p.endDay; i++, d += 7) {
    weeks.push({ index: i, startDay: d, days: Math.min(7, p.endDay - d + 1), thursdayDay: d + 3 });
  }
  return weeks;
}

/** Month (0..11) of a naive day number. */
export function monthOfDay(day: number): number {
  return new Date(day * DAY * 1000).getUTCMonth();
}

export function yearOf(sec: number): number {
  return new Date(sec * 1000).getUTCFullYear();
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** 'YYYY-MM-DD HH:MM:SS' (COPY text format of timestamp without time zone). */
export function fmtTs(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** 'YYYY-MM-DD' of a naive day number. */
export function fmtDate(day: number): string {
  const d = new Date(day * DAY * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Hour (0..23) of naive seconds. */
export function hourOf(sec: number): number {
  return Math.floor((((sec % DAY) + DAY) % DAY) / 3600);
}
