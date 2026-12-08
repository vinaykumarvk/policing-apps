// Auth primitives for the platform claims issuer (scrypt + WebCrypto HMAC from node:crypto).
// FR-015 (P05): HMAC is used here only for RFC 6238 TOTP and for the platform's own session-cookie MAC
// (PLATFORM_SESSION_SECRET, never shared with another service). Launch tokens are EdDSA JWS
// (packages/authz/src/delegation.ts); no shared-secret token format remains. HMAC runs through
// WebCrypto (crypto.subtle), so the TOTP and session helpers are async.
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  webcrypto,
} from "node:crypto";

async function hmacDigest(hash: "SHA-1" | "SHA-256", key: Uint8Array, data: Uint8Array): Promise<Buffer> {
  const cryptoKey = await webcrypto.subtle.importKey("raw", key, { name: "HMAC", hash }, false, ["sign"]);
  return Buffer.from(await webcrypto.subtle.sign("HMAC", cryptoKey, data));
}

// --- Password hashing (scrypt) ---

const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const [, salt, expectedHex] = parts;
  const expected = Buffer.from(expectedHex, "hex");
  if (expected.length !== SCRYPT_KEYLEN) {
    return false;
  }
  const actual = scryptSync(password, salt, SCRYPT_KEYLEN);
  return timingSafeEqual(actual, expected);
}

// --- TOTP (RFC 6238: HMAC-SHA1, 30s step, 6 digits) ---

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) {
      throw new Error("invalid base32 character");
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  const bytes = randomBytes(20);
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export async function totpCode(secretBase32: string, epochMs: number, stepOffset = 0): Promise<string> {
  const counter = Math.floor(epochMs / 1000 / 30) + stepOffset;
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = await hmacDigest("SHA-1", base32Decode(secretBase32), counterBuffer);
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(code % 1_000_000).padStart(6, "0");
}

/** RFC 6238 time-step that `code` matches within the ±1 window, or null. */
export async function matchTotpStep(secretBase32: string, code: string, epochMs: number): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) {
    return null;
  }
  const base = Math.floor(epochMs / 1000 / 30);
  for (const offset of [0, -1, 1]) {
    const expected = Buffer.from(await totpCode(secretBase32, epochMs, offset));
    if (expected.length === code.length && timingSafeEqual(expected, Buffer.from(code))) {
      return base + offset;
    }
  }
  return null;
}

export async function verifyTotp(secretBase32: string, code: string, epochMs: number): Promise<boolean> {
  return (await matchTotpStep(secretBase32, code, epochMs)) !== null;
}

// --- Session tokens (HMAC-SHA256 signed, stateless) ---

/**
 * FR-015 D-10 / AC-015-2: every platform session is TOTP-verified. Tokens carrying any other method (e.g. "password"
 * from the removed demo mode) are rejected, so no pre-R1 password-only session survives the release.
 */
export type SessionAuthMethod = "totp";

export interface SessionToken {
  userId: string;
  sessionId: string;
  expiresAtMs: number;
  /** How the session was authenticated — carried into minted mfa.methods. */
  authMethod: SessionAuthMethod;
  /**
   * FR-015 WP-5: epoch ms of the last TOTP verification (`ma`: login or POST /auth/reverify). Undefined for sessions
   * issued before the step-up release — those count as stale for step-up launches.
   */
  mfaAtMs?: number;
}

async function signPayload(payload: string, secret: string): Promise<string> {
  const digest = await hmacDigest("SHA-256", Buffer.from(secret, "utf8"), Buffer.from(payload, "utf8"));
  return digest.toString("base64url");
}

async function encodeSession(
  fields: { u: string; s: string; e: number; m: SessionAuthMethod; ma?: number },
  secret: string,
): Promise<string> {
  const payload = Buffer.from(JSON.stringify(fields)).toString("base64url");
  return `${payload}.${await signPayload(payload, secret)}`;
}

/**
 * New platform session (FR-015 WP-5 signature): `ma` = mfaAtMs (the TOTP verification time; login passes nowMs).
 */
export async function createSessionToken(
  userId: string,
  secret: string,
  nowMs: number,
  ttlSeconds: number,
  method: SessionAuthMethod = "totp",
  mfaAtMs: number = nowMs,
  /** ADR-006 D-P1-3: the platform_session sid (uuid) the gateway created for this login. */
  sessionId: string = `sess-${randomBytes(12).toString("hex")}`,
): Promise<string> {
  const expiresAtMs = nowMs + ttlSeconds * 1000;
  return encodeSession({ u: userId, s: sessionId, e: expiresAtMs, m: method, ma: mfaAtMs }, secret);
}

/**
 * FR-015 WP-5: the same session (same `s`, same `e` — the lifetime is never extended) with a new `ma` (reverify), or
 * with no `ma` at all (`undefined`: the fresh TOTP was spent on a step-up launch, so the next step-up re-verifies).
 */
export async function reissueSessionToken(
  session: SessionToken,
  secret: string,
  mfaAtMs: number | undefined,
): Promise<string> {
  return encodeSession(
    { u: session.userId, s: session.sessionId, e: session.expiresAtMs, m: session.authMethod, ma: mfaAtMs },
    secret,
  );
}

export async function verifySessionToken(token: string, secret: string, nowMs: number): Promise<SessionToken | null> {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = await signPayload(payload, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }
  let parsed: { u?: unknown; s?: unknown; e?: unknown; m?: unknown; ma?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed.u !== "string" || typeof parsed.s !== "string" || typeof parsed.e !== "number") {
    return null;
  }
  if (parsed.m !== "totp") {
    return null;
  }
  if (parsed.e <= nowMs) {
    return null;
  }
  const session: SessionToken = { userId: parsed.u, sessionId: parsed.s, expiresAtMs: parsed.e, authMethod: parsed.m };
  if (typeof parsed.ma === "number" && Number.isFinite(parsed.ma)) {
    session.mfaAtMs = parsed.ma;
  }
  return session;
}
