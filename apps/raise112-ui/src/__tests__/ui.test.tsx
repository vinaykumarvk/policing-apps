import { renderToStaticMarkup } from "react-dom/server";
import { ApiError, errorKey, type IncidentView, type Nearby } from "../api";
import i18n from "../i18n";
import { IncidentDetail } from "../IncidentDetail";
import { NearbyView } from "../Nearby";
import en from "../locales/en";
import te from "../locales/te";

const base: IncidentView = {
  incidentId: "x", areaPath: "ts", receivedAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z", isDemo: true,
  data: { category: "robbery", place: { text: "Demo Market", accuracyM: 50 }, weapon: "knife" }, withheld: [], purposeNeededFor: [],
};
const html = (v: Partial<IncidentView>) => renderToStaticMarkup(<IncidentDetail incident={{ ...base, ...v }} busy={false} onPurpose={() => undefined} onChange={async () => true} />);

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
  const read: Partial<IncidentView> = {
    aiState: "DONE",
    data: {
      ...base.data, safetyWarning: ["weapon_seen"],
      classification: { category: "robbery", origin: "AI", confidence: 72, second: { category: "chain_snatching", confidence: 20 }, suggested: null },
      facts: [{ name: "weapon_seen", value: "yes", quote: "He had a knife.", origin: "RULES", status: "STATED" }, { name: "victim_alone", value: "yes", quote: "I am alone.", origin: "AI", status: "REMOVED" }],
      timeline: [{ at: "2026-12-24T10:00:00Z", kind: "CATEGORY", role: "call_taker", body: { before: "other", after: "robbery" } }],
    },
  };
  it("shows both categories with confidence, and each fact with the caller's words (AC-03-1, AC-04-1)", () => {
    const out = html(read);
    for (const x of ["72%", "20%", "He had a knife.", en["fact.weapon_seen"], en["fact.removed"]]) expect(out).toContain(x);
    expect(out).not.toMatch(/<select|Confirm/);
  });
  it("only a role that may correct gets the controls; a failed AI asks for the category", () => {
    const out = html({ ...read, can: { correct: true, note: true } });
    expect(out).toContain("<select");
    expect(out).toMatch(/aria-label="Remove: Weapon seen"/);
    expect(html({ aiState: "FAILED", can: { correct: true, note: false } })).toContain(en["ai.failed"]);
  });
  it("switches fully to Telugu", async () => {
    await i18n.changeLanguage("te");
    expect(html({})).toContain(te["category.robbery"]);
    expect(html({})).not.toMatch(/Not known|Vehicle|Weapon/);
    expect(html({ ...read, can: { correct: true, note: true } }).replace(/He had a knife\.|I am alone\.|Demo Market/g, "").replace(/<[^>]+>/g, "")).not.toMatch(/[A-Za-z]{3,}/);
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

describe("nearby crime", () => {
  const found: Nearby = {
    place: { use: "EXACT", accuracyM: 40 }, filter: { radiusM: 2000, from: "2026-09-25T10:00:00Z", to: "2026-12-24T10:00:00Z", category: "robbery", mo: null },
    sources: [{ source: "calls112", status: "ok", rejected: 0, retrievedAt: "" }, { source: "cctns", status: "timeout", rejected: 0, retrievedAt: "" }],
    rings: [{ radiusM: 1000, calls: 0, firs: null, hotspots: 1, cameras: 4, units: 2 }], periods: [{ days: 1, calls: 3, firs: null }],
    stationOnly: { total: 5, stations: [] }, unitsOutOfDate: 1, mos: [],
    items: [{ kind: "call", id: "C", category: "robbery", at: "2026-12-01T10:00:00Z", distanceM: 412, mo: ["helmet kept on"] }],
    repeats: { calls: [{ kind: "hour", value: "22", count: 6, of: 9, expected: 1.1 }, { kind: "festival", value: "ganesh", count: 4, of: 9, expected: 0.5 }], firs: null, festivalsListed: false },
  };
  const page = (f: Partial<Nearby> = {}) => renderToStaticMarkup(<NearbyView found={{ ...found, ...f }} />);
  it("a source that did not answer is named and shown as not known, never as 0", () => {
    const out = page();
    expect(out).toContain("Not known: CCTNS. This does not mean the area is safe.");
    expect(out).toMatch(/data-label="FIRs"><span role="img" aria-label="Not known">\?/);
    expect(out).toMatch(/data-label="112 calls">0</);
    for (const x of ["22:00 to 1:00", "Ganesh festival", "412 m", "5 more FIRs are known only by police station", en["nearby.festivals_missing"]]) expect(out).toContain(x);
  });
  it("without a place it asks for a landmark and shows no counts", () => {
    const out = page({ place: { use: "NONE", accuracyM: null } });
    expect(out).toContain("landmark");
    expect(out).not.toContain("<table");
  });
  it("reads fully in Telugu", async () => {
    await i18n.changeLanguage("te");
    expect(page().replace(/<[^>]+>/g, "")).not.toMatch(/[A-Za-z]{3,}/);
  });
});
