// TS-FR006-INT-01 — the vision call as kavach-api makes it (lld/FR-006-tests.md TC-006-09, -10, -11, -25, -29; Ollama is
// not a vision provider, D-6.10). analyseImage → shared api-core gateway vision() → scripted provider that records
// the exact outbound payload (adapter level). Image bytes go unmasked ONLY under IMAGE_POLICY=testing (UD-001); the
// question is PII-masked; the provenance note never leaves the process. No network, no key.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createLlmProvider, createMaskContext, type LlmProvider, type QueryFn } from "@puda/api-core";
import { requireDbReady, testDb } from "../src/__tests__/helpers";
import { analyseImage } from "../src/images/analyse";
import { createMemoryObjectStore } from "../src/storage/object-store";
import { ensurePromptsSynced, stubGateway, type StubGateway } from "./helpers/query-env";
import { makeJpeg, makeJpegWithMetadata, makePng, makePngWithMetadata, makeWebp, makeWebpWithMetadata, META_MARKERS } from "./helpers/fixtures";
import { ImageStructureError, stripImageMetadata } from "../src/images/strip-metadata";
import { checkImage } from "../src/images/sniff";
import { VISION_JSON, visionScript } from "./helpers/image-env";

let kavach: Pool;
let gw: StubGateway;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const PRINCIPAL = { userId: "an_vision", scopePaths: ["ap.rng_guntur.dst_2814"], roles: ["analyst"] };

beforeAll(async () => {
  requireDbReady();
  await ensurePromptsSynced();
  kavach = new Pool({ connectionString: testDb().apiUrl, max: 3 });
  gw = stubGateway((t, p) => kavach.query(t, p), visionScript());
});
afterAll(async () => { await kavach?.end(); });

const deps = (llm: LlmProvider = gw.llm, policy: "testing" | "restricted" = "testing") =>
  ({ kavachPool: kavach, store: createMemoryObjectStore(), llm, policy, now: () => new Date() });

describe("VISION_ANALYSIS via the gateway", () => {
  it("TC-006-09 / AT-FR006-08 exactly one outbound provider request per upload, matched by one model_prediction_log row (VISION_ANALYSIS@1)", async () => {
    const before = Number((await kavach.query("SELECT count(*)::int AS n FROM model_prediction_log WHERE use_case = 'VISION_ANALYSIS'")).rows[0].n);
    const n0 = gw.calls.length;
    const out = await analyseImage(deps(), { principal: PRINCIPAL, requestId: "v-09", bytes: makeJpeg(3000, 1), mimeType: "image/jpeg", ext: "jpg", question: null, language: "en", provenanceNote: null });
    const calls = gw.calls.slice(n0);
    expect(calls).toHaveLength(1);
    expect(calls[0].useCase).toBe("VISION_ANALYSIS");
    expect(calls[0].url).toMatch(/\/chat\/completions$/);
    expect(out.promptVersion).toBe("VISION_ANALYSIS@1");
    await new Promise((r) => setTimeout(r, 150)); // prediction log write is fire-and-forget
    const rows = (await kavach.query("SELECT prompt_version, input_sha256 FROM model_prediction_log WHERE use_case = 'VISION_ANALYSIS' ORDER BY created_at DESC LIMIT 1")).rows;
    expect(Number((await kavach.query("SELECT count(*)::int AS n FROM model_prediction_log WHERE use_case = 'VISION_ANALYSIS'")).rows[0].n)).toBe(before + 1);
    expect(rows[0].prompt_version).toBe("VISION_ANALYSIS@1");
    expect(rows[0].input_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("TC-006-10 / AT-FR006-09 / UD-001 the image is sent unmasked: sha256 of the decoded payload image = upload sha256", async () => {
    const png = makePng(undefined, 77);
    const n0 = gw.calls.length;
    await analyseImage(deps(), { principal: PRINCIPAL, requestId: "v-10", bytes: png, mimeType: "image/png", ext: "png", question: "What is this?", language: "en", provenanceNote: null });
    const url = gw.calls.slice(n0)[0].images![0];
    expect(url.startsWith("data:image/png;base64,")).toBe(true);
    expect(sha(Buffer.from(url.slice("data:image/png;base64,".length), "base64"))).toBe(sha(png));
  });

  it("AM-006-1 no EXIF / XMP / IPTC (GPS, author, serial) reaches the gateway for JPEG, PNG and WebP; the stored object stays byte-identical (sha256 = upload)", async () => {
    const cases: Array<[Buffer, "image/jpeg" | "image/png" | "image/webp", "jpg" | "png" | "webp"]> = [
      [makeJpegWithMetadata(3), "image/jpeg", "jpg"], [makePngWithMetadata(), "image/png", "png"], [makeWebpWithMetadata(), "image/webp", "webp"],
    ];
    for (const [bytes, mimeType, ext] of cases) {
      for (const m of META_MARKERS.slice(0, 3)) if (mimeType !== "image/png" || m !== "Exif") expect(bytes.toString("latin1")).toContain(m.replace("Exif", mimeType === "image/png" ? "GPS" : "Exif"));
      const store = createMemoryObjectStore();
      const n0 = gw.calls.length;
      const out = await analyseImage({ ...deps(), store }, { principal: PRINCIPAL, requestId: `v-am1-${ext}`, bytes, mimeType, ext, question: null, language: "en", provenanceNote: null });
      const call = gw.calls.slice(n0)[0];
      const url = call.images![0];
      const sent = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
      for (const m of META_MARKERS) {
        expect(sent.toString("latin1"), `${mimeType} sent "${m}"`).not.toContain(m);
        expect(call.raw, `${mimeType} payload "${m}"`).not.toContain(m);
      }
      expect(checkImage(sent, {}, false)).toMatchObject({ ok: true, mimeType }); // still a well-formed image
      expect(out.sha256).toBe(sha(bytes));
      const obj = [...store.objects.values()][0];
      expect(sha(obj.body)).toBe(sha(bytes)); // stored upload unchanged
    }
  });

  it("AM-006-1 stripper: images without metadata are passed unchanged; WebP VP8X flags cleared; an unwalkable JPEG is refused (never sent)", async () => {
    for (const [b, m] of [[makeJpeg(3000, 1), "image/jpeg"], [makePng(undefined, 3), "image/png"], [makeWebp(), "image/webp"]] as const) {
      expect(stripImageMetadata(b, m).equals(b)).toBe(true);
    }
    const w = stripImageMetadata(makeWebpWithMetadata(), "image/webp");
    expect(w[20] & 0x0c).toBe(0);
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]), Buffer.from("Exif GPS"), Buffer.from([0xff, 0xd9])]);
    expect(() => stripImageMetadata(broken, "image/jpeg")).toThrow(ImageStructureError);
    const n0 = gw.calls.length;
    await expect(analyseImage(deps(), { principal: PRINCIPAL, requestId: "v-am1-bad", bytes: broken, mimeType: "image/jpeg", ext: "jpg", question: null, language: "en", provenanceNote: null })).rejects.toThrow(ImageStructureError);
    expect(gw.calls.length).toBe(n0);
  });

  it("TC-006-11 / AT-FR006-10 text masked, note never sent; the HTTP answer restores the phone for the uploader", async () => {
    gw.setScript(visionScript((call) => ({ json: { ...VISION_JSON, answer: `Phone ${/\[PHONE_\d+\]/.exec(call.user)?.[0]} is on the board.` } })));
    const n0 = gw.calls.length;
    const out = await analyseImage(deps(), {
      principal: PRINCIPAL, requestId: "v-11", bytes: makeJpeg(3100, 2), mimeType: "image/jpeg", ext: "jpg", language: "en",
      question: "Is 9876543210 or Aadhaar 2345 6789 0123 visible?", provenanceNote: "Seized from Zorvath Quillane at the checkpost",
    });
    const call = gw.calls.slice(n0)[0];
    expect(call.user).toContain("[PHONE_1]");
    expect(call.user).toMatch(/\[AADHAAR_1\]/);
    for (const v of ["9876543210", "2345 6789 0123", "234567890123", "Zorvath", "Quillane", "checkpost"]) expect(call.raw).not.toContain(v);
    expect(out.result.answer).toBe("Phone 9876543210 is on the board.");
    gw.setScript(visionScript());
  });

  it("TC-006-29 Telugu: the prompt is rendered with the Telugu language_name; the answer is returned as given", async () => {
    gw.setScript(visionScript(() => ({ json: { ...VISION_JSON, answer: "ఒక మోటార్ సైకిల్ కనిపిస్తోంది." } })));
    const n0 = gw.calls.length;
    const out = await analyseImage(deps(), { principal: PRINCIPAL, requestId: "v-29", bytes: makeJpeg(3200, 3), mimeType: "image/jpeg", ext: "jpg", question: "ఏ వాహనాలు ఉన్నాయి?", language: "te", provenanceNote: null });
    expect(gw.calls.slice(n0)[0].system).toContain("in Telugu");
    expect(out.result.answer).toBe("ఒక మోటార్ సైకిల్ కనిపిస్తోంది.");
    gw.setScript(visionScript());
  });

  it("TC-006-25 policy guard: imagePolicy restricted → no provider call (analyseImage refuses; the gateway throws VISION_POLICY_BLOCKED)", async () => {
    const n0 = gw.calls.length;
    await expect(analyseImage(deps(gw.llm, "restricted"), { principal: PRINCIPAL, requestId: "v-25", bytes: makeJpeg(), mimeType: "image/jpeg", ext: "jpg", question: null, language: "en", provenanceNote: null })).rejects.toThrow(/IMAGE_POLICY_RESTRICTED/);
    await expect(gw.llm.vision({ image: { bytes: makeJpeg(), mimeType: "image/jpeg", sha256: "0".repeat(64) }, useCase: "VISION_ANALYSIS", imagePolicy: "restricted", maskContext: createMaskContext("x") })).rejects.toThrow("VISION_POLICY_BLOCKED");
    expect(gw.calls.length).toBe(n0);
  });

  it("D-6.10 Ollama is not a vision provider → LLM_UNAVAILABLE NO_PROVIDER, nothing sent", async () => {
    let fetched = 0;
    const queryFn: QueryFn = async (text, params) => {
      if (text.includes("FROM llm_provider_config")) {
        return { rows: [{ config_id: "o", provider: "ollama", display_name: "o", api_base_url: "http://127.0.0.1:1", api_key_enc: null, model_id: "llava", is_active: true, is_default: true, max_tokens: 1024, temperature: 0, timeout_ms: 1000, max_retries: 0, config_jsonb: {} }], rowCount: 1 } as never;
      }
      return kavach.query(text, params);
    };
    const llm = createLlmProvider({ queryFn, fetchFn: (async () => { fetched++; return new Response("{}"); }) as typeof fetch, sleep: async () => undefined, env: {} });
    const err = await analyseImage(deps(llm), { principal: PRINCIPAL, requestId: "v-ol", bytes: makeJpeg(), mimeType: "image/jpeg", ext: "jpg", question: null, language: "en", provenanceNote: null }).catch((e) => e);
    expect(err.code).toBe("LLM_UNAVAILABLE");
    expect(err.cause).toBe("NO_PROVIDER");
    expect(fetched).toBe(0);
  });
});
