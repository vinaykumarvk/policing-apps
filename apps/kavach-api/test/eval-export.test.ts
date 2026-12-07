import { describe, expect, it } from "vitest";
import path from "node:path";
import { nonClobberingPath, resolveExportDir } from "../scripts/eval";

// kits README inconsistencies 1 and 2: --export resolves from where npm was run; exports never overwrite
describe("eval --export paths", () => {
  it("resolves a relative --export against INIT_CWD (the repo root), not the workspace dir", () => {
    expect(resolveExportDir("docs/reviews/", { INIT_CWD: "/repo" }, "/repo/apps/kavach-api")).toBe(path.resolve("/repo/docs/reviews"));
  });
  it("falls back to cwd without INIT_CWD and keeps absolute paths", () => {
    expect(resolveExportDir("out", {}, "/x")).toBe(path.resolve("/x/out"));
    expect(resolveExportDir("/abs/dir", { INIT_CWD: "/repo" }, "/x")).toBe("/abs/dir");
  });
  it("never overwrites an existing review of the same date", () => {
    const taken = new Set(["/d/kavach-image-review-2026-12-07.md", "/d/kavach-image-review-2026-12-07-2.md"]);
    expect(nonClobberingPath("/d", "kavach-image-review-2026-12-07", ".md", (p) => taken.has(p))).toBe("/d/kavach-image-review-2026-12-07-3.md");
    expect(nonClobberingPath("/d", "kavach-image-review-2026-12-08", ".md", (p) => taken.has(p))).toBe("/d/kavach-image-review-2026-12-08.md");
  });
});
