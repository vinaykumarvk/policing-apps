#!/usr/bin/env bash
# Rebuild the two Act PDFs of the D-DOCS corpus as "original commentary (Part A) + unchanged Gazette text (Part B)"
# (Copyright Act 1957 s.52(1)(q)(ii); operator decision 2026-12-05). Open-source tooling only: pypdf + reportlab.
#
# usage: build-commentary.sh <out-dir>      (run from anywhere inside the repo; needs python3, git)
#
# Inputs:
#   - the original Gazette PDFs, as committed before the commentary was added (git commit 2f825fa), checked against
#     their SHA-256 (they were downloaded on 2026-12-05 from the sourceUrl in manifest.json).
#   - commentary/bnss-2023.commentary.txt, commentary/ndps-1985.commentary.txt (the original commentary text)
# Output is byte-reproducible: running this script yields the SHA-256s recorded in docs/reviews/ap-kavach-evalsets-evidence.md.
# Then: cp <out-dir>/*.pdf docs/tests/fixtures/kavach-docs/  and update the hashes (manifest.json has no hash field;
# apps/kavach-api/eval/sets/mixed.v1.json expected_result.documents and docs/reviews/ap-kavach-evalsets-evidence.md).
set -euo pipefail
OUT="$1"; HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
SRC_COMMIT=2f825fa
BNSS_ORIG_SHA=5e60e2afe30d0fe7eca4f8126301146b76c86a444e690581f81eb564843517fe
NDPS_ORIG_SHA=cda410d22d910bb293c9765e1e3c7e16fbf89e18d4e413953aa54e627b1d9a39
mkdir -p "$OUT"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

python3 -m venv "$WORK/venv"
"$WORK/venv/bin/pip" install --quiet pypdf==5.1.0 reportlab==4.2.5

git -C "$REPO" show "$SRC_COMMIT:docs/tests/fixtures/kavach-docs/bnss-2023-gazette.pdf" > "$WORK/bnss-orig.pdf"
git -C "$REPO" show "$SRC_COMMIT:docs/tests/fixtures/kavach-docs/ndps-act-1985-gazette.pdf" > "$WORK/ndps-orig.pdf"
echo "$BNSS_ORIG_SHA  $WORK/bnss-orig.pdf" | shasum -a 256 -c -
echo "$NDPS_ORIG_SHA  $WORK/ndps-orig.pdf" | shasum -a 256 -c -

"$WORK/venv/bin/python" -I "$HERE/add_commentary.py" "$WORK/bnss-orig.pdf" "$HERE/commentary/bnss-2023.commentary.txt" "$OUT/bnss-2023-gazette.pdf"
"$WORK/venv/bin/python" -I "$HERE/add_commentary.py" "$WORK/ndps-orig.pdf" "$HERE/commentary/ndps-1985.commentary.txt" "$OUT/ndps-act-1985-gazette.pdf"
shasum -a 256 "$OUT/bnss-2023-gazette.pdf" "$OUT/ndps-act-1985-gazette.pdf"
