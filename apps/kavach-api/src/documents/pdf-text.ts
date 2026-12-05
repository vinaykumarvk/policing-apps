// PDF text extraction per page (LLD FR-005 §6.2 step 2, D-5.8) with pdfjs-dist (DEP-NPM-PDFJS, Apache-2.0, legacy
// Node build). Scripting/eval and font loading are disabled; an encrypted, unreadable or text-less PDF is refused with
// PdfRejectedError (→ 400 VALIDATION_ERROR). OCR is out of scope.

export const MAX_PDF_PAGES = 2000;
/** security review S-5: bound the work one PDF can cause on the API thread (pdfjs runs in-process in Node) */
export const MAX_PDF_TEXT_CHARS = 10_000_000;
export const MAX_PDF_EXTRACT_MS = 120_000;

export class PdfRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfRejectedError";
  }
}

export interface PdfPage { pageNo: number; text: string }

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjs: PdfJs | null = null;
function lib(): PdfJs {
  // the legacy build is ESM; Node ≥ 22 loads it through require(esm) (no top-level await in the bundle)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  pdfjs ??= require("pdfjs-dist/legacy/build/pdf.mjs") as PdfJs;
  return pdfjs;
}

/**
 * Remove characters PostgreSQL text cannot store (U+0000) and other C0/C1 control characters a PDF text layer can carry
 * (fonts without a usable ToUnicode map, e.g. some Indic-script PDFs); newline and tab are kept. Without this the
 * chunk INSERT fails with 22021 and the whole document is lost (evalenv escalation E-1, 2026-12-05).
 */
export function sanitizeExtractedText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

export const isPdfMagic = (bytes: Buffer) => bytes.length >= 5 && bytes.subarray(0, 5).toString("latin1") === "%PDF-";

export async function extractPdfText(bytes: Buffer): Promise<PdfPage[]> {
  if (!isPdfMagic(bytes)) throw new PdfRejectedError("file is not a PDF");
  const { getDocument } = lib();
  let doc: Awaited<ReturnType<typeof getDocument>["promise"]>;
  const task = getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: true,
    verbosity: 0,
  });
  try {
    doc = await task.promise;
  } catch (err) {
    const name = (err as { name?: string }).name ?? "";
    throw new PdfRejectedError(name === "PasswordException" ? "PDF is encrypted" : "PDF could not be read");
  }
  try {
    if (doc.numPages > MAX_PDF_PAGES) throw new PdfRejectedError(`PDF has more than ${MAX_PDF_PAGES} pages`);
    const pages: PdfPage[] = [];
    let nonWhitespace = 0;
    let totalChars = 0;
    const started = Date.now();
    for (let p = 1; p <= doc.numPages; p++) {
      if (Date.now() - started > MAX_PDF_EXTRACT_MS) throw new PdfRejectedError("PDF text extraction took too long");
      let text = "";
      try {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
          if (typeof item.str !== "string") continue;
          text += item.str;
          if (item.hasEOL) text += "\n";
        }
        page.cleanup();
      } catch {
        throw new PdfRejectedError("PDF could not be read");
      }
      text = sanitizeExtractedText(text).replace(/[ \t\f\v ]+/g, " ").replace(/ *\n */g, "\n").trim();
      nonWhitespace += text.replace(/\s+/g, "").length;
      totalChars += text.length;
      if (totalChars > MAX_PDF_TEXT_CHARS) throw new PdfRejectedError("PDF holds too much text");
      pages.push({ pageNo: p, text });
    }
    if (nonWhitespace === 0) throw new PdfRejectedError("no extractable text");
    return pages;
  } finally {
    await doc.destroy().catch(() => undefined);
  }
}
