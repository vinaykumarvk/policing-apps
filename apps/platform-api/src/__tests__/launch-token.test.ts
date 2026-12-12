// ADR-006 P1-07: the /domains/<app> launch handoff carries no token. The shell requests the destination's access
// token first (POST /api/v1/platform/auth/token, cookie pp_at_<audience>); the launch only records the entitlement
// decision and redirects. (Replaces the FR-015 TC-004 / TC-026 launch-token cases.)
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { generateTestKeyPair, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { createAuthGateway, type AuthGateway } from "../auth/gateway";
import { edgeMountsFromEnv, gatewayOptionsFromEnv } from "../auth/gateway-env";
import { resolveLaunchTargets } from "../auth/launch-routes";
import { NOW, PASSWORD, SESSION_SECRET, cookieOf, currentCode, loginRequest, personaStore } from "./fr015-helpers";

const REPO_ROOT = resolve(__dirname, "../../../..");
/** D-P2-4: the four mounted domains launch to their same-origin mount; only iqw/knowledge are configurable. */
const TARGETS = {
  dopams: "/dopams/",
  forensic: "/forensic/",
  "social-media": "/social/",
  kavach: "/kavach/",
  iqw: "https://iqw.example.gov",
};
/** What an operator may still have in PLATFORM_LAUNCH_TARGETS from Phase 1: the mounted entries are ignored. */
const CONFIGURED = {
  dopams: "https://dopams.example.gov",
  forensic: "https://forensic.example.gov",
  "social-media": "https://sm.example.gov",
  kavach: "https://kavach.example.gov",
  iqw: "https://iqw.example.gov",
};
const warnings: string[] = [];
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
        PLATFORM_LAUNCH_TARGETS: JSON.stringify(CONFIGURED),
        PLATFORM_DEMO_ALLOW_ALL_LAUNCHES: "true",
      },
      { store: personaStore(), now: () => NOW, secureCookies: false, warn: (m) => void warnings.push(m) },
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
    for (const slug of ["forensic", "social-media", "kavach", "iqw"] as const) {
      const response = await launch(slug);
      expect(response?.status).toBe(302);
      expect(response!.headers.get("location")).toBe(TARGETS[slug]);
    }
  });

  it("D-P2-4: the mounted domains 302 to their same-origin mount (/dopams/, /forensic/, /social/, /kavach/)", async () => {
    const expected: Array<[string, string]> = [
      ["dopams", "/dopams/"],
      ["forensic", "/forensic/"],
      ["social-media", "/social/"],
      ["kavach", "/kavach/"],
    ];
    for (const [slug, mount] of expected) {
      const response = await launch(slug);
      expect(response?.status, slug).toBe(302);
      const location = response!.headers.get("location")!;
      expect(location, slug).toBe(mount);
      // relative: resolves to the platform host itself, never another host
      expect(new URL(location, "https://platform.example.gov").origin, slug).toBe("https://platform.example.gov");
    }
  });

  it("PLATFORM_LAUNCH_TARGETS entries for the mounted domains are ignored with one startup warning; iqw is kept", async () => {
    const ignored = warnings.filter((w) => w.includes("PLATFORM_LAUNCH_TARGETS"));
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatch(/ignored for dopams, forensic, social-media, kavach/);
    expect((await launch("iqw"))!.headers.get("location")).toBe("https://iqw.example.gov");
    for (const slug of ["dopams", "forensic", "social-media", "kavach"] as const) {
      expect((await launch(slug))!.headers.get("location"), slug).not.toBe(CONFIGURED[slug]);
    }
  });

  it("without PLATFORM_LAUNCH_TARGETS: mounts for the four domains, the external defaults for iqw and knowledge", async () => {
    const quiet: string[] = [];
    const g = createAuthGateway(
      await gatewayOptionsFromEnv(
        {
          PLATFORM_SESSION_SECRET: SESSION_SECRET,
          PLATFORM_TOKEN_SIGNING_KEY: await pair.privateJwkJson(),
          PLATFORM_DEMO_ALLOW_ALL_LAUNCHES: "true",
        },
        { store: personaStore(), now: () => NOW, secureCookies: false, warn: (m) => void quiet.push(m) },
      ),
    );
    const c = cookieOf(
      await g.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: await currentCode() })),
    );
    const go = (slug: string) => g.handleLaunchRoute(new Request(`http://platform/domains/${slug}`, { headers: { cookie: c } }));
    expect((await go("social-media"))!.headers.get("location")).toBe("/social/");
    expect((await go("kavach"))!.headers.get("location")).toBe("/kavach/");
    expect((await go("iqw"))!.headers.get("location")).toMatch(/^https:\/\//);
    expect(quiet).toEqual([]);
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

describe("ADR-006 D-P6-2: iqw and knowledge launch to their edge mount when PLATFORM_EDGE_MOUNTS lists them", () => {
  async function gatewayWith(env: Record<string, string>, warn: string[] = []) {
    const g = createAuthGateway(
      await gatewayOptionsFromEnv(
        {
          PLATFORM_SESSION_SECRET: SESSION_SECRET,
          PLATFORM_TOKEN_SIGNING_KEY: await pair.privateJwkJson(),
          PLATFORM_DEMO_ALLOW_ALL_LAUNCHES: "true",
          ...env,
        },
        { store: personaStore(), now: () => NOW, secureCookies: false, warn: (m) => void warn.push(m) },
      ),
    );
    const c = cookieOf(
      await g.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD, totp: await currentCode() })),
    );
    return (slug: string) => g.handleLaunchRoute(new Request(`http://platform/domains/${slug}`, { headers: { cookie: c } }));
  }

  it("PLATFORM_EDGE_MOUNTS=iqw,knowledge: /domains/iqw -> /iqw/, /domains/knowledge -> /knowledge/ (same origin)", async () => {
    const go = await gatewayWith({ PLATFORM_EDGE_MOUNTS: "iqw, knowledge", PLATFORM_LAUNCH_TARGETS: JSON.stringify({ iqw: "https://iqw.example.gov" }) });
    for (const [slug, mount] of [["iqw", "/iqw/"], ["knowledge", "/knowledge/"]] as const) {
      const response = await go(slug);
      expect(response?.status, slug).toBe(302);
      const location = response!.headers.get("location")!;
      expect(location, slug).toBe(mount);
      expect(new URL(location, "https://platform.example.gov").origin, slug).toBe("https://platform.example.gov");
      expect(response?.headers.get("set-cookie")).toBeNull();
    }
    expect((await go("dopams"))!.headers.get("location")).toBe("/dopams/");
  });

  it("only the listed app switches; the other keeps its old external target", async () => {
    const go = await gatewayWith({ PLATFORM_EDGE_MOUNTS: "knowledge", PLATFORM_LAUNCH_TARGETS: JSON.stringify({ iqw: "https://iqw.example.gov" }) });
    expect((await go("knowledge"))!.headers.get("location")).toBe("/knowledge/");
    expect((await go("iqw"))!.headers.get("location")).toBe("https://iqw.example.gov");
  });

  it("unset: both keep the external defaults (unchanged from Phase 2)", () => {
    const targets = resolveLaunchTargets(undefined, edgeMountsFromEnv(undefined));
    expect(targets.iqw).toMatch(/^https:\/\//);
    expect(targets.knowledge).toMatch(/^https:\/\//);
    expect(resolveLaunchTargets(undefined, ["iqw", "knowledge"])).toMatchObject({ iqw: "/iqw/", knowledge: "/knowledge/" });
  });

  it("unknown or in-repo entries are ignored with one warning; they cannot move a mounted domain", async () => {
    const warn: string[] = [];
    expect(edgeMountsFromEnv("dopams, iqw, nope, iqw", (m) => void warn.push(m))).toEqual(["iqw"]);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatch(/PLATFORM_EDGE_MOUNTS entries ignored for dopams, nope/);
    expect(resolveLaunchTargets(undefined, ["dopams"]).dopams).toBe("/dopams/");
  });
});

describe("launch-routes.ts mints nothing (static)", () => {
  it("neither imports nor calls a token minting or HMAC primitive", () => {
    const source = readFileSync(join(REPO_ROOT, "apps/platform-api/src/auth/launch-routes.ts"), "utf8");
    expect(source).not.toMatch(/create\s*Hmac|"sha256"/);
    expect(source).not.toMatch(/mint[A-Z]\w*Token|SignJWT|signingKey/);
  });

  it("no absolute default target for the mounted domains is left in platform-api src (D-P2-4)", () => {
    const source = readFileSync(join(REPO_ROOT, "apps/platform-api/src/auth/launch-routes.ts"), "utf8");
    expect(source).not.toMatch(/https?:\/\/police-(dopams|forensic|smmt)\./);
  });
});
