// FR-006 test helpers: upload through the real route (multipart), the scripted VISION_ANALYSIS reply, store counters.
import type { GatewayCall, QueryApp, Reply } from "./query-env";
import { multipart } from "./fixtures";
import type { createMemoryObjectStore } from "../../src/storage/object-store";

export const VISION_JSON = {
  description: "A white motorcycle is parked beside a road sign.",
  answer: "One motorcycle is visible.",
  objects: [
    { category: "VEHICLE", label: "motorcycle", confidence: 0.91, box: [0.1, 0.2, 0.4, 0.5] },
    { category: "OTHER", label: "road sign", confidence: 0.6 },
  ],
  text: ["STOP"],
  plates: ["AP 00 AB 1234"],
};

/** VISION_ANALYSIS → `reply` (default VISION_JSON); every other use case 500. */
export const visionScript = (reply: (call: GatewayCall) => Reply = () => ({ json: VISION_JSON })) =>
  (call: GatewayCall): Reply => (call.useCase === "VISION_ANALYSIS" ? reply(call) : { status: 500 });

export interface UploadFile { data: Buffer; filename?: string; contentType?: string }
export async function uploadImage(qa: QueryApp, cookie: string | null, file: UploadFile | UploadFile[] | null, fields: Record<string, string> = {}) {
  const files = file === null ? [] : Array.isArray(file) ? file : [file];
  const f = multipart([
    ...Object.entries(fields).map(([name, value]) => ({ name, value })),
    ...files.map((x) => ({ name: "file", filename: x.filename ?? "photo.jpg", contentType: x.contentType ?? "image/jpeg", data: x.data })),
  ]);
  const res = await qa.app.inject({ method: "POST", url: "/api/v1/images", headers: { ...(cookie ? { cookie } : {}), ...f.headers }, payload: f.payload });
  return { status: res.statusCode, body: res.json() as Record<string, any>, headers: res.headers };
}

export const imageObjects = (qa: QueryApp) => [...(qa.store as ReturnType<typeof createMemoryObjectStore>).objects.keys()].filter((k) => k.startsWith("images/")).sort();
export const visionCalls = (qa: QueryApp, n0 = 0) => qa.gw.calls.slice(n0).filter((c) => c.useCase === "VISION_ANALYSIS");
