// Generated test fixtures (lld/FR-005-tests.md, lld/FR-006-tests.md "generated edge files"): synthetic PDFs with a real
// text layer and byte-exact JPEG / PNG / WebP / GIF edge files, built in memory at test time (no binary fixtures in
// git, no real case material). These are NOT the operator's D-DOCS corpus or the 10 IMAGES10 review images.
import { deflateSync } from "node:zlib";

// ───────────── PDF ─────────────
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** A PDF whose page i shows pages[i] (lines of ASCII text, Helvetica). An empty array for a page → no text layer. */
export function makePdf(pages: string[][]): Buffer {
  const objs: string[] = [];
  const n = pages.length;
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${n} >>`;
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  pages.forEach((lines, i) => {
    const pid = pageIds[i];
    const cid = pid + 1;
    const body = lines.length
      ? `BT /F1 10 Tf 40 760 Td 13 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(" ")} ET`
      : "0 0 1 rg 100 100 200 200 re f"; // a drawing only: no extractable text
    objs[pid] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${cid} 0 R >>`;
    objs[cid] = `<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`;
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objs.length; id++) {
    offsets[id] = Buffer.byteLength(out, "latin1");
    out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objs.length; id++) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Wrap long text into lines of ≤ 90 characters (PDF text lines). */
export function wrap(text: string, width = 90): string[] {
  const out: string[] = [];
  let cur = "";
  for (const w of text.split(/\s+/)) {
    if (cur && cur.length + 1 + w.length > width) { out.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) out.push(cur);
  return out;
}

/** A 3-page synthetic SOP (public-style procedure text written for the tests). */
export const SOP_PAGES: string[][] = [
  wrap("Standard Operating Procedure for property theft cases. Step A: the station house officer registers the FIR without delay. Step B: the investigating officer visits the scene within twenty four hours and records the site plan."),
  wrap("Recovery of stolen property. Step C: every recovered item is entered in the property register with a seizure memo. Step D: the owner identifies the property before a magistrate when required."),
  wrap("Final report. Step E: the charge sheet is filed within ninety days. Supervision: the sub divisional police officer reviews every pending theft case each month."),
];

// ───────────── images ─────────────
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** A valid 1×1 RGB PNG; `size` pads with a private ancillary chunk to an exact byte length. */
export function makePng(size?: number, seed = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = pngChunk("IDAT", deflateSync(Buffer.from([0, seed & 255, 128, 64])));
  const head = Buffer.concat([sig, pngChunk("IHDR", ihdr), idat]);
  const iend = pngChunk("IEND", Buffer.alloc(0));
  if (size === undefined) return Buffer.concat([head, iend]);
  const pad = size - head.length - iend.length - 12;
  if (pad < 0) throw new Error("png too small");
  return Buffer.concat([head, pngChunk("zzTs", Buffer.alloc(pad, 0x41)), iend]);
}

/** A JPEG-shaped file (SOI … EOI) of an exact size; the server checks signature + trailer only (vision is stubbed). */
export function makeJpeg(size = 2048, seed = 0): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])];
  let used = parts[0].length + 2;
  let s = seed;
  while (used < size) {
    const room = size - used;
    if (room < 4) { parts.push(Buffer.alloc(room, 0x00)); used += room; break; } // padding before EOI is fine for size only…
    const body = Math.min(room - 4, 65533);
    const seg = Buffer.alloc(4 + body, 0x20 + (s++ % 64));
    seg[0] = 0xff; seg[1] = 0xfe; seg.writeUInt16BE(body + 2, 2);
    parts.push(seg);
    used += seg.length;
  }
  parts.push(Buffer.from([0xff, 0xd9]));
  const out = Buffer.concat(parts);
  if (out.length !== size) throw new Error(`jpeg size ${out.length} ≠ ${size}`);
  return out;
}

/** A WebP (RIFF/WEBP, VP8L 1×1); `badSize` writes a wrong RIFF size. */
export function makeWebp(opts: { badSize?: boolean } = {}): Buffer {
  const vp8l = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00, 0x88, 0x88, 0x08, 0x00, 0x00]);
  const chunkHdr = Buffer.alloc(8);
  chunkHdr.write("VP8L", 0, "latin1");
  chunkHdr.writeUInt32LE(vp8l.length, 4);
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), chunkHdr, vp8l]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "latin1");
  riff.writeUInt32LE(body.length + (opts.badSize ? 100 : 0), 4);
  return Buffer.concat([riff, body]);
}

export const makeGif = () => Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");

/** multipart/form-data body for app.inject (fields + one or more file parts). */
export function multipart(parts: Array<{ name: string; value: string } | { name: string; filename: string; contentType: string; data: Buffer }>) {
  const boundary = `----kavachtest${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, "latin1"));
    if ("data" in p) {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.contentType}\r\n\r\n`, "utf8"));
      chunks.push(p.data);
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}`, "utf8"));
    }
    chunks.push(Buffer.from("\r\n", "latin1"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "latin1"));
  return { payload: Buffer.concat(chunks), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}
