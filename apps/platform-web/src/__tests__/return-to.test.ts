// ADR-006 P1-07: platform-web honours return_to only via platform-api's allowlist, requests the audience token
// before handing back to a domain app, and the launcher requests the token then navigates (no launch token).
import { describe, expect, it, vi } from "vitest";
import { launchApp } from "../components/AppLauncher";
import {
  audienceOfLaunchPath,
  continueAfterReverify,
  continueToApp,
  EXTERNAL_APP_MOUNTS,
  launchTokenAudience,
  readReturnToRequest,
  resolveReturnTo,
  type PlatformAppView,
} from "../platform-api";
import { RETURN_TO_FALLBACK, classifyReturnTo, sameOriginReturnPath } from "../return-to";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fetchQueue(responses: Response[]) {
  const queue = [...responses];
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  });
}

const RETURN_TO = "https://police-dopams.example.org/#/cases/42";

describe("return_to (sign-in hand-off from a domain app)", () => {
  it("reads return_to and audience from /login?return_to=…&audience=…", () => {
    expect(readReturnToRequest(`?return_to=${encodeURIComponent(RETURN_TO)}&audience=dopams`)).toEqual({
      returnTo: RETURN_TO,
      audience: "dopams",
    });
    expect(readReturnToRequest("?audience=dopams")).toBeNull();
  });

  it("asks platform-api's allowlist and honours an accepted return_to", async () => {
    const fetchImpl = fetchQueue([json(200, { return_to: RETURN_TO })]);
    const target = await resolveReturnTo({ returnTo: RETURN_TO, audience: "dopams" }, { fetchImpl, baseUrl: "" });
    expect(target).toEqual({ target: RETURN_TO, audience: "dopams" });
    expect(fetchImpl.mock.calls[0][0]).toBe(`/api/v1/platform/auth/login-redirect?return_to=${encodeURIComponent(RETURN_TO)}`);
  });

  it("ignores a return_to outside the allowlist (400 RETURN_TO_NOT_ALLOWED)", async () => {
    const fetchImpl = fetchQueue([json(400, { error: { code: "RETURN_TO_NOT_ALLOWED" } })]);
    const target = await resolveReturnTo({ returnTo: "https://evil.example.net/", audience: "dopams" }, { fetchImpl, baseUrl: "" });
    expect(target).toBeNull();
  });

  it("D-P2-4: ignores the \"/\" fallback platform-api answers for a refused absolute return_to", async () => {
    const fetchImpl = fetchQueue([json(200, { return_to: "/" })]);
    const target = await resolveReturnTo({ returnTo: "https://evil.example.net/", audience: "dopams" }, { fetchImpl, baseUrl: "" });
    expect(target).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("D-P2-4: a same-origin mount path is accepted without asking platform-api", async () => {
    const fetchImpl = fetchQueue([]);
    for (const path of ["/dopams/#/cases/42", "/social/", "/kavach/", "/forensic/reports?x=1"]) {
      expect(await resolveReturnTo({ returnTo: path, audience: "dopams" }, { fetchImpl, baseUrl: "" }), path).toEqual({
        target: path,
        audience: "dopams",
      });
    }
    // "/" itself is the shell: nothing to hand back to
    expect(await resolveReturnTo({ returnTo: "/", audience: "dopams" }, { fetchImpl, baseUrl: "" })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("D-P2-4: hostile return_to values (//evil, https://evil, /\\evil, javascript:, …) are never honoured", async () => {
    const hostile = [
      "//evil",
      "//evil.example.net/x",
      "/\\evil",
      "/\\/evil",
      "\\\\evil",
      "/\t/evil",
      "/\n/evil",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,x",
      "evil.example.net",
      "https://u:p@police-dopams.example.org/",
    ];
    for (const value of hostile) {
      const fetchImpl = fetchQueue([]);
      expect(classifyReturnTo(value), value).toBeNull();
      expect(sameOriginReturnPath(value), value).toBeNull();
      expect(await resolveReturnTo({ returnTo: value, audience: "dopams" }, { fetchImpl, baseUrl: "" }), value).toBeNull();
      expect(fetchImpl, value).not.toHaveBeenCalled();
    }
    // https://evil is an absolute URL: only platform-api's allowlist could accept it, and it answers the "/" fallback
    const fetchImpl = fetchQueue([json(200, { return_to: "/" })]);
    expect(classifyReturnTo("https://evil")).toBe("absolute");
    expect(await resolveReturnTo({ returnTo: "https://evil", audience: "dopams" }, { fetchImpl, baseUrl: "" })).toBeNull();
    // a misbehaving server answer is re-checked too
    const liar = fetchQueue([json(200, { return_to: "//evil" })]);
    expect(await resolveReturnTo({ returnTo: "https://evil", audience: "dopams" }, { fetchImpl: liar, baseUrl: "" })).toBeNull();
  });

  it("sameOriginReturnPath: \"/\" alone or \"/\" followed by a non-\"/\" character", () => {
    expect(sameOriginReturnPath("/")).toBe("/");
    expect(sameOriginReturnPath("/dopams/")).toBe("/dopams/");
    expect(sameOriginReturnPath("dopams/")).toBeNull();
    expect(sameOriginReturnPath("")).toBeNull();
    expect(sameOriginReturnPath(null)).toBeNull();
    expect(sameOriginReturnPath(`/${"a".repeat(2048)}`)).toBeNull();
    expect(RETURN_TO_FALLBACK).toBe("/");
  });

  it("ignores a return_to with a missing or unknown audience without asking platform-api", async () => {
    const fetchImpl = fetchQueue([]);
    expect(await resolveReturnTo({ returnTo: RETURN_TO, audience: null }, { fetchImpl, baseUrl: "" })).toBeNull();
    expect(await resolveReturnTo({ returnTo: RETURN_TO, audience: "iqw" }, { fetchImpl, baseUrl: "" })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("ignores return_to when platform-api is unreachable", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("network");
    });
    expect(await resolveReturnTo({ returnTo: RETURN_TO, audience: "dopams" }, { fetchImpl, baseUrl: "" })).toBeNull();
  });

  it("an accepted return_to: POST /api/v1/platform/auth/token {audience} with credentials, then navigate", async () => {
    const fetchImpl = fetchQueue([json(200, { audience: "dopams", expires_at: "2026-12-09T00:05:00Z" })]);
    const navigate = vi.fn();
    await continueToApp(RETURN_TO, "dopams", { fetchImpl, baseUrl: "", navigate });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("/api/v1/platform/auth/token");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(JSON.parse(String(init?.body))).toEqual({ audience: "dopams" });
    expect(navigate).toHaveBeenCalledWith(RETURN_TO);
  });

  it("a refused token request does not navigate (no redirect loop)", async () => {
    const fetchImpl = fetchQueue([json(403, { error: { code: "AUDIENCE_NOT_ENTITLED" } })]);
    const navigate = vi.fn();
    await expect(continueToApp(RETURN_TO, "dopams", { fetchImpl, baseUrl: "", navigate })).rejects.toThrow("AUDIENCE_NOT_ENTITLED");
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("launcher (no launch token)", () => {
  const app = (id: string): PlatformAppView =>
    ({ id, label: id, launch_url: `/domains/${id}` }) as unknown as PlatformAppView;

  it("requests the audience token, then navigates to the launch URL", async () => {
    const fetchImpl = fetchQueue([json(200, { audience: "forensic", expires_at: "x" })]);
    const navigate = vi.fn();
    await launchApp(app("forensic"), "/domains/forensic", { fetchImpl, baseUrl: "", navigate });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ audience: "forensic" });
    expect(navigate).toHaveBeenCalledWith("/domains/forensic");
    expect(fetchImpl.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0]);
  });

  it("does not navigate when the token is refused", async () => {
    const fetchImpl = fetchQueue([json(403, { error: { code: "AUDIENCE_NOT_ENTITLED" } })]);
    const navigate = vi.fn();
    await expect(launchApp(app("kavach"), "/domains/kavach", { fetchImpl, baseUrl: "", navigate })).rejects.toThrow();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("apps outside the platform-token audiences open directly", async () => {
    const fetchImpl = fetchQueue([]);
    const navigate = vi.fn();
    await launchApp(app("iqw"), "/domains/iqw", { fetchImpl, baseUrl: "", navigate });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith("/domains/iqw");
  });
});

describe("ADR-006 D-P6-2: launcher switch for the IQW and Knowledge edge mounts", () => {
  const external = (id: "iqw" | "knowledge", launch_mount?: string): PlatformAppView =>
    ({ id, label: id, launch_url: `/domains/${id}`, ...(launch_mount ? { launch_mount } : {}) }) as unknown as PlatformAppView;

  it("the mounts are /iqw/ and /knowledge/", () => {
    expect(EXTERNAL_APP_MOUNTS).toEqual({ iqw: "/iqw/", knowledge: "/knowledge/" });
  });

  it("mounted (launch_mount /iqw/, /knowledge/): requests the audience token, then opens the app", async () => {
    for (const [id, mount] of [["iqw", "/iqw/"], ["knowledge", "/knowledge/"]] as const) {
      const fetchImpl = fetchQueue([json(200, { audience: id, expires_at: "x" })]);
      const navigate = vi.fn();
      expect(launchTokenAudience(external(id, mount))).toBe(id);
      await launchApp(external(id, mount), `/domains/${id}`, { fetchImpl, baseUrl: "", navigate });
      expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ audience: id });
      expect(navigate).toHaveBeenCalledWith(`/domains/${id}`);
      expect(fetchImpl.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0]);
    }
  });

  it("mounted but not entitled: does not navigate", async () => {
    const fetchImpl = fetchQueue([json(403, { error: { code: "AUDIENCE_NOT_ENTITLED" } })]);
    const navigate = vi.fn();
    await expect(launchApp(external("knowledge", "/knowledge/"), "/domains/knowledge", { fetchImpl, baseUrl: "", navigate })).rejects.toThrow(
      "AUDIENCE_NOT_ENTITLED",
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it("not mounted (no launch_mount, or an unexpected one): the old external target opens directly, no token", async () => {
    for (const app of [external("iqw"), external("knowledge"), external("iqw", "https://iqw.example.gov/")]) {
      const fetchImpl = fetchQueue([]);
      const navigate = vi.fn();
      expect(launchTokenAudience(app)).toBeNull();
      await launchApp(app, `/domains/${app.id}`, { fetchImpl, baseUrl: "", navigate });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith(`/domains/${app.id}`);
    }
  });
});

describe("step-up continuation (D-P1-5)", () => {
  it("maps /domains/<slug> to its audience", () => {
    expect(audienceOfLaunchPath("/domains/forensic?stepup=report_publish")).toBe("forensic");
    expect(audienceOfLaunchPath("/domains/iqw")).toBeNull();
    expect(audienceOfLaunchPath("/")).toBeNull();
  });

  it("after re-verification mints the app token (to carry stepup_at), then continues to next", async () => {
    const fetchImpl = fetchQueue([json(200, { audience: "forensic", expires_at: "x" })]);
    const navigate = vi.fn();
    await continueAfterReverify("/domains/forensic?stepup=report_publish", { fetchImpl, baseUrl: "", navigate });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ audience: "forensic" });
    expect(navigate).toHaveBeenCalledWith("/domains/forensic?stepup=report_publish");
  });

  it("continues to next even when the token request fails", async () => {
    const fetchImpl = fetchQueue([json(503, { error: { code: "TOKEN_ISSUER_NOT_CONFIGURED" } })]);
    const navigate = vi.fn();
    await continueAfterReverify("/domains/forensic?stepup=report_publish", { fetchImpl, baseUrl: "", navigate });
    expect(navigate).toHaveBeenCalledWith("/domains/forensic?stepup=report_publish");
  });
});
