// Second-factor switch for platform sign-in (operator decision 2026-12-08, amendment AM-MFA-SWITCH to FR-015 D-10).
//
//   PLATFORM_MFA_MODE   authenticator (default) | otp
//   PLATFORM_OTP_CODE   the fixed one-time code accepted in otp mode (6 digits, default 000000)
//   PLATFORM_OTP_USERS  comma-separated usernames allowed to use that code in otp mode
//
// authenticator: every user needs the current code from their own authenticator app (FR-015 D-10, unchanged).
// otp: the users listed in PLATFORM_OTP_USERS may sign in (and re-verify) with PLATFORM_OTP_CODE instead; everyone
// else still needs their authenticator. A platform administrator (persona platform_admin) never gets the fixed code,
// even when listed: administrators reset everyone else's authenticator, so their own second factor must stay real.
// Every fixed-code acceptance is logged (username only, never the code). Unlisted users and an empty list behave
// exactly like authenticator mode. Invalid values stop the service at start (ConfigError names the variable only).
import { timingSafeEqual } from "node:crypto";
import { ConfigError } from "../../../../packages/authz/src";

export type MfaMode = "authenticator" | "otp";

export interface MfaPolicy {
  mode: MfaMode;
  otpCode: string;
  otpUsers: ReadonlySet<string>;
}

export const DEFAULT_MFA_POLICY: MfaPolicy = { mode: "authenticator", otpCode: "000000", otpUsers: new Set() };

const ADMIN_PERSONA = "platform_admin";

export function mfaPolicyFromEnv(env: NodeJS.ProcessEnv): MfaPolicy {
  const rawMode = (env.PLATFORM_MFA_MODE ?? "").trim().toLowerCase();
  if (rawMode !== "" && rawMode !== "authenticator" && rawMode !== "otp") throw new ConfigError("PLATFORM_MFA_MODE");
  const mode: MfaMode = rawMode === "otp" ? "otp" : "authenticator";
  const otpCode = (env.PLATFORM_OTP_CODE ?? "").trim() || "000000";
  if (!/^\d{6}$/.test(otpCode)) throw new ConfigError("PLATFORM_OTP_CODE");
  const otpUsers = new Set(
    (env.PLATFORM_OTP_USERS ?? "")
      .split(",")
      .map((u) => u.trim())
      .filter((u) => u.length > 0),
  );
  return { mode, otpCode, otpUsers };
}

/** True when this user may (and did) use the fixed OTP code under the current policy. */
export function fixedOtpAccepted(
  policy: MfaPolicy | undefined,
  user: { username: string; persona: string },
  code: string,
): boolean {
  if (!policy || policy.mode !== "otp") return false;
  if (user.persona === ADMIN_PERSONA) return false;
  if (!policy.otpUsers.has(user.username)) return false;
  const a = Buffer.from(code);
  const b = Buffer.from(policy.otpCode);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** One start-up line describing the active policy (no code value). */
export function describeMfaPolicy(policy: MfaPolicy): string {
  if (policy.mode === "authenticator") return "platform-api: sign-in second factor = authenticator (all users)";
  return `platform-api: sign-in second factor = otp mode — fixed code allowed for ${policy.otpUsers.size} listed user(s) (never platform admins); everyone else uses their authenticator`;
}
