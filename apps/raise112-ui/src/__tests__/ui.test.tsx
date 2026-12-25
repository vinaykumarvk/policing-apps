import { renderToStaticMarkup } from "react-dom/server";
import { ApiError, errorKey, type IncidentView, type Nearby } from "../api";
import i18n from "../i18n";
import { IncidentDetail } from "../IncidentDetail";
import { askOf, lastOnly, NearbyView, nearbyKey } from "../Nearby";
import en from "../locales/en";
import te from "../locales/te";
import { ScoreLine } from "../Score";
import type { Cameras, Leads, Score } from "../api";
import { camerasSummary, CamerasView, LeadsView } from "../Leads";

const base: IncidentView = {
  incidentId: "x", areaPath: "ts", receivedAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z", isDemo: true,
  data: { category: "robbery", place: { text: "Demo Market", accuracyM: 50 }, weapon: "knife" }, withheld: [],
};
const html = (v: Partial<IncidentView>) => renderToStaticMarkup(<IncidentDetail incident={{ ...base, ...v }} busy={false} onChange={async () => true} />);

afterEach(() => void i18n.changeLanguage("en"));

describe("incident detail", () => {
  it("a missing fact is 'Not known'; a withheld field is not mentioned", () => {
    const out = html({ withheld: ["callerPhone", "transcript"] });
    expect(out).toContain("Demo Market (within 50 m)");
    expect(out).toMatch(/Vehicle<\/dt><dd[^>]*>Not known/);
    expect(out).not.toMatch(/Caller&#x27;s number|What the caller said/);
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
    place: { use: "EXACT", accuracyM: 40 }, filter: { radiusM: 2000, from: "2026-09-25T10:00:00Z", to: "2026-12-24T10:00:00Z", category: "robbery", mo: null }, askedM: 3000,
    sources: [{ source: "calls112", status: "ok", rejected: 0, retrievedAt: "" }, { source: "cctns", status: "timeout", rejected: 0, retrievedAt: "" }],
    rings: [{ radiusM: 1000, calls: 0, firs: null, hotspots: 1, cameras: 4, units: 2 }], periods: [{ days: 1, calls: 3, firs: null }],
    stationOnly: { total: 5, stations: [{ stationPath: "ts.x.ps_01", count: 5 }] }, unitsOutOfDate: 1, mos: [],
    items: [{ kind: "call", id: "C", category: "robbery", at: "2026-12-01T10:00:00Z", timeOf: "record", distanceM: 412, mo: ["helmet kept on"] }], itemsTotal: null,
    repeats: { calls: { checked: ["place", "hour", "festival"], found: [{ kind: "hour", value: "22", count: 6, of: 9, expected: 1.1 }, { kind: "festival", value: "ganesh", count: 4, of: 9, expected: 0.5 }] }, firs: null, festivalsListed: false },
  };
  const page = (f: Partial<Nearby> = {}) => renderToStaticMarkup(<NearbyView found={{ ...found, ...f }} />);
  it("a source that did not answer is named and shown as not known, never as 0", () => {
    const out = page();
    expect(out).toContain("Not known: CCTNS. This does not mean the area is safe.");
    expect(out).toMatch(/data-label="FIRs"><span role="img" aria-label="Not known">\?/);
    expect(out).toMatch(/data-label="112 calls">0</);
    for (const x of ["22:00 to 1:00", "Ganesh festival", "412 m", "5 more FIRs from the area up to 3 km", "ps_01 (5)", "Showing: Robbery, 25/9/2026 to 24/12/2026, within 2 km", "registered 1/12/2026", "too few records: weekday, season", en["nearby.festivals_missing"]]) expect(out).toContain(x);
  });
  it("without a place it asks for a landmark and shows no counts", () => {
    const out = page({ place: { use: "NONE", accuracyM: null } });
    expect(out).toContain("landmark");
    expect(out).not.toContain("<table");
  });
  it("a place of unknown accuracy is said to be so", () => expect(page({ place: { use: "ROUGH", accuracyM: null } })).toContain(en["nearby.rough_unknown"]));
  it("the form asks for what was chosen, with whole days in India", () => {
    const c = { period: "30", from: "", to: "", radius: "500", category: null, mo: "" };
    expect(askOf(c)).toEqual({ radiusM: 500, days: 30 });
    expect(askOf({ ...c, category: "", mo: "x" })).toEqual({ radiusM: 500, days: 30, category: null, mo: "x" });
    expect(askOf({ ...c, category: "robbery" })).toMatchObject({ category: "robbery" });
    expect(askOf({ ...c, period: "custom", from: "2026-01-02", to: "2026-01-02" })).toEqual({ radiusM: 500, from: "2026-01-02T00:00:00+05:30", to: "2026-01-02T23:59:59+05:30" });
    expect(askOf({ ...c, period: "custom", from: "2026-01-02" })).toBeNull();
  });
  it("a slow earlier answer does not replace a later one", async () => {
    const last = lastOnly();
    let slow: (v: string) => void = () => undefined;
    const first = last(new Promise<string>((r) => (slow = r)));
    expect(await last(Promise.resolve("new"))).toEqual({ last: true, value: "new" });
    slow("old");
    expect((await first).last).toBe(false);
  });
  it("is asked anew after a corrected category or place, and only for roles that may see it", () => {
    const v = (d: object) => nearbyKey({ ...base, can: { correct: false, note: false, nearby: true }, data: { ...base.data, ...d } });
    expect(new Set([v({}), v({ category: "stalking" }), v({ place: { text: "Demo Lake" } })]).size).toBe(3);
    expect(nearbyKey({ ...base, can: { correct: true, note: true, nearby: false } })).toBeNull();
  });
  it("reads fully in Telugu", async () => {
    await i18n.changeLanguage("te");
    expect(page().replace(/<[^>]+>/g, "")).not.toMatch(/[A-Za-z]{3,}/);
  });
});

describe("risk score", () => {
  const score: Score = {
    score: 51, band: "ORANGE", inUse: "YELLOW", sum: 37, safety: ["weapon_seen"], confidence: 20, confidenceBand: "LOW", ruleVersion: 1, at: "2026-12-24T10:00:00Z", asking: false,
    parts: [{ part: "severity", level: "robbery", points: 20, max: 25 }, { part: "threat", level: "weapon_seen", points: 16, max: 20 }, { part: "location", level: null, points: 0, max: 10 }],
    floor: { id: "SERIOUS_THREAT", band: "ORANGE", facts: ["weapon_seen"], raised: true }, sources: [{ source: "cctns", status: "timeout", answeredAt: null }],
    override: { band: "YELLOW", reason: "Toy knife", role: "dispatcher", at: "2026-12-24T10:05:00Z", lapsed: false },
  };
  const of = (s: Partial<Score>, can = {}) => html({ data: { ...base.data, score: { ...score, ...s } }, can: { correct: false, note: false, ...can } });
  it("shows number, colour, reasons and confidence together, both colours, the rule, and what is not known", () => {
    const out = of({});
    for (const x of ["51 of 100", "Low (20%)", en["rule.SERIOUS_THREAT"], "Weapon seen", "20 of 25 points", "Not known, so no points were given: Area", "Dispatcher set Yellow", "The calculated colour is Orange", "Toy knife", "The points add up to 37", "CCTNS"]) expect(out).toContain(x);
    expect(out).toMatch(/r-chip--yellow">Yellow</);
    const line = renderToStaticMarkup(<ScoreLine score={score} />);
    for (const x of ["Yellow", "51 of 100", "Low", en["rule.SERIOUS_THREAT"], "Colour set by an officer. The calculated colour is Orange."]) expect(line).toContain(x);
  });
  it("an override that ended says so, and only some roles may set a colour", () => {
    expect(of({ inUse: "ORANGE", override: { ...score.override!, lapsed: true } })).toContain("ended because the danger has grown");
    expect(of({})).not.toContain('id="colour"');
    expect(of({}, { override: true })).toContain('id="colour"');
  });
  it("danger to life: no colour to choose, and why; only a colour in force can be taken back", () => {
    const red = { band: "RED" as const, inUse: "RED" as const, floor: { id: "LIFE_DANGER", band: "RED" as const, facts: ["attack_in_progress"], raised: true } };
    const none = of({ ...red, override: null }, { override: true });
    expect(none).toContain(en["score.locked"]);
    expect(none).not.toContain('id="colour"');
    expect(of({ ...red, override: { ...score.override!, lapsed: true } }, { override: true })).not.toContain('id="colour"');
    const own = of({ ...red, override: { ...score.override!, band: "RED" } }, { override: true });
    expect([...own.matchAll(/<option value="(\w*)"/g)].map((m) => m[1])).toEqual(["", "CALCULATED"]);
    expect(of({ ...red, override: null })).not.toContain(en["score.locked"]); // a role that may not set one is told nothing
    expect(of({}, { override: true })).not.toContain(en["score.locked"]);
  });
  it("a responder gets the colour without the number", () => {
    const out = html({ withheld: ["score"], data: { ...base.data, risk: { band: "GREEN", calculated: "RED", safetyRule: "LIFE_DANGER", confidenceBand: "LOW" } } });
    expect(out).toContain("The calculated colour is Red");
    expect(out).not.toMatch(/of 100/);
  });
  it("reads fully in Telugu", async () => {
    await i18n.changeLanguage("te");
    expect(of({}).replace(/Toy knife|Demo Market/g, "").replace(/<[^>]+>/g, "")).not.toMatch(/[A-Za-z]{3,}/);
  });
});

it("the timeline tells what was decided about units, and that nothing was sent", () => {
  const line = (body: object) => renderToStaticMarkup(<IncidentDetail incident={{ incidentId: "i", areaPath: "ts", receivedAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z", changedAt: "1", isDemo: true, withheld: [], can: { correct: false, note: false }, data: { timeline: [{ at: "2026-12-24T10:00:00Z", kind: "PATROL", role: "dispatcher", body }] } } as never} busy={false} onChange={async () => true} />);
  expect(line({ slot: "MAIN", action: "ACCEPT", unit: "D1", suggested: "D1" })).toContain("Main unit: suggestion D1 accepted (not sent from here).");
  expect(line({ slot: "MAIN", action: "CHANGE", unit: "D2", suggested: "D1", reason: "Nearer" })).toContain("Main unit: D2 chosen instead of D1 (not sent from here). Nearer");
  expect(line({ slot: "BACKUP", action: "CHANGE", unit: "D2", suggested: null })).toContain("Backup unit: D2 chosen (not sent from here).");
  expect(line({ slot: "MAIN", action: "REJECT", unit: null, suggested: "D1" })).toContain("Main unit: suggestion D1 rejected.");
});

describe("leads and cameras", () => {
  const source = { status: "ok", rejected: 0, retrievedAt: "2026-12-24T10:00:00Z" };
  const leads: Leads = {
    state: "OK", about: "k", asOf: "1", askedM: 10_000, source, total: 12, inCustody: 2, basis: { category: "chain_snatching", method: "two on a motorcycle", vehicle: "motorcycle", weapon: null },
    leads: [{
      personRef: "P-1", name: "Demo Person", points: 62, reasons: [{ part: "category", points: 30, max: 30, value: "chain_snatching" }, { part: "method", points: 25, max: 25, value: "two on a motorcycle" }, { part: "vehicle", points: 15, max: 15, value: "motorcycle, car" }, { part: "distance", points: 7, max: 10, value: "2100" }],
      differs: [{ part: "vehicle", value: "car" }], context: { custody: "bail", releasedOn: "2026-12-03", daysSinceRelease: 21, warrants: 1 }, recordTime: "2026-12-24T10:00:00Z", confidence: 0.9,
    }],
  };
  const cams: Cameras = {
    state: "OK", about: "k", asOf: "1", way: "ROADS", wayStatus: "ok", accuracyM: 150, direction: "NE", footage: { from: "2026-12-24T09:30:00Z", to: "2026-12-24T10:15:00Z" }, source, total: 2, rings: [{ radiusM: 100, cameras: null, working: null }, { radiusM: 250, cameras: 2, working: 1 }],
    cameras: [
      { id: "1", name: "Cam 1", distanceM: 90, where: "SCENE", working: true, points: 70, owner: "private", checkedAt: "2026-12-24T10:00:00Z", reasons: [{ part: "view", points: 25, max: 25, value: "yes" }, { part: "way", points: 25, max: 25, value: "NE" }, { part: "kind", points: 10, max: 10, value: "anpr" }, { part: "checked", points: 0, max: 10, value: "old" }] },
      { id: "2", name: "Cam 2", distanceM: 200, where: "250", working: false, points: 90, owner: null, checkedAt: "2026-12-24T10:00:00Z", reasons: [{ part: "view", points: 0, max: 25, value: "no" }] },
    ],
  };
  const l = (x: Partial<Leads> = {}) => renderToStaticMarkup(<LeadsView found={{ ...leads, ...x }} />);
  const c = (x: Partial<Cameras> = {}) => renderToStaticMarkup(<CamerasView found={{ ...cams, ...x }} />);
  it("every lead shows its reasons, what differs, background apart, and the notice (AC-07-1, AC-07-2)", () => {
    const out = l();
    for (const x of ["Demo Person", "62 of 100 points match", "Same method: two on a motorcycle", "2.1 km away", "Also on record, not matching: car", "Background only, no points: on bail, days since release: 21, open warrants: 1", "Investigative lead only. Human verification required.", "not the chance that this person did it", "are now: 2."]) expect(out).toContain(x);
    expect(l({ leads: [...leads.leads, { ...leads.leads[0], personRef: "P-2" }] }).split(en["leads.disclaimer"])).toHaveLength(3);
  });
  it("no leads, too little known, no place and a silent source read differently", () => {
    const empty = { leads: [], total: 0, inCustody: 0 };
    const all = [l(empty), l({ ...empty, state: "TOO_LITTLE", source: null }), l({ ...empty, state: "NO_PLACE", source: null }), l({ ...empty, source: { ...source, status: "timeout" } })];
    expect(l({ ...empty, inCustody: 3 })).toContain("was in custody then or is now");
    expect(l({ ...empty, source: { ...source, rejected: 7 } })).toContain(en["leads.none_read"]);
    expect(l({ source: { ...source, rejected: 7 } })).toContain("could not be read: 7");
    [en["leads.none"].replace("{{km}}", "10"), en["leads.too_little"], en["leads.no_place"], en["leads.source_down"]].forEach((x, i) => all.forEach((out, k) => expect(out.includes(x), `${i} ${k}`).toBe(i === k)));
  });
  it("cameras show reasons, the recordings to ask for, and a faulty one without points", () => {
    const out = c();
    for (const x of ["points at the scene", "lies in the direction they went", "reads number plates", "state last recorded", "Likely roads out towards the north-east", "Within 100 m: not known", "Within 250 m: cameras 2, recorded as working 1", "only exact to 150 m", "Not working", "Ask for recordings from"]) expect(out).toContain(x);
    expect(out).not.toContain("90 of 100");
    expect(out).not.toContain(en["cameras.way_down"]);
    expect(c({ wayStatus: "malformed" })).toContain(en["cameras.way_down"]);
    expect(c({ wayStatus: "malformed" })).not.toContain("Likely roads out");
    expect(c({ wayStatus: "malformed", cameras: [] })).toContain(en["cameras.none_near"]);
    expect(camerasSummary({ ...cams, wayStatus: "malformed" }, i18n.t.bind(i18n) as never)).toContain(en["cameras.way_down"]);
    expect(c({ source: { ...source, status: "timeout" }, cameras: [] })).toContain(en["cameras.source_down"]);
    const unread = c({ source: { ...source, rejected: 9 }, cameras: [] });
    expect(unread).toContain(en["cameras.none_read"]);
    expect(unread).toContain("cameras 2 or more");
    expect(c({ state: "ROUGH", source: null, cameras: [] })).toContain(en["cameras.rough"]);
  });
  it("reads fully in Telugu", async () => {
    await i18n.changeLanguage("te");
    expect((l() + c()).replace(/Demo Person|P-1|Cam \d/g, "").replace(/<[^>]+>/g, " ")).not.toMatch(/[A-Za-z]{3,}/);
  });
});
