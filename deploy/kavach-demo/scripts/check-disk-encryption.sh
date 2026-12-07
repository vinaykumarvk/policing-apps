#!/usr/bin/env bash
# check-disk-encryption.sh — AMB-20 / AC-015-4 / CAV-009 gate (LLD FR-015 WP-9; TC-089, TC-090; P19-X5). Run as root ON THE
# DEMO VM after install, as a root-owned copy:   sudo /usr/local/sbin/kavach-check-disk-encryption (see checks/p19.sh P19-X5)
# For the Docker root (docker info .DockerRootDir) and the mountpoint of every kavach-demo named volume, resolve the source
# device (findmnt), walk to its `crypt` ancestor (lsblk -s), run `cryptsetup status <mapping>` and require
#   type: LUKS2, cipher: aes-xts-plain64, keysize: 512 bits (AES-256 in XTS).
# Prints one line per path; exit 1 on any miss (names the path), exit 2 when a required tool is missing or not root.
# Attach the output to docs/reviews/<date>-disk-encryption.md (RELEASE-CHECKLIST.md "Disk encryption (AMB-20)").
# Read-only: it changes nothing.
set -uo pipefail
PROJECT="${COMPOSE_PROJECT_NAME:-kavach-demo}"
VOLUMES="kavach_pgdata kafka_data minio_data analytics_artifacts"

for t in docker findmnt lsblk cryptsetup; do
  command -v "$t" >/dev/null 2>&1 || { echo "check-disk-encryption: '$t' not found (run on the Linux demo VM)" >&2; exit 2; }
done
[ "$(id -u)" = 0 ] || { echo "check-disk-encryption: run as root (cryptsetup status needs it)" >&2; exit 2; }

paths=()
root_dir=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null) || { echo "check-disk-encryption: docker info failed" >&2; exit 2; }
paths+=("docker-root|$root_dir")
for v in $VOLUMES; do
  mp=$(docker volume inspect -f '{{.Mountpoint}}' "${PROJECT}_${v}" 2>/dev/null) || { paths+=("volume ${PROJECT}_${v}|"); continue; }
  paths+=("volume ${PROJECT}_${v}|$mp")
done

fail=0
for entry in "${paths[@]}"; do
  label="${entry%%|*}"; dir="${entry#*|}"
  if [ -z "$dir" ]; then echo "FAIL $label: volume not found (install the bundle first)"; fail=1; continue; fi
  src=$(findmnt -no SOURCE --target "$dir" 2>/dev/null | head -1 | sed -E 's/\[.*\]$//')
  if [ -z "$src" ]; then echo "FAIL $label ($dir): no mount source"; fail=1; continue; fi
  # walk up the block-device tree from the source to the first crypt device
  mapping=$(lsblk -s -nr -o NAME,TYPE "$src" 2>/dev/null | awk '$2=="crypt"{print $1; exit}')
  if [ -z "$mapping" ]; then echo "FAIL $label ($dir on $src): not on a dm-crypt/LUKS device"; fail=1; continue; fi
  st=$(cryptsetup status "$mapping" 2>/dev/null)
  type=$(echo "$st" | sed -nE 's/^ *type: *//p' | head -1)
  cipher=$(echo "$st" | sed -nE 's/^ *cipher: *//p' | head -1)
  keysize=$(echo "$st" | sed -nE 's/^ *keysize: *//p' | head -1)
  if [ "$type" = "LUKS2" ] && [ "$cipher" = "aes-xts-plain64" ] && [ "$keysize" = "512 bits" ]; then
    echo "ok   $label ($dir) on /dev/mapper/$mapping: type $type, cipher $cipher, keysize $keysize"
  else
    echo "FAIL $label ($dir) on /dev/mapper/$mapping: type '${type}', cipher '${cipher}', keysize '${keysize}' (need LUKS2, aes-xts-plain64, 512 bits)"
    fail=1
  fi
done
echo "host $(hostname) — $(date -u +%FT%TZ) — $([ $fail = 0 ] && echo 'PASS: every bundle data path is on LUKS2 aes-xts-plain64 512-bit' || echo 'FAIL')"
exit $fail
