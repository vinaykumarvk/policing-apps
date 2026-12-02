import { describe, expect, it } from "vitest";
import { evaluateEntitlement, validatePlatformClaims } from "../../../../packages/authz/src";
import { createPlatformAppRegistry } from "../app-registry";
import {
  base32Decode,
  createSessionToken,
  hashPassword,
  totpCode,
  verifyPassword,
  verifySessionToken,
  verifyTotp,
} from "../auth/crypto";
import { createAuthGateway } from "../auth/gateway";
import {
  createInMemoryIdentityStore,
  mintPlatformClaims,
  type PlatformUser,
  type UserEntitlement,
} from "../auth/identity";

const NOW = new Date("2026-07-02T10:00:00Z");
const SECRET = "test-session-secret";
// RFC 6238 test secret: ASCII "12345678901234567890"
const RFC_TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

const TEST_USER: PlatformUser = {
  userId: "user-test-1",
  username: "inspector",
  passwordHash: hashPassword("correct horse battery staple"),
  totpSecret: RFC_TOTP_SECRET,
  displayName: "Test Inspector",
  persona: "platform_admin",
  tenantId: "punjab-police",
  orgId: "mohali-district",
  unitIds: ["narcotics-cell-mohali", "desk-mohali"],
  orgScope: "unit",
  jurisdiction: {
    country: "IN",
    state: "PB",
    districts: ["SAS Nagar"],
    police_stations: ["Phase-8"],
    scope: "station",
  },
  clearance: { level: "secret", compartments: ["platform_admin", "casework"] },
  assignment: {
    case_ids: ["CASE-DOPAMS-001"],
    queue_ids: ["desk-mohali-intake"],
    evidence_ids: ["EVID-DOPAMS-001"],
    jurisdiction_wide: false,
    domain_wide: false,
  },
  purposeAllowed: ["investigation", "complaint_intake", "platform_administration"],
  status: "active",
};

const TEST_ENTITLEMENTS: UserEntitlement[] = [
  { module: "platform_admin", domain: "platform", permissions: ["registry:read"] },
  { module: "dopams", domain: "dopams", permissions: ["case:read", "evidence:metadata-read"] },
];

function makeGateway(user: PlatformUser = TEST_USER) {
  const store = createInMemoryIdentityStore([user], { [user.userId]: TEST_ENTITLEMENTS });
  return createAuthGateway({ store, sessionSecret: SECRET, now: () => NOW, secureCookies: false });
}

function loginRequest(body: unknown): Request {
  return new Request("http://platform/api/v1/platform/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("auth crypto", () => {
  it("verifies RFC 6238 SHA-1 test vector (T=59s -> 287082)", async () => {
    expect(await totpCode(RFC_TOTP_SECRET, 59_000)).toBe("287082");
  });

  it("decodes base32", () => {
    expect(base32Decode(RFC_TOTP_SECRET).toString("ascii")).toBe("12345678901234567890");
  });

  it("accepts adjacent TOTP windows and rejects others", async () => {
    const epoch = NOW.getTime();
    expect(await verifyTotp(RFC_TOTP_SECRET, await totpCode(RFC_TOTP_SECRET, epoch), epoch)).toBe(true);
    expect(await verifyTotp(RFC_TOTP_SECRET, await totpCode(RFC_TOTP_SECRET, epoch, -1), epoch)).toBe(true);
    expect(await verifyTotp(RFC_TOTP_SECRET, await totpCode(RFC_TOTP_SECRET, epoch, 5), epoch)).toBe(false);
    expect(await verifyTotp(RFC_TOTP_SECRET, "not-a-code", epoch)).toBe(false);
  });

  it("round-trips scrypt password hashes and rejects wrong passwords", () => {
    const hash = hashPassword("s3cret!");
    expect(verifyPassword("s3cret!", hash)).toBe(true);
    expect(verifyPassword("wrong", hash)).toBe(false);
    expect(verifyPassword("s3cret!", "garbage")).toBe(false);
  });

  it("rejects tampered and expired session tokens", async () => {
    const token = await createSessionToken("user-1", SECRET, NOW.getTime(), 3600);
    expect((await verifySessionToken(token, SECRET, NOW.getTime()))?.userId).toBe("user-1");
    expect(await verifySessionToken(token + "x", SECRET, NOW.getTime())).toBeNull();
    expect(await verifySessionToken(token, "other-secret", NOW.getTime())).toBeNull();
    expect(await verifySessionToken(token, SECRET, NOW.getTime() + 3601 * 1000)).toBeNull();
  });
});

describe("claims minting", () => {
  it("mints claims that pass validatePlatformClaims", () => {
    const claims = mintPlatformClaims({
      user: TEST_USER,
      entitlements: TEST_ENTITLEMENTS,
      sessionId: "sess-abc",
      mfaVerifiedAt: NOW.toISOString(),
      now: NOW,
    });
    const validation = validatePlatformClaims(claims, { now: NOW });
    expect(validation.valid).toBe(true);
    expect(claims.modules).toEqual(["platform_admin", "dopams"]);
    expect(claims.mfa.verified).toBe(true);
    expect(claims.mfa.methods).toEqual(["totp"]);
  });

  it("mints claims that pass a registry entitlement check (requireMfa)", () => {
    const claims = mintPlatformClaims({
      user: TEST_USER,
      entitlements: TEST_ENTITLEMENTS,
      sessionId: "sess-abc",
      mfaVerifiedAt: NOW.toISOString(),
      now: NOW,
    });
    const dopams = createPlatformAppRegistry().find((app) => app.id === "dopams");
    expect(dopams?.entitlement_request).toBeDefined();
    const decision = evaluateEntitlement(
      claims,
      { ...dopams!.entitlement_request!, serverVerified: true },
      { now: NOW },
    );
    expect(decision.reason).toBe("ALLOW");
    expect(decision.allowed).toBe(true);
  });
});

describe("auth gateway", () => {
  const validLogin = async () => ({
    username: "inspector",
    password: "correct horse battery staple",
    totp: await totpCode(RFC_TOTP_SECRET, NOW.getTime()),
  });

  it("rejects wrong password and wrong TOTP", async () => {
    const gateway = makeGateway();
    const badPassword = await gateway.handleAuthRoute(
      loginRequest({ ...(await validLogin()), password: "wrong" }),
    );
    expect(badPassword?.status).toBe(401);
    const badTotp = await gateway.handleAuthRoute(loginRequest({ ...(await validLogin()), totp: "000000" }));
    expect(badTotp?.status).toBe(401);
  });

  it("rejects disabled users", async () => {
    const gateway = makeGateway({ ...TEST_USER, status: "disabled" });
    const response = await gateway.handleAuthRoute(loginRequest(await validLogin()));
    expect(response?.status).toBe(401);
  });

  it("locks after repeated failures", async () => {
    const gateway = makeGateway();
    for (let i = 0; i < 5; i += 1) {
      await gateway.handleAuthRoute(loginRequest({ ...(await validLogin()), password: "wrong" }));
    }
    const locked = await gateway.handleAuthRoute(loginRequest(await validLogin()));
    expect(locked?.status).toBe(429);
  });

  it("logs in, reports the session, and injects verified claims", async () => {
    const gateway = makeGateway();
    const login = await gateway.handleAuthRoute(loginRequest(await validLogin()));
    expect(login?.status).toBe(200);
    const setCookie = login?.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("platform_session=");
    const cookie = setCookie.split(";")[0];

    const session = await gateway.handleAuthRoute(
      new Request("http://platform/api/v1/platform/auth/session", { headers: { cookie } }),
    );
    expect(await session?.json()).toMatchObject({
      authenticated: true,
      user: { username: "inspector" },
    });

    const headers = await gateway.claimsHeadersFor(
      new Request("http://platform/api/v1/platform/apps", { headers: { cookie } }),
    );
    expect(headers).not.toBeNull();
    expect(headers?.["x-platform-claims-verified"]).toBe("true");
    const claims = JSON.parse(headers!["x-platform-claims"]);
    expect(validatePlatformClaims(claims, { now: NOW }).valid).toBe(true);
  });

  // Requirement-driven replacement (FR-015 AC-015-2 v1.7, OI-17, TS-FR015-INT-02; recorded in
  // docs/reviews/fr015-requirement-driven-test-changes.md): the former "demo mode: password-only login works" case
  // asserted a bypass that AC-015-2 removes. Its replacement asserts that no password-only mode exists and that a
  // pre-R1 password-method session cookie is no longer honoured.
  it("no password-only mode: login without TOTP is refused, config is constant, password-method sessions are rejected", async () => {
    const gateway = makeGateway();
    const login = await gateway.handleAuthRoute(
      loginRequest({ username: "inspector", password: "correct horse battery staple" }),
    );
    expect(login?.status).toBe(400);
    expect(await login?.json()).toEqual({ error: { code: "LOGIN_FIELDS_REQUIRED" } });
    expect(login?.headers.get("set-cookie")).toBeNull();

    const config = await gateway.handleAuthRoute(new Request("http://platform/api/v1/platform/auth/config"));
    expect(await config?.json()).toEqual({ password_only_login: false });

    // A session cookie minted by the removed demo mode (m: "password"), correctly MACed with the session secret.
    const ok = await gateway.handleAuthRoute(loginRequest(await validLogin()));
    const totpCookie = (ok?.headers.get("set-cookie") ?? "").split(";")[0].slice("platform_session=".length);
    const payload = JSON.parse(Buffer.from(totpCookie.split(".")[0], "base64url").toString("utf8"));
    expect(payload.m).toBe("totp");
    const legacyPayload = Buffer.from(JSON.stringify({ ...payload, m: "password" })).toString("base64url");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(legacyPayload))).toString("base64url");
    const legacyCookie = `platform_session=${legacyPayload}.${mac}`;
    expect(await verifySessionToken(`${legacyPayload}.${mac}`, SECRET, NOW.getTime())).toBeNull();
    expect(
      await gateway.claimsHeadersFor(new Request("http://platform/api/v1/platform/apps", { headers: { cookie: legacyCookie } })),
    ).toBeNull();
  });

  it("demo mode off: login without TOTP is rejected and config reports it", async () => {
    const strictGateway = makeGateway();
    const missingTotp = await strictGateway.handleAuthRoute(
      loginRequest({ username: "inspector", password: "correct horse battery staple" }),
    );
    expect(missingTotp?.status).toBe(400);
    const config = await strictGateway.handleAuthRoute(
      new Request("http://platform/api/v1/platform/auth/config"),
    );
    expect(await config?.json()).toEqual({ password_only_login: false });
  });

  it("returns no claims without a session and clears the cookie on logout", async () => {
    const gateway = makeGateway();
    expect(
      await gateway.claimsHeadersFor(new Request("http://platform/api/v1/platform/apps")),
    ).toBeNull();
    const logout = await gateway.handleAuthRoute(
      new Request("http://platform/api/v1/platform/auth/logout", { method: "POST" }),
    );
    expect(logout?.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
