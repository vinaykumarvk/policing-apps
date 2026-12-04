// RFC 6238 TOTP for the rehearsal CLI's platform sign-in (LLD FR-007 §8.3 step 3, D-7.6): SHA-1, 30 s step, 6 digits,
// base32 secret. The rehearsal signs in like an officer — password + TOTP — and never holds token-signing material.
import { createHmac } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 decode (case-insensitive, padding and spaces ignored). */
export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error("totp secret is not base32");
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP over a raw key; `digits` (default 6) is the truncation of the RFC value. */
export function hotp(key: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const TOTP_STEP_SECONDS = 30;

export function totpStep(timeMs: number): number {
  return Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS);
}

/** Seconds elapsed in the current 30 s window. */
export function secondsIntoWindow(timeMs: number): number {
  return Math.floor(timeMs / 1000) % TOTP_STEP_SECONDS;
}

/** RFC 6238 code for a base32 secret at `timeMs`. */
export function totp(secretBase32: string, timeMs: number, digits = 6): string {
  return hotp(base32Decode(secretBase32), totpStep(timeMs), digits);
}

/** Same, for a raw ASCII key (RFC 6238 Appendix B vectors use the ASCII key "12345678901234567890"). */
export function totpRaw(key: Buffer, timeMs: number, digits = 6): string {
  return hotp(key, totpStep(timeMs), digits);
}
