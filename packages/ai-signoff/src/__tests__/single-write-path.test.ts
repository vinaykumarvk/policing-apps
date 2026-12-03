/**
 * TC-029 single write path (static; LLD FR-012 §4.4, Gate C F-002, P11-X3): no file in apps/** /src or packages/** /src
 * other than packages/ai-signoff/src/signoff.ts contains an INSERT into ai_signoff, and the package does not export
 * the internal signOff().
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as pkg from "../index";

const REPO = path.resolve(__dirname, "..", "..", "..", "..");
const SKIP = new Set(["node_modules", "dist", "build", "coverage", ".git"]);
const INSERT_RE = /insert\s+into\s+ai_signoff\b/i;

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP.has(e)) continue;
    const p = path.join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e)) out.push(p);
  }
}

function srcDirs(root: string): string[] {
  return readdirSync(root)
    .map((d) => path.join(root, d, "src"))
    .filter((d) => {
      try {
        return statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
}

describe("TC-029 single write path", () => {
  it("only packages/ai-signoff/src/signoff.ts writes ai_signoff (apps/**/src, packages/**/src; tests excluded)", () => {
    const files: string[] = [];
    for (const d of [...srcDirs(path.join(REPO, "apps")), ...srcDirs(path.join(REPO, "packages"))]) walk(d, files);
    expect(files.length).toBeGreaterThan(100);
    const hits = files
      .filter((f) => !/[\\/]__tests__[\\/]|\.test\.tsx?$|test-global-setup\.ts$/.test(f))
      .filter((f) => INSERT_RE.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(REPO, f));
    expect(hits).toEqual(["packages/ai-signoff/src/signoff.ts"]);
  });

  it("the package exports signOffAndApply but not the internal signOff()", () => {
    expect(typeof pkg.signOffAndApply).toBe("function");
    expect((pkg as Record<string, unknown>).signOff).toBeUndefined();
  });

  it("P11-X3: no 'INSERT INTO ai_signoff' literal anywhere in apps/ or packages/ outside packages/ai-signoff", () => {
    const files: string[] = [];
    walk(path.join(REPO, "apps"), files);
    walk(path.join(REPO, "packages"), files);
    const hits = files
      .filter((f) => !path.relative(REPO, f).startsWith(`packages${path.sep}ai-signoff${path.sep}`))
      .filter((f) => readFileSync(f, "utf8").includes("INSERT INTO ai_signoff"))
      .map((f) => path.relative(REPO, f));
    expect(hits).toEqual([]);
  });
});
