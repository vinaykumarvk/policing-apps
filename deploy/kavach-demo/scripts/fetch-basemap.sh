#!/usr/bin/env bash
# fetch-basemap.sh — places the offline AP basemap apps/kavach-ui/public/tiles/ap.pmtiles before `docker compose build`
# (LLD FR-011 §2 / A-3, AC-011-5; dependency-register DEP-DATA-PROTOMAPS-OSM "build pinned by date, sha256 recorded").
# Open-source pipeline only: go-pmtiles (BSD-3-Clause, pinned release + checksum) `extract` of a pinned Protomaps daily
# build (OpenStreetMap data, ODbL-1.0; attribution "© OpenStreetMap contributors" is shown on every map) with the AP
# bounding box. The binary output is NOT committed (git-ignored); its sha256 is pinned in
# apps/kavach-ui/public/tiles/ap.pmtiles.sha256 and verified here and again by Dockerfile.kavach-ui.
#   deploy/kavach-demo/scripts/fetch-basemap.sh            # fetch + verify against the pinned sha256
#   deploy/kavach-demo/scripts/fetch-basemap.sh --repin    # maintainer: re-extract and rewrite the .sha256 pin file
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
PMTILES_VERSION=1.31.2
PROTOMAPS_BUILD=20261201                # https://build.protomaps.com/<date>.pmtiles (daily builds are kept for a limited time)
BBOX=76.5,12.5,85.0,19.5               # Andhra Pradesh (apps/kavach-ui/public/basemap/README.md)
MAXZOOM=12
OUT="$ROOT/apps/kavach-ui/public/tiles/ap.pmtiles"
PIN="$ROOT/apps/kavach-ui/public/tiles/ap.pmtiles.sha256"
REPIN=0; [ "${1:-}" = "--repin" ] && REPIN=1

sha256(){ if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
case "$(uname -s)-$(uname -m)" in
  # sha256 of each release asset as published by GitHub for v1.31.2 (pinned here; the release ships no checksums file)
  Linux-x86_64)  ASSET="go-pmtiles_${PMTILES_VERSION}_Linux_x86_64.tar.gz"; SUM=3ed7dbf4ec2e6dfe5e25b6f70d1ffc932729f93c86db353bf514dd71010a312f ;;
  Linux-aarch64|Linux-arm64) ASSET="go-pmtiles_${PMTILES_VERSION}_Linux_arm64.tar.gz"; SUM=f8bd47e7ea866863489cad588fbaf2f31f42e5821f7a03f009b3769f05801cb1 ;;
  Darwin-arm64)  ASSET="go-pmtiles-${PMTILES_VERSION}_Darwin_arm64.zip"; SUM=40528f7f616fcbf91207cd48c8fc023d213f6d86c0cbf1f748732803d1880f3d ;;
  Darwin-x86_64) ASSET="go-pmtiles-${PMTILES_VERSION}_Darwin_x86_64.zip"; SUM=1f0dc02eee6c58312dd6c509faee1b5c32f0596568af1bf51f1b034e7a88a65b ;;
  *) echo "fetch-basemap: unsupported platform $(uname -s)-$(uname -m)" >&2; exit 2 ;;
esac
BASE="https://github.com/protomaps/go-pmtiles/releases/download/v${PMTILES_VERSION}"
curl -fsSL -o "$WORK/$ASSET" "$BASE/$ASSET"
[ "$(sha256 "$WORK/$ASSET" | awk '{print $1}')" = "$SUM" ] || { echo "fetch-basemap: go-pmtiles checksum mismatch" >&2; exit 1; }
case "$ASSET" in *.zip) (cd "$WORK" && unzip -q "$ASSET") ;; *) tar -xzf "$WORK/$ASSET" -C "$WORK" ;; esac

mkdir -p "$(dirname "$OUT")"
"$WORK/pmtiles" extract "https://build.protomaps.com/${PROTOMAPS_BUILD}.pmtiles" "$OUT.tmp" --bbox="$BBOX" --maxzoom="$MAXZOOM"
have=$(sha256 "$OUT.tmp" | awk '{print $1}')
if [ "$REPIN" = 1 ]; then
  printf '%s  ap.pmtiles\n# Protomaps build %s (OpenStreetMap data, ODbL-1.0), go-pmtiles %s extract --bbox=%s --maxzoom=%s; size %s bytes\n' \
    "$have" "$PROTOMAPS_BUILD" "$PMTILES_VERSION" "$BBOX" "$MAXZOOM" "$(wc -c < "$OUT.tmp" | tr -d ' ')" > "$PIN"
  echo "fetch-basemap: pinned $have"
else
  want=$(awk 'NR==1{print $1}' "$PIN")
  [ "$have" = "$want" ] || { rm -f "$OUT.tmp"; echo "fetch-basemap: sha256 $have != pinned $want (build $PROTOMAPS_BUILD may have expired: operator re-pins with --repin and records it)" >&2; exit 1; }
fi
mv "$OUT.tmp" "$OUT"
echo "fetch-basemap: $OUT ($(wc -c < "$OUT" | tr -d ' ') bytes, sha256 $have) — © OpenStreetMap contributors, ODbL-1.0"
