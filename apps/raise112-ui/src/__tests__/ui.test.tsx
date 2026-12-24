import { renderToStaticMarkup } from "react-dom/server";
import { ApiError, type IncidentView } from "../api";
import { errorKey } from "../App";
import i18n from "../i18n";
import { IncidentDetail } from "../IncidentDetail";
import en from "../locales/en";
import te from "../locales/te";

const base: IncidentView = {
  incidentId: "x", areaPath: "ts", receivedAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z", isDemo: true,
  data: { category: "robbery", place: { text: "Demo Market", accuracyM: 50 }, weapon: "knife" }, withheld: [], purposeNeededFor: [],
};
const html = (v: Partial<IncidentView>) => renderToStaticMarkup(<IncidentDetail incident={{ ...base, ...v }} busy={false} onPurpose={() => undefined} />);

afterEach(() => void i18n.changeLanguage("en"));

describe("incident detail", () => {
  it("a missing fact is 'Not known'; a withheld field is not mentioned", () => {
    const out = html({ withheld: ["callerPhone", "transcript", "suspectLeads"] });
    expect(out).toContain("Demo Market (within 50 m)");
    expect(out).toMatch(/Vehicle<\/dt><dd[^>]*>Not known/);
    expect(out).not.toMatch(/Caller&#x27;s number|What the caller said|Suspect leads/);
  });
  it("asks for a purpose only when the server says one is needed, and marks shown leads as unverified", () => {
    expect(html({})).not.toContain("<form");
    expect(html({ withheld: ["suspectLeads"], purposeNeededFor: ["suspectLeads"] })).toContain("<form");
    expect(html({ data: { ...base.data, suspectLeads: [{}] } })).toContain(en["leads.disclaimer"]);
  });
  it("switches fully to Telugu", async () => {
    await i18n.changeLanguage("te");
    expect(html({})).toContain(te["category.robbery"]);
    expect(html({})).not.toMatch(/Not known|Vehicle|Weapon/);
  });
});

it("network, session, missing and server problems read differently", () => {
  expect([0, 401, 404, 500].map((s) => errorKey(new ApiError(s, "X")))).toEqual(["error.network", "error.session", "error.not_found", "error.server"]);
});

it("every text has a Telugu version with the same placeholders", () => {
  expect(Object.keys(te).sort()).toEqual(Object.keys(en).sort());
  for (const k of Object.keys(en) as (keyof typeof en)[]) {
    const vars = (s: string) => (s.match(/\{\{\w+\}\}/g) ?? []).sort();
    expect(vars(te[k]), k).toEqual(vars(en[k]));
    if (k !== "app.brand") expect(te[k], k).not.toBe(en[k]);
  }
});
