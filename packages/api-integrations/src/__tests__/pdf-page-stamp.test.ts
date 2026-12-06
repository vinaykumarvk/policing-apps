// PPB-004 (AM-PPB004): the page stamp of createPdfGenerator — the bilingual DRAFT notice and the requester line are on
// EVERY page (text extracted with pdfjs-dist), a signed-off render keeps the requester line without the notice, and the
// footer no longer starts a blank page per page.
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { createPdfGenerator, DRAFT_NOTICE, DRAFT_NOTICE_EN, DRAFT_NOTICE_TE, teluguFontPath } from "../reports/pdf-generator";
import type { ReportTemplate } from "../reports/pdf-generator";

/** Text of every page. pdfjs splits runs into items; items are joined with a space. */
async function pageTexts(buf: Buffer): Promise<string[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), disableFontFace: true, verbosity: 0 }).promise;
  const out: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent();
    out.push(tc.items.map((i) => ("str" in i ? i.str : "")).join(" "));
  }
  await doc.destroy();
  return out;
}

/**
 * Whitespace-insensitive containment: pdfjs inserts a space inside a shaped Telugu cluster ("కా దు") from the glyph
 * positioning, so the Telugu half is compared with all whitespace removed (the code points themselves must match).
 */
const squash = (s: string) => s.replace(/\s+/g, "");

function longTemplate(paragraphs: number): ReportTemplate {
  return {
    header: { title: "Case Summary Report", referenceNumber: "CASE-1" },
    sections: [{ type: "text", title: "Overview", content: Array.from({ length: paragraphs }, (_, i) => `Paragraph ${i} of the report body.`).join("\n") }],
    footer: { confidentiality: "CONFIDENTIAL — For Official Use Only", pageNumbers: true },
  };
}

describe("PDF page stamp (PPB-004)", () => {
  it("resolves the Telugu font dependency and has the exact notice text", () => {
    expect(existsSync(teluguFontPath())).toBe(true);
    expect(DRAFT_NOTICE).toBe("DRAFT — NOT AN OFFICIAL DOCUMENT / ముసాయిదా — అధికారిక పత్రం కాదు");
  });

  it("draft: notice (EN + TE), requester and timestamp on every page of a multi-page PDF", async () => {
    const t = longTemplate(220);
    t.pageStamp = { draftNotice: true, requestedBy: "analyst1 (Analyst One)", requestedAt: "2026-12-06T10:00:00.000Z", reference: "gen-1" };
    const pages = await pageTexts(await createPdfGenerator().generate(t));
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const [i, text] of pages.entries()) {
      expect(text, `page ${i + 1}`).toContain(DRAFT_NOTICE_EN);
      expect(squash(text), `page ${i + 1}`).toContain(squash(DRAFT_NOTICE_TE));
      expect(squash(text), `page ${i + 1}`).toContain(squash(DRAFT_NOTICE));
      expect(text, `page ${i + 1}`).toContain("analyst1 (Analyst One)");
      expect(text, `page ${i + 1}`).toContain("2026-12-06T10:00:00.000Z");
      expect(text, `page ${i + 1}`).toContain(`Page ${i + 1} of ${pages.length}`);
    }
  });

  it("signed-off: no DRAFT notice, requester line still on every page", async () => {
    const t = longTemplate(120);
    t.pageStamp = { draftNotice: false, requestedBy: "supervisor1", requestedAt: "2026-12-06T11:00:00.000Z" };
    const pages = await pageTexts(await createPdfGenerator().generate(t));
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const text of pages) {
      expect(text).not.toContain("DRAFT");
      expect(squash(text)).not.toContain(squash(DRAFT_NOTICE_TE));
      expect(text).toContain("supervisor1");
      expect(text).toContain("2026-12-06T11:00:00.000Z");
    }
  });

  it("footer drawing does not add blank pages (page count matches 'Page n of N')", async () => {
    const pages = await pageTexts(await createPdfGenerator().generate(longTemplate(220)));
    expect(pages[pages.length - 1]).toContain(`Page ${pages.length} of ${pages.length}`);
    for (const text of pages) expect(text).toContain("Paragraph");
  });

  it("no stamp requested: unchanged output (no notice)", async () => {
    const pages = await pageTexts(await createPdfGenerator().generate(longTemplate(5)));
    expect(pages.join(" ")).not.toContain(DRAFT_NOTICE_EN);
  });
});
