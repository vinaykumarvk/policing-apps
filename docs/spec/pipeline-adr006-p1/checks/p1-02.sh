#!/usr/bin/env bash
# P1-02 Platform-held domain roles. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-02 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_file apps/platform-api/src/auth/app-role-store.ts 800
need_file apps/platform-api/src/__tests__/app-role-store.test.ts 1000
need_file scripts/adr006-p1/import-domain-roles.mjs 1500
need_file scripts/__tests__/adr006-p1-import-domain-roles.test.mjs 1500
ls apps/platform-api/src/migrations/*platform_app_role*.sql >/dev/null 2>&1 && grn "platform_app_role migration present" || red "no apps/platform-api/src/migrations/*platform_app_role*.sql"
grep -Eq -- '--source-url' scripts/adr006-p1/import-domain-roles.mjs && grn "import CLI takes --source-url <env var>" || red "import CLI lacks --source-url"
grep -Eq 'postgres(ql)?://' scripts/adr006-p1/import-domain-roles.mjs && red "connection string literal in import CLI" || grn "no connection string literal in import CLI"
run "node --test import-domain-roles" node --test scripts/__tests__/adr006-p1-import-domain-roles.test.mjs
if pg_up; then
  migrate_app platform platform
  [ "$(pg_has platform platform.platform_app_role)" = 1 ] && grn "platform_app_role exists after full chain" || red "platform_app_role missing after migrations"
  pk="$(psql_c -d platform -c "SELECT string_agg(a.attname, ',' ORDER BY a.attname) FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey) WHERE i.indrelid='platform.platform_app_role'::regclass AND i.indisprimary")"
  [ "$pk" = "audience,role_key,user_id" ] && grn "primary key (user_id, audience, role_key)" || red "platform_app_role primary key is '$pk'"
  ck="$(psql_c -d platform -c "SELECT string_agg(pg_get_constraintdef(oid), ' ') FROM pg_constraint WHERE conrelid='platform.platform_app_role'::regclass AND contype='c'")"
  miss=""; for a in dopams forensic social-media kavach iqw knowledge; do echo "$ck" | grep -q "'$a'" || miss="$miss $a"; done
  [ -n "$ck" ] && [ -z "$miss" ] && grn "audience CHECK lists the six service ids" || red "audience CHECK missing or incomplete:${miss:- none}"
  migrate_app platform platform_rerun
fi
ws_green apps/platform-api
finish P1-02
