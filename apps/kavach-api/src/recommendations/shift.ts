// Shift windows and plannable shifts (LLD FR-014 D-7, D-8; AMB-29, Asia/Kolkata = UTC+05:30, no DST).
//   MORNING 06:00–14:00, EVENING 14:00–22:00 on shiftDate; NIGHT 22:00 on shiftDate → 06:00 the next day.
//   expires_at of the ai_output and the recommendation = the shift end (UTC).
import { addDays, currentShift, isIsoDate, istMidnight, type Shift } from "../geo/time";
import { PLAN_HORIZON_HOURS } from "./constants";

export const SHIFTS: readonly Shift[] = ["MORNING", "EVENING", "NIGHT"];
export type { Shift };
export { currentShift };
const START_HOUR: Record<Shift, number> = { MORNING: 6, EVENING: 14, NIGHT: 22 };
const SHIFT_MS = 8 * 3_600_000;

/** [startUtc, endUtc) of an IST shift. */
export function shiftWindow(shiftDate: string, shift: Shift): { startUtc: Date; endUtc: Date } {
  if (!isIsoDate(shiftDate)) throw new Error("shiftWindow: expected YYYY-MM-DD");
  if (!SHIFTS.includes(shift)) throw new Error("shiftWindow: unknown shift");
  const start = new Date(istMidnight(shiftDate).getTime() + START_HOUR[shift] * 3_600_000);
  return { startUtc: start, endUtc: new Date(start.getTime() + SHIFT_MS) };
}

export type Plannable = { ok: true } | { ok: false; reason: "SHIFT_PAST" | "SHIFT_FUTURE" };

/** D-8: shift already ended → SHIFT_PAST; start > now + 24 h → SHIFT_FUTURE; else plannable. */
export function plannable(shiftDate: string, shift: Shift, now: Date): Plannable {
  const { startUtc, endUtc } = shiftWindow(shiftDate, shift);
  if (endUtc.getTime() <= now.getTime()) return { ok: false, reason: "SHIFT_PAST" };
  if (startUtc.getTime() > now.getTime() + PLAN_HORIZON_HOURS * 3_600_000) return { ok: false, reason: "SHIFT_FUTURE" };
  return { ok: true };
}

/** The shift after (shiftDate, shift). */
export function nextShift(shiftDate: string, shift: Shift): { shiftDate: string; shift: Shift } {
  if (shift === "MORNING") return { shiftDate, shift: "EVENING" };
  if (shift === "EVENING") return { shiftDate, shift: "NIGHT" };
  return { shiftDate: addDays(shiftDate, 1), shift: "MORNING" };
}
