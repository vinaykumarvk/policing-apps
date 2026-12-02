// FR-015 WP-1 launch tokens through the real gateway (FR-015-tests TC-004, TC-005 static part, TC-026 platform side;
// D-2 shape, D-5 fragment-only, D-3 no HMAC).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createJwksResolver, verifyPlatformToken } from "../../../../packages/authz/src";
import { generateTestKeyPair, publicKeysJson, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { createAuthGateway, type AuthGateway } from "../auth/gateway";
import { gatewayOptionsFromEnv } from "../auth/gateway-env";
import { NOW, PASSWORD, SESSION_SECRET, cookieOf, currentCode, loginRequest, personaStore } from "./fr015-helpers";

const REPO_ROOT = resolve(__dirname, "../../../..");
const TARGETS = {
  dopams: "https://dopams.example.gov",
  forensic: "https://forensic.example.gov",
  "social-media": "https://sm.example.gov",
  iqw: "https://iqw.example.gov",
};

let pair: TestKeyPair;
let gateway: AuthGateway;
let cookie: string;

beforeAll(async () => {
  pair = await generateTestKeyPair();
  gateway = createAuthGateway(
    await gatewayOptionsFromEnv(
      {
        PLATFORM_SESSION_SECRET: SESSION_SECRET,
        PLATFORM_TOKEN_SIGNING_KEY: await pair.privateJwkJson(),
        PLATFORM_LAUNCH_TARGETS: JSON.stringify(TARGETS),
        PLATFORM_DEMO_ALLOW_ALL_LAUNCHES: "true",
      },
      { store: personaStore(), now: () => NOW, secureCookies: false },
    ),
  );
  cookie = cookieOf(
    await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: await currentCode() })),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

const launch = (slug: string) =>
  gateway.handleLaunchRoute(new Request(`http://platform/domains/${slug}`, { headers: { cookie } }));

describe("TC-004 launch token shape (D-2)", () => {
  it("GET /domains/dopams as a TOTP session → 302 …/#sso=<EdDSA JWS>, no ?sso=", async () => {
    const response = await launch("dopams");
    expect(response?.status).toBe(302);
    const location = new URL(response!.headers.get("location")!);
    expect(location.origin).toBe(TARGETS.dopams);
    expect(location.search).toBe("");
    expect(location.searchParams.has("sso")).toBe(false);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("referrer-policy")).toBe("no-referrer");
    const token = new URLSearchParams(location.hash.slice(1)).get("sso")!;

    expect(decodeProtectedHeader(token)).toEqual({ alg: "EdDSA", kid: pair.kid, typ: "launch+jwt" });
    const payload = decodeJwt(token) as Record<string, unknown> & { iat: number; exp: number };
    expect(payload.iss).toBe("platform-api");
    expect(payload.aud).toBe("dopams");
    expect(payload.a).toBe("dopams");
    expect(payload.exp - payload.iat).toBe(60);
    expect(payload.jti).toBe(payload.n);
    expect(payload.u).toBe("pilot_operator");
    expect(Array.isArray(payload.j)).toBe(true);
    expect(Array.isArray(payload.postings)).toBe(true);

    const verified = await verifyPlatformToken(token, {
      kind: "launch",
      expectedAud: "dopams",
      jwks: createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!,
      now: NOW,
    });
    expect(verified.u).toBe("pilot_operator");
  });

  it("each SPA destination gets its own audience; IQW receives the token in the fragment of /sso (D-11)", async () => {
    const jwks = createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!;
    for (const slug of ["forensic", "social-media"] as const) {
      const location = new URL((await launch(slug))!.headers.get("location")!);
      const token = new URLSearchParams(location.hash.slice(1)).get("sso")!;
      await expect(verifyPlatformToken(token, { kind: "launch", expectedAud: slug, jwks, now: NOW })).resolves.toMatchObject({ a: slug });
    }
    const iqw = new URL((await launch("iqw"))!.headers.get("location")!);
    expect(iqw.pathname).toBe("/sso");
    expect(iqw.search).toBe("");
    const iqwToken = new URLSearchParams(iqw.hash.slice(1)).get("token")!;
    await expect(verifyPlatformToken(iqwToken, { kind: "launch", expectedAud: "iqw", jwks, now: NOW })).resolves.toMatchObject({ a: "iqw" });
  });

  it("no session → 302 / and no token", async () => {
    const response = await gateway.handleLaunchRoute(new Request("http://platform/domains/dopams"));
    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe("/");
  });

  it("TC-026 (platform side): launch logging carries the jti only, never the token", async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "info").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    const location = new URL((await launch("dopams"))!.headers.get("location")!);
    const token = new URLSearchParams(location.hash.slice(1)).get("sso")!;
    const jti = decodeJwt(token).jti as string;
    expect(lines.some((l) => l.includes(jti))).toBe(true);
    expect(lines.some((l) => l.includes(token) || l.includes(token.split(".")[2]))).toBe(false);
  });
});

describe("TC-005 no HMAC launch signing left (static)", () => {
  it("launch-routes.ts neither imports nor calls an HMAC primitive", () => {
    const source = readFileSync(join(REPO_ROOT, "apps/platform-api/src/auth/launch-routes.ts"), "utf8");
    expect(source).not.toMatch(/create\s*Hmac|"sha256"/);
    expect(source).toMatch(/mintLaunchToken/);
  });
});
