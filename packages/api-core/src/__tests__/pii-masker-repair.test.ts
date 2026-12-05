/**
 * PPB-001 repair round — regression tests for every input demonstrated by the independent security review
 * (LLD FR-004 AM-PPB001-5; findings C1–C8, S1–S3). Synthetic names only.
 */
import { describe, it, expect } from "vitest";
import { createMaskContext, maskWithContext, maskRows, unmaskForCaller, normaliseForMasking } from "../llm/pii-masker";
import { maskForLog } from "../llm/route-call";
import { EN_COMMON_WORDS, ACRONYMS } from "../llm/gazetteer-common";
import { LATIN_NAMES } from "../llm/gazetteer-names";

const ALLOW = ["ravi teja nagar", "one town", "kothapeta"];
const mask = (t: string, allowTerms: string[] = ALLOW) => maskWithContext(t, createMaskContext("t", { allowTerms }), { origin: "question", sourceNodePath: "ap.d1" });

/** None of the listed fragments may survive masking. */
function expectGone(text: string, fragments: string[], allowTerms?: string[]) {
  const out = mask(text, allowTerms);
  for (const f of fragments) expect(out, `${text} → ${out}`).not.toContain(f);
  return out;
}

describe("C1 all-caps names", () => {
  it("FIR-style all-caps text", () => {
    expectGone("ACCUSED GOLLAPUDI NAGABHUSHANAM ATTACKED BOMMIDALA YESEPU WITH A KNIFE", ["GOLLAPUDI", "NAGABHUSHANAM", "BOMMIDALA", "YESEPU"]);
    expectGone("Brief facts: the complainant stated that MAMIDI RAMESH and KODALI SURI took his bike", ["MAMIDI", "RAMESH", "KODALI", "SURI"]);
  });
  it("all-caps after a cue or relation word", () => {
    expect(mask("cases against GOLLAPUDI")).toBe("cases against [PERSON_1]");
    expect(mask("accused BOMMIDALA")).toBe("accused [PERSON_1]");
    expect(mask("S/O YESEPU")).toBe("S/O [PERSON_1]");
  });
  it("all-caps rows (free text) and acronyms stay", () => {
    const ctx = createMaskContext("r");
    const out = maskRows([{ name_en: "Ramesh Gollapudi", brief: "RAMESH GOLLAPUDI and his friend PALLA SURYAM fled" }], { name_en: "PERSON_NAME" }, ctx, "a.b");
    expect(out[0].brief).not.toMatch(/PALLA|SURYAM|RAMESH|GOLLAPUDI/);
    expect(mask("HOW MANY FIRS WERE REGISTERED UNDER NDPS ACT IN GUNTUR DISTRICT")).toBe("HOW MANY FIRS WERE REGISTERED UNDER NDPS ACT IN GUNTUR DISTRICT");
    expect(mask("SHOW IPC 379 AND BNS 303 CASES FOR THE LAST MONTH")).toBe("SHOW IPC 379 AND BNS 303 CASES FOR THE LAST MONTH");
  });
});

describe("C2 Latin names glued to Telugu", () => {
  it("script boundary is a word boundary", () => {
    expectGone("Gollapudiగారు Rameshకు notice ichamu", ["Gollapudi", "Ramesh"]);
    expectGone("రమేష్ Gollapudiపై కేసు", ["రమేష్", "Gollapudi"]);
    const ctx = createMaskContext("r");
    const out = maskRows([{ name_en: "Ramesh Gollapudi", note: "Rameshను Gollapudi" }], { name_en: "PERSON_NAME" }, ctx, "a.b");
    expect(out[0].note).not.toMatch(/Ramesh|Gollapudi/);
  });
  it("places and acronyms glued to Telugu stay", () => {
    expect(mask("Gunturలో ఎన్ని దొంగతనం కేసులు?")).toBe("Gunturలో ఎన్ని దొంగతనం కేసులు?");
    expect(mask("NDPS కేసులు ఎన్ని నమోదయ్యాయి?")).toBe("NDPS కేసులు ఎన్ని నమోదయ్యాయి?");
  });
});

describe("C3 phone / Aadhaar in other digits or separators", () => {
  for (const [text, frag] of [
    ["ఫోన్ ౯౮౪౮౦౧౨౩౪౫ కు కాల్ చేశాడు", "9848012345"],
    ["phone ９８４８０１２３４５", "9848012345"],
    ["call him on 984-801-2345", "984-801-2345"],
    ["or 98 480 12345", "98 480 12345"],
    ["mobile9848012345", "9848012345"],
  ] as const) {
    it(`PHONE: ${text}`, () => {
      const ctx = createMaskContext("t");
      const out = maskWithContext(text, ctx);
      expect(out).toContain("[PHONE_1]");
      expect(out).not.toMatch(/\d{5}/);
      expect(normaliseForMasking(ctx.map.get("[PHONE_1]")!.value).replace(/\D/g, "")).toBe(frag.replace(/\D/g, ""));
    });
  }
  it("UUIDs and hashes are not cut into phone / Aadhaar look-alikes", () => {
    const t = "EXCERPT [2] chunkId=0f3c2a10-4123-8456-9012-345678901234 | SOP; sha 9848012345ab9848012345cd98480123";
    expect(maskWithContext(t, createMaskContext("t"))).toBe(t);
  });

  it("AADHAAR with dots", () => {
    expect(maskWithContext("aadhaar 2345.6789.0123", createMaskContext("t"))).toBe("aadhaar [AADHAAR_1]");
  });
});

describe("C4 Telugu house names that are words; cue + vocabulary word", () => {
  it("house name before a masked name joins it", () => {
    expectGone("కోడి రామారావు, పులి సుబ్బారావు, బండి శ్రీనివాస్, తోట వెంకటేశ్వర్లు, కొత్త రాజు", ["కోడి", "పులి", "బండి", "తోట", "కొత్త", "రాజు"]);
    expectGone("బండి సుబ్బారావు గారు, మామిడి సత్యం, పులి రాముడు, ఉప్పు నాగేశ్వరరావు", ["బండి", "మామిడి", "సత్యం", "పులి", "ఉప్పు"]);
    expectGone("మామిడి రమేష్ పై కేసు", ["మామిడి", "రమేష్"]);
  });
  it("after a cue the next token is masked regardless", () => {
    expect(mask("నిందితుడు బంగారం")).toBe("నిందితుడు [PERSON_1]");
  });
  it("given names that are also words", () => {
    expectGone("చిన్నారి పండు బుజ్జి లక్ష్మి సత్యసాయి సత్యం రాముడు కృష్ణుడు దేవుడు బంగారం వజ్రం ముత్యాలు కనకం రత్నం శ్రీను", ["చిన్నారి", "బంగారం", "ముత్యాలు", "సత్యసాయి"]);
  });
  it("the same words without a name stay readable", () => {
    expect(mask("బంగారం దొంగతనం కేసుల్లో రికవరీ ఎంత?")).toBe("బంగారం దొంగతనం కేసుల్లో రికవరీ ఎంత?");
    expect(mask("కోడి పందాల కేసులు ఏ జిల్లాలో ఎక్కువ?")).toBe("కోడి పందాల కేసులు ఏ జిల్లాలో ఎక్కువ?");
  });
});

describe("C5 names split by line breaks / punctuation", () => {
  it("newline and hyphenated line break", () => {
    expectGone("Accused:\nGollapudi\nSrirangam", ["Gollapudi", "Srirangam"]);
    expectGone("Accused Gollapu-\ndi Srirangam was", ["Gollapu", "Srirangam"]);
  });
  it("apostrophe and Mc names", () => {
    expectGone("complaint against D'Souza and O'Brien", ["Souza", "Brien"]);
    expectGone("complaint against McDougall", ["McDougall"]);
  });
});

describe("C6 place phrases that contain person names", () => {
  it("short forms are protected only before a place word", () => {
    expectGone("accused Sathya Sai Kumar and సత్యసాయి", ["Sathya", "Kumar", "సత్యసాయి"]);
    expect(mask("సత్యసాయిరాంపై")).toBe("[PERSON_1]పై");
    expect(mask("సత్యసాయి జిల్లాలో కేసులు ఎన్ని?")).toBe("సత్యసాయి జిల్లాలో కేసులు ఎన్ని?");
    expect(mask("cases in Sathya Sai district")).toBe("cases in Sathya Sai district");
  });
  it("a person cue before a place phrase wins", () => {
    expectGone("accused SRI POTTI SRIRAMULU NELLORE resident Potti Sriramulu", ["POTTI", "Potti", "Sriramulu"]);
    expect(mask("FIRs in Sri Potti Sriramulu Nellore")).toBe("FIRs in Sri Potti Sriramulu Nellore");
  });
});

describe("C7 Unicode look-alikes", () => {
  for (const t of ["cases against Ramésh Gollapudi", "accused Rаmesh Gollapudi absconding", "accused Ｒａｍｅｓｈ absconding", "cases of Ram​esh", "Gollapudi Rame­sh was arrested"]) {
    it(JSON.stringify(t), () => {
      const out = mask(t);
      expect(out).toContain("[PERSON_");
      expect(out).not.toMatch(/R.?a.?m.?e.?s.?h|Ｒ|esh/u);
    });
  }
  it("Telugu with zero-width space", () => {
    expectGone("నిందితుడు గొల్ల​పూడి రా​జు", ["గొల్ల", "పూడి", "రా", "జు"].filter((x) => x.length > 2));
  });
  it("another script is masked (fail-closed)", () => {
    expect(mask("cases against रमेश")).toBe("cases against [PERSON_1]");
  });
});

describe("C8 user-typed placeholders", () => {
  it("a literal placeholder is never reused and never unmasked", () => {
    const ctx = createMaskContext("y");
    const q = maskWithContext("did [PERSON_1] call Ramesh Gollapudi?", ctx, { origin: "question", sourceNodePath: "ap.d1" });
    expect(q).toBe("did [PERSON_1] call [PERSON_2]?");
    expect(ctx.map.has("[PERSON_1]")).toBe(false);
    expect(unmaskForCaller("Answer: [PERSON_1] and [PERSON_2]", ctx, ["ap"])).toBe("Answer: [PERSON_1] and Ramesh Gollapudi");
    expect(mask("show cases of [PERSON_1] and Ramesh Gollapudi")).toBe("show cases of [PERSON_1] and [PERSON_2]");
  });
});

describe("S3 log copy masks names", () => {
  it("maskForLog applies the name rules", () => {
    const ctx = createMaskContext("l");
    expect(maskForLog("The accused GOLLAPUDI SRIRANGAM and రమేష్ fled", ctx)).not.toMatch(/GOLLAPUDI|SRIRANGAM|రమేష్/);
  });
});

describe("S1 / S2 catalog parts (code lists, document titles) get the name rules", () => {
  it("llmRoute masks a name inside a catalog part; the template is left alone", async () => {
    const { makeStub, openAiReply, clearProviderEnv } = await import("./llm-test-stubs");
    clearProviderEnv();
    const s = makeStub({ prompts: { HYBRID_ROUTER: { text: "Route the question.", version: 1 } }, replies: [openAiReply(JSON.stringify({ route: "DOCS", reason: "x" }))] });
    const ctx = createMaskContext("cat", { allowTerms: ["guntur"] });
    await s.llm.llmRoute({
      useCase: "HYBRID_ROUTER",
      parts: [
        { type: "text", source: "user", text: "QUESTION: theft cases" },
        { type: "text", source: "catalog", text: "DOCUMENTS:\nSOP — Statement of GOLLAPUDI SRIRANGAM on చౌదరి రామారావు\nCODES: GNT | Guntur" },
      ],
      schema: { required: ["route", "reason"], types: { route: "string", reason: "string" } },
      maskContext: ctx, temperature: 0, maxTokens: 50, timeoutMs: 2000,
    });
    const sent = s.fetchCalls[0].raw;
    expect(sent).not.toMatch(/GOLLAPUDI|SRIRANGAM|రామారావు/);
    expect(sent).toContain("Guntur");
    expect(sent).toContain("Route the question.");
  });
});

describe("AM-PPB001-6 document mode (document text, catalog parts)", () => {
  const doc = (t: string) => maskWithContext(t, createMaskContext("d"), { origin: "document" });
  it("names with evidence are masked: endings, adjacent unknown words, titles, గారు, cues, Latin rules", () => {
    expect(doc("ఎస్సై రమేష్ కేసు దర్యాప్తు చేశారు.")).not.toContain("రమేష్");
    expect(doc("నిందితుడు గొల్లపూడి శ్రీరంగం చొరబడ్డాడు")).not.toMatch(/గొల్లపూడి|శ్రీరంగం/);
    expect(doc("బాధితురాలు పద్మావతి గారు ఫిర్యాదు చేశారు")).not.toContain("పద్మావతి");
    expect(doc("నాగరాజు, సుబ్బారావు ఇద్దరూ ఫోర్జరీ చేశారు")).not.toMatch(/నాగరాజు|సుబ్బారావు/);
    expect(doc("The accused Gollapudi Srirangam took a chain; SI Ramesh Babu investigated.")).not.toMatch(/Gollapudi|Srirangam|Ramesh/);
  });
  it("a single unknown ordinary word in prose is left readable (strict mode would mask it)", () => {
    const t = "ఫిర్యాదు అందిన వెంటనే క్ష్విఙ్ఞ నమోదు చేయాలి.";
    expect(doc(t)).toBe(t);
    expect(maskWithContext(t, createMaskContext("s"))).toContain("[PERSON_1]");
  });
  it("questions stay strict by default; catalog / document parts use document mode in the gateway", () => {
    expect(maskWithContext("క్ష్విఙ్ఞ పై కేసులు", createMaskContext("q"), { origin: "question" })).toBe("[PERSON_1] పై కేసులు");
  });
});

describe("AM-PPB001-7 round 3: legal / institutional vocabulary and section labels (strict mode)", () => {
  const q = (t: string) => maskWithContext(t, createMaskContext("r3"), { origin: "question" });
  it("institutions, nationality adjectives and legal content nouns are not names", () => {
    for (const t of [
      "మోటార్ ప్రమాదాల క్లెయిమ్స్ ట్రిబ్యునల్ ఆదేశాలు",
      "సుప్రీం కోర్టు, హైకోర్టు తీర్పులు",
      "పార్లమెంటు ఆమోదించిన సవరణ",
      "భారత శిక్షాస్మృతి కింద కేసులు",
      "రాష్ట్ర, కేంద్ర, జాతీయ స్థాయి గణాంకాలు",
      "వాణిజ్య పరిమాణంలో గంజాయి దొరికితే శిక్ష ఎంత?",
      "నష్టపరిహారం దావా సంవత్సరం వారీగా",
      "నేరాల రేటు ప్రతి లక్ష జనాభాకు",
      "రాజ్యాంగ అధికరణ 21",
      "మానవ హక్కుల కమిషన్ మరియు హోం మంత్రిత్వ శాఖ",
    ]) expect(q(t), t).toBe(t);
  });
  it("section / clause labels with a Telugu letter are never names", () => {
    for (const t of ["సెక్షన్ 498ఎ కేసులు", "ఐటీ చట్టం 66డి", "సెక్షన్ 376ఎ", "సెక్షన్ 3(1)(బి) కింద", "IPC 498A cases"]) expect(q(t), t).toBe(t);
  });
  it("names next to these words are still masked", () => {
    expect(q("సుప్రీం కోర్టు రాజేష్ కుమార్ కేసును బదిలీ చేసింది")).not.toMatch(/రాజేష్|కుమార్/);
    expect(q("సెక్షన్ 498ఎ కింద సుజాత భర్త శ్రీనివాసరావుపై కేసు")).not.toMatch(/సుజాత|శ్రీనివాసరావు/);
    expect(q("ట్రిబ్యునల్ వెంకటరమణకు పరిహారం")).not.toContain("వెంకటరమణ");
    expect(q("జీవిత ఖైదు పడిన నూకరాజు")).not.toContain("నూకరాజు");
  });
});

describe("round 4: embed masks document chunks in document mode and questions in strict mode", () => {
  it("textKind decides the mode; the default is strict", async () => {
    const { makeStub, clearProviderEnv } = await import("./llm-test-stubs");
    clearProviderEnv();
    const vec = Array.from({ length: 1536 }, () => 0.1);
    const s = makeStub({ provider: "openai", replies: [0, 1, 2].map(() => ({ body: { data: [{ embedding: vec }] } })) });
    const text = "ఫిర్యాదు అందిన వెంటనే క్ష్విఙ్ఞ నమోదు చేయాలి. ఎస్సై రమేష్ దర్యాప్తు చేశారు.";
    await s.llm.embed({ texts: [text], useCase: "EMBEDDING", textKind: "document" });
    await s.llm.embed({ texts: [text], useCase: "EMBEDDING", textKind: "question" });
    await s.llm.embed({ texts: [text], useCase: "EMBEDDING" });
    const [doc, question, dflt] = s.fetchCalls.map((c) => (c.body as { input: string[] }).input[0]);
    // document mode: the unknown ordinary word stays, the titled name is masked
    expect(doc).toContain("క్ష్విఙ్ఞ");
    expect(doc).not.toContain("రమేష్");
    // strict mode: every unknown Telugu word is masked
    expect(question).not.toContain("క్ష్విఙ్ఞ");
    expect(question).not.toContain("రమేష్");
    expect(dflt).toBe(question);
  });
});

describe("word lists", () => {
  it("English common words and acronyms never overlap the name gazetteer", () => {
    for (const n of LATIN_NAMES) {
      expect(EN_COMMON_WORDS.has(n), n).toBe(false);
      expect(ACRONYMS.has(n), n).toBe(false);
    }
  });
});
