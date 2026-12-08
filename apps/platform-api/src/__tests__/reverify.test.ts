// FR-015 WP-5 platform side: POST /api/v1/platform/auth/reverify and the step-up launch
// (FR-015-tests TC-050..TC-054; TS-FR015-INT-01 reverify clause; API-PLAT-017 / API-PLAT-018).
// Signing keys are generated per run; the TOTP secret is the public RFC 6238 test vector (fr015-helpers).
import { webcrypto } from "node:crypto";
import { decodeJwt } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createJwksResolver, verifyPlatformToken } from "../../../../packages/authz/src";
import { generateTestKeyPair, publicKeysJson, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import type { AuthorizationDecisionEvidence } from "../../../../packages/audit-ledger/src";
import { verifySessionToken } from "../auth/crypto";
import { createAuthGateway, type AuthGateway } from "../auth/gateway";
import { gatewayOptionsFromEnv } from "../auth/gateway-env";
import { NOW, PASSWORD, SESSION_SECRET, cookieOf, currentCode, loginRequest, personaStore } from "./fr015-helpers";

const TARGETS = {
  dopams: "https://dopams.example.gov",
  forensic: "https://forensic.example.gov",
  "social-media": "https://sm.example.gov",
  iqw: "https://iqw.example.gov",
};
const REVERIFY = "http://platform/api/v1/platform/auth/reverify";
const STEPUP_NEXT = "/?reverify=1&next=%2Fdomains%2Fforensic%3Fstepup%3Dreport_publish";

let pair: TestKeyPair;
let clock: Date;
let evidence: Array<Readonly<AuthorizationDecisionEvidence>>;
let gateway: AuthGateway;

const at = (offsetSeconds: number) => new Date(NOW.getTime() + offsetSeconds * 1000);

beforeAll(async () => {
  pair = await generateTestKeyPair();
});

beforeEach(async () => {
  clock = NOW;
  evidence = [];
  gateway = createAuthGateway(
    await gatewayOptionsFromEnv(
      {
        PLATFORM_SESSION_SECRET: SESSION_SECRET,
        PLATFORM_TOKEN_SIGNING_KEY: await pair.privateJwkJson(),
        PLATFORM_LAUNCH_TARGETS: JSON.stringify(TARGETS),
        PLATFORM_DEMO_ALLOW_ALL_LAUNCHES: "true",
      },
      {
        store: personaStore(),
        now: () => clock,
        secureCookies: false,
        evidenceSink: { append: (entry) => void evidence.push(entry) },
      },
    ),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function signIn(): Promise<string> {
  const response = await gateway.handleAuthRoute(
    loginRequest({ username: "forensic_analyst", password: PASSWORD, totp: await currentCode(clock) }),
  );
  expect(response?.status).toBe(200);
  return cookieOf(response);
}

function reverifyRequest(cookie: string | null, body: unknown, raw = false): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return new Request(REVERIFY, { method: "POST", headers, body: raw ? String(body) : JSON.stringify(body) });
}

const errorCode = async (response: Response | null) =>
  ((await response!.clone().json()) as { error?: { code?: string } }).error?.code;

const sessionOf = (cookie: string) => verifySessionToken(cookie.split("=").slice(1).join("="), SESSION_SECRET, clock.getTime());

const launch = (cookie: string, path: string) =>
  gateway.handleLaunchRoute(new Request(`http://platform${path}`, { headers: { cookie } }));

function tokenOf(response: Response | null): string {
  const location = new URL(response!.headers.get("location")!);
  return new URLSearchParams(location.hash.slice(1)).get("sso")!;
}

/** A correctly MACed pre-step-up session cookie (no `ma` member), as issued before this release. */
async function legacySessionCookie(userId: string, nowMs: number): Promise<string> {
  // ADR-006 D-P1-3: only a live platform_session sid is a session, so the cookie without ma carries a signed-in sid.
  const sid = (await sessionOf(await signIn()))!.sessionId;
  const payload = Buffer.from(
    JSON.stringify({ u: userId, s: sid, e: nowMs + 3_600_000, m: "totp" }),
  ).toString("base64url");
  const key = await webcrypto.subtle.importKey("raw", Buffer.from(SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = Buffer.from(await webcrypto.subtle.sign("HMAC", key, Buffer.from(payload))).toString("base64url");
  return `platform_session=${payload}.${mac}`;
}

describe("TC-050 reverify success (API-PLAT-017)", () => {
  it("correct code → 200 {ok, mfa_at}; new cookie with the same s and e and ma = now; audited platform.auth:reverify", async () => {
    const cookie = await signIn();
    const before = (await sessionOf(cookie))!;
    expect(before.mfaAtMs).toBe(NOW.getTime());

    clock = at(400);
    const response = await gateway.handleAuthRoute(reverifyRequest(cookie, { totp: await currentCode(clock) }));
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ ok: true, mfa_at: clock.toISOString() });

    const setCookie = response!.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^platform_session=/);
    expect(setCookie).toContain("HttpOnly");
    // The lifetime is never extended: Max-Age is what is left of the original session.
    expect(setCookie).toContain(`Max-Age=${Math.ceil((before.expiresAtMs - clock.getTime()) / 1000)}`);
    const after = (await sessionOf(cookieOf(response)))!;
    expect(after.sessionId).toBe(before.sessionId);
    expect(after.expiresAtMs).toBe(before.expiresAtMs);
    expect(after.userId).toBe(before.userId);
    expect(after.mfaAtMs).toBe(clock.getTime());

    const audit = evidence.filter((entry) => entry.action === "platform.auth:reverify");
    expect(audit).toHaveLength(1);
    expect(audit[0].outcome).toBe("allow");
    expect(audit[0].claims_snapshot.subject?.user_id).toBe("user-forensic_analyst");
  });

  it("a TOTP code is single-use: the login code cannot be replayed to reverify (AM-015-2)", async () => {
    const cookie = await signIn();
    clock = at(5); // same 30 s step as the login code
    const replay = await gateway.handleAuthRoute(reverifyRequest(cookie, { totp: await currentCode(NOW) }));
    expect(replay?.status).toBe(401);
    expect(await errorCode(replay)).toBe("LOGIN_FAILED");
  });
});

describe("TC-051 reverify failures", () => {
  it("no session → 401 AUTH_REQUIRED (nothing audited as allow)", async () => {
    const response = await gateway.handleAuthRoute(reverifyRequest(null, { totp: await currentCode() }));
    expect(response?.status).toBe(401);
    expect(await errorCode(response)).toBe("AUTH_REQUIRED");
    expect(response?.headers.get("set-cookie")).toBeNull();
    expect(evidence.some((entry) => entry.outcome === "allow")).toBe(false);
  });

  it("{totp:'12'}, a missing code and an unknown action → 400 LOGIN_FIELDS_REQUIRED; non-JSON → 400 LOGIN_BODY_INVALID", async () => {
    const cookie = await signIn();
    for (const body of [{ totp: "12" }, {}, { totp: "1234567" }, { totp: 123456 }, { totp: "123456", action: "admin" }]) {
      const response = await gateway.handleAuthRoute(reverifyRequest(cookie, body));
      expect(response?.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(response)).toBe("LOGIN_FIELDS_REQUIRED");
    }
    const raw = await gateway.handleAuthRoute(reverifyRequest(cookie, "totp=123456", true));
    expect(raw?.status).toBe(400);
    expect(await errorCode(raw)).toBe("LOGIN_BODY_INVALID");
    // JSON only: a text/plain "simple request" (no CORS preflight) is refused before the code is even looked at.
    const plain = await gateway.handleAuthRoute(
      new Request(REVERIFY, {
        method: "POST",
        headers: { cookie, "content-type": "text/plain" },
        body: JSON.stringify({ totp: await currentCode(at(60)) }),
      }),
    );
    expect(plain?.status).toBe(400);
    expect(await errorCode(plain)).toBe("LOGIN_BODY_INVALID");
    expect(evidence.filter((entry) => entry.action === "platform.auth:reverify")).toHaveLength(0);
  });

  it("wrong code ×5 → 401 LOGIN_FAILED ×5, then the right code → 429 LOGIN_LOCKED; each denial audited", async () => {
    const cookie = await signIn();
    clock = at(120);
    const right = await currentCode(clock);
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      const response = await gateway.handleAuthRoute(reverifyRequest(cookie, { totp: wrong }));
      expect(response?.status).toBe(401);
      expect(await errorCode(response)).toBe("LOGIN_FAILED");
    }
    const locked = await gateway.handleAuthRoute(reverifyRequest(cookie, { totp: right }));
    expect(locked?.status).toBe(429);
    expect(await errorCode(locked)).toBe("LOGIN_LOCKED");
    expect(locked?.headers.get("set-cookie")).toBeNull();
    const denials = evidence.filter((entry) => entry.action === "platform.auth:reverify" && entry.outcome === "deny");
    expect(denials.map((entry) => entry.reason)).toEqual([...Array(5).fill("LOGIN_FAILED"), "LOGIN_LOCKED"]);
  });
});

describe("TC-052 stale MFA → re-verify redirect (API-PLAT-018)", () => {
  it("ma = now − 301 s: GET /domains/forensic?stepup=report_publish → 302 to the re-verify page; no token minted", async () => {
    const cookie = await signIn();
    clock = at(301);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    const response = await launch(cookie, "/domains/forensic?stepup=report_publish");
    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe(STEPUP_NEXT);
    expect(logs.some((line) => line.includes("platform_launch"))).toBe(false);
  });

  it("a session without ma (issued before the release) counts as stale", async () => {
    const cookie = await legacySessionCookie("user-forensic_analyst", clock.getTime());
    const response = await launch(cookie, "/domains/forensic?stepup=report_publish");
    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe(STEPUP_NEXT);
  });

  it("no session → 302 / (sign in first), never a token", async () => {
    const response = await gateway.handleLaunchRoute(new Request("http://platform/domains/forensic?stepup=report_publish"));
    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe("/");
  });
});

describe("TC-053 fresh MFA → step-up claims", () => {
  it("ma = now − 10 s: 302 #sso= whose token carries sa = report_publish and at = ma in seconds", async () => {
    const cookie = await signIn();
    clock = at(10);
    const response = await launch(cookie, "/domains/forensic?stepup=report_publish");
    expect(response?.status).toBe(302);
    const location = new URL(response!.headers.get("location")!);
    expect(location.origin).toBe(TARGETS.forensic);
    expect(location.search).toBe("");
    const token = tokenOf(response);
    const claims = await verifyPlatformToken(token, {
      kind: "launch",
      expectedAud: "forensic",
      jwks: createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!,
      now: clock,
    });
    expect(claims.sa).toBe("report_publish");
    expect(claims.at).toBe(Math.floor(NOW.getTime() / 1000));
  });

  it("window: MFA age 241 s → reverify redirect, nothing minted; exactly 240 s still mints (coordinator window ≤ 240 s)", async () => {
    const cookie = await signIn();
    clock = at(241);
    expect((await launch(cookie, "/domains/forensic?stepup=report_publish"))?.headers.get("location")).toBe(STEPUP_NEXT);
    clock = at(240);
    const fresh = await launch(cookie, "/domains/forensic?stepup=report_publish");
    expect(decodeJwt(tokenOf(fresh)).sa).toBe("report_publish");
    expect(decodeJwt(tokenOf(fresh)).at).toBe(Math.floor(NOW.getTime() / 1000));
  });

  it("after reverify the token's at is the reverify time", async () => {
    const cookie = await signIn();

    clock = at(900);
    expect((await launch(cookie, "/domains/forensic?stepup=report_publish"))?.headers.get("location")).toBe(STEPUP_NEXT);
    const reverified = await gateway.handleAuthRoute(reverifyRequest(cookie, { totp: await currentCode(clock), action: "report_publish" }));
    expect(reverified?.status).toBe(200);
    clock = at(905);
    const payload = decodeJwt(tokenOf(await launch(cookieOf(reverified), "/domains/forensic?stepup=report_publish")));
    expect(payload.sa).toBe("report_publish");
    expect(payload.at).toBe(Math.floor(at(900).getTime() / 1000));
  });
});

describe("one fresh TOTP buys one step-up launch (P06 security review F-2)", () => {
  it("a step-up launch re-issues the same session without ma; the next step-up launch re-verifies; normal launches still work", async () => {
    const cookie = await signIn();
    const before = (await sessionOf(cookie))!;
    clock = at(20);
    const first = await launch(cookie, "/domains/forensic?stepup=report_publish");
    expect(decodeJwt(tokenOf(first)).sa).toBe("report_publish");
    const setCookie = first!.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^platform_session=/);
    expect(setCookie).toContain(`Max-Age=${Math.ceil((before.expiresAtMs - clock.getTime()) / 1000)}`);
    const spent = (await sessionOf(cookieOf(first)))!;
    expect(spent.sessionId).toBe(before.sessionId);
    expect(spent.expiresAtMs).toBe(before.expiresAtMs);
    expect(spent.mfaAtMs).toBeUndefined();

    const second = await launch(cookieOf(first), "/domains/forensic?stepup=report_publish");
    expect(second?.headers.get("location")).toBe(STEPUP_NEXT);
    const normal = await launch(cookieOf(first), "/domains/forensic");
    expect(decodeJwt(tokenOf(normal)).sa).toBeUndefined();
    expect(normal?.headers.get("set-cookie")).toBeNull();
  });

  it("the launch decision evidence records the step-up request", async () => {
    const cookie = await signIn();
    clock = at(5);
    await launch(cookie, "/domains/forensic?stepup=report_publish");
    const launches = evidence.filter((entry) => entry.action === "platform.launch.forensic");
    expect(launches.at(-1)?.path).toBe("/domains/forensic?stepup=report_publish");
  });
});

describe("TC-054 step-up ignored elsewhere", () => {
  it("dopams with stepup, forensic with another stepup value or none → token without sa/at, even with stale MFA", async () => {
    const cookie = await signIn();
    clock = at(1000); // stale MFA: still no re-verify redirect for these
    for (const path of [
      "/domains/dopams?stepup=report_publish",
      "/domains/social-media?stepup=report_publish",
      "/domains/forensic?stepup=evidence_delete",
      "/domains/forensic",
    ]) {
      const response = await launch(cookie, path);
      expect(response?.status, path).toBe(302);
      const payload = decodeJwt(tokenOf(response));
      expect(payload.sa, path).toBeUndefined();
      expect(payload.at, path).toBeUndefined();
    }
  });
});
