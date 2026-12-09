// ADR-006 P1-07: the /domains/<app> launch handoff carries no token. The shell requests the destination's access
// token first (POST /api/v1/platform/auth/token, cookie pp_at_<audience>); the launch only records the entitlement
// decision and redirects. (Replaces the FR-015 TC-004 / TC-026 launch-token cases.)
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { generateTestKeyPair, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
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
const JWS_SHAPE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\./;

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

describe("launch handoff without a token (ADR-006 P1-07)", () => {
  it("GET /domains/dopams as a TOTP session → 302 to the target with no fragment, no query and no Set-Cookie", async () => {
    const response = await launch("dopams");
    expect(response?.status).toBe(302);
    const raw = response!.headers.get("location")!;
    expect(raw).toBe(TARGETS.dopams);
    expect(raw).not.toMatch(JWS_SHAPE);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response?.headers.get("set-cookie")).toBeNull();
  });

  it("every destination, IQW included, is a plain redirect to its target", async () => {
    for (const slug of ["forensic", "social-media", "iqw"] as const) {
      const response = await launch(slug);
      expect(response?.status).toBe(302);
      expect(response!.headers.get("location")).toBe(TARGETS[slug]);
    }
  });

  it("no session → 302 / and no token", async () => {
    const response = await gateway.handleLaunchRoute(new Request("http://platform/domains/dopams"));
    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe("/");
  });

  it("launch logging names the app and carries no token", async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "info").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    await launch("dopams");
    expect(lines.some((l) => l.includes('"event":"platform_launch"') && l.includes('"app":"dopams"'))).toBe(true);
    expect(lines.some((l) => JWS_SHAPE.test(l))).toBe(false);
  });
});

describe("launch-routes.ts mints nothing (static)", () => {
  it("neither imports nor calls a token minting or HMAC primitive", () => {
    const source = readFileSync(join(REPO_ROOT, "apps/platform-api/src/auth/launch-routes.ts"), "utf8");
    expect(source).not.toMatch(/create\s*Hmac|"sha256"/);
    expect(source).not.toMatch(/mint[A-Z]\w*Token|SignJWT|signingKey/);
  });
});
