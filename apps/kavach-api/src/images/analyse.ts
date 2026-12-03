// analyseImage (LLD FR-006 §4.4). Analyse first, then store (D-6.4, UX Q-016): the image and question stay in memory;
// the MinIO object and the kavach.image_upload row are written only after a successful vision call. What leaves the
// process: the image bytes (UNMASKED — IMAGE_POLICY=testing only, UD-001; the gateway refuses any other policy) and
// the PII-masked question. The provenance note is never sent (D-6.6). The stored answer is masked; the HTTP answer is
// unmasked for the caller only (D-6.7, AMB-22). storage_key is AES-256-GCM encrypted (D-6.9, AMB-20).
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createMaskContext, unmaskForCaller, type LlmProvider, type NlPrincipal, type VisionObject } from "@puda/api-core";
import type { ObjectStore } from "../storage/object-store";
import type { ImagePolicy } from "./policy";
import type { ImageExt, ImageMime } from "./sniff";
import { imageObjectKey, newStorageKey, protectStorageKey } from "./storage-key";
import { stripImageMetadata } from "./strip-metadata";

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

export async function analyseImage(d: AnalyseDeps, input: AnalyseInput): Promise<ImageAnalysisDto & { visionMs: number; provider: string; promptVersion: string }> {
  if (d.policy !== "testing") throw new Error("IMAGE_POLICY_RESTRICTED: analyseImage called under a restricted policy");
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const ctx = createMaskContext(input.requestId);
  const self = input.principal.scopePaths[0] ?? "self";
  // AM-006-1: the vision API gets a metadata-free copy (EXIF / XMP / IPTC incl. GPS removed); the stored upload is
  // the original bytes (sha256 = upload). ImageStructureError (unwalkable structure) propagates → 422 CONTENT_MISMATCH.
  const forVision = stripImageMetadata(input.bytes, input.mimeType);
  const r = await d.llm.vision({
    image: { bytes: forVision, mimeType: input.mimeType, sha256 },
    question: input.question ?? undefined,
    language: input.language,
    useCase: "VISION_ANALYSIS",
    imagePolicy: d.policy,
    maskContext: ctx,
    sourceNodePath: self,
  }); // LlmUnavailableError propagates: nothing stored
  const scope = input.principal.scopePaths.length ? input.principal.scopePaths : ["self"];
  const answerForCaller = r.answer == null ? null : unmaskForCaller(r.answer, ctx, scope);

  // AM-006-2: a random UUID v4 per upload (never derived from sha256 / time); the row id is chosen here so the
  // encrypted key can be bound to it (AM-006-3 AAD image_upload:storage_key:<image_id>)
  const imageId = randomUUID();
  const storageKey = newStorageKey();
  const key = imageObjectKey(storageKey);
  await d.store.put("images", key, input.bytes, input.mimeType);

  const stored = { description: r.description, answer: r.answer ?? null, objects: r.objects, text: r.text, plates: r.plates, provider: r.provider, promptVersion: r.promptVersion, latencyMs: r.latencyMs };
  let row: { image_id: string; created_at: Date };
  try {
    const ins = await d.kavachPool.query<{ image_id: string; created_at: Date }>(
      `INSERT INTO kavach.image_upload
         (image_id, user_id, sha256, mime_type, size_bytes, storage_key, provenance_note, image_policy, question, vision_route, vision_model, result, uploader_scope_paths)
       VALUES ($12, $1, $2, $3, $4, $5, $6, 'testing', $7, $8, $9, $10::jsonb, $11::ltree[])
       RETURNING image_id, created_at`,
      [input.principal.userId, sha256, input.mimeType, input.bytes.length, protectStorageKey(storageKey, imageId), input.provenanceNote, input.question,
        r.promptVersion, r.model, JSON.stringify(stored), input.principal.scopePaths, imageId],
    );
    row = ins.rows[0];
  } catch (err) {
    await d.store.remove("images", key).catch(() => undefined); // the object is this upload's own (random key)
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
