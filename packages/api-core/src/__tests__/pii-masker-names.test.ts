/**
 * PPB-001 — name rules of the PII masker (LLD FR-004 §5.3 AM-PPB001-1/2, SU-PII-MASKER v4). Synthetic names only.
 * Telugu default-deny, case-suffix handling, span merging, built-in / caller allow-lists, Latin single-token gazetteer,
 * preposition rule; knownValues first; placeholders never re-scanned.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { createMaskContext, maskWithContext, maskRows, maskText, addKnownValue } from "../llm/pii-masker";
import { LATIN_NAMES, TE_GIVEN_NAMES, isLatinName } from "../llm/gazetteer-names";
import { COMMON_WORDS, EN_CAPITALISED_NON_NAMES } from "../llm/gazetteer-common";
import { TE_VOCAB } from "../llm/gazetteer-te";

const SIM = join(__dirname, "../../../../apps/cctns-simulator/data");
const sim = (f: string) => JSON.parse(readFileSync(join(SIM, f), "utf8"));

/** Caller allow-terms as the KAVACH dictionary builds them (lower-cased master values, LLD FR-004 §6.5). */
function dictionaryAllowTerms(): string[] {
  const out = new Set<string>();
  const d = sim("ap-districts.json");
  for (const n of [...d.districts, ...d.ranges]) { out.add(n.name_en.toLowerCase()); out.add(n.name_te); }
  const ch = sim("crime-heads.json");
  for (const c of [...ch.top, ...ch.leaves]) { out.add(c.crime_head_en.toLowerCase()); out.add(c.crime_head_te); }
  for (const a of sim("acts-sections.json").acts) { out.add(String(a.act_name).toLowerCase()); out.add(String(a.act_short).toLowerCase()); }
  return [...out];
}

const persons = (ctx: ReturnType<typeof createMaskContext>) => [...ctx.map.values()].filter((e) => e.kind === "PERSON_NAME").map((e) => e.value);

describe("Telugu default-deny (AM-PPB001-1)", () => {
  it("a Telugu name with no cue word is masked; query vocabulary stays", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("రాజేష్ కుమార్ పై ఎన్ని కేసులు?", ctx)).toBe("[PERSON_1] పై ఎన్ని కేసులు?");
    expect(ctx.map.get("[PERSON_1]")).toMatchObject({ value: "రాజేష్ కుమార్", kind: "PERSON_NAME" });
  });

  it("FIR-like sentence: only the name is masked", () => {
    const ctx = createMaskContext("t");
    const out = maskWithContext("ఈ నెల 12వ తేదీ రాత్రి నాగరాజు ఇంట్లో దొంగతనం జరిగింది.", ctx);
    expect(out).toBe("ఈ నెల 12వ తేదీ రాత్రి [PERSON_1] ఇంట్లో దొంగతనం జరిగింది.");
  });

  it("name-free Telugu queries are unchanged (incl. the kavach-api test questions)", () => {
    for (const q of [
      "గుంటూరులో దొంగతనం కేసులు ఎన్ని?",
      "సెక్షన్ 303 ఏమి చెబుతుంది?",
      "ఏ వాహనాలు ఉన్నాయి?",
      "గత నెలలో గుంటూరు జిల్లాలో ఎన్ని దొంగతనం కేసులు నమోదయ్యాయి?",
      "ఈ సంవత్సరం జిల్లాల వారీగా హత్య కేసుల సంఖ్య చూపించండి",
      "పెండింగ్‌లో ఉన్న చార్జిషీట్ల జాబితా ఇవ్వండి",
      "2024లో పోక్సో కేసులు ఎన్ని నమోదయ్యాయి?",
    ]) {
      const ctx = createMaskContext("t");
      expect(maskWithContext(q, ctx), q).toBe(q);
      expect(ctx.map.size).toBe(0);
    }
  });

  it("Telugu digits are normalised to ASCII, nothing else changes (AM-PPB001-5)", () => {
    expect(maskWithContext("౨౦౨౪ లో కేసులు", createMaskContext("t"))).toBe("2024 లో కేసులు");
  });

  it("an unknown Telugu word is masked (fail-closed), even when it is not a name", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("క్ష్విఙ్ఞ కేసులు", ctx)).toBe("[PERSON_1] కేసులు");
  });

  it("Telugu name inside English text is masked", () => {
    expect(maskText("how many cases on రాజేష్ this year").text).toBe("how many cases on [PERSON_1] this year");
  });
});

describe("case suffixes", () => {
  it("attached case marker stays outside the placeholder (with and without ZWNJ)", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("సురేష్‌పై నమోదైన కేసులు", ctx)).toBe("[PERSON_1]‌పై నమోదైన కేసులు");
    expect(maskWithContext("శ్రీనివాసరావుకు సంబంధించిన ఎఫ్ఐఆర్‌లు", ctx)).toBe("[PERSON_2]కు సంబంధించిన ఎఫ్ఐఆర్‌లు");
    expect(maskWithContext("పోలీసులు ఈశ్వరరావును రిమాండ్‌కు పంపారు", ctx)).toBe("పోలీసులు [PERSON_3]ను రిమాండ్‌కు పంపారు");
    expect(persons(ctx)).toEqual(["సురేష్", "శ్రీనివాసరావు", "ఈశ్వరరావు"]);
  });

  it("the same name with a different suffix gets the same placeholder", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("రాజేష్‌పై కేసులు; రాజేష్‌కు నోటీసు", ctx)).toBe("[PERSON_1]‌పై కేసులు; [PERSON_1]‌కు నోటీసు");
  });

  it("a listed given name ending like a suffix is not cut (భవాని ≠ భవా + ని)", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("భవాని ఆత్మహత్య కేసు", ctx)).toBe("[PERSON_1] ఆత్మహత్య కేసు");
    expect(ctx.map.get("[PERSON_1]")?.value).toBe("భవాని");
  });

  it("vocabulary with suffixes / oblique forms / fused clitics is recognised", () => {
    for (const w of ["స్టేషన్‌లో", "స్టేషన్లో", "కేసుల్లో", "దొంగతనానికి", "నేరాల", "జిల్లాలోని", "ఉందా", "విడుదలయ్యాడా", "జరిగిందని", "ఎక్కువా"]) {
      const ctx = createMaskContext("t");
      expect(maskWithContext(w, ctx), w).toBe(w);
    }
  });

  it("a name is not read as vocabulary + suffix (పావని is not పావు + ని)", () => {
    expect(maskText("పావని పై కేసులు").text).toBe("[PERSON_1] పై కేసులు");
  });
});

describe("span merging", () => {
  it("adjacent unknown tokens merge; comma / vocabulary separate names", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("కొండపల్లి రవితేజ మరియు బొడ్డు శ్రీకాంత్ కలిసి ఉన్న కేసులు", ctx)).toBe("[PERSON_1] మరియు [PERSON_2] కలిసి ఉన్న కేసులు");
    expect(maskWithContext("సుబ్బారావు, అప్పలనాయుడు మధ్య భూవివాదం కేసు", ctx)).toBe("[PERSON_3], [PERSON_4] మధ్య భూవివాదం కేసు");
  });

  it("initials join the name (కె. శ్రీధర్)", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("కె. శ్రీధర్ పై సైబర్ మోసం కేసులు", ctx)).toBe("[PERSON_1] పై సైబర్ మోసం కేసులు");
    expect(ctx.map.get("[PERSON_1]")?.value).toBe("కె. శ్రీధర్");
  });

  it("a case marker inside a run ends the span", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("రాజేష్‌కు సురేష్ డబ్బు ఇచ్చాడు", ctx)).toBe("[PERSON_1]‌కు [PERSON_2] డబ్బు ఇచ్చాడు");
  });

  it("a name-like place / word joins an adjacent name, but stays readable alone", () => {
    const ctx = createMaskContext("t", { allowTerms: dictionaryAllowTerms() });
    expect(maskWithContext("ప్రకాశం జిల్లాలో కేసులు", ctx)).toBe("ప్రకాశం జిల్లాలో కేసులు");
    expect(maskWithContext("ప్రకాశం రెడ్డి పై కేసులు", ctx)).toBe("[PERSON_1] పై కేసులు");
    expect(maskWithContext("కొత్త రమేష్ పై కేసులు", ctx)).toBe("[PERSON_2] పై కేసులు");
    expect(maskWithContext("కొత్త కేసులు", ctx)).toBe("కొత్త కేసులు");
  });
});

describe("allow-lists: AP hierarchy and crime heads", () => {
  const d = sim("ap-districts.json");
  const ch = sim("crime-heads.json");
  for (const [label, allowTerms] of [["built-in only (documents)", [] as string[]], ["with dictionary allow-terms", dictionaryAllowTerms()]] as const) {
    it(`${label}: every district / range / commissionerate name stays readable (en + te)`, () => {
      for (const n of [...d.districts, ...d.ranges]) {
        const ctx = createMaskContext("t", { allowTerms });
        const te = `${n.name_te} జిల్లాలో ఎన్ని కేసులు?`;
        const en = `How many FIRs in ${n.name_en} last month?`;
        expect(maskWithContext(te, ctx), te).toBe(te);
        expect(maskWithContext(en, ctx), en).toBe(en);
      }
    });
    it(`${label}: every crime head stays readable (en + te)`, () => {
      for (const c of [...ch.top, ...ch.leaves]) {
        const ctx = createMaskContext("t", { allowTerms });
        const te = `గత నెల ${c.crime_head_te} కేసులు ఎన్ని?`;
        const en = `Show ${c.crime_head_en} cases`;
        expect(maskWithContext(te, ctx), te).toBe(te);
        expect(maskWithContext(en, ctx), en).toBe(en);
      }
    });
  }

  it("district phrases that contain a person's name are protected as a whole, not the name alone", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("అల్లూరి సీతారామరాజు జిల్లాలో కేసులు", ctx)).toBe("అల్లూరి సీతారామరాజు జిల్లాలో కేసులు");
    expect(maskWithContext("FIRs in Sri Potti Sriramulu Nellore", ctx)).toBe("FIRs in Sri Potti Sriramulu Nellore");
    expect(maskWithContext("సీతారామరాజు పై కేసులు", ctx)).toBe("[PERSON_1] పై కేసులు");
  });

  it("caller allow-terms (multi-word phrase and single token) are honoured", () => {
    const ctx = createMaskContext("t", { allowTerms: ["పెనమలూరు", "kothur ps"] });
    expect(maskWithContext("పెనమలూరులో కేసులు", ctx)).toBe("పెనమలూరులో కేసులు");
    expect(maskWithContext("cases of Kothur PS", ctx)).toBe("cases of Kothur PS");
  });
});

describe("Latin single-token gazetteer and preposition rule", () => {
  it("single-token names without a cue, any case", () => {
    expect(maskText("cases against Venkatesh").text).toBe("cases against [PERSON_1]");
    expect(maskText("how many FIRs mention suresh this year").text).toBe("how many FIRs mention [PERSON_1] this year");
    expect(maskText("Jyothi's mobile theft case").text).toBe("[PERSON_1]'s mobile theft case");
  });

  it("adjacent names merge; initials join", () => {
    expect(maskText("complaint by venkatesh reddy").text).toBe("complaint by [PERSON_1]");
    const ctx = createMaskContext("t");
    expect(maskWithContext("arrest of K. Rajesh yesterday", ctx)).toBe("arrest of [PERSON_1] yesterday");
    expect(ctx.map.get("[PERSON_1]")?.value).toBe("K. Rajesh");
  });

  it("an allow-listed name (district Krishna) is masked only next to another name", () => {
    const ctx = createMaskContext("t", { allowTerms: ["krishna"] });
    expect(maskWithContext("sand mining cases in Krishna District", ctx)).toBe("sand mining cases in Krishna District");
    expect(maskWithContext("cases against Krishna Reddy", ctx)).toBe("cases against [PERSON_1]");
    expect(ctx.map.get("[PERSON_1]")?.value).toBe("Krishna Reddy");
    expect(maskWithContext("FIRs where accused Krishna absconded", ctx)).toContain("accused [PERSON_2]");
  });

  it("preposition rule catches a capitalised unknown name; known non-names stay", () => {
    expect(maskText("history of Tummalapalli").text).toBe("history of [PERSON_1]");
    expect(maskText("Show all cases under the Excise Act").text).toBe("Show all cases under the Excise Act");
    expect(maskText("cases registered on Sunday nights").text).toBe("cases registered on Sunday nights");
  });

  it("spelling variants and compounds of listed names are names", () => {
    for (const n of ["Shirisha", "Sireesha", "Venkateshwarlu", "Swati", "venugopal", "Sivaramakrishna"]) expect(isLatinName(n), n).toBe(true);
    expect(maskText("Shirisha received threatening messages").text).toBe("[PERSON_1] received threatening messages");
  });

  it("641 frequent English / police-domain words are never names (test/fixtures/en-common-words.txt)", () => {
    const ws = readFileSync(join(__dirname, "../../test/fixtures/en-common-words.txt"), "utf8").split(/\s+/).filter(Boolean);
    expect(ws.length).toBeGreaterThan(600);
    expect(ws.filter((w) => isLatinName(w))).toEqual([]);
  });

  it("gazetteers contain no common words", () => {
    for (const n of LATIN_NAMES) {
      expect(COMMON_WORDS.has(n), n).toBe(false);
      expect(EN_CAPITALISED_NON_NAMES.has(n), n).toBe(false);
    }
  });
});

describe("vocabulary never contains the simulator's given names", () => {
  it("every Telugu given name of apps/cctns-simulator/data/names.json is masked without a cue", () => {
    const names = sim("names.json");
    for (const k of ["male", "female"]) {
      for (const pair of names[k] as string[][]) {
        const te = (pair.join(" ").match(/[ఀ-౿\u200c]+/g) ?? []).join(" ");
        const out = maskText(`${te} పై ఎన్ని కేసులు ఉన్నాయి?`).text;
        for (const tok of te.split(" ")) expect(out, te).not.toContain(tok);
      }
    }
  });

  it("200 common Telugu given names / surnames (guard list) are masked with and without a case marker", () => {
    const guard = `వెంకటేశ్వరరావు సుబ్రహ్మణ్యం నాగభూషణం ప్రకాశరావు రాఘవరావు శ్రీరామమూర్తి సత్యనారాయణరాజు వీరాంజనేయులు బాలసుబ్రహ్మణ్యం
వెంకటరామయ్య రంగనాయకులు కోటేశ్వరమ్మ నాగేంద్రమ్మ సావిత్రమ్మ రాజేశ్వరమ్మ పద్మావతమ్మ అన్నపూర్ణమ్మ సీతారామయ్య కనకయ్య
యల్లయ్య పోలయ్య ఓబులేసు ఓబులమ్మ నారాయణమ్మ చెన్నమ్మ పెద్దక్క చిన్నక్క రామాంజనేయులు వెంకటసుబ్బారావు సాంబయ్య
శేషయ్య శేషమ్మ సుబ్బమ్మ రామలక్ష్మి సత్యవతి కాంతమ్మ దుర్గమ్మ గంగమ్మ పోలమ్మ మహాలక్ష్మి విజయమ్మ జయమ్మ సరోజమ్మ
అరుణకుమారి స్వర్ణలత సుమతి సునంద సుభాషిణి శిరీష హైమావతి ఇందిర గాయత్రి గౌరి జాహ్నవి కల్పన కరుణ కీర్తి లావణ్య
లీల మాధురి మమత మానస మీనాక్షి మృదుల నళిని నీలిమ పల్లవి ప్రియాంక రాధిక రేఖ రేవతి రుక్మిణి శైలజ సంధ్య సంగీత
సరిత శశికళ శోభ స్వప్న స్వరూప తులసి వసంత వసుంధర విమల యమున యశోద అమల అనురాధ అపర్ణ అర్చన భాగ్యలక్ష్మి చంద్రకళ
దీపిక దివ్య హారిక హేమ జానకి జయలక్ష్మి కమల కౌసల్య లక్ష్మీప్రసన్న మల్లీశ్వరి నాగవేణి పూజ ప్రమీల రాజేశ్వరి సాహితి
ఆదిత్య అజయ్ అఖిల్ అమర్ ఆనంద్ అనిల్ అర్జున్ అరుణ్ అశోక్ బాలు భరత్ భాస్కర్ చైతన్య చక్రి దినేష్ గోపీచంద్ హర్ష హేమంత్
జగన్ జీవన్ కళ్యాణ్ కార్తీక్ కిషోర్ లోకేష్ మధు మనోజ్ మోహన్ మురళీకృష్ణ నవీన్ నితిన్ పవన్ ప్రదీప్ ప్రకాష్ ప్రవీణ్
రఘు రాహుల్ రాకేష్ సందీప్ సంతోష్ శరత్ శేఖర్ శివకుమార్ శ్రీకాంత్ సుధీర్ సుమంత్ తరుణ్ ఉదయ్ వంశీ వరుణ్ విక్రమ్ వినయ్
వినోద్ విష్ణు యశ్వంత్ షేక్ ఇమామ్ హుస్సేన్ కరీం ఖాజా మస్తాన్ రహీం సలీం జాకీర్ సుల్తానా షబానా నస్రీన్ పర్వీన్
ఆబ్రహాం దానియేలు యోహాను పౌలు ఏసుదాసు సాల్మన్ ఇస్సాకు మరియమ్మ రూతు ఎస్తేరు దేవసహాయం జీవరత్నం ప్రభుదాస్
రావు రెడ్డి నాయుడు చౌదరి వర్మ శర్మ శాస్త్రి గౌడ్ యాదవ్ నాయక్ పట్నాయక్ శెట్టి గుప్తా`.split(/\s+/).filter(Boolean);
    expect(guard.length).toBe(200);
    for (const n of guard) {
      for (const t of [`${n} పై ఎన్ని కేసులు?`, `${n}కు నోటీసు`, `${n}ను అరెస్టు చేశారు`]) expect(maskText(t).text, t).not.toContain(n);
    }
  });

  it("listed given names are not exact vocabulary (except the reviewed name-like words)", () => {
    const allowedOverlap = new Set(["కొత్త", "బండి", "తోట", "మేకల", "గుర్రం", "పులి", "కోట", "చింత", "కొండ", "గుడి", "బొమ్మ", "ఉప్పు", "నల్ల", "ఎర్ర", "కత్తి", "పల్లె", "చెరుకు", "గొర్రె", "మామిడి", "శక్తి", "చిన్నారి", "బంగారం", "ముత్యాలు", "వజ్రం", "కనకం", "సత్యం", "కోడి", "పండు", "జీవిత"]);
    for (const n of TE_GIVEN_NAMES) if (!allowedOverlap.has(n)) expect(TE_VOCAB.has(n), n).toBe(false);
  });
});

describe("ordering and safety", () => {
  it("knownValues still win first (origin / node path kept)", () => {
    const ctx = createMaskContext("t");
    addKnownValue(ctx, "రాజేష్ కుమార్", { kind: "PERSON_NAME", origin: "row", sourceNodePath: "ap.r1.gnt" });
    expect(maskWithContext("రాజేష్ కుమార్ పై కేసులు", ctx, { origin: "question" })).toBe("[PERSON_1] పై కేసులు");
    expect(ctx.map.get("[PERSON_1]")).toMatchObject({ value: "రాజేష్ కుమార్", origin: "row", sourceNodePath: "ap.r1.gnt" });
  });

  it("placeholders are never re-scanned; masking is idempotent", () => {
    const ctx = createMaskContext("t");
    const once = maskWithContext("[PERSON_7] మరియు సురేష్ పై కేసులు; call [PHONE_2]", ctx);
    expect(once).toBe("[PERSON_7] మరియు [PERSON_1] పై కేసులు; call [PHONE_2]");
    expect(maskWithContext(once, ctx)).toBe(once);
    expect(ctx.map.size).toBe(1);
  });

  it("heuristics:false parts (template / catalog) are not touched by the new rules", () => {
    const ctx = createMaskContext("t");
    const catalog = "CODES: GNT | గుంటూరు | Guntur ; ఈశ్వరరావు column comment";
    expect(maskWithContext(catalog, ctx, { heuristics: false })).toBe(catalog);
  });

  it("maskRows: free-text columns now get the name rules (AM-PPB001-2)", () => {
    const ctx = createMaskContext("t");
    const out = maskRows([{ name_te: "రమేష్", brief_te: "సురేష్ ఇంట్లో దొంగతనం జరిగింది", dist: "గుంటూరు", n: 1 }], { name_te: "PERSON_NAME" }, ctx, "ap.r1.gnt");
    expect(out[0]).toEqual({ name_te: "[PERSON_1]", brief_te: "[PERSON_2] ఇంట్లో దొంగతనం జరిగింది", dist: "గుంటూరు", n: 1 });
    expect(ctx.map.get("[PERSON_2]")).toMatchObject({ value: "సురేష్", origin: "row", sourceNodePath: "ap.r1.gnt" });
  });
});
