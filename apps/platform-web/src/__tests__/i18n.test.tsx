// FR-016 unit tests (docs/spec/ap-kavach/lld/FR-016-tests.md TC-015..TC-018, TC-023, TC-024).
// Runs in the node environment with stubbed window/document (no jsdom dependency in the register);
// the interactive switcher cases TC-020..TC-022 run in a real browser: e2e/tests/platform-language.spec.ts.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlatformAppView, PlatformMeResponse, PlatformShellData } from "../platform-api";

interface FakeDocument {
  documentElement: { lang: string };
  title: string;
}

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => (data.has(key) ? data.get(key)! : null)),
    setItem: vi.fn((key: string, value: string) => void data.set(key, value)),
    removeItem: vi.fn((key: string) => void data.delete(key)),
    data,
  };
}

function throwingStorage() {
  return {
    getItem: vi.fn(() => {
      throw new DOMException("blocked", "SecurityError");
    }),
    setItem: vi.fn(() => {
      throw new DOMException("blocked", "SecurityError");
    }),
  };
}

/** Fresh evaluation of src/i18n.ts against the given storage (D-4 initial language). */
async function loadI18n(storage: unknown) {
  const doc: FakeDocument = { documentElement: { lang: "" }, title: "" };
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("document", doc);
  vi.resetModules();
  const mod = await import("../i18n");
  return { mod, i18n: mod.default, doc };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  const { default: i18n } = await import("../i18n");
  await i18n.changeLanguage("en");
});

describe("platform-web i18n initialisation (FR-016 D-4)", () => {
  it("TC-015 defaults to English with empty storage", async () => {
    const { i18n, doc } = await loadI18n(memoryStorage());
    expect(i18n.language).toBe("en");
    expect(doc.documentElement.lang).toBe("en");
  });

  it("TC-016 restores a stored Telugu choice", async () => {
    const { i18n, doc } = await loadI18n(memoryStorage({ platform_lang: "te" }));
    const { default: te } = await import("../locales/te");
    expect(i18n.language).toBe("te");
    expect(doc.documentElement.lang).toBe("te");
    expect(doc.title).toBe(te["shell.title"]);
  });

  it("TC-017 / AT-FR016-07 ignores a bad stored value silently", async () => {
    const { i18n, mod, doc } = await loadI18n(memoryStorage({ platform_lang: "xx" }));
    expect(mod.readStoredLanguage()).toBeNull();
    expect(i18n.language).toBe("en");
    expect(doc.documentElement.lang).toBe("en");
  });

  it("TC-018 / AT-FR016-07 blocked storage: Telugu applies for the session, no exception", async () => {
    const storage = throwingStorage();
    const { i18n, mod, doc } = await loadI18n(storage);
    expect(i18n.language).toBe("en");
    expect(() => mod.storeLanguage("te")).not.toThrow();
    await i18n.changeLanguage("te");
    expect(i18n.language).toBe("te");
    expect(doc.documentElement.lang).toBe("te");
    expect(storage.setItem).toHaveBeenCalled();
  });

  it("persists a choice where storage is available", async () => {
    const storage = memoryStorage();
    const { mod } = await loadI18n(storage);
    mod.storeLanguage("te");
    expect(storage.data.get("platform_lang")).toBe("te");
  });

  it("TC-023 document title follows the language", async () => {
    const { i18n, doc } = await loadI18n(memoryStorage());
    const { default: en } = await import("../locales/en");
    const { default: te } = await import("../locales/te");
    expect(doc.title).toBe(en["shell.title"]);
    await i18n.changeLanguage("te");
    expect(doc.title).toBe(te["shell.title"]);
    await i18n.changeLanguage("en");
    expect(doc.title).toBe(en["shell.title"]);
  });

  it("maps platform error codes to errors.<code> and falls back for unknown codes", async () => {
    const { mod } = await loadI18n(memoryStorage());
    const { default: en } = await import("../locales/en");
    expect(mod.errorMessage("LOGIN_LOCKED", "login.failed")).toBe(en["errors.login_locked"]);
    expect(mod.errorMessage("SOMETHING_NEW", "login.failed")).toBe(en["login.failed"]);
    expect(mod.errorMessage("", "users.load_failed")).toBe(en["users.load_failed"]);
  });
});

describe("TC-024 every platform-web component renders in Telugu without missing keys", () => {
  it("renders with te and no en fallback, leaving no raw keys or English section strings", async () => {
    const { i18n } = await loadI18n(memoryStorage({ platform_lang: "te" }));
    const { default: en } = await import("../locales/en");
    const { default: te } = await import("../locales/te");
    const App = (await import("../App")).default;
    const { ShellDashboard, ShellHeader } = await import("../App");
    const { LoginScreen } = await import("../components/LoginScreen");
    const { GovBanner } = await import("../components/GovBranding");
    const { LanguageSwitcher } = await import("../components/LanguageSwitcher");

    const missing: string[] = [];
    const previousFallback = i18n.options.fallbackLng;
    i18n.options.fallbackLng = false;
    i18n.options.saveMissing = true;
    i18n.options.missingKeyHandler = (_lngs, _ns, key) => {
      missing.push(key);
    };
    try {
      const markup = [
        renderToStaticMarkup(<App />),
        renderToStaticMarkup(<LoginScreen onSignedIn={() => undefined} />),
        renderToStaticMarkup(<GovBanner />),
        renderToStaticMarkup(<LanguageSwitcher />),
        renderToStaticMarkup(<ShellHeader user={sessionUser} onSignOut={() => undefined} />),
        renderToStaticMarkup(<ShellDashboard data={shellData} />),
      ].join("\n");

      expect(missing).toEqual([]);
      expect(markup).not.toMatch(/\b(common|shell|launcher|audit|gov|login|users|errors)\.[a-z_]+\b/);
      expect(markup).toContain(te["launcher.heading"]);
      expect(markup).toContain(te["users.heading"]);
      expect(markup).toContain(te["login.restricted"]);
      expect(markup).not.toContain(en["launcher.heading"]);
      expect(markup).not.toContain(en["login.restricted"]);
      expect(markup).toContain('lang="te"');
    } finally {
      i18n.options.fallbackLng = previousFallback;
      i18n.options.saveMissing = false;
      i18n.options.missingKeyHandler = undefined;
    }
  });
});

const sessionUser = {
  user_id: "user-admin-001",
  username: "admin",
  display_name: "Platform Admin",
  persona: "platform_admin",
  org_id: "state-hq",
} as unknown as Parameters<typeof import("../App").ShellHeader>[0]["user"];

const me: PlatformMeResponse = {
  schema_version: "platform.claims.v1",
  claim_version: 1,
  source_version: "idp-seed-v1",
  subject: {
    user_id: "user-admin-001",
    persona: "platform_admin",
    display_name: "Platform Admin",
    tenant_id: "state-police",
    org_id: "state-hq",
  },
  modules: ["dopams", "iqw"],
  domain_permissions: [
    { domain: "dopams", permissions: ["case:read"] },
    { domain: "platform", permissions: ["user:manage"] },
  ],
  mfa_verified: true,
  expires_at: "2026-07-01T19:30:00Z",
} as PlatformMeResponse;

const apps: PlatformAppView[] = [
  {
    id: "dopams",
    label: "DOPAMS",
    module: "dopams",
    domain: "dopams",
    state: "pilot",
    launch_url: "/domains/dopams",
    description: "DOPAMS module",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    entitlement: { allowed: true, reason: "ALLOW", policy_version: "platform.entitlements.v1" },
    platform_claim_gate: {
      domain: "dopams",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P7-dopams-evidence",
      checked_at: "2026-07-02T00:00:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
  } as PlatformAppView,
  {
    id: "forensic",
    label: "Forensic Lab",
    module: "forensic",
    domain: "forensic",
    state: "planned",
    description: "Forensic module",
    status_reason_code: "APP_PLANNED",
    entitlement: { allowed: false, reason: "ENTITLEMENT_DENIED", policy_version: "platform.entitlements.v1" },
    platform_claim_gate: {
      domain: "forensic",
      status: "pending",
      server_side_enforced: false,
      evidence_ref: "P7-forensic-evidence",
      checked_at: "2026-07-02T00:00:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_PENDING",
    },
  } as PlatformAppView,
];

const shellData: PlatformShellData = {
  me,
  registry: {
    registry_version: "platform.app_registry.v1",
    apps,
    pagination: { limit: 100, offset: 0, total: apps.length, next_offset: null },
  } as PlatformShellData["registry"],
};
