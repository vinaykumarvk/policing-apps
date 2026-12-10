#!/usr/bin/env bash
# P2-05 Shell navigation. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P2-05 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
pkg_build
# platform-web launcher: same tab for the mounted domains
hits="$(grep -rnE 'window\.open\(|target=["'"'"'{]_?blank' apps/platform-web/src --include=*.tsx --include=*.ts | grep -v __tests__ | grep -iE 'launch|domain|tile|app' )"
[ -z "$hits" ] && grn "platform-web launcher opens domains in the same tab" || { red "platform-web launcher opens a new tab/window"; echo "$hits" | head -3 | sed 's/^/       /'; }
for u in dopams-ui forensic-ui social-media-ui kavach-ui; do
  grep -rqE 'href=\{?["'"'"'`]/["'"'"'`]\}?' "apps/$u/src" --include=*.tsx && grn "$u has a link to /" || red "$u has no anchor href=\"/\" (All apps)"
  miss=""; for f in apps/$u/src/locales/*.ts; do grep -qiE 'all_?apps' "$f" || miss="$miss $f"; done
  [ -z "$miss" ] && grn "$u 'All apps' key in every locale file" || red "$u 'All apps' key missing in:$miss"
  grep -rqE 'All apps|allApps|all_apps' "apps/$u/src/__tests__" "apps/$u/src" --include=*.test.* 2>/dev/null && grn "$u tests cover the All apps link" || red "$u has no test for the All apps link"
done
ws_green apps/platform-web apps/dopams-ui apps/forensic-ui apps/social-media-ui apps/kavach-ui
ws_build apps/platform-web apps/dopams-ui apps/forensic-ui apps/social-media-ui apps/kavach-ui
finish P2-05
