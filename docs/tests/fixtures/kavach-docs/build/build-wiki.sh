#!/usr/bin/env bash
# Rebuild the Wikipedia-derived PDFs of the D-DOCS corpus from pinned revisions (retrieved 2026-12-05).
# usage: build-wiki.sh <out-dir>     (needs python3 and the repo's playwright Chromium)
set -euo pipefail
OUT="$1"; HERE="$(cd "$(dirname "$0")" && pwd)"; DATE=2026-12-05
mkdir -p "$OUT"
while IFS='|' read -r lang title rev name; do
  [ -z "$lang" ] && continue
  python3 -I "$HERE/wiki2html.py" "$lang" "$title" "$rev" "$OUT/$name.html" "$DATE"
  sleep 3
done <<'EOF'
en|Protection of Children from Sexual Offences Act, 2012|1387741422|wp-pocso-act-2012
en|Motor Vehicles Act|1388034628|wp-motor-vehicles-act
en|Information Technology Act, 2000|1388704557|wp-information-technology-act-2000
en|First information report|1389620232|wp-first-information-report
en|Dowry system in India|1389627383|wp-dowry-system-in-india
en|Andhra Pradesh Police|1387975454|wp-andhra-pradesh-police
en|Narcotic Drugs and Psychotropic Substances Act, 1985|1383772423|wp-ndps-act-1985
te|వరకట్నం|4800253|te-wp-varakatnam
te|గృహ హింస|4107509|te-wp-gruha-himsa
EOF
args=()
for f in "$OUT"/*.html; do args+=("$f" "${f%.html}.pdf"); done
node "$HERE/html2pdf.cjs" "${args[@]}"
