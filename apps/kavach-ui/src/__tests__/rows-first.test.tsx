// AM-NFR1-ROWSFIRST (proposed) — the answer card's provisional and withdrawn states (AT-FR004-20 / AT-FR004-E01 as
// proposed for amendment): a provisional body (outcome EXPLAINING) shows SQL + rows labelled as pending, never an
// answer or a rationale; a failure after it shows the existing error plus "withdrawn". Node environment, static markup.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueryResponse } from "../api/query";

const OUTCOME_EXPLAINING = "EXPLAINING";
const OUTCOME_ANSWERED = "ANSWERED";
const CODE_LLM_UNAVAILABLE = "LLM_UNAVAILABLE";

function body(over: Partial<QueryResponse> = {}): QueryResponse {
  return {
    queryId: "00000000-0000-4000-8000-000000000001", route: "SQL", routeReason: null, outcome: OUTCOME_EXPLAINING, answer: null,
    sql: "SELECT ps_cd, count(*) AS n FROM cctns.t_fir_registration GROUP BY ps_cd", rows: [{ ps_cd: "PS1", n: 4 }], rowCount: 1,
    truncated: false, rationale: null, citations: [], trace: [], promptVersion: "NL_TO_SQL@1", model: "gemini:m", latencyMs: 6200,
    language: "en", rowsReadyMs: 6200, ...over,
  };
}

async function setup(lang: "en" | "te") {
  vi.stubGlobal("window", { localStorage: { getItem: () => lang, setItem: () => undefined, removeItem: () => undefined }, sessionStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
  vi.stubGlobal("document", { documentElement: { lang: "" }, title: "" });
  vi.resetModules();
  await import("../i18n");
  const { KavachAnswerCard } = await import("../components/query/KavachAnswerCard");
  const locale = (await import(lang === "en" ? "../locales/en" : "../locales/te")).default as Record<string, string>;
  return { KavachAnswerCard, locale };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("answer card — rows first", () => {
  for (const lang of ["en", "te"] as const) {
    it(`${lang}: provisional body = rows labelled pending, aria-busy, no answer / rationale`, async () => {
      const { KavachAnswerCard, locale } = await setup(lang);
      const html = renderToStaticMarkup(<KavachAnswerCard question="q" result={{ ok: true, body: body() }} onRetry={() => undefined} onRephrase={() => undefined} />);
      expect(html).toContain(locale["query.provisional_heading"]);
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('role="status"');
      expect(html).toContain("kv-q-card--provisional");
      expect(html).toContain('data-label="ps_cd"');
      expect(html).not.toContain(locale["query.answer_heading"] + "</h3>");
      expect(html).not.toContain(locale["query.rationale"]);
      expect(html).not.toContain("kv-q-card__answer");
    });
  }

  it("final body replaces it with the normal answer card", async () => {
    const { KavachAnswerCard, locale } = await setup("en");
    const html = renderToStaticMarkup(<KavachAnswerCard question="q" result={{ ok: true, body: body({ outcome: OUTCOME_ANSWERED, answer: "PS1 has 4 FIRs.", rationale: "Grouped by station." }) }} onRetry={() => undefined} onRephrase={() => undefined} />);
    expect(html).toContain("PS1 has 4 FIRs.");
    expect(html).toContain(locale["query.rationale"]);
    expect(html).not.toContain(locale["query.provisional_heading"]);
  });

  it("rationale failure after rows: the existing LLM_UNAVAILABLE error, rows gone, 'withdrawn' said", async () => {
    const { KavachAnswerCard, locale } = await setup("en");
    const html = renderToStaticMarkup(<KavachAnswerCard question="q" result={{ ok: false, error: { code: CODE_LLM_UNAVAILABLE, status: 503 } }} withdrawn onRetry={() => undefined} onRephrase={() => undefined} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain(locale["errors.llm_unavailable"]);
    expect(html).toContain(locale["query.rows_withdrawn"]);
    expect(html).not.toContain("<table");
  });
});
