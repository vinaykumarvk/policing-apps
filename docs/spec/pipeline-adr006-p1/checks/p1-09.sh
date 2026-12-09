#!/usr/bin/env bash
# P1-09 Drop per-app session tables and local credential columns (gate: human). Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-09 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_file "$P1/deploy-runbook.md" 2500
for k in pg_dump "import-domain-roles" "--apply" PLATFORM_APP_ORIGINS PLATFORM_COOKIE_DOMAIN rollback; do grep -q -- "$k" "$P1/deploy-runbook.md" && grn "runbook mentions $k" || red "runbook lacks $k"; done
for a in dopams forensic social-media kavach; do
  f="$(git diff --name-only --diff-filter=A "$BASE" -- "apps/$a-api/migrations/*.sql"; git ls-files --others --exclude-standard -- "apps/$a-api/migrations/*.sql")"
  dropf=""; for m in $f; do grep -qiE "DROP (TABLE|COLUMN)" "$m" && dropf="$dropf $m"; done
  [ -n "$dropf" ] && grn "$a new drop migration: $(echo $f | tr '\n' ' ')" || red "$a has no new migration"
  for m in $f; do grep -qiE "DROP (TABLE|COLUMN)" "$m" || continue; grep -qi "irreversible" "$m" && grep -q "pg_dump" "$m" && grn "$m header: irreversible + pg_dump" || red "$m header lacks 'irreversible' or the pg_dump backup command"; done
done
changed_grants="$(changed apps/kavach-api/migrations-grants)"; [ -z "$changed_grants" ] || grn "kavach grants.sql edited (allowed in P1-09)"
assert forbidden dopams forensic social-media kavach
# Operator decision B-P1-08-1 (b): CF-NO-LOCAL-LOGIN is enforced here, once the drop migrations exist.
run "conformance enforce CF-TOKEN,CF-NO-LOCAL-LOGIN on the four domains" node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach
run "conformance baseline regenerated after the drops (--baseline --check)" node scripts/check-platform-conformance.mjs --baseline --check
run "inventory.json regenerated (adr006-inventory --check)" node scripts/adr006-inventory.mjs --check
run "node --test scripts/__tests__" sh -c 'node --test scripts/__tests__/*.test.mjs'
COLS="password_hash tokens_revoked_before mfa_enabled mfa_secret_enc mfa_backup_codes_enc mfa_enrolled_at failed_login_attempts locked_until last_failed_login"
if pg_up; then
  for a in dopams forensic social-media kavach; do migrate_app $a "${a//-/_}"; done
  for db in dopams forensic social_media; do
    for t in auth_token_denylist auth_session_activity sso_launch_nonce; do [ "$(pg_has $db public.$t)" = 0 ] && grn "$db.$t dropped" || red "$db.$t still present"; done
    for c in $COLS; do [ "$(pg_has $db public.user_account $c)" = 0 ] && grn "$db.user_account.$c dropped" || red "$db.user_account.$c still present"; done
    for t in user_account role user_role; do [ "$(pg_has $db public.$t)" = 1 ] && grn "$db.$t kept" || red "$db.$t missing"; done
  done
  [ "$(pg_has forensic public.stepup_session)" = 0 ] && grn "forensic.stepup_session dropped" || red "forensic.stepup_session still present"
  [ "$(pg_has kavach kavach.session_revocation)" = 0 ] && grn "kavach.session_revocation dropped" || red "kavach.session_revocation still present"
  [ "$(pg_has kavach kavach.rate_limit_counter)" = 1 ] && grn "kavach.rate_limit_counter kept" || red "kavach.rate_limit_counter missing"
  echo "  .. re-running every chain (idempotent)"
  for a in dopams forensic social-media kavach; do d="${a//-/_}"; case $a in
    dopams) run "rerun $a" env DATABASE_SSL=false NODE_ENV=test DOPAMS_DATABASE_URL="$PG_BASE/$d" DOPAMS_MIGRATOR_DATABASE_URL= npm --workspace apps/dopams-api run -s migrate ;;
    forensic) run "rerun $a" env DATABASE_SSL=false NODE_ENV=test FORENSIC_DATABASE_URL="$PG_BASE/$d" FORENSIC_MIGRATOR_DATABASE_URL= npm --workspace apps/forensic-api run -s migrate ;;
    social-media) run "rerun $a" env DATABASE_SSL=false NODE_ENV=test SM_DATABASE_URL="$PG_BASE/$d" SM_MIGRATOR_DATABASE_URL= npm --workspace apps/social-media-api run -s migrate ;;
    kavach) run "rerun $a" env DATABASE_SSL=false NODE_ENV=test KAVACH_DATABASE_URL="$PG_BASE/$d" KAVACH_MIGRATOR_DATABASE_URL= npm --workspace apps/kavach-api run -s migrate ;;
  esac; done
fi
api_green dopams forensic social-media kavach
finish P1-09
