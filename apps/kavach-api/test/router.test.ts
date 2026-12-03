// TS-FR005-INT-01 — routing rule units (lld/FR-005.md D-5.1, D-5.11; TC-005-06, TC-005-34). The gateway is the shared
// api-core gateway with a scripted provider (no network, no key); prompts come from the run's kavach DB.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createMaskContext, isLlmUnavailableError } from "@puda/api-core";
import { requireDbReady, testDb } from "../src/__tests__/helpers";
import { dataList, decideRoute, expectedRoute } from "../src/query/router";
import { ensurePromptsSynced, stubGateway } from "./helpers/query-env";

let kavach: Pool;
beforeAll(async () => {
  requireDbReady();
  await ensurePromptsSynced();
  kavach = new Pool({ connectionString: testDb().apiUrl, max: 2 });
});
afterAll(async () => { await kavach?.end(); });

/** a kavach pool stand-in for the corpus checks only (prompts and the prediction log use the real DB) */
const corpus = (docs: Array<{ doc_type: string; title: string }>) => ({
  query: async (sql: string) => (sql.includes("EXISTS") ? { rows: [{ e: docs.length > 0 }] } : { rows: docs }),
}) as unknown as Pool;

describe("D-5.1 routing rule", () => {
  it("TC-005-06 router returns an invalid route twice → LlmUnavailableError BAD_SHAPE (repair round included)", async () => {
    const gw = stubGateway((t, p) => kavach.query(t, p), (call) => (call.useCase === "HYBRID_ROUTER" ? { json: { route: "WEB", reason: "x" } } : { status: 500 }));
    const err = await decideRoute(
      { kavachPool: corpus([{ doc_type: "SOP", title: "Theft SOP" }]), llm: gw.llm, dictionary: async () => null },
      { maskedQuestion: "What does the SOP say?", requested: "AUTO", ctx: createMaskContext("t") },
    ).catch((e) => e);
    expect(isLlmUnavailableError(err)).toBe(true);
    expect(err.cause).toBe("BAD_SHAPE");
    expect(gw.calls.filter((c) => c.useCase === "HYBRID_ROUTER")).toHaveLength(2);
  });

  it("forced route → USER_FORCED without a call; empty corpus → SQL NO_DOCUMENTS without a call; otherwise 'LLM: <reason>' ≤ 200 chars", async () => {
    const gw = stubGateway((t, p) => kavach.query(t, p), () => ({ json: { route: "BOTH", reason: `needs both ${"r".repeat(400)}` } }));
    const ctx = createMaskContext("t");
    const forced = await decideRoute({ kavachPool: corpus([]), llm: gw.llm, dictionary: async () => null }, { maskedQuestion: "q", requested: "DOCS", ctx });
    expect(forced).toEqual({ route: "DOCS", reason: "USER_FORCED", rule: "USER_FORCED" });
    const empty = await decideRoute({ kavachPool: corpus([]), llm: gw.llm, dictionary: async () => null }, { maskedQuestion: "q", requested: "AUTO", ctx });
    expect(empty).toEqual({ route: "SQL", reason: "NO_DOCUMENTS", rule: "NO_DOCUMENTS" });
    expect(gw.calls).toHaveLength(0);
    const llm = await decideRoute({ kavachPool: corpus([{ doc_type: "SOP", title: "Theft SOP" }]), llm: gw.llm, dictionary: async () => null }, { maskedQuestion: "q", requested: "AUTO", ctx });
    expect(llm.route).toBe("BOTH");
    expect(llm.rule).toBe("LLM");
    expect(llm.reason.startsWith("LLM: needs both")).toBe(true);
    expect(llm.reason.length).toBeLessThanOrEqual(205);
    expect(llm.call?.promptVersion).toBe("HYBRID_ROUTER@1");
  });

  it("DATA list = non-master tables only (schema.table — comment)", () => {
    const t = (name: string, isMaster: boolean, comment: string | null) => ({ schema: "cctns", name, qualified: `cctns.${name}`, comment, isMaster, rlsEnabled: !isMaster, columns: [] });
    expect(dataList({ tables: [t("t_fir_registration", false, "FIRs"), t("m_state", true, "states"), t("t_arrest", false, null)] } as never))
      .toBe("cctns.t_arrest\ncctns.t_fir_registration — FIRs");
  });
});

describe("TC-005-34 expected-route derivation (D-5.11, AMB-05)", () => {
  it("(t, sql) → BOTH; (t, null) → DOCS; (f, sql) → SQL", () => {
    expect(expectedRoute({ expects_docs: true, expected_sql: "SELECT 1" })).toBe("BOTH");
    expect(expectedRoute({ expects_docs: true, expected_sql: null })).toBe("DOCS");
    expect(expectedRoute({ expects_docs: false, expected_sql: "SELECT 1" })).toBe("SQL");
  });
});
