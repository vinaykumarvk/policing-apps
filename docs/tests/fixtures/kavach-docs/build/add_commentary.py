"""Prepend an original commentary (Part A) to an unchanged Gazette Act PDF (Part B).

usage: python -I add_commentary.py <original-act.pdf> <commentary.txt> <out.pdf>

The Act's pages are copied unchanged (same content streams and resources); only new pages are added in front,
together with two outline entries and document metadata. Output is byte-reproducible for the pinned versions in
build-commentary.sh (reportlab invariant mode, fixed /ID and dates).

Commentary source format (one paragraph per line):
  @title <text> / @subtitle <text>     cover heading lines
  # <heading>                          section heading
  @section <heading>                   sub-heading for a note on a section of the Act
  @table A | B | C ... @endtable       table; first row is the header
  any other non-empty line             body paragraph
"""
import hashlib
import io
import sys
from xml.sax.saxutils import escape

from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, ByteStringObject, NameObject
from reportlab import rl_config

rl_config.invariant = 1  # fixed creation date and document id in the commentary PDF

from reportlab.lib import colors  # noqa: E402
from reportlab.lib.enums import TA_LEFT  # noqa: E402
from reportlab.lib.pagesizes import A4  # noqa: E402
from reportlab.lib.styles import ParagraphStyle  # noqa: E402
from reportlab.lib.units import mm  # noqa: E402
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle  # noqa: E402

MARK = "Commentary (original, for test use)"
FOOT = "Part A: original commentary by the AP KAVACH test-corpus authors. Not part of the statutory text. Not legal advice."

body = ParagraphStyle("body", fontName="Helvetica", fontSize=10, leading=14, spaceAfter=6, alignment=TA_LEFT)
h1 = ParagraphStyle("h1", fontName="Helvetica-Bold", fontSize=13, leading=17, spaceBefore=8, spaceAfter=6)
h2 = ParagraphStyle("h2", fontName="Helvetica-Bold", fontSize=10.5, leading=14, spaceBefore=6, spaceAfter=3)
title = ParagraphStyle("title", fontName="Helvetica-Bold", fontSize=16, leading=21, spaceAfter=6)
subtitle = ParagraphStyle("subtitle", fontName="Helvetica-Oblique", fontSize=11, leading=15, spaceAfter=10)
cell = ParagraphStyle("cell", fontName="Helvetica", fontSize=8.5, leading=11)
cellb = ParagraphStyle("cellb", fontName="Helvetica-Bold", fontSize=8.5, leading=11)


def flowables(src: str):
    out, table = [], None
    for raw in src.splitlines():
        line = raw.strip()
        if not line:
            continue
        if table is not None:
            if line == "@endtable":
                rows = [[Paragraph(escape(c), cellb if i == 0 else cell) for c in r] for i, r in enumerate(table)]
                t = Table(rows, colWidths=[24 * mm, 22 * mm, 124 * mm], repeatRows=1)
                t.setStyle(TableStyle([
                    ("GRID", (0, 0), (-1, -1), 0.4, colors.grey),
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e8e8e8")),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ]))
                out += [t, Spacer(1, 6)]
                table = None
            else:
                table.append([c.strip() for c in line.split("|")])
            continue
        if line.startswith("@title "):
            out.append(Paragraph(escape(line[7:]), title))
        elif line.startswith("@subtitle "):
            out.append(Paragraph(escape(line[10:]), subtitle))
        elif line.startswith("@table "):
            table = [[c.strip() for c in line[7:].split("|")]]
        elif line.startswith("@section "):
            out.append(Paragraph(escape(line[9:]), h2))
        elif line.startswith("# "):
            out.append(Paragraph(escape(line[2:]), h1))
        else:
            out.append(Paragraph(escape(line), body))
    if table is not None:
        raise SystemExit("unterminated @table")
    return out


def decorate(canvas, doc):
    canvas.saveState()
    canvas.setFont("Helvetica-Bold", 9)
    canvas.drawString(20 * mm, A4[1] - 12 * mm, MARK)
    canvas.drawRightString(A4[0] - 20 * mm, A4[1] - 12 * mm, f"Part A, page {doc.page}")
    canvas.setLineWidth(0.5)
    canvas.line(20 * mm, A4[1] - 14 * mm, A4[0] - 20 * mm, A4[1] - 14 * mm)
    canvas.setFont("Helvetica", 7.5)
    canvas.drawString(20 * mm, 10 * mm, FOOT)
    canvas.restoreState()


def commentary_pdf(src: str, doc_title: str) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=20 * mm, rightMargin=20 * mm, topMargin=20 * mm,
                            bottomMargin=18 * mm, title=doc_title, author="AP KAVACH test-corpus authors",
                            creator="kavach-docs/build/add_commentary.py", producer="reportlab")
    doc.build(flowables(src), onFirstPage=decorate, onLaterPages=decorate)
    return buf.getvalue()


def main(act_path: str, commentary_path: str, out_path: str) -> None:
    src = open(commentary_path, encoding="utf-8").read()
    act_bytes = open(act_path, "rb").read()
    doc_title = next(l[7:].strip() for l in src.splitlines() if l.startswith("@title "))
    part_a = PdfReader(io.BytesIO(commentary_pdf(src, doc_title)))
    part_b = PdfReader(io.BytesIO(act_bytes))

    w = PdfWriter()
    for p in part_a.pages:
        w.add_page(p)
    for p in part_b.pages:
        w.add_page(p)
    w.add_outline_item(MARK + " - Part A", 0)
    w.add_outline_item("Text of the Act as published in the Gazette of India (unchanged) - Part B", len(part_a.pages))
    w.add_metadata({
        "/Title": doc_title + " - with original commentary",
        "/Subject": "Part A: " + MARK + "; Part B: unchanged Gazette text of the Act",
        "/Author": "Part A: AP KAVACH test-corpus authors; Part B: Government of India (Gazette of India)",
        "/Creator": "kavach-docs/build/add_commentary.py",
        "/Producer": "pypdf + reportlab",
        "/CreationDate": "D:20261205000000Z",
        "/ModDate": "D:20261205000000Z",
        "/Keywords": "Commentary (original, for test use); Copyright Act 1957 s.52(1)(q)(ii); source Act sha256 "
                     + hashlib.sha256(act_bytes).hexdigest(),
    })
    fid = hashlib.md5(act_bytes + src.encode("utf-8")).digest()
    w._ID = ArrayObject([ByteStringObject(fid), ByteStringObject(fid)])
    w._root_object[NameObject("/PageMode")] = NameObject("/UseOutlines")
    with open(out_path, "wb") as f:
        w.write(f)
    print(f"{out_path}: {len(part_a.pages)} commentary pages + {len(part_b.pages)} Act pages")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
