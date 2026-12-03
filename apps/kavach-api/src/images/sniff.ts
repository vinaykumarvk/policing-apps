// Image type by content (LLD FR-006 §4.2, D-6.3; AC-006-1, AMB-07, §5 row 3). The declared MIME type and file name are
// never trusted for the type — they only decide between UNSUPPORTED_TYPE and CONTENT_MISMATCH when no known signature
// is found. Trailer checks catch truncated / padded files:
//   JPEG  FF D8 FF … ends FF D9 (trailing 00 padding ignored)
//   PNG   8-byte signature … last 12 bytes are the IEND chunk
//   WebP  "RIFF" + "WEBP" at offset 8 and uint32le(bytes[4..8]) + 8 = length
// The stored mime_type is the DETECTED type.
export const MAX_IMAGE_BYTES = 10_485_760; // 10 MB (AMB-07)

export type ImageRejectReason = "UNSUPPORTED_TYPE" | "TOO_LARGE" | "EMPTY_FILE" | "CONTENT_MISMATCH";
export type ImageMime = "image/jpeg" | "image/png" | "image/webp";
export type ImageExt = "jpg" | "png" | "webp";
export type ImageCheck = { ok: true; mimeType: ImageMime; ext: ImageExt } | { ok: false; reason: ImageRejectReason };

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const ACCEPTED_MIME = new Set(["image/jpeg", "image/jpg", "image/pjpeg", "image/png", "image/webp"]);
const ACCEPTED_EXT = /\.(jpe?g|png|webp)$/i;

function jpegOk(b: Buffer): boolean {
  let end = b.length;
  while (end > 2 && b[end - 1] === 0x00) end--;
  return end >= 4 && b[end - 2] === 0xff && b[end - 1] === 0xd9;
}

export function checkImage(bytes: Buffer, declared: { mimeType?: string; filename?: string }, truncatedByLimit: boolean): ImageCheck {
  if (truncatedByLimit || bytes.length > MAX_IMAGE_BYTES) return { ok: false, reason: "TOO_LARGE" };
  if (bytes.length === 0) return { ok: false, reason: "EMPTY_FILE" };

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return jpegOk(bytes) ? { ok: true, mimeType: "image/jpeg", ext: "jpg" } : { ok: false, reason: "CONTENT_MISMATCH" };
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
    return bytes.length >= 8 + 12 && bytes.subarray(bytes.length - 12).equals(PNG_IEND)
      ? { ok: true, mimeType: "image/png", ext: "png" }
      : { ok: false, reason: "CONTENT_MISMATCH" };
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
    return bytes.readUInt32LE(4) + 8 === bytes.length ? { ok: true, mimeType: "image/webp", ext: "webp" } : { ok: false, reason: "CONTENT_MISMATCH" };
  }
  const claimsImage = ACCEPTED_MIME.has((declared.mimeType ?? "").toLowerCase()) || ACCEPTED_EXT.test(declared.filename ?? "");
  return { ok: false, reason: claimsImage ? "CONTENT_MISMATCH" : "UNSUPPORTED_TYPE" };
}

export const REJECT_MESSAGES: Record<ImageRejectReason, string> = {
  UNSUPPORTED_TYPE: "Only JPEG, PNG or WebP images are accepted",
  TOO_LARGE: "Image exceeds 10 MB",
  EMPTY_FILE: "The file is empty",
  CONTENT_MISMATCH: "The file content is not a valid JPEG, PNG or WebP image",
};
