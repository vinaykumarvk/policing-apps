// analyseImage (LLD FR-006 §4.4). Analyse first, then store (D-6.4, UX Q-016): the image and question stay in memory;
// the MinIO object and the kavach.image_upload row are written only after a successful vision call. What leaves the
// process: the image bytes (UNMASKED — IMAGE_POLICY=testing only, UD-001; the gateway refuses any other policy) and
// the PII-masked question. The provenance note is never sent (D-6.6). The stored answer is masked; the HTTP answer is
// unmasked for the caller only (D-6.7, AMB-22). storage_key is AES-256-GCM encrypted (D-6.9, AMB-20).
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { createMaskContext, unmaskForCaller, type LlmProvider, type NlPrincipal, type VisionObject } from "@puda/api-core";
import type { ObjectStore } from "../storage/object-store";
import type { ImagePolicy } from "./policy";
import type { ImageExt, ImageMime } from "./sniff";
import { imageObjectKey, protectStorageKey } from "./storage-key";

export const PRESIGN_TTL_S = 300;

export interface ImageResultDto { description: string; answer: string | null; objects: VisionObject[]; text: string[]; plates: string[] }
export interface ImageAnalysisDto {
  imageId: string; sha256: string; mimeType: ImageMime; sizeBytes: number; imagePolicy: "testing"; provenanceNote: string | null;
  question: string | null; visionRoute: "VISION_ANALYSIS"; visionModel: string; externalApiNotice: true; result: ImageResultDto;
  imageUrl: string | null; createdAt: string;
}

export interface AnalyseDeps { kavachPool: Pool; store: ObjectStore; llm: LlmProvider; policy: ImagePolicy; now: () => Date }
export interface AnalyseInput {
  principal: NlPrincipal; requestId: string; bytes: Buffer; mimeType: ImageMime; ext: ImageExt;
  question: string | null; language: "en" | "te"; provenanceNote: string | null;
}

/** true when a committed image_upload row maps to `key` (same sha256 + detected type + UTC upload month). */
async function keyStillReferenced(pool: Pool, sha256: string, mimeType: ImageMime, key: string): Promise<boolean> {
  try {
    const r = await pool.query<{ created_at: Date }>(`SELECT created_at FROM kavach.image_upload WHERE sha256 = $1 AND mime_type = $2`, [sha256, mimeType]);
    const ext = key.slice(key.lastIndexOf(".") + 1) as ImageExt;
    return r.rows.some((x) => imageObjectKey(sha256, ext, new Date(x.created_at)) === key);
  } catch {
    return true; // unsure → keep the object (an orphan is harmless; a dangling row is not)
  }
}

export async function analyseImage(d: AnalyseDeps, input: AnalyseInput): Promise<ImageAnalysisDto & { visionMs: number; provider: string; promptVersion: string }> {
  if (d.policy !== "testing") throw new Error("IMAGE_POLICY_RESTRICTED: analyseImage called under a restricted policy");
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const ctx = createMaskContext(input.requestId);
  const self = input.principal.scopePaths[0] ?? "self";
  const r = await d.llm.vision({
    image: { bytes: input.bytes, mimeType: input.mimeType, sha256 },
    question: input.question ?? undefined,
    language: input.language,
    useCase: "VISION_ANALYSIS",
    imagePolicy: d.policy,
    maskContext: ctx,
    sourceNodePath: self,
  }); // LlmUnavailableError propagates: nothing stored
  const scope = input.principal.scopePaths.length ? input.principal.scopePaths : ["self"];
  const answerForCaller = r.answer == null ? null : unmaskForCaller(r.answer, ctx, scope);

  const key = imageObjectKey(sha256, input.ext, d.now());
  const existed = await d.store.exists("images", key);
  if (!existed) await d.store.put("images", key, input.bytes, input.mimeType);

  const stored = { description: r.description, answer: r.answer ?? null, objects: r.objects, text: r.text, plates: r.plates, provider: r.provider, promptVersion: r.promptVersion, latencyMs: r.latencyMs };
  let row: { image_id: string; created_at: Date };
  try {
    const ins = await d.kavachPool.query<{ image_id: string; created_at: Date }>(
      `INSERT INTO kavach.image_upload
         (user_id, sha256, mime_type, size_bytes, storage_key, provenance_note, image_policy, question, vision_route, vision_model, result, uploader_scope_paths)
       VALUES ($1, $2, $3, $4, $5, $6, 'testing', $7, $8, $9, $10::jsonb, $11::ltree[])
       RETURNING image_id, created_at`,
      [input.principal.userId, sha256, input.mimeType, input.bytes.length, protectStorageKey(key), input.provenanceNote, input.question,
        r.promptVersion, r.model, JSON.stringify(stored), input.principal.scopePaths],
    );
    row = ins.rows[0];
  } catch (err) {
    // security review S-3: a concurrent upload of the same bytes may have committed a row for the same key meanwhile
    if (!existed && !(await keyStillReferenced(d.kavachPool, sha256, input.mimeType, key))) await d.store.remove("images", key).catch(() => undefined);
    throw err;
  }
  const imageUrl = await d.store.presignGet("images", key, PRESIGN_TTL_S);
  return {
    imageId: row.image_id, sha256, mimeType: input.mimeType, sizeBytes: input.bytes.length, imagePolicy: "testing",
    provenanceNote: input.provenanceNote, question: input.question, visionRoute: "VISION_ANALYSIS", visionModel: r.model, externalApiNotice: true,
    result: { description: r.description, answer: answerForCaller, objects: r.objects, text: r.text, plates: r.plates },
    imageUrl, createdAt: new Date(row.created_at).toISOString(), visionMs: r.latencyMs, provider: r.provider, promptVersion: r.promptVersion,
  };
}
