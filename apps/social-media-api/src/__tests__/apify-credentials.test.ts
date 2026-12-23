/** The Apify token travels in the Authorization header on every call: URLs end up in traces and proxy logs. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApifyConnector } from "../connectors/apify-connector";

describe("ApifyConnector credentials", () => {
  const original = globalThis.fetch;
  afterEach(() => { globalThis.fetch = original; vi.useRealTimers(); });

  it("start, poll and dataset calls carry the token in a header and not in the URL", async () => {
    vi.useFakeTimers();
    const calls: { url: string; auth: string | undefined }[] = [];
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), auth: init?.headers?.Authorization });
      const body = String(url).includes("/datasets/") ? [] : String(url).includes("/actor-runs/")
        ? { data: { status: "SUCCEEDED", defaultDatasetId: "ds1" } } : { data: { id: "run1" } };
      return { ok: true, status: 200, json: async () => body, text: async () => "" } as any;
    }) as any;
    const run = (new ApifyConnector("fake-token") as any).runActor("a/b", {}, "facebook");
    await vi.runAllTimersAsync();
    await run;
    expect(calls.map((c) => c.url.split("/v2/")[1])).toEqual(["acts/a~b/runs", "actor-runs/run1", "datasets/ds1/items?limit=100"]);
    for (const c of calls) { expect(c.auth).toBe("Bearer fake-token"); expect(c.url).not.toContain("fake-token"); }
  });
});
