// kavach-ui browser fixtures: the kavach-api is mocked IN THE BROWSER (page.route on the same-origin /kavach/api proxy
// path), with contract-shaped responses (API-KAV-AUTH-001..003, SessionUser). No backend, database or secret is used;
// the "tokens" are opaque test strings; the exchange answers { user } and a Set-Cookie (cookie-only session).
// The real token chain (platform launch → kavach-api exchange) is covered by apps/kavach-api platform-sso-chain.test.ts.
import type { Page, Request } from "@playwright/test";
import en from "../../../apps/kavach-ui/src/locales/en";
import te from "../../../apps/kavach-ui/src/locales/te";

export const LOCALES = { en, te } as const;
export type Lang = keyof typeof LOCALES;

export const LAUNCH_TOKEN = "launch.token-value-0123456789abcdef";
export const DLG_TOKEN = "delegation.token-value-fedcba9876543210";

export interface PostingClaim {
  path: string;
  rank: string | null;
  rank_level: number | null;
  designation: string | null;
  additionalCharge?: boolean;
}

export interface Persona {
  username: string;
  displayName: string;
  roles: string[];
  scopePaths: string[];
  /** session postings (FR-012 sign-off eligibility); [] when absent */
  postings?: PostingClaim[];
}

export const PERSONAS = {
  spGuntur: { username: "p-sp-gnt", displayName: "SP Guntur", roles: ["ap_officer", "sp"], scopePaths: ["ap.rng_guntur.dst_2814"] },
  sho: { username: "p-sho-ps1", displayName: "SHO Station 1", roles: ["ap_officer", "sho"], scopePaths: ["ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001"] },
  analyst: { username: "p-an-gnt", displayName: "Analyst Guntur", roles: ["ap_analyst", "analyst"], scopePaths: ["ap.rng_guntur.dst_2814"] },
  admin: { username: "p-admin", displayName: "Platform Admin", roles: ["platform_administrator"], scopePaths: [] },
} satisfies Record<string, Persona>;

/** Default GET /api/v1/kavach/config answer (contract KavachClientConfig; IMAGE_POLICY=testing). */
export const KAVACH_CONFIG = {
  imagePolicy: "testing",
  visionModel: "stub-vision-model-v1",
  visionRoute: "VISION_ANALYSIS",
  maxImageBytes: 10485760,
  acceptedMimeTypes: ["image/jpeg", "image/png", "image/webp"],
  uploadsAllowed: true,
  platformLaunchUrl: "http://127.0.0.1/domains/kavach",
} as const;

export interface MockOptions {
  persona?: Persona;
  language?: Lang;
  /** exchange answers this error code (status from the contract) instead of a session */
  ssoError?: { status: number; code: string };
  /** delay (ms) before the exchange answers, to observe the SsoGate */
  ssoDelayMs?: number;
  /** a session cookie exists already (reload / bookmark) */
  signedIn?: boolean;
}

export interface MockState {
  calls: { sso: Array<{ body: Record<string, unknown>; referer: string | null }>; me: number; logout: number; all: Request[] };
  /** server-side revocation: every later /me answers 401 TOKEN_REVOKED */
  revoke: () => void;
}

export async function mockKavachApi(page: Page, o: MockOptions = {}): Promise<MockState> {
  const persona = o.persona ?? PERSONAS.spGuntur;
  let session = o.signedIn ?? false;
  let revoked = false;
  const state: MockState = {
    calls: { sso: [], me: 0, logout: 0, all: [] },
    revoke: () => {
      revoked = true;
    },
  };
  const user = {
    userId: persona.username,
    username: persona.username,
    displayName: persona.displayName,
    roles: persona.roles,
    postings: persona.postings ?? [],
    scopePaths: persona.scopePaths,
    ...(o.language ? { language: o.language } : {}),
  };
  page.on("request", (r) => {
    if (r.url().includes("/kavach/")) state.calls.all.push(r);
  });
  await page.route("**/kavach/api/v1/auth/platform-sso", async (route) => {
    const req = route.request();
    state.calls.sso.push({ body: JSON.parse(req.postData() ?? "{}"), referer: (await req.headerValue("referer")) ?? null });
    if (o.ssoDelayMs) await new Promise((r) => setTimeout(r, o.ssoDelayMs));
    if (o.ssoError) {
      await route.fulfill({ status: o.ssoError.status, contentType: "application/json", body: JSON.stringify({ error: o.ssoError.code, message: o.ssoError.code, statusCode: o.ssoError.status }) });
      return;
    }
    session = true;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "set-cookie": "kavach_session=opaque; Path=/; HttpOnly; SameSite=Strict; Max-Age=900" },
      body: JSON.stringify({ user }), // cookie-only: the exchange answers { user } (contract amendment)
    });
  });
  await page.route("**/kavach/api/v1/auth/me", async (route) => {
    state.calls.me += 1;
    if (!session || revoked) {
      const code = revoked ? "TOKEN_REVOKED" : "AUTHENTICATION_REQUIRED";
      await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: code, message: code, statusCode: 401 }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(user) });
  });
  await page.route("**/kavach/api/v1/auth/logout", async (route) => {
    state.calls.logout += 1;
    session = false;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  // SCR-002 (FR-004): the query console loads the caller's recent questions on open; default = none (specs that test
  // the console register their own routes after this, which take precedence)
  await page.route("**/kavach/api/v1/query/history*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [], nextCursor: null }) }),
  );
  // SCR-004 (FR-006): client configuration (contract KavachClientConfig, IMAGE_POLICY=testing); specs that need another
  // policy register their own route after this, which takes precedence
  await page.route("**/kavach/api/v1/kavach/config", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(KAVACH_CONFIG) }),
  );
  // SCR-012 (FR-013): the model-evaluation screen (platform administrator home) loads the version list on open;
  // default = none registered (model-evaluation.spec.ts registers its own routes after this, which take precedence)
  await page.route("**/kavach/api/v1/evaluation/models", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }),
  );
  // the platform pages a link may lead to (never reached in these tests; answered so nothing leaks to a real host)
  await page.route(/\/domains\/kavach$/, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>platform</title>" }));
  // FR-011 (P16): contract-shaped defaults for the map, alerts, rules and dashboard APIs and the same-origin tile paths,
  // so every screen renders data; specs that test these screens register their own routes afterwards (precedence).
  await mockFr011Defaults(page);
  return state;
}

/** Waits for every finite animation (menus, drawer) to finish; spinners are infinite and ignored. */
export async function animationsSettled(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

/** The language the project runs in (mobile-te → te). */
export function projectLang(projectName: string): Lang {
  return projectName.endsWith("-te") ? "te" : "en";
}

// ───────────── FR-011 (P16) defaults: SCR-005..008 ─────────────
export const FR011_NODES = [
  { nodePath: "ap", level: "STATE", code: "AP", nameEn: "Andhra Pradesh", nameTe: "ఆంధ్రప్రదేశ్", bbox: [76.5, 12.5, 85.0, 19.5] },
  { nodePath: "ap.rng_guntur", level: "RANGE", code: "RNG_GUNTUR", nameEn: "Guntur Range", nameTe: "గుంటూరు రేంజ్", bbox: [79.2, 15.5, 81.0, 16.9] },
  { nodePath: "ap.rng_guntur.dst_2814", level: "DISTRICT", code: "2814", nameEn: "Guntur", nameTe: "గుంటూరు", bbox: [79.9, 15.9, 80.7, 16.6] },
  { nodePath: "ap.rng_guntur.dst_2814.sdv_281401", level: "SUB_DIVISION", code: "281401", nameEn: "Guntur Sub-Division 1", nameTe: "గుంటూరు సబ్-డివిజన్ 1", bbox: [80.3, 16.2, 80.5, 16.4] },
  { nodePath: "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101", level: "CIRCLE", code: "28140101", nameEn: "Guntur Circle 1", nameTe: "గుంటూరు సర్కిల్ 1", bbox: [80.4, 16.25, 80.48, 16.33] },
  { nodePath: "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001", level: "POLICE_STATION", code: "28140001", nameEn: "Guntur PS 01", nameTe: "గుంటూరు పోలీస్ స్టేషన్ 01", bbox: [80.42, 16.28, 80.46, 16.32] },
  { nodePath: "ap.rng_eluru.dst_2812", level: "DISTRICT", code: "2812", nameEn: "Krishna", nameTe: "కృష్ణా", bbox: [80.6, 15.7, 81.5, 16.8] },
] as const;

export const FR011_HEADS = [
  { code: "BOD", nameEn: "Offences affecting the human body", nameTe: "శరీరంపై నేరాలు", parentCode: null },
  { code: "PRP", nameEn: "Offences against property", nameTe: "ఆస్తి నేరాలు", parentCode: null },
  { code: "PRP_THF", nameEn: "Theft", nameTe: "దొంగతనం", parentCode: "PRP" },
  { code: "PRP_BUR", nameEn: "Burglary", nameTe: "కన్నం వేసి దొంగతనం", parentCode: "PRP" },
];

export const KPI_SETS: Record<string, string[]> = {
  STATE: ["FIR_COUNT", "CRIME_HEAD_MIX", "PENDENCY_90", "ARRESTS", "OPEN_ALERTS", "ANOMALIES", "FORECAST_4W", "PENDING_SIGNOFFS", "GEO_UNRESOLVED"],
  RANGE: ["FIR_COUNT", "CRIME_HEAD_MIX", "PENDENCY_90", "ARRESTS", "OPEN_ALERTS", "ANOMALIES", "FORECAST_4W", "PENDING_SIGNOFFS", "RECO_STATUS"],
  DISTRICT: ["FIR_COUNT", "CRIME_HEAD_MIX", "PENDENCY_60", "PENDENCY_90", "ARRESTS", "OPEN_ALERTS", "HOTSPOTS_ACTIVE", "ANOMALIES", "FORECAST_4W", "RECO_STATUS", "PENDING_SIGNOFFS", "GEO_UNRESOLVED"],
  SUB_DIVISION: ["FIR_COUNT", "CRIME_HEAD_MIX", "PENDENCY_60", "PENDENCY_90", "ARRESTS", "OPEN_ALERTS", "HOTSPOTS_ACTIVE", "ANOMALIES", "PENDING_SIGNOFFS"],
  CIRCLE: ["FIR_COUNT", "CRIME_HEAD_MIX", "PENDENCY_60", "PENDENCY_90", "ARRESTS", "OPEN_ALERTS", "HOTSPOTS_ACTIVE", "ANOMALIES", "ISSUED_PLAN", "PENDING_SIGNOFFS"],
  POLICE_STATION: ["ISSUED_PLAN", "FIR_COUNT", "CRIME_HEAD_MIX", "PENDENCY_60", "PENDENCY_90", "ARRESTS", "OPEN_ALERTS", "ANOMALIES", "GEO_UNRESOLVED"],
};

const SYNTH = { datasetProvenance: "synthetic", modelVersionId: null, computedAt: "2026-12-03T04:00:00Z", stale: false };

/** Dashboard body for a level (contract Dashboard; tile values per LLD FR-011 §6.3). */
export function dashboardFor(level: string, nodePath: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const value: Record<string, unknown> = {
    FIR_COUNT: 120,
    CRIME_HEAD_MIX: { total: 120, items: [{ code: "PRP_THF", count: 40, share: 0.333 }, { code: "BOD", count: 30, share: 0.25 }] },
    PENDENCY_60: 14,
    PENDENCY_90: 9,
    ARRESTS: 22,
    OPEN_ALERTS: 3,
    ANOMALIES: null,
    HOTSPOTS_ACTIVE: 4,
    FORECAST_4W: { crimeHead: "PRP", scope: "OWN_DISTRICT", districtPath: "ap.rng_guntur.dst_2814", weeks: [{ weekStart: "2026-12-07", predicted: 31, lower80: 25, upper80: 37 }] },
    PENDING_SIGNOFFS: { count: 2, expiringWithinHour: 1, partial: false, capped: false, unavailableApps: [] },
    RECO_STATUS: { shiftDate: "2026-12-03", shift: "EVENING", PENDING_SIGNOFF: 1, SIGNED: 0, REJECTED: 0, EXPIRED: 0, ISSUED: 1 },
    ISSUED_PLAN: { shiftDate: "2026-12-03", shift: "EVENING", plans: [] },
    GEO_UNRESOLVED: 5,
    ...over,
  };
  const baseline: Record<string, unknown> = { FIR_COUNT: 100, PENDENCY_60: 14, PENDENCY_90: 10, ARRESTS: 20, GEO_UNRESOLVED: 5 };
  return {
    level,
    nodePath,
    tiles: (KPI_SETS[level] ?? []).map((kpi) => ({ kpi, value: value[kpi] ?? null, baseline: baseline[kpi] ?? null, labelKey: `dashboard.kpi.${kpi.toLowerCase()}` })),
    provenance: SYNTH,
  };
}

const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

export async function mockFr011Defaults(page: Page): Promise<void> {
  // same-origin tiles: no basemap file in the test build; Martin not running (both answer 404, never another host)
  await page.route("**/tiles/**", (route) => route.fulfill({ status: 404, contentType: "text/plain", body: "" }));
  await page.route("**/kavach/api/v1/kavach/hierarchy/nodes*", (route) => {
    const u = new URL(route.request().url());
    const under = u.searchParams.get("under");
    const q = (u.searchParams.get("q") ?? "").toLowerCase();
    const limit = Number(u.searchParams.get("limit") ?? 20);
    const items = FR011_NODES.filter((n) => (!under || n.nodePath === under || n.nodePath.startsWith(`${under}.`)) && (!q || n.nameEn.toLowerCase().includes(q)))
      .sort((a, b) => a.nodePath.split(".").length - b.nodePath.split(".").length)
      .slice(0, limit);
    return route.fulfill(json({ items }));
  });
  await page.route("**/kavach/api/v1/kavach/crime-heads", (route) => route.fulfill(json({ items: FR011_HEADS })));
  await page.route("**/kavach/api/v1/map/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/data-quality")) return route.fulfill(json({ counts: { OCCURRENCE: 5, STATION: 3, NONE: 2 }, consumerLagSeconds: null, dlqSize: null, provenance: SYNTH }));
    return route.fulfill(json({ type: "FeatureCollection", features: [], provenance: SYNTH, attribution: "© OpenStreetMap contributors (ODbL)" }));
  });
  await page.route("**/kavach/api/v1/dashboards/**", (route) => {
    const u = new URL(route.request().url());
    const level = u.pathname.split("/").pop() ?? "DISTRICT";
    return route.fulfill(json(dashboardFor(level, u.searchParams.get("nodePath") ?? "ap")));
  });
  await page.route("**/kavach/api/v1/analytics/trends*", (route) => {
    const u = new URL(route.request().url());
    return route.fulfill(
      json({
        nodePath: u.searchParams.get("nodePath"),
        crimeHead: u.searchParams.get("crimeHead"),
        weeks: [
          { weekStart: "2026-11-09", count: 21, trend: null, seasonal: null, resid: null },
          { weekStart: "2026-11-16", count: 27, trend: null, seasonal: null, resid: null },
          { weekStart: "2026-11-23", count: 24, trend: null, seasonal: null, resid: null },
        ],
        forecast: [{ weekStart: "2026-12-07", predicted: 25, lower80: 20, upper80: 30 }],
        forecastScope: { level: "OWN_DISTRICT", districtPath: "ap.rng_guntur.dst_2814", districtNameEn: "Guntur", districtNameTe: "గుంటూరు", labelKey: "dashboard.forecast_label" },
        provenance: SYNTH,
      }),
    );
  });
  await page.route("**/kavach/api/v1/analytics/anomalies*", (route) => route.fulfill(json({ items: [], provenance: SYNTH, nextCursor: null })));
  await page.route("**/kavach/api/v1/alerts*", (route) => route.fulfill(json({ items: [], nextCursor: null })));
  await page.route("**/kavach/api/v1/alert-rules*", (route) =>
    route.request().method() === "GET" ? route.fulfill(json({ items: [], nextCursor: null })) : route.fallback(),
  );
}

export const GNT = "ap.rng_guntur.dst_2814";
export const GNT1 = `${GNT}.sdv_281401`;
export const CIR1 = `${GNT1}.cir_28140101`;
export const PS1 = `${CIR1}.ps_28140001`;
export const KRISHNA = "ap.rng_eluru.dst_2812";

const officer = (username: string, role: string, path: string, rank: string, level: number): Persona => ({
  username,
  displayName: username,
  roles: ["ap_officer", role],
  scopePaths: [path],
  postings: [{ path, rank, rank_level: level, designation: `${rank} ${path}` }],
});

export const FR011_PERSONAS = {
  dgp: officer("dgp_ap", "dgp", "ap", "DGP", 7),
  igR1: officer("ig_r1", "range_ig", "ap.rng_guntur", "IG", 5),
  spGnt: officer("sp_gnt", "sp", GNT, "SP", 4),
  sdpoGnt1: officer("sdpo_gnt1", "sdpo", GNT1, "SDPO", 3),
  ciGnt1a: officer("ci_gnt1a", "ci", CIR1, "CI", 2),
  shoPs1: officer("sho_ps1", "sho", PS1, "SHO", 1),
  analyst: PERSONAS.analyst as Persona,
};

/** Signed-in session (cookie exists), language preset, then open `#/<route>`; waits for the page h1. */
export async function openScreen(page: Page, persona: Persona, route: string, lang: Lang, setup?: () => Promise<unknown>): Promise<MockState> {
  await page.addInitScript((value) => {
    try {
      window.localStorage.setItem("kavach_lang", value);
    } catch {
      /* storage unavailable */
    }
  }, lang);
  const api = await mockKavachApi(page, { persona, signedIn: true });
  if (setup) await setup(); // spec routes registered after the defaults take precedence
  await page.goto(`/kavach/#/${route}`);
  await page.locator("#kv-main h1").waitFor();
  return api;
}

/** Every visible interactive element inside `scope` is at least 44 px high (CLAUDE.md §2). */
export async function smallTargets(page: Page, scope = "#kv-main"): Promise<string[]> {
  return page
    .locator(`${scope} button:visible, ${scope} a.kv-btn:visible, ${scope} select:visible, ${scope} input:not([type=checkbox]):visible`)
    .evaluateAll((els) =>
      els
        .map((e) => ({ h: e.getBoundingClientRect().height, html: e.outerHTML.slice(0, 90) }))
        .filter((x) => x.h > 0 && x.h < 43.5)
        .map((x) => `${Math.round(x.h)}px ${x.html}`),
    );
}

/** No horizontal page scroll (CLAUDE.md §10). */
export async function overflowX(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}
