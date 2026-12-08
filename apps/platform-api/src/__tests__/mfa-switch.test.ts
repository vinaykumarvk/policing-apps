// AM-MFA-SWITCH (operator decision 2026-12-08): PLATFORM_MFA_MODE=authenticator|otp, fixed PLATFORM_OTP_CODE (default
// 000000) only for PLATFORM_OTP_USERS, never for platform administrators.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mfaPolicyFromEnv, fixedOtpAccepted, DEFAULT_MFA_POLICY } from "../auth/mfa-policy";
import { NOW, PASSWORD, cookieOf, currentCode, loginRequest, personaGateway } from "./fr015-helpers";

afterEach(() => vi.restoreAllMocks());

const otp = (users: string[], code = "000000") => mfaPolicyFromEnv({ PLATFORM_MFA_MODE: "otp", PLATFORM_OTP_USERS: users.join(","), PLATFORM_OTP_CODE: code });
const login = (username: string, totp: string) => loginRequest({ username, password: PASSWORD, totp });

describe("mfaPolicyFromEnv", () => {
  it("defaults to authenticator mode with code 000000 and no users", () => {
    const p = mfaPolicyFromEnv({});
    expect(p.mode).toBe("authenticator");
    expect(p.otpCode).toBe("000000");
    expect(p.otpUsers.size).toBe(0);
  });
  it("parses otp mode, a custom code and a trimmed user list", () => {
    const p = mfaPolicyFromEnv({ PLATFORM_MFA_MODE: " OTP ", PLATFORM_OTP_CODE: "424242", PLATFORM_OTP_USERS: " a.b , c ,," });
    expect(p.mode).toBe("otp");
    expect(p.otpCode).toBe("424242");
    expect([...p.otpUsers]).toEqual(["a.b", "c"]);
  });
  it("refuses an unknown mode or a code that is not 6 digits (names the variable only)", () => {
    expect(() => mfaPolicyFromEnv({ PLATFORM_MFA_MODE: "sms" })).toThrow(/PLATFORM_MFA_MODE/);
    expect(() => mfaPolicyFromEnv({ PLATFORM_OTP_CODE: "12345" })).toThrow(/PLATFORM_OTP_CODE/);
    expect(() => mfaPolicyFromEnv({ PLATFORM_OTP_CODE: "abcdef" })).toThrow(/PLATFORM_OTP_CODE/);
  });
});

describe("fixedOtpAccepted", () => {
  const officer = { username: "io.officer", persona: "io" };
  it("never in authenticator mode or without a policy", () => {
    expect(fixedOtpAccepted(undefined, officer, "000000")).toBe(false);
    expect(fixedOtpAccepted(DEFAULT_MFA_POLICY, officer, "000000")).toBe(false);
    expect(fixedOtpAccepted({ ...DEFAULT_MFA_POLICY, otpUsers: new Set(["io.officer"]) }, officer, "000000")).toBe(false);
  });
  it("only for listed users, only the exact code, never for platform admins", () => {
    const p = otp(["io.officer", "admin"]);
    expect(fixedOtpAccepted(p, officer, "000000")).toBe(true);
    expect(fixedOtpAccepted(p, officer, "000001")).toBe(false);
    expect(fixedOtpAccepted(p, { username: "intel.analyst", persona: "analyst" }, "000000")).toBe(false);
    expect(fixedOtpAccepted(p, { username: "admin", persona: "platform_admin" }, "000000")).toBe(false);
  });
});

describe("login through the gateway", () => {
  it("authenticator mode (default): 000000 is refused for everyone", async () => {
    const gateway = personaGateway();
    const r = await gateway.handleAuthRoute(login("pilot_operator", (await currentCode()) === "000000" ? "111111" : "000000"));
    expect(r?.status).toBe(401);
  });

  it("otp mode: a listed user signs in with 000000 (repeatedly), and the event is logged without the code", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const gateway = personaGateway({ mfaPolicy: otp(["pilot_operator"]) });
    for (let i = 0; i < 2; i++) {
      const r = await gateway.handleAuthRoute(login("pilot_operator", "000000"));
      expect(r?.status).toBe(200);
      expect(cookieOf(r)).toMatch(/^platform_session=/);
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("user=pilot_operator"));
    expect(warn.mock.calls.flat().join(" ")).not.toContain("000000");
  });

  it("otp mode: the fixed code still needs the right password", async () => {
    const gateway = personaGateway({ mfaPolicy: otp(["pilot_operator"]) });
    const r = await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: "wrong-password-123", totp: "000000" }));
    expect(r?.status).toBe(401);
  });

  it("otp mode: unlisted users and platform administrators still need their authenticator", async () => {
    const gateway = personaGateway({ mfaPolicy: otp(["pilot_operator", "platform_administrator"]) });
    const unlisted = await gateway.handleAuthRoute(login("forensic_analyst", "000000"));
    expect(unlisted?.status).toBe(401);
    const admin = await gateway.handleAuthRoute(login("platform_administrator", "000000"));
    expect(admin?.status).toBe(401);
    const adminWithApp = await gateway.handleAuthRoute(login("platform_administrator", await currentCode(NOW)));
    expect(adminWithApp?.status).toBe(200);
  });

  it("otp mode: a listed user can still use their authenticator", async () => {
    const gateway = personaGateway({ mfaPolicy: otp(["pilot_operator"]) });
    const r = await gateway.handleAuthRoute(login("pilot_operator", await currentCode()));
    expect(r?.status).toBe(200);
  });
});
