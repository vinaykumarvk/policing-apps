// kavach-ui FR-016 unit tests (docs/spec/ap-kavach/lld/FR-016-tests.md TC-015..TC-019, TC-023, TC-024 kavach part) and
// the shell's pure modules (role navigation — AT-FR008-E04 / UX §3 matrix; fragment capture — TC-UI-008 unit part).
// Node environment with stubbed window/document (no jsdom in the dependency register); the interactive shell runs in
// a real browser (e2e/tests/kavach/shell.spec.ts).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  const fail = () => {
    throw new DOMException("blocked", "SecurityError");
  };
  return { getItem: vi.fn(fail), setItem: vi.fn(fail), removeItem: vi.fn(fail) };
}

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
});

describe("kavach-ui i18n initialisation (FR-016 D-4)", () => {
  it("TC-015 defaults to English with empty storage; <html lang=en>; title = brand", async () => {
    const { i18n, doc } = await loadI18n(memoryStorage());
    const { default: en } = await import("../locales/en");
    expect(i18n.language).toBe("en");
    expect(doc.documentElement.lang).toBe("en");
    expect(doc.title).toBe(en["app.brand"]);
  });

  it("TC-016 restores a stored Telugu choice (kavach_lang)", async () => {
    const { i18n, doc } = await loadI18n(memoryStorage({ kavach_lang: "te" }));
    expect(i18n.language).toBe("te");
    expect(doc.documentElement.lang).toBe("te");
  });

  it("TC-017 ignores a bad stored value silently", async () => {
    const { i18n, mod } = await loadI18n(memoryStorage({ kavach_lang: "xx" }));
    expect(mod.readStoredLanguage()).toBeNull();
    expect(i18n.language).toBe("en");
  });

  it("TC-018 blocked storage: Telugu applies for the session, no exception", async () => {
    const storage = throwingStorage();
    const { i18n, mod, doc } = await loadI18n(storage);
    expect(() => mod.storeLanguage("te")).not.toThrow();
    await i18n.changeLanguage("te");
    expect(doc.documentElement.lang).toBe("te");
  });

  it("TC-019 session language: no stored value + SessionUser.language te → te; stored en + session te → en (storage wins)", async () => {
    {
      const storage = memoryStorage();
      const { i18n, mod } = await loadI18n(storage);
      mod.applySessionLanguage("te");
      expect(i18n.language).toBe("te");
      expect(storage.setItem).not.toHaveBeenCalled(); // never writes storage
    }
    {
      const { i18n, mod } = await loadI18n(memoryStorage({ kavach_lang: "en" }));
      mod.applySessionLanguage("te");
      expect(i18n.language).toBe("en");
    }
    {
      const { i18n, mod } = await loadI18n(memoryStorage());
      mod.applySessionLanguage("fr");
      expect(i18n.language).toBe("en");
    }
  });

  it("TC-023 document title follows the language (te['app.brand']-based)", async () => {
    const { i18n, mod, doc } = await loadI18n(memoryStorage());
    const { default: en } = await import("../locales/en");
    const { default: te } = await import("../locales/te");
    mod.setPageTitle("nav.dashboard");
    expect(doc.title).toBe(`${en["nav.dashboard"]} · AP KAVACH`);
    await i18n.changeLanguage("te");
    expect(doc.title).toBe(`${te["nav.dashboard"]} · ${te["app.brand"]}`);
    mod.setPageTitle(null);
    expect(doc.title).toBe(te["app.brand"]);
  });

  it("maps API error codes to errors.<code>, unknown codes to the fallback", async () => {
    const { mod } = await loadI18n(memoryStorage());
    const { default: en } = await import("../locales/en");
    expect(mod.errorMessage("PLATFORM_SSO_TOKEN_REPLAYED", "errors.platform_sso_token_invalid")).toBe(en["errors.platform_sso_token_replayed"]);
    expect(mod.errorMessage("DELEGATION_SUBJECT_MISMATCH", "errors.platform_sso_token_invalid")).toBe(en["errors.platform_sso_token_invalid"]);
  });
});

describe("TC-024 (kavach) shell components render in Telugu without missing keys", () => {
  it("SsoGate, notices and the language switcher: no missing-key events, no raw keys", async () => {
    const { i18n } = await loadI18n(memoryStorage({ kavach_lang: "te" }));
    const missing: string[] = [];
    i18n.options.fallbackLng = false;
    i18n.options.saveMissing = true;
    i18n.options.missingKeyHandler = (_l, _n, key) => {
      missing.push(key);
    };
    const SsoGate = (await import("../SsoGate")).default;
    const { SessionExpired, PermissionNotice, OfflineBanner, NetworkProblem } = await import("../components/Notices");
    const { LanguageSwitcher } = await import("../components/LanguageSwitcher");
    const markup = [
      renderToStaticMarkup(<SsoGate status="exchanging" />),
      renderToStaticMarkup(<SsoGate status="failed" errorCode="PLATFORM_SSO_TOKEN_REPLAYED" />),
      renderToStaticMarkup(<SsoGate status="failed" errorCode="DELEGATION_SUBJECT_MISMATCH" />),
      renderToStaticMarkup(<SessionExpired />),
      renderToStaticMarkup(<NetworkProblem onRetry={() => undefined} />),
      renderToStaticMarkup(<PermissionNotice kind="no_access" onGoHome={() => undefined} />),
      renderToStaticMarkup(<PermissionNotice kind="no_posting" />),
      renderToStaticMarkup(<OfflineBanner since="10:00" />),
      renderToStaticMarkup(<LanguageSwitcher />),
    ].join("\n");
    expect(missing).toEqual([]);
    expect(markup).not.toMatch(/\b(common|sso|errors|nav|app|shell)\.[a-z_]+\b/);
    expect(markup).not.toMatch(/<input|type="password"/); // never a credential form (FR-015 WP-4)
    expect(markup).toContain("ప్లాట్‌ఫామ్‌కు తిరిగి వెళ్లండి");
  });
});

describe("role navigation (UX §3 matrix; AT-FR008-E04)", () => {
  it("officer columns, analyst and administrator get exactly their items and home", async () => {
    const { navigationFor } = await import("../routes");
    const ids = (roles: string[], scope = ["ap.rng_guntur.dst_2814"]) => {
      const n = navigationFor({ roles, scopePaths: scope });
      return { allowed: n.allowed.map((r) => r.id), bottom: n.bottom.map((r) => r.id), more: n.more.map((r) => r.id), home: n.home };
    };
    expect(ids(["ap_officer", "sp"])).toEqual({
      allowed: ["dashboard", "map", "alerts", "alert-rules", "signoff", "recommendations", "query", "images", "evaluation"],
      bottom: ["dashboard", "map", "alerts", "signoff"],
      more: ["alert-rules", "recommendations", "query", "images", "evaluation"],
      home: "dashboard",
    });
    expect(ids(["ap_officer", "sdpo"]).allowed).toEqual(["dashboard", "map", "alerts", "alert-rules", "signoff", "query", "images", "evaluation"]);
    expect(ids(["ap_officer", "ci"]).allowed).not.toContain("alert-rules");
    const sho = ids(["ap_officer", "sho"]);
    expect(sho.bottom).toEqual(["dashboard", "map", "alerts", "query"]);
    expect(sho.allowed).toEqual(expect.arrayContaining(["query", "images"]));
    const analyst = ids(["ap_analyst", "analyst"]);
    // requirements v1.9 R-05 / UX handoff Amendment R-05: the district crime analyst also gets Patrol plans (Generate plan)
    expect(analyst).toEqual({
      allowed: ["query", "images", "recommendations", "evaluation"],
      bottom: ["query", "images", "recommendations", "evaluation"],
      more: [],
      home: "query",
    });
    const admin = ids(["platform_administrator"], []);
    expect(admin).toEqual({ allowed: ["evaluation"], bottom: [], more: [], home: "evaluation" });
    expect(navigationFor({ roles: ["sp"], scopePaths: [] }).hasScope).toBe(false);
  });

  it("hash routes: known routes parse; '#/', unknown and token-bearing fragments do not", async () => {
    const { routeFromHash } = await import("../routes");
    expect(routeFromHash("#/signoff")).toBe("signoff");
    expect(routeFromHash("#/alert-rules/")).toBe("alert-rules");
    expect(routeFromHash("#/")).toBeNull();
    expect(routeFromHash("#/nope")).toBeNull();
    expect(routeFromHash("#sso=abc&dlg=def")).toBeNull();
  });
});

describe("fragment capture (FR-015 §2.5)", () => {
  it("takes window.__kavachSso once, deletes it and scrubs any sso/dlg left in the hash", async () => {
    const replaceState = vi.fn();
    const win: Record<string, unknown> = {
      __kavachSso: { sso: "launch.jws.value", dlg: "dlg.jws.value" },
      location: { hash: "#sso=x&dlg=y&keep=1", pathname: "/kavach/", search: "" },
      history: { replaceState },
    };
    vi.stubGlobal("window", win);
    vi.resetModules();
    const { takeCapturedSso } = await import("../auth/sso");
    expect(takeCapturedSso()).toEqual({ sso: "launch.jws.value", dlg: "dlg.jws.value" });
    expect(win.__kavachSso).toBeUndefined();
    expect(replaceState).toHaveBeenCalledWith(null, "", "/kavach/#keep=1");
    expect(takeCapturedSso()).toEqual({ sso: "x", dlg: "y" }); // fallback read from the (stubbed, unchanged) hash
  });
});
