import { describe, it, expect } from "vitest";
import { sanitizeExtractedText } from "../src/documents/pdf-text";

describe("PDF text sanitising (evalenv E-1: U+0000 breaks the chunk INSERT)", () => {
  it("removes U+0000 and other control characters, keeps newline, tab and Telugu text", () => {
    const raw = "గృహ\u0000 హింస\u0001\u001F line\nnext\tcol\u007F\u0085 end";
    const out = sanitizeExtractedText(raw);
    expect(out).toBe("గృహ హింస line\nnext\tcol end");
    expect(out.includes("\u0000")).toBe(false);
  });
  it("leaves clean text unchanged", () => {
    expect(sanitizeExtractedText("Section 85 BNS — cruelty by husband\n")).toBe("Section 85 BNS — cruelty by husband\n");
  });
});
