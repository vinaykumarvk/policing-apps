/**
 * TS-FR012-UNIT-01 (LLD FR-012-tests): TC-013 (unit part), TC-023, TC-025, TC-026, TC-030, plus the D-9 cursor and the
 * basis/forbidden-field schema. Pure — no database (the DB-level cases are in db.test.ts).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { PoolClient } from "pg";
import { covers, isSignableBy, signerFromClaims } from "../eligibility";
import { CONSTRAINT_CODES, CONSTRAINT_PATTERNS, DB_TRIGGER_CODES, SIGNOFF_HTTP, SignoffError, isInfrastructureError, mapDbError, toSignoffError } from "../errors";
import { decodeCursor, encodeCursor } from "../query";
import { signOffAndApply } from "../signoff";
import type { LegacyStateRegistry } from "../types";
import { BASIS, P, PR, posting, principal } from "./fixtures";

const REPO = path.resolve(__dirname, "..", "..", "..", "..");
const TAXONOMY = parse(readFileSync(path.join(REPO, "docs/spec/ap-kavach/contracts/error-taxonomy.yaml"), "utf8"));

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "returned";
  } catch (e) {
    return (e as { code?: string }).code ?? "no-code";
  }
}

describe("TC-025 signerFromClaims selection (D-3, Gate C F-006)", () => {
  const p = {
    postings: [posting(P.GNT, "SP", 4), posting(P.GNT_RANGE, "IGP", 5, "IG additional charge", true), posting(P.GNT1, null, null, null)],
  };
  it("output at …280701 → the SP posting …2807 (longest covering RANKED path; the null-rank analyst posting is skipped)", () => {
    expect(signerFromClaims(p, P.GNT1)).toEqual({ rank: "SP", rankLevel: 4, designation: `SP ${P.GNT}`, nodePath: P.GNT });
  });
  it("output at ap.rng_guntur → the IG additional-charge posting", () => {
    expect(signerFromClaims(p, P.GNT_RANGE).nodePath).toBe(P.GNT_RANGE);
    expect(signerFromClaims(p, P.GNT_RANGE).rankLevel).toBe(5);
  });
  it("tie of two equal-length covering postings → higher rank, then path ascending", () => {
    const tie = { postings: [posting("ap.a.x", "DSP", 3), posting("ap.a.x", "SP", 4)] };
    expect(signerFromClaims(tie, "ap.a.x.y").rankLevel).toBe(4);
    const tie2 = { postings: [posting("ap.b", "SP", 4), posting("ap.a", "SP", 4)] };
    // only covering postings count
    expect(signerFromClaims(tie2, "ap.a.q").nodePath).toBe("ap.a");
    // equal length and rank, both covering (two postings on the same node) → path ascending is deterministic
    const same = { postings: [posting("ap.c", "SP", 4, "later"), posting("ap.b", "SP", 4)] };
    expect(signerFromClaims(same, "ap.c.d").nodePath).toBe("ap.c");
  });
  it("no ranked posting → SIGNER_POSTING_REQUIRED; ranked but none covering → AI_SIGNOFF_OUT_OF_SCOPE; never widens", () => {
    expect(codeOf(() => signerFromClaims({ postings: [] }, P.GNT))).toBe("SIGNER_POSTING_REQUIRED");
    expect(codeOf(() => signerFromClaims({ postings: [posting(P.GNT, null, null, null)] }, P.GNT))).toBe("SIGNER_POSTING_REQUIRED");
    expect(codeOf(() => signerFromClaims({ postings: [posting(P.KRS, "SP", 4)] }, P.GNT))).toBe("AI_SIGNOFF_OUT_OF_SCOPE");
    // a posting BELOW the output node never covers it (AT-FR012-18)
    expect(codeOf(() => signerFromClaims({ postings: [posting(P.GNT1, "DSP", 3)] }, P.GNT))).toBe("AI_SIGNOFF_OUT_OF_SCOPE");
    // a sibling with a common string prefix is not a descendant
    expect(covers("ap.rng_guntur.28", "ap.rng_guntur.2807")).toBe(false);
    expect(covers("ap.rng_guntur", "ap.rng_guntur")).toBe(true);
  });
});

describe("TC-026 isSignableBy reasons (order NOT_PENDING → EXPIRED → OWN_REQUEST → posting/scope → RANK)", () => {
  const now = new Date("2026-12-03T10:00:00Z");
  const base = { requestedBy: "analyst_gnt", nodePath: P.GNT, minRankLevel: 3, status: "PENDING_REVIEW", expiresAt: null as string | null };
  const sp = { username: "sp_gnt", postings: PR.sp_gnt().postings };
  it("own request (case/space-insensitive)", () => {
    expect(isSignableBy(sp, { ...base, requestedBy: " SP_GNT " }, now)).toEqual({ signable: false, reason: "OWN_REQUEST" });
  });
  it("min rank 4 vs SDPO", () => {
    expect(isSignableBy({ username: "sdpo_gnt1", postings: [posting(P.GNT, "DSP", 3)] }, { ...base, minRankLevel: 4 }, now)).toEqual({ signable: false, reason: "RANK" });
  });
  it("outside scope; no posting", () => {
    expect(isSignableBy({ username: "sp_krs", postings: PR.sp_krs().postings }, base, now)).toEqual({ signable: false, reason: "OUT_OF_SCOPE" });
    expect(isSignableBy({ username: "x", postings: [] }, base, now)).toEqual({ signable: false, reason: "NO_POSTING" });
  });
  it("expired; signed", () => {
    expect(isSignableBy(sp, { ...base, expiresAt: "2026-12-03T10:00:00Z" }, now)).toEqual({ signable: false, reason: "EXPIRED" });
    expect(isSignableBy(sp, { ...base, status: "SIGNED_CONCUR" }, now)).toEqual({ signable: false, reason: "NOT_PENDING" });
  });
  it("signable item", () => {
    expect(isSignableBy(sp, { ...base, expiresAt: "2026-12-03T11:00:00Z" }, now)).toEqual({ signable: true });
  });
});

/** A PoolClient double that records every statement and answers the output SELECT with `row`. */
function fakeClient(row: Record<string, unknown> | null) {
  const log: string[] = [];
  const client = {
    async query(text: string) {
      log.push(text.trim().split(/\s+/).slice(0, 3).join(" "));
      if (/FROM ai_output o JOIN ai_output_type/.test(text)) return { rows: row ? [row] : [] };
      return { rows: [] };
    },
    release() {},
  } as unknown as PoolClient;
  return { client, log };
}

function outputRow(over: Record<string, unknown> = {}) {
  return {
    output_id: "00000000-0000-4000-8000-000000000001",
    app: "kavach",
    output_type: "RISK_FLAG",
    subject_ref: null,
    node_path: P.GNT,
    payload: { a: 1 },
    explanation: {},
    sources: [],
    model_ref: "m@1",
    requested_by: "analyst_gnt",
    expires_at: null,
    created_at: "2026-12-03T10:00:00.000000Z",
    min_rank_level: 3,
    informational: false,
    eff_status: "PENDING_REVIEW",
    raw_status: "PENDING_REVIEW",
    signoff_id: null,
    ...over,
  };
}

async function errOf(p: Promise<unknown>): Promise<SignoffError> {
  try {
    await p;
  } catch (e) {
    return e as SignoffError;
  }
  throw new Error("expected a rejection");
}

describe("TC-013 service / system principal (AMB-17) — unit: refused before any transaction", () => {
  for (const [name, p] of [
    ["svc_ci (session)", PR.svc_ci()],
    ["system:risk-scoring", PR.system_risk()],
    ["delegation sub svc_kavach_api", principal("svc_kavach_api", [posting("ap", "DGP", 7)], ["dgp"], "delegation", "jti-1")],
    ["unknown source", { ...PR.sp_gnt(), source: "service" as unknown as "session" }],
  ] as const) {
    it(`${name} → 403 FORBIDDEN, no BEGIN`, async () => {
      const { client, log } = fakeClient(outputRow());
      const e = await errOf(signOffAndApply(client, {}, { outputId: outputRow().output_id, principal: p, decision: "CONCUR", basis: BASIS, requestId: "r" }));
      expect([e.code, e.statusCode]).toEqual(["FORBIDDEN", 403]);
      expect(log).toEqual([]);
    });
  }
});

describe("TC-023 registry looked up BEFORE any insert (SU-AI-SIGNOFF v6)", () => {
  const reg: LegacyStateRegistry = { recommendation: "NO_LEGACY_STATE", risk_score: "NO_LEGACY_STATE" };
  it("kavach output with subject_ref 'unknown_table:…' → 500 INTERNAL_ERROR, zero inserts", async () => {
    const { client, log } = fakeClient(outputRow({ subject_ref: "unknown_table:00000000-0000-4000-8000-0000000000aa" }));
    const e = await errOf(signOffAndApply(client, reg, { outputId: outputRow().output_id, principal: PR.ig_r1(), decision: "CONCUR", basis: BASIS, requestId: "r" }));
    expect([e.code, e.statusCode]).toEqual(["INTERNAL_ERROR", 500]);
    expect(log.some((l) => /^INSERT/i.test(l))).toBe(false);
    expect(log).toContain("ROLLBACK");
  });
  it("domain output whose table maps to 'NO_LEGACY_STATE' → 500 INTERNAL_ERROR, zero inserts", async () => {
    const { client, log } = fakeClient(outputRow({ app: "dopams", subject_ref: "legal_mapping:00000000-0000-4000-8000-0000000000bb" }));
    const e = await errOf(
      signOffAndApply(client, { legal_mapping: "NO_LEGACY_STATE" }, { outputId: outputRow().output_id, principal: PR.ig_r1(), decision: "CONCUR", basis: BASIS, requestId: "r" }),
    );
    expect([e.code, e.statusCode]).toEqual(["INTERNAL_ERROR", 500]);
    expect(log.some((l) => /^INSERT/i.test(l))).toBe(false);
  });
  it("subjectRef whose table has no handler → 500 before the subject is read", async () => {
    const { client, log } = fakeClient(null);
    const e = await errOf(
      signOffAndApply(client, {}, { subjectRef: "report:00000000-0000-4000-8000-0000000000cc", principal: PR.ig_r1(), decision: "CONCUR", basis: BASIS, requestId: "r" }),
    );
    expect(e.code).toBe("INTERNAL_ERROR");
    expect(log.filter((l) => /^SELECT o\./.test(l))).toEqual([]);
  });
  it("prototype keys are not registry entries", async () => {
    const { client } = fakeClient(outputRow({ app: "dopams", subject_ref: "constructor:00000000-0000-4000-8000-0000000000dd" }));
    const e = await errOf(signOffAndApply(client, {}, { outputId: outputRow().output_id, principal: PR.ig_r1(), decision: "CONCUR", basis: BASIS, requestId: "r" }));
    expect(e.code).toBe("INTERNAL_ERROR");
  });
});

describe("TC-030 DB error map coverage (TS-FR012-UNIT-01; MAP-DB-EXCEPTIONS)", () => {
  const errors = TAXONOMY.errors as { code: string; http_status?: number; origin?: string }[];
  it("SIGNOFF_HTTP equals the YAML (every code with an http_status)", () => {
    const fromYaml = Object.fromEntries(errors.filter((e) => typeof e.http_status === "number").map((e) => [e.code, e.http_status]));
    expect({ ...SIGNOFF_HTTP }).toEqual(fromYaml);
    expect([...DB_TRIGGER_CODES].sort()).toEqual(errors.filter((e) => e.origin === "db-trigger").map((e) => e.code).sort());
  });
  it("every db-trigger code → its taxonomy code and status (bare and 'CODE: detail')", () => {
    for (const e of errors.filter((x) => x.origin === "db-trigger")) {
      expect(mapDbError({ code: "P0001", message: e.code })).toEqual({ code: e.code, statusCode: e.http_status });
      expect(mapDbError({ code: "P0001", message: `${e.code}: detail text` })).toEqual({ code: e.code, statusCode: e.http_status });
    }
  });
  it("every constraint_map entry → its code and status", () => {
    const map = TAXONOMY.db_exception_mapping.constraint_map as { constraint: string; sqlstate: string; code: string }[];
    for (const m of map) {
      for (const name of m.constraint.split("|").map((s) => s.trim())) {
        const concrete = name.startsWith("fk_<table>_ai_output") ? "fk_legal_mapping_ai_output" : name;
        for (const sqlstate of String(m.sqlstate).split("/")) {
          expect(mapDbError({ code: sqlstate.trim(), constraint: concrete, message: "raw db text" }), `${concrete} ${sqlstate}`).toEqual({
            code: m.code,
            statusCode: SIGNOFF_HTTP[m.code],
          });
        }
      }
    }
    expect(Object.keys(CONSTRAINT_CODES).length + CONSTRAINT_PATTERNS.length).toBeGreaterThan(30);
  });
  it("unmapped 23505 / unknown P0001 → 500 INTERNAL_ERROR; the client body never carries raw DB text", () => {
    expect(mapDbError({ code: "23505", constraint: "some_unlisted_key", message: 'duplicate key value violates unique constraint "x"' })).toEqual({
      code: "INTERNAL_ERROR",
      statusCode: 500,
    });
    expect(mapDbError({ code: "P0001", message: "SOMETHING_NOT_IN_TAXONOMY: secret detail" })).toEqual({ code: "INTERNAL_ERROR", statusCode: 500 });
    const e = toSignoffError({ code: "23505", constraint: "some_unlisted_key", message: "Key (secret)=(42) already exists" });
    expect(e.message).not.toMatch(/secret|Key \(/);
  });
  it("D-8: infrastructure errors → 503 AI_SIGNOFF_WRITE_FAILED; others → INTERNAL_ERROR", () => {
    for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "57P01", "57P03", "53300", "08006", "40001", "40P01"]) {
      expect(isInfrastructureError({ code }), code).toBe(true);
      expect(toSignoffError({ code }).code).toBe("AI_SIGNOFF_WRITE_FAILED");
      expect(toSignoffError({ code }).statusCode).toBe(503);
    }
    expect(toSignoffError(new Error("timeout exceeded when trying to connect")).code).toBe("AI_SIGNOFF_WRITE_FAILED");
    expect(toSignoffError(new TypeError("x")).code).toBe("INTERNAL_ERROR");
  });
});

describe("D-9 list cursor", () => {
  it("round-trips; malformed → VALIDATION_ERROR", () => {
    const c = encodeCursor("2026-12-03T10:00:00.123456Z", "00000000-0000-4000-8000-000000000001");
    expect(decodeCursor(c)).toEqual({ c: "2026-12-03T10:00:00.123456Z", i: "00000000-0000-4000-8000-000000000001" });
    for (const bad of ["!!!", Buffer.from("{}").toString("base64url"), Buffer.from('{"c":"x","i":"y"}').toString("base64url"), Buffer.from("[1]").toString("base64url")]) {
      expect(codeOf(() => decodeCursor(bad)), bad).toBe("VALIDATION_ERROR");
    }
  });
});
