// Stored image analysis read (LLD FR-006 §5.2; SR-IMAGE-READ, AMB-09): readable by the uploader (user_id) or by a
// caller whose posting covers ANY of the uploader's posting paths recorded AT UPLOAD (uploader_scope_paths — never
// re-resolved). Anything else — including an unknown id — is NOT_FOUND (no existence oracle). The answer stays masked.
import type { Pool } from "pg";
import { logWarn, type NlPrincipal, type VisionObject } from "@puda/api-core";
import type { ObjectStore } from "../storage/object-store";
import { PRESIGN_TTL_S, type ImageAnalysisDto } from "./analyse";
import type { ImageMime } from "./sniff";
import { imageObjectKey, revealStorageKey } from "./storage-key";

interface Row {
  image_id: string; user_id: string; sha256: string; mime_type: ImageMime; size_bytes: number; storage_key: string;
  provenance_note: string | null; image_policy: "testing"; question: string | null; vision_route: string | null; vision_model: string | null;
  result: { description?: string; answer?: string | null; objects?: VisionObject[]; text?: string[]; plates?: string[] } | null; created_at: Date;
}

export async function readImageAnalysis(d: { kavachPool: Pool; store: ObjectStore }, imageId: string, caller: NlPrincipal): Promise<ImageAnalysisDto | null> {
  const r = await d.kavachPool.query<Row>(
    `SELECT image_id, user_id, sha256, mime_type, size_bytes, storage_key, provenance_note, image_policy, question, vision_route, vision_model, result, created_at
       FROM kavach.image_upload
      WHERE image_id = $1
        AND (user_id = $2 OR EXISTS (SELECT 1 FROM unnest(uploader_scope_paths) u WHERE u <@ ANY($3::ltree[])))`,
    [imageId, caller.userId, caller.scopePaths.filter((p) => typeof p === "string" && p.trim() !== "")], // '' would cover every path
  );
  const x = r.rows[0];
  if (!x) return null;
  let imageUrl: string | null = null;
  try {
    const key = imageObjectKey(revealStorageKey(x.storage_key, x.image_id));
    imageUrl = (await d.store.exists("images", key)) ? await d.store.presignGet("images", key, PRESIGN_TTL_S) : null;
    if (!imageUrl) logWarn("IMAGE_OBJECT_ABSENT", { imageId: x.image_id });
  } catch (err) {
    logWarn("IMAGE_OBJECT_ABSENT", { imageId: x.image_id, error: err instanceof Error ? err.name : "error" });
    imageUrl = null;
  }
  const res = x.result ?? {};
  return {
    imageId: x.image_id, sha256: x.sha256.trim(), mimeType: x.mime_type, sizeBytes: Number(x.size_bytes), imagePolicy: "testing",
    provenanceNote: x.provenance_note, question: x.question, visionRoute: "VISION_ANALYSIS", visionModel: x.vision_model ?? "", externalApiNotice: true,
    result: {
      description: res.description ?? "", answer: res.answer ?? null, objects: Array.isArray(res.objects) ? res.objects : [],
      text: Array.isArray(res.text) ? res.text : [], plates: Array.isArray(res.plates) ? res.plates : [],
    },
    imageUrl, createdAt: new Date(x.created_at).toISOString(),
  };
}
