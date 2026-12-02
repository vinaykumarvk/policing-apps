// FR-015 WP-5 platform-web (docs/spec/ap-kavach/lld/FR-015-tests.md TC-060; ReverifyDialog structure for TC-UI-007/009).
// The browser flow (dialog → reverify → return to the forensic report) is e2e/tests/stepup-publish.spec.ts.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ReverifyDialog, readReverifyRequest, safeReverifyNext } from "../components/ReverifyDialog";
import en from "../locales/en";
import te from "../locales/te";
import { platformReverify } from "../platform-api";

describe("TC-060 reverify next allow-list", () => {
  it("follows only /domains/<app>?stepup=<action>; everything else → /", () => {
    expect(safeReverifyNext("/domains/forensic?stepup=report_publish")).toBe("/domains/forensic?stepup=report_publish");
    for (const next of [
      "https://evil",
      "https://evil.example/domains/forensic?stepup=report_publish",
      "//evil.example/domains/forensic?stepup=report_publish",
      "/domains/x/../y",
      "/domains/forensic?stepup=report_publish&x=1",
      "/domains/forensic?stepup=report_publish#frag",
      "/domains/Forensic?stepup=report_publish",
      "/admin",
      "javascript:alert(1)",
      "",
      null,
      undefined,
    ]) {
      expect(safeReverifyNext(next), String(next)).toBe("/");
    }
  });

  it("reads ?reverify=1&next=… (URL-decoded) and sanitises next; no reverify=1 → null", () => {
    expect(readReverifyRequest("?reverify=1&next=%2Fdomains%2Fforensic%3Fstepup%3Dreport_publish")).toEqual({
      next: "/domains/forensic?stepup=report_publish",
    });
    expect(readReverifyRequest("?reverify=1&next=https%3A%2F%2Fevil")).toEqual({ next: "/" });
    expect(readReverifyRequest("?reverify=1")).toEqual({ next: "/" });
    expect(readReverifyRequest("?next=%2Fdomains%2Fforensic%3Fstepup%3Dreport_publish")).toBeNull();
    expect(readReverifyRequest("")).toBeNull();
  });
});

describe("ReverifyDialog markup (TC-UI-007 / TC-UI-009 structure)", () => {
  it("is a labelled modal dialog with reverify.title / reverify.body, a numeric one-time-code input and two buttons", () => {
    const html = renderToStaticMarkup(<ReverifyDialog next="/domains/forensic?stepup=report_publish" onCancel={() => undefined} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toMatch(/aria-labelledby="[^"]+"/);
    expect(html).toContain(en["reverify.title"].replace("'", "&#x27;"));
    expect(html).toContain(en["reverify.body"]);
    expect(html).toMatch(/inputmode="numeric"/i);
    expect(html).toMatch(/autocomplete="one-time-code"/i);
    expect(html).toMatch(/maxlength="6"/i);
    expect(html).toContain(en["reverify.confirm"]);
    expect(html).toContain(en["common.cancel"]);
    expect(html).not.toContain('type="password"');
  });

  it("every new key exists in en and te", () => {
    for (const key of ["reverify.title", "reverify.body", "reverify.confirm", "common.cancel", "common.network_error"] as const) {
      expect(en[key], key).toBeTruthy();
      expect((te as Record<string, string>)[key], key).toBeTruthy();
    }
  });
});

describe("platformReverify client (API-PLAT-017)", () => {
  it("POSTs {totp, action} with credentials and resolves on 200 {ok:true}", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, mfa_at: "2026-12-02T10:00:00.000Z" }), { status: 200 }));
    await expect(platformReverify({ totp: "123456", action: "report_publish" }, { baseUrl: "", fetchImpl })).resolves.toEqual({
      mfaAt: "2026-12-02T10:00:00.000Z",
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/platform/auth/reverify");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect(JSON.parse(String(init.body))).toEqual({ totp: "123456", action: "report_publish" });
  });

  it("throws the platform error code, or NETWORK_ERROR when unreachable", async () => {
    const locked = vi.fn(async () => new Response(JSON.stringify({ error: { code: "LOGIN_LOCKED" } }), { status: 429 }));
    await expect(platformReverify({ totp: "123456" }, { baseUrl: "", fetchImpl: locked })).rejects.toThrow("LOGIN_LOCKED");
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(platformReverify({ totp: "123456" }, { baseUrl: "", fetchImpl: down })).rejects.toThrow("NETWORK_ERROR");
  });
});
