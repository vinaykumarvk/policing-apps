#!/usr/bin/env bash
# P6-02 Edge mounts /iqw/ and /knowledge/, launcher switch, iqw/knowledge app roles in the access token, user import
# scripts (D-P6-2, closes D-P2-8). Oracle: static wiring; the real platform-web image on the echo stub (_edge_probe6.mjs
# full/bare); the import scripts run by the oracle against a migrated throwaway platform database and source fixtures
# (_import_fixtures.sql): dry run writes nothing, apply grants exactly the expected roles, re-apply is a no-op, no
# hash or URL is printed; platform-web, platform-api and script suites.
source "$(dirname "$0")/_lib.sh"
echo "== P6-02 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
for v in IQW_UI_HOST IQW_API_HOST KNOWLEDGE_UI_HOST KNOWLEDGE_API_HOST; do grep -rqs "$v" deploy/edge Dockerfile.platform-web && grn "edge renders $v" || red "deploy/edge does not use $v"; done
grep -qE 'render_domain[[:space:]]+IQW[[:space:]]+iqw[[:space:]]+iqw' deploy/edge/render-edge.sh && grn "render-edge.sh: IQW mount iqw, audience iqw" || red "render-edge.sh lacks 'render_domain IQW iqw iqw ...'"
grep -qE 'render_domain[[:space:]]+KNOWLEDGE[[:space:]]+knowledge[[:space:]]+knowledge' deploy/edge/render-edge.sh && grn "render-edge.sh: KNOWLEDGE mount knowledge, audience knowledge" || red "render-edge.sh lacks 'render_domain KNOWLEDGE knowledge knowledge ...'"
git grep -qE "['\"\`]/iqw/['\"\`]" -- apps/platform-web/src ':!**/__tests__/**' ':!**/*.test.*' && grn "launcher knows the /iqw/ mount" || red "platform-web src has no '/iqw/' launcher target"
git grep -qE "['\"\`]/knowledge/['\"\`]" -- apps/platform-web/src ':!**/__tests__/**' ':!**/*.test.*' && grn "launcher knows the /knowledge/ mount" || red "platform-web src has no '/knowledge/' launcher target"
git grep -lE '/iqw/|/knowledge/' -- 'apps/platform-web/src/**/__tests__/**' 'apps/platform-web/src/**/*.test.*' >/dev/null 2>&1 && grn "platform-web tests cover the mounts" || red "no platform-web test mentions /iqw/ or /knowledge/"
git grep -lE "['\"]iqw['\"]" -- 'apps/platform-api/src/**/__tests__/**' | xargs grep -lE 'platform_app_role|app-role|appRole|roles' 2>/dev/null | head -1 | grep -q . \
  && grn "platform-api tests cover iqw tokens with app roles" || red "no platform-api test mints an iqw token with platform_app_role roles"
git grep -lE "['\"]knowledge['\"]" -- 'apps/platform-api/src/**/__tests__/**' | xargs grep -lE 'platform_app_role|app-role|appRole|roles' 2>/dev/null | head -1 | grep -q . \
  && grn "platform-api tests cover knowledge tokens with app roles" || red "no platform-api test mints a knowledge token with platform_app_role roles"
for s in iqw kb; do need_file "scripts/adr006-p6/import-$s-users.mjs"; done
ls scripts/__tests__/adr006-p6-import-*.test.mjs >/dev/null 2>&1 && run "import script tests" node --test scripts/__tests__/adr006-p6-import-*.test.mjs || red "no scripts/__tests__/adr006-p6-import-*.test.mjs"
pkg_build
ws_green apps/platform-web apps/platform-api

docker_ok || finish P6-02
# ---- user import, end to end on throwaway databases ----
pg_up || finish P6-02
psql_c -d postgres -c "CREATE DATABASE platform" >/dev/null || red "createdb platform"
run "platform-api migrations on a fresh database" env DATABASE_URL="$PG_BASE/platform" DATABASE_SSL=false NODE_ENV=test npm --workspace apps/platform-api run -s migrate
psql_c -d postgres -f - <"$PIPE/checks/_import_fixtures.sql" >/dev/null 2>"$TMPD/fx.err" && grn "source fixtures loaded" || { red "fixtures: $(head -3 "$TMPD/fx.err")"; finish P6-02; }
export ORACLE_PLATFORM_DB="$PG_BASE/platform" ORACLE_IQW_SRC="$PG_BASE/iqw_src" ORACLE_KB_SRC="$PG_BASE/kb_src"
roles(){ psql_c -d platform -c "SELECT string_agg(user_id||':'||role_key, ',' ORDER BY user_id, role_key) FROM platform.platform_app_role WHERE audience='$1'"; }
imp(){ local s="$1" src="$2"; shift 2; node "scripts/adr006-p6/import-$s-users.mjs" --source-url "$src" --platform-url ORACLE_PLATFORM_DB "$@" >"$TMPD/imp.json" 2>"$TMPD/imp.err"; }
leak(){ grep -qE 'ORACLE-[A-Z]+-HASH|postgres://|ORACLE-TOTP' "$TMPD/imp.json" "$TMPD/imp.err" && red "$1 printed a password hash, TOTP secret or database URL" || grn "$1 prints no hash, secret or URL"; }
check_import(){ local s="$1" src="$2" aud="$3" want="$4" matched="$5" unmatched="$6" inactive="$7" unknown="$8"
  node "scripts/adr006-p6/import-$s-users.mjs" --source-url "postgres://x@127.0.0.1/y" --platform-url ORACLE_PLATFORM_DB >/dev/null 2>&1
  [ $? -eq 2 ] && grn "$s: a literal URL argument is refused (exit 2)" || red "$s: a literal --source-url URL is not refused with exit 2"
  imp "$s" "$src" && grn "$s dry run exits 0" || red "$s dry run failed: $(tail -2 "$TMPD/imp.err")"
  jq -e --arg a "$aud" '.audience==$a and .mode=="dry-run" and .applied==null' "$TMPD/imp.json" >/dev/null 2>&1 && grn "$s dry run reports audience $aud, mode dry-run, applied null" || red "$s dry-run JSON shape: $(head -c 200 "$TMPD/imp.json")"
  [ -z "$(roles "$aud")" ] && grn "$s dry run wrote nothing" || red "$s dry run wrote roles: $(roles "$aud")"
  [ "$(jq -r '[.matched[].username]|sort|join(",")' "$TMPD/imp.json" 2>/dev/null)" = "$matched" ] && grn "$s matched = $matched" || red "$s matched $(jq -c '[.matched[].username]' "$TMPD/imp.json" 2>/dev/null), want $matched"
  [ "$(jq -r '[.unmatched_users[].username]|sort|join(",")' "$TMPD/imp.json" 2>/dev/null)" = "$unmatched" ] && grn "$s unmatched = $unmatched" || red "$s unmatched $(jq -c '.unmatched_users' "$TMPD/imp.json" 2>/dev/null), want $unmatched"
  [ "$(jq -r '.inactive_users|sort|join(",")' "$TMPD/imp.json" 2>/dev/null)" = "$inactive" ] && grn "$s inactive = $inactive" || red "$s inactive $(jq -c '.inactive_users' "$TMPD/imp.json" 2>/dev/null), want $inactive"
  [ "$(jq -r '[.unknown_roles[].role_key]|sort|join(",")' "$TMPD/imp.json" 2>/dev/null)" = "$unknown" ] && grn "$s unknown roles = $unknown" || red "$s unknown_roles $(jq -c '.unknown_roles' "$TMPD/imp.json" 2>/dev/null), want $unknown"
  leak "$s dry run"
  imp "$s" "$src" --apply && grn "$s apply exits 0" || red "$s apply failed: $(tail -2 "$TMPD/imp.err")"
  [ "$(roles "$aud")" = "$want" ] && grn "$s apply granted exactly $want" || red "$s apply granted '$(roles "$aud")', want $want"
  n="$(echo "$want" | tr ',' '\n' | grep -c .)"
  jq -e --argjson n "$n" '.mode=="apply" and .applied.inserted==$n and .applied.already_present==0' "$TMPD/imp.json" >/dev/null 2>&1 && grn "$s apply reports inserted $n" || red "$s apply report: $(jq -c '.applied' "$TMPD/imp.json" 2>/dev/null)"
  leak "$s apply"
  imp "$s" "$src" --apply
  jq -e --argjson n "$n" '.applied.inserted==0 and .applied.already_present==$n' "$TMPD/imp.json" >/dev/null 2>&1 && [ "$(roles "$aud")" = "$want" ] && grn "$s re-apply is a no-op (idempotent)" || red "$s re-apply not idempotent: $(jq -c '.applied' "$TMPD/imp.json" 2>/dev/null)"
}
check_import iqw ORACLE_IQW_SRC iqw "u-emp001:SHO,u-emp005:System_Admin" "EMP001,EMP005,EMP006" "EMP002" "EMP003" "Legacy_Role"
check_import kb ORACLE_KB_SRC knowledge "u-alice:admin,u-dave:editor,u-dave:viewer" "alice,dave" "bob" "carol" "auditor"
[ "$(psql_c -d platform -c "SELECT count(*) FROM platform.platform_user WHERE password_hash <> 'ORACLE-PLATFORM-HASH' OR totp_secret <> 'ORACLE-TOTP'")" = 0 ] \
  && [ "$(psql_c -d platform -c "SELECT count(*) FROM platform.platform_user WHERE username NOT LIKE 'platform-admin%'")" = 6 ] \
  && grn "imports created no platform user and changed no credential" || red "import scripts created users or touched credentials"
[ "$(psql_c -d iqw_src -c "SELECT count(*) FROM users")" = 5 ] && [ "$(psql_c -d kb_src -c "SELECT count(*) FROM user_account")" = 4 ] && grn "source databases untouched (read only)" || red "a source database was modified"

# ---- edge ----
net_up || finish P6-02
a=(); for h in platform-api dopams-ui dopams-api forensic-ui forensic-api social-media-ui social-media-api kavach-ui kavach-api entity-registry-api read-models-api iqw-ui iqw-api knowledge-ui knowledge-api; do a+=(--network-alias "$h"); done
ctr_run "adr006-p6-stub-$$" --network "$DOCKER_NET" "${a[@]}" -v "$ROOT/$PIPE/checks:/o:ro" node:22-alpine node /o/_stub.mjs || finish P6-02
img_build adr006-p6-edge:oracle Dockerfile.platform-web . || finish P6-02
HOSTS=(-e DOPAMS_UI_HOST=dopams-ui:8080 -e DOPAMS_API_HOST=dopams-api:8080 -e FORENSIC_UI_HOST=forensic-ui:8080 -e FORENSIC_API_HOST=forensic-api:8080
  -e SOCIAL_MEDIA_UI_HOST=social-media-ui:8080 -e SOCIAL_MEDIA_API_HOST=social-media-api:8080 -e KAVACH_UI_HOST=kavach-ui:8080 -e KAVACH_API_HOST=kavach-api:8080
  -e ENTITY_REGISTRY_API_HOST=entity-registry-api:8080 -e READ_MODELS_API_HOST=read-models-api:8080)
Ef="adr006-p6-edge-$$"
ctr_run "$Ef" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http -e PLATFORM_API_HOST=platform-api:8080 "${HOSTS[@]}" \
  -e IQW_UI_HOST=iqw-ui:8080 -e IQW_API_HOST=iqw-api:8080 -e KNOWLEDGE_UI_HOST=knowledge-ui:8080 -e KNOWLEDGE_API_HOST=knowledge-api:8080 adr006-p6-edge:oracle
sleep 1; EP="$(host_port "$Ef")"
if [ -n "$EP" ] && wait_http "http://127.0.0.1:$EP/"; then grn "edge container up (all mounts)"; node "$PIPE/checks/_edge_probe6.mjs" full "http://127.0.0.1:$EP" || fail=1
else red "edge container did not answer"; docker logs "$Ef" 2>&1 | tail -15 | sed 's/^/       /'; fi
Eb="adr006-p6-edge-bare-$$"
ctr_run "$Eb" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http -e PLATFORM_API_HOST=platform-api:8080 "${HOSTS[@]}" adr006-p6-edge:oracle
sleep 1; BP="$(host_port "$Eb")"
if [ -n "$BP" ] && wait_http "http://127.0.0.1:$BP/"; then node "$PIPE/checks/_edge_probe6.mjs" bare "http://127.0.0.1:$BP" || fail=1
else red "edge without the IQW/KNOWLEDGE host variables did not start"; docker logs "$Eb" 2>&1 | tail -15 | sed 's/^/       /'; fi
finish P6-02
