// FR-015 WP-3 MFA-only platform login (TS-FR015-INT-01 platform clauses; FR-015-tests TC-030, TC-031, TC-034,
// TC-035, TC-036; acceptance AT-FR015-02, AT-FR015-03, AT-FR015-05).
import { describe, expect, it } from "vitest";
import { totpCode } from "../auth/crypto";
import {
  NOW,
  PASSWORD,
  PERSONA_TEMPLATES,
  TOTP_SECRET,
  cookieOf,
  currentCode,
  loginRequest,
  personaGateway,
} from "./fr015-helpers";

const launch = (cookie: string) =>
  new Request("http://platform/domains/dopams", cookie ? { headers: { cookie } } : undefined);

describe("TC-030 / AT-FR015-02 password without TOTP is refused for every persona", () => {
  for (const persona of PERSONA_TEMPLATES) {
    it(`${persona}: 400 LOGIN_FIELDS_REQUIRED, no platform_session cookie, launch → 302 /`, async () => {
      const gateway = personaGateway();
      for (const body of [
        { username: persona, password: PASSWORD, totp: "" },
        { username: persona, password: PASSWORD },
        { username: persona, password: PASSWORD, totp: "   " },
      ]) {
        const response = await gateway.handleAuthRoute(loginRequest(body));
        expect(response?.status).toBe(400);
        expect(await response?.json()).toEqual({ error: { code: "LOGIN_FIELDS_REQUIRED" } });
        expect(response?.headers.get("set-cookie")).toBeNull();
      }
      const noSession = await gateway.handleLaunchRoute(launch(""));
      expect(noSession?.status).toBe(302);
      expect(noSession?.headers.get("location")).toBe("/");
    });
  }
});

describe("TC-031 / AT-FR015-03 current, wrong and stale codes", () => {
  it("current code → session; wrong code → 401 LOGIN_FAILED; code from 3 steps ago (T−90 s) → 401", async () => {
    const gateway = personaGateway();
    const ok = await gateway.handleAuthRoute(
      loginRequest({ username: "investigating_officer", password: PASSWORD, totp: await currentCode() }),
    );
    expect(ok?.status).toBe(200);
    expect(cookieOf(ok)).toMatch(/^platform_session=/);

    const current = await currentCode();
    const wrong = current === "000000" ? "111111" : "000000";
    const bad = await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: wrong }));
    expect(bad?.status).toBe(401);
    expect(await bad?.json()).toMatchObject({ error: { code: "LOGIN_FAILED" } });
    expect(bad?.headers.get("set-cookie")).toBeNull();

    const stale = await totpCode(TOTP_SECRET, NOW.getTime() - 90_000);
    const staleResponse = await gateway.handleAuthRoute(
      loginRequest({ username: "forensic_analyst", password: PASSWORD, totp: stale }),
    );
    expect(staleResponse?.status).toBe(401);
    expect(staleResponse?.headers.get("set-cookie")).toBeNull();
  });
});

describe("TC-034 lockout unchanged", () => {
  it("5 wrong codes → the 6th attempt (even with the right code) is 429 LOGIN_LOCKED", async () => {
    const gateway = personaGateway();
    const right = await currentCode();
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      const r = await gateway.handleAuthRoute(loginRequest({ username: "intelligence_analyst", password: PASSWORD, totp: wrong }));
      expect(r?.status).toBe(401);
    }
    const locked = await gateway.handleAuthRoute(
      loginRequest({ username: "intelligence_analyst", password: PASSWORD, totp: right }),
    );
    expect(locked?.status).toBe(429);
    expect(await locked?.json()).toMatchObject({ error: { code: "LOGIN_LOCKED" } });
  });
});

describe("TC-035 claims carry the TOTP method", () => {
  it("successful login → minted claims mfa.methods = ['totp'], verified", async () => {
    const gateway = personaGateway();
    const ok = await gateway.handleAuthRoute(
      loginRequest({ username: "platform_administrator", password: PASSWORD, totp: await currentCode() }),
    );
    const headers = await gateway.claimsHeadersFor(
      new Request("http://platform/api/v1/platform/apps", { headers: { cookie: cookieOf(ok) } }),
    );
    const claims = JSON.parse(headers!["x-platform-claims"]);
    expect(claims.mfa).toMatchObject({ required: true, verified: true, methods: ["totp"] });
  });
});

describe("TC-036 / AT-FR015-05 enrol through the admin TOTP reveal", () => {
  it("admin reset-totp reveals a secret; its code signs the user in; without a code sign-in fails; non-admins get 403", async () => {
    const gateway = personaGateway();
    const admin = cookieOf(
      await gateway.handleAuthRoute(
        loginRequest({ username: "platform_administrator", password: PASSWORD, totp: await currentCode() }),
      ),
    );
    const reveal = await gateway.handleAuthRoute(
      new Request("http://platform/api/v1/platform/admin/users/user-investigating_officer/reset-totp", {
        method: "POST",
        headers: { cookie: admin, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(reveal?.status).toBe(200);
    const body = (await reveal!.json()) as { totp_secret: string; otpauth_uri: string };
    expect(body.totp_secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(body.otpauth_uri).toContain("otpauth://totp/");

    const withoutCode = await gateway.handleAuthRoute(
      loginRequest({ username: "investigating_officer", password: PASSWORD, totp: "" }),
    );
    expect(withoutCode?.status).toBe(400);
    const oldCode = await gateway.handleAuthRoute(
      loginRequest({ username: "investigating_officer", password: PASSWORD, totp: await currentCode() }),
    );
    expect(oldCode?.status).toBe(401);
    const enrolled = await gateway.handleAuthRoute(
      loginRequest({
        username: "investigating_officer",
        password: PASSWORD,
        totp: await totpCode(body.totp_secret, NOW.getTime()),
      }),
    );
    expect(enrolled?.status).toBe(200);

    const officer = cookieOf(enrolled);
    const forbidden = await gateway.handleAuthRoute(
      new Request("http://platform/api/v1/platform/admin/users/user-pilot_operator/reset-totp", {
        method: "POST",
        headers: { cookie: officer, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(forbidden?.status).toBe(403);
    expect(await forbidden?.json()).toEqual({ error: { code: "USER_MANAGE_PERMISSION_REQUIRED" } });
  });
});

describe("TOTP replay protection (FR-015 security review M-4)", () => {
  it("a code is accepted once per user; an earlier step inside the window is refused afterwards; another user is unaffected", async () => {
    const gateway = personaGateway();
    const code = await currentCode();
    const first = await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: code }));
    expect(first?.status).toBe(200);
    const replay = await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: code }));
    expect(replay?.status).toBe(401);
    expect(await replay?.json()).toMatchObject({ error: { code: "LOGIN_FAILED" } });
    expect(replay?.headers.get("set-cookie")).toBeNull();
    const previousStep = await totpCode(TOTP_SECRET, NOW.getTime() - 30_000);
    const older = await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: previousStep }));
    expect(older?.status).toBe(401);
    // Same code, different user (shared test secret): independent per-user state.
    const other = await gateway.handleAuthRoute(loginRequest({ username: "forensic_analyst", password: PASSWORD, totp: code }));
    expect(other?.status).toBe(200);
  });

  it("the next time-step is accepted after the current one was used", async () => {
    let now = NOW;
    const gateway = personaGateway({}, () => now);
    expect((await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: await currentCode() })))?.status).toBe(200);
    now = new Date(NOW.getTime() + 30_000);
    const next = await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: await currentCode(now) }));
    expect(next?.status).toBe(200);
  });

  it("a wrong password does not burn the code", async () => {
    const gateway = personaGateway();
    const code = await currentCode();
    expect((await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: "wrong-password", totp: code })))?.status).toBe(401);
    expect((await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: code })))?.status).toBe(200);
  });
});
