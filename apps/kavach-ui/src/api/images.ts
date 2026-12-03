// SCR-004 data layer (LLD FR-006 §7; contracts kavachGetConfig API-KAV-CFG-001, kavachAnalyseImage API-KAV-IMG-001,
// kavachGetImageAnalysis API-KAV-IMG-002). Same-origin cookie session. The upload uses XMLHttpRequest so the UI can show
// real upload progress (CMP-012, role=progressbar). Only the client configuration is cached (no secrets, ≤ 5 min like
// the server's Cache-Control); image results are NEVER written to browser storage.
import { API_BASE } from "../auth/session";
import { readCached, writeCached } from "./query";

export type ImageMime = "image/jpeg" | "image/png" | "image/webp";

/** Contract KavachClientConfig. */
export interface KavachClientConfig {
  imagePolicy: "testing" | "restricted";
  visionModel: string;
  visionRoute: "VISION_ANALYSIS";
  maxImageBytes: number;
  acceptedMimeTypes?: ImageMime[];
  uploadsAllowed?: boolean;
  platformLaunchUrl?: string;
}

export interface DetectedObject {
  category: "PERSON" | "WEAPON" | "VEHICLE" | "DRUG_PACKET" | "OTHER";
  label: string;
  confidence?: number | null;
  box?: number[] | null;
}

/** Contract ImageAnalysis. */
export interface ImageAnalysis {
  imageId: string;
  sha256: string;
  mimeType: ImageMime;
  sizeBytes: number;
  imagePolicy: "testing" | "restricted";
  provenanceNote?: string | null;
  question?: string | null;
  visionRoute: "VISION_ANALYSIS";
  visionModel: string;
  externalApiNotice: true;
  result: { description: string; answer?: string | null; objects: DetectedObject[]; text: string[]; plates: string[] };
  imageUrl?: string | null;
  createdAt: string;
}

export interface ImageError { code: string; status?: number; reason?: string; requestId?: string; retryAfterS?: number }

export type AnalyseResult = { ok: true; body: ImageAnalysis } | { ok: false; error: ImageError };

export const ACCEPTED_MIME: readonly ImageMime[] = ["image/jpeg", "image/png", "image/webp"];
export const ACCEPT_ATTR = ACCEPTED_MIME.join(",");
export const MAX_IMAGE_BYTES = 10485760;
const EXTENSIONS: Record<ImageMime, readonly string[]> = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
};

export type ClientRejectReason = "UNSUPPORTED_TYPE" | "TOO_LARGE" | "EMPTY_FILE";

/** VAL-002 / VAL-003 client pre-check (the server re-checks magic bytes and size): null = acceptable. */
export function precheckImage(file: { name: string; type: string; size: number }, accepted: readonly string[] = ACCEPTED_MIME, maxBytes = MAX_IMAGE_BYTES): ClientRejectReason | null {
  const type = file.type.toLowerCase();
  const ext = (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] ?? "").toLowerCase();
  if (!accepted.includes(type) || !(EXTENSIONS[type as ImageMime] ?? []).includes(ext)) return "UNSUPPORTED_TYPE";
  if (file.size <= 0) return "EMPTY_FILE";
  if (file.size > maxBytes) return "TOO_LARGE";
  return null;
}

export function sizeBucket(bytes: number): "<1MB" | "1-5MB" | ">5MB" {
  if (bytes < 1048576) return "<1MB";
  if (bytes <= 5 * 1048576) return "1-5MB";
  return ">5MB";
}

const CONFIG_KEY = "kavach.config";

/** GET /api/v1/kavach/config (readCached "kavach.config" when the network fails). */
export async function fetchKavachConfig(): Promise<{ ok: true; config: KavachClientConfig } | { ok: false; status?: number }> {
  try {
    const res = await fetch(`${API_BASE}/v1/kavach/config`, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!res.ok) return { ok: false, status: res.status };
    const config = (await res.json()) as KavachClientConfig;
    writeCached(CONFIG_KEY, config);
    return { ok: true, config };
  } catch {
    const cached = readCached<KavachClientConfig>(CONFIG_KEY);
    return cached ? { ok: true, config: cached.value } : { ok: false };
  }
}

export function cachedKavachConfig(): KavachClientConfig | null {
  return readCached<KavachClientConfig>(CONFIG_KEY)?.value ?? null;
}

export interface AnalyseInput {
  file: File;
  question: string;
  provenanceNote: string;
  language: "en" | "te";
}

/**
 * POST /api/v1/images (multipart: file, question, language, provenanceNote) with upload progress. `onUploaded` fires
 * when the bytes have been sent (the UI switches from "Uploading" to "Analysing").
 */
export function analyseImage(input: AnalyseInput, onProgress: (percent: number) => void, onUploaded: () => void): Promise<AnalyseResult> {
  return new Promise((resolve) => {
    const form = new FormData();
    form.append("file", input.file, input.file.name);
    if (input.question.trim()) form.append("question", input.question.trim());
    form.append("language", input.language);
    if (input.provenanceNote.trim()) form.append("provenanceNote", input.provenanceNote.trim());
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}/v1/images`);
    xhr.withCredentials = false; // same origin: the cookie is sent anyway
    xhr.setRequestHeader("accept", "application/json");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
    };
    xhr.upload.onload = () => {
      onProgress(100);
      onUploaded();
    };
    xhr.onerror = () => resolve({ ok: false, error: { code: "NETWORK" } });
    xhr.ontimeout = () => resolve({ ok: false, error: { code: "NETWORK" } });
    xhr.onload = () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(xhr.responseText || "{}") as Record<string, unknown>;
      } catch {
        body = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ ok: true, body: body as unknown as ImageAnalysis });
        return;
      }
      const retry = Number(xhr.getResponseHeader("Retry-After"));
      resolve({
        ok: false,
        error: {
          code: typeof body.error === "string" ? body.error : "INTERNAL_ERROR",
          status: xhr.status,
          ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
          ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {}),
          ...(Number.isFinite(retry) && retry > 0 ? { retryAfterS: retry } : {}),
        },
      });
    };
    xhr.send(form);
  });
}
