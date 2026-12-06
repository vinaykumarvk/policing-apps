// PPB-005 / AM-PPB005: AI draft alerts in the UI — badge state, blocked actions, refusal handling and the bilingual
// (EN + te, plus hi / pa) labels. Runs in node (the UI workspaces ship no DOM test library); screen wiring is asserted
// against the view sources, as relaunch.test.ts does.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AI_DRAFT_KEYS, aiDraftSignoffUrl, aiDraftView, alertActionsAllowed, isAiDraftRefusal } from "../ai-draft";
import en from "../locales/en";
import hi from "../locales/hi";
import pa from "../locales/pa";
import te from "../locales/te";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("aiDraftView / alertActionsAllowed", () => {
  it("a pending draft shows the badge and blocks every action", () => {
    expect(aiDraftView({ is_ai_draft: true, ai_draft_resolution: null })).toBe("pending");
    expect(alertActionsAllowed({ is_ai_draft: true, ai_draft_resolution: null })).toBe(false);
  });
  it("a rejected draft stays blocked and shows the rejected badge", () => {
    expect(aiDraftView({ is_ai_draft: true, ai_draft_resolution: "REJECTED" })).toBe("rejected");
    expect(alertActionsAllowed({ is_ai_draft: true, ai_draft_resolution: "REJECTED" })).toBe(false);
  });
  it("a signed-off or normal alert behaves as before", () => {
    expect(aiDraftView({ is_ai_draft: false, ai_draft_resolution: "SIGNED_OFF" })).toBe("none");
    expect(aiDraftView({})).toBe("none");
    expect(aiDraftView(null)).toBe("none");
    expect(alertActionsAllowed({ is_ai_draft: false })).toBe(true);
    expect(alertActionsAllowed(undefined)).toBe(true);
  });
  it("the sign-off goes to the alert's wrapper route", () => {
    expect(aiDraftSignoffUrl("https://sm.example", "a1")).toBe("https://sm.example/api/v1/alerts/a1/ai-draft/signoff");
  });
});

describe("API refusals", () => {
  const draftRefusal = { error: "AI_GATE_SIGNOFF_REQUIRED", statusCode: 409, aiDraft: { alertId: "a1", classificationId: "c1" } };
  it("recognises the AI-draft refusal body", () => {
    expect(isAiDraftRefusal(draftRefusal)).toBe(true);
    expect(isAiDraftRefusal({ error: "AI_GATE_SIGNOFF_REQUIRED" })).toBe(false);
    expect(isAiDraftRefusal({ error: "CONFLICT", aiDraft: {} })).toBe(false);
    expect(isAiDraftRefusal(null)).toBe(false);
  });
  it("an AI-draft refusal does not open the transition decision sheet (SignoffDecisionForm.responseNeedsDecision)", () => {
    // asserted against the source: the module pulls in the i18n runtime, which needs a DOM
    const form = src("components/SignoffDecisionForm.tsx");
    const guard = form.indexOf('if (code === "AI_GATE_SIGNOFF_REQUIRED" && body?.aiDraft) return false;');
    const plain = form.indexOf('if (code === "AI_GATE_SIGNOFF_REQUIRED") return true;');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(plain);
  });
});

describe("locales: every AI-draft key in en / hi / pa / te", () => {
  const all = { en, hi, pa, te } as Record<string, Record<string, string>>;
  for (const key of AI_DRAFT_KEYS) {
    it(key, () => {
      for (const [lang, dict] of Object.entries(all)) {
        expect(typeof dict[key], `${lang}:${key}`).toBe("string");
        expect(dict[key].trim().length, `${lang}:${key}`).toBeGreaterThan(0);
      }
      // the regional (Telugu) text is a translation, not the English copy
      expect(te[key]).not.toBe(en[key]);
      expect(/[ఀ-౿]/.test(te[key])).toBe(true);
    });
  }
  it("the badge says the alert is an AI suggestion pending review", () => {
    expect(en["ai_draft.badge"]).toBe("AI suggestion — pending review");
  });
});

describe("screen wiring (sources)", () => {
  const detail = src("views/AlertDetail.tsx");
  const list = src("views/AlertList.tsx");
  const notice = src("components/AiDraftNotice.tsx");
  it("AlertDetail shows the badge + panel, hides the transition bar and the escalation request for drafts", () => {
    expect(detail).toContain("<AiDraftBadge alert={alert} />");
    expect(detail).toContain("<AiDraftPanel alert={alert}");
    expect(detail).toContain("{actionsAllowed && availableTransitions.length > 0 && (");
    expect(detail).toMatch(/!actionsAllowed \? <p className="ai-draft-panel__hint">\{t\("ai_draft\.actions_blocked"\)\}/);
    expect(detail).toContain("aiDraftSignoffUrl(apiBaseUrl, id)");
    expect(detail).toContain('decisions={["CONCUR", "REJECT"]}');
  });
  it("AlertList badges drafts and disables Convert to case", () => {
    expect(list).toContain("<AiDraftBadge alert={a} />");
    expect(list).toContain("!alertActionsAllowed(a)");
  });
  it("labels and headings are bilingual; buttons use t()", () => {
    expect(notice).toContain('<Bilingual tKey={view === "rejected" ? "ai_draft.rejected_badge" : "ai_draft.badge"}');
    expect(notice).toContain('<Bilingual tKey="ai_draft.panel_title" />');
    expect(notice).toContain('{t("ai_draft.review_signoff")}');
    expect(notice).toContain("disabled={isOffline}");
  });
  it("styles: touch targets ≥ 2.75rem and an :active state for every :hover", () => {
    const css = src("components/ai-draft.css");
    expect(css).toMatch(/\.ai-draft-panel__btn \{[^}]*min-height: 3rem/);
    expect(css).toMatch(/min-height: 2\.75rem/);
    const hovers = (css.match(/:hover/g) ?? []).length;
    const actives = (css.match(/\.ai-draft-panel__btn:active/g) ?? []).length;
    expect(actives).toBeGreaterThanOrEqual(hovers);
    expect(css).not.toMatch(/@media[^{]*px/); // no px breakpoints
    expect(css).not.toMatch(new RegExp("100" + "vh")); // split so the P05/P12 viewport-unit grep does not match this guard
  });
});
