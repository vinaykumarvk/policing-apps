// AM-006-1 (LLD FR-006, security review S-1): the copy of an image sent to the vision API carries no EXIF / XMP / IPTC
// metadata (GPS position, capture time, device serial, author, comments). Pixels are untouched; the stored upload stays
// byte-identical (sha256 = upload). A minimal segment/chunk stripper — no new dependency:
//   JPEG  drops APP1 (EXIF, XMP), APP13 (IPTC / Photoshop) and COM segments before the first SOS; everything from SOS
//         on (entropy-coded data … EOI) is copied verbatim; APP0 (JFIF), APP2 (ICC), APP14 (Adobe) and tables are kept.
//   PNG   drops eXIf, tEXt, iTXt, zTXt and tIME chunks.
//   WebP  drops EXIF and "XMP " chunks and clears the VP8X EXIF/XMP flags; RIFF size recomputed.
// A structure that cannot be walked is refused (ImageStructureError → 422 CONTENT_MISMATCH): never send unparsed bytes.
import type { ImageMime } from "./sniff";

export class ImageStructureError extends Error {
  constructor(message: string) { super(message); this.name = "ImageStructureError"; }
}

function stripJpeg(b: Buffer): Buffer {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw new ImageStructureError("jpeg: no SOI");
  const out: Buffer[] = [b.subarray(0, 2)];
  let i = 2;
  for (;;) {
    if (i >= b.length) throw new ImageStructureError("jpeg: no SOS / EOI");
    if (b[i] !== 0xff) throw new ImageStructureError("jpeg: marker expected");
    let m = i + 1;
    while (m < b.length && b[m] === 0xff) m++; // fill bytes
    if (m >= b.length) throw new ImageStructureError("jpeg: truncated marker");
    const marker = b[m];
    if (marker === 0xd9) { out.push(b.subarray(i)); break; } // EOI (no scan)
    if (marker === 0xda) { out.push(b.subarray(i)); break; } // SOS: the rest is image data
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { out.push(b.subarray(i, m + 1)); i = m + 1; continue; } // stand-alone
    if (m + 2 >= b.length) throw new ImageStructureError("jpeg: truncated segment");
    const len = b.readUInt16BE(m + 1);
    const end = m + 1 + len;
    if (len < 2 || end > b.length) throw new ImageStructureError("jpeg: bad segment length");
    const drop = marker === 0xe1 || marker === 0xed || marker === 0xfe; // APP1 EXIF/XMP, APP13 IPTC, COM
    if (!drop) out.push(b.subarray(i, end));
    i = end;
  }
  return Buffer.concat(out);
}

const PNG_DROP = new Set(["eXIf", "tEXt", "iTXt", "zTXt", "tIME"]);
function stripPng(b: Buffer): Buffer {
  const out: Buffer[] = [b.subarray(0, 8)];
  let i = 8;
  while (i < b.length) {
    if (i + 12 > b.length) throw new ImageStructureError("png: truncated chunk");
    const len = b.readUInt32BE(i);
    const type = b.subarray(i + 4, i + 8).toString("latin1");
    const end = i + 12 + len;
    if (end > b.length) throw new ImageStructureError("png: bad chunk length");
    if (!PNG_DROP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === "IEND") break;
  }
  return Buffer.concat(out);
}

function stripWebp(b: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let i = 12;
  while (i < b.length) {
    if (i + 8 > b.length) throw new ImageStructureError("webp: truncated chunk");
    const type = b.subarray(i, i + 4).toString("latin1");
    const len = b.readUInt32LE(i + 4);
    const end = i + 8 + len + (len % 2);
    if (i + 8 + len > b.length) throw new ImageStructureError("webp: bad chunk length");
    if (type !== "EXIF" && type !== "XMP ") {
      const c = Buffer.from(b.subarray(i, Math.min(end, b.length)));
      if (type === "VP8X" && c.length > 8) c[8] &= ~(0x08 | 0x04); // EXIF + XMP present flags
      chunks.push(c);
    }
    i = end;
  }
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
  const hdr = Buffer.alloc(8);
  hdr.write("RIFF", 0, "latin1");
  hdr.writeUInt32LE(body.length, 4);
  return Buffer.concat([hdr, body]);
}

/** Metadata-free copy for the vision API (the original buffer is never modified). */
export function stripImageMetadata(bytes: Buffer, mimeType: ImageMime): Buffer {
  if (mimeType === "image/jpeg") return stripJpeg(bytes);
  if (mimeType === "image/png") return stripPng(bytes);
  return stripWebp(bytes);
}
