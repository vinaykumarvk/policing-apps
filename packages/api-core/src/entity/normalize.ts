// ADR-006 D-P5-1: identifier normalizers of the entity fingerprint chassis. Pure functions; nothing is logged or kept.
// A normalizer returns the canonical form of a valid input, or null when the input does not normalize.

const PHONE = /^[6-9][0-9]{9}$/;
const PLATFORM = /^[a-z0-9_]+$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;

/** Indian mobile number: digits only, a leading 91 (12 digits) or 0 (11 digits) dropped, then /^[6-9][0-9]{9}$/. */
export function normalizePhone(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let d = String(raw).replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return PHONE.test(d) ? d : null;
}

/** National id (Aadhaar): digits only, exactly 12, first digit not 0 or 1. No Verhoeff check. */
export function normalizeNationalId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const d = String(raw).replace(/\D/g, "");
  return d.length === 12 && d[0] !== "0" && d[0] !== "1" ? d : null;
}

/** Social handle: "<platform>:<handle>", platform trimmed lower case /^[a-z0-9_]+$/, handle trimmed, "@" dropped, lower case. */
export function normalizeHandle(platform: unknown, handle: unknown): string | null {
  if (platform === null || platform === undefined || handle === null || handle === undefined) return null;
  const p = String(platform).trim().toLowerCase();
  const h = String(handle).trim().replace(/^@/, "").toLowerCase();
  return PLATFORM.test(p) && h.length > 0 ? `${p}:${h}` : null;
}

/** Name key: NFKD, combining marks removed, lower case, non a-z -> space, tokens of length >= 2 sorted and space-joined. */
export function normalizeName(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const tokens = String(raw)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .sort();
  return tokens.length > 0 ? tokens.join(" ") : null;
}

export interface AgeBandInput {
  age?: unknown;
  dob?: unknown;
  now?: Date;
}

const band = (age: number): number | null => (Number.isInteger(age) && age >= 0 && age <= 120 ? Math.floor(age / 5) * 5 : null);

/** Age rounded down to 5 years: an integer age 0..120, else the age at `now` (default today) from an ISO date of birth. */
export function ageBand(input: AgeBandInput = {}): number | null {
  const { age, dob, now = new Date() } = input ?? {};
  if (typeof age === "number") {
    const b = band(age);
    if (b !== null) return b;
  }
  if (typeof dob !== "string") return null;
  const m = ISO_DATE.exec(dob.trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const born = new Date(Date.UTC(y, mo - 1, d));
  // Reject dates that roll over (e.g. 1990-02-31).
  if (born.getUTCFullYear() !== y || born.getUTCMonth() !== mo - 1 || born.getUTCDate() !== d) return null;
  let years = now.getUTCFullYear() - y;
  if (now.getUTCMonth() < mo - 1 || (now.getUTCMonth() === mo - 1 && now.getUTCDate() < d)) years--;
  return band(years);
}
