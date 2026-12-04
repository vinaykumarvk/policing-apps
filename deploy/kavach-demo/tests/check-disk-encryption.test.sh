#!/usr/bin/env bash
# Logic test of scripts/check-disk-encryption.sh with STUB tools on PATH (docker, findmnt, lsblk, cryptsetup, id) — the
# real check (TC-089, P19-X5) needs the demo VM and root. Covers TC-090 (exit 1 naming the path when not on LUKS) and
# the wrong-cipher / LUKS1 / short-key cases.   bash deploy/kavach-demo/tests/check-disk-encryption.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../scripts/check-disk-encryption.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail=0
mk(){ printf '#!/usr/bin/env bash\n%s\n' "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
setup(){ # setup <lsblk-type> <luks-type> <cipher> <keysize>
  rm -rf "$T/bin"; mkdir -p "$T/bin"
  mk id 'echo 0'
  mk docker 'if [ "$1" = info ]; then echo /srv/kavach/docker; elif [ "$1" = volume ]; then echo "/srv/kavach/docker/volumes/${@: -1}/_data"; fi'
  mk findmnt 'echo /dev/mapper/kavachdata'
  mk lsblk "printf 'kavachdata $1\\nsdb disk\\n'"
  mk cryptsetup "printf '/dev/mapper/kavachdata is active.\\n  type:    $2\\n  cipher:  $3\\n  keysize: $4\\n  device:  /dev/sdb\\n'"
  mk hostname 'echo demo-vm'
}
expect(){ # expect <name> <exit> <grep-pattern>
  local out rc
  out=$(PATH="$T/bin:$PATH" bash "$SCRIPT" 2>&1); rc=$?
  if [ "$rc" = "$2" ] && echo "$out" | grep -qE "$3"; then echo "ok   $1"; else echo "FAIL $1 (exit $rc)"; echo "$out" | sed 's/^/     | /'; fail=1; fi
}
setup crypt LUKS2 aes-xts-plain64 "512 bits"
expect "TC-089 logic: LUKS2 aes-xts-plain64 512-bit on every path → exit 0" 0 "PASS: every bundle data path"
[ "$(PATH="$T/bin:$PATH" bash "$SCRIPT" | grep -c '^ok ')" = 5 ] && echo "ok   one line per path (docker root + 4 volumes)" || { echo "FAIL not 5 ok lines"; fail=1; }
setup disk LUKS2 aes-xts-plain64 "512 bits"
expect "TC-090: not on a crypt device → exit 1 naming the path" 1 "FAIL docker-root \(/srv/kavach/docker on /dev/mapper/kavachdata\): not on a dm-crypt"
setup crypt LUKS1 aes-xts-plain64 "512 bits"
expect "LUKS1 → exit 1" 1 "type 'LUKS1'"
setup crypt LUKS2 aes-xts-plain64 "256 bits"
expect "256-bit XTS (AES-128) → exit 1" 1 "keysize '256 bits'"
setup crypt LUKS2 aes-cbc-essiv:sha256 "512 bits"
expect "wrong cipher → exit 1" 1 "cipher 'aes-cbc-essiv:sha256'"
rm -f "$T/bin/cryptsetup"
mk id 'echo 0'
expect "missing cryptsetup → exit 2" 2 "'cryptsetup' not found"
exit $fail
