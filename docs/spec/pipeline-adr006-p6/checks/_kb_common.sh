# Sourced by p6-06..08: guards common to every Knowledge phase (G-P6-002/004/005/007/008).
kb_guards(){
  ext_guard "$KB_REPO" "$KB_BRANCH" knowledge
  local b; b="$(ext_base "$KB_REPO")"
  mig="$(git -C "$KB_REPO" diff --name-status "$b" -- apps/api/src/migrations packages/api-core/migrations 'apps/worker/**/migrations/**' | grep -vE '^A[[:space:]]' | head -3)"
  [ -z "$mig" ] && grn "knowledge: existing migrations untouched, new files only (G-P6-002)" || red "knowledge migrations edited/removed (G-P6-002): $mig"
  ext_secret_guard "$KB_REPO" knowledge
  ext_deleted_tests_named "$KB_REPO" knowledge
  hits="$(git -C "$KB_REPO" diff "$b" -- '*.ts' '*.py' ':!**/__tests__/**' ':!**/tests/**' | grep -E '^\+' | grep -E 'https?://[^"'"'"' ]*(dopams|forensic|social|case-fir|kavach|entity-registry|read-side|read-models|complaints)' | head -2)"
  [ -z "$hits" ] && grn "knowledge: no service-to-service HTTP call added (G-P6-008)" || red "knowledge: new HTTP call to a platform service: $hits"
}
# P6-06 rules, re-checked by P6-07 and P6-08.
kb_signin_static(){
  for f in packages/api-core/src/routes/auth-routes.ts packages/api-core/src/routes/oidc-routes.ts apps/web/src/pages/LoginPage.tsx; do
    [ ! -e "$KB_REPO/$f" ] && grn "removed: $f" || red "still present: $f"; done
  ext_lacks "$KB_REPO" "no JWT_SECRET / HS256" 'JWT_SECRET|HS256' 'apps/api/src/**' 'packages/api-core/src/**' 'apps/worker/src/**' 'docker-compose.yml' 'Dockerfile*' 'scripts/**'
  ext_lacks "$KB_REPO" "no default admin password or bootstrap" 'ADMIN_PASSWORD|bootstrapAdmin|ensureAdmin|admin123|changeme' 'apps/api/src/**' 'packages/api-core/src/**' 'docker-compose.yml' 'scripts/**'
  ext_lacks "$KB_REPO" "no credential routes (login/refresh/logout/ldap/password)" '\.(post|get|put|route)\(\s*["'"'"'`][^"'"'"'`]*/(login|refresh|logout|ldap|password)([/"'"'"'`?]|$)' 'apps/api/src/**' 'packages/api-core/src/**'
  ext_lacks "$KB_REPO" "no authUser.sensitivityClearance (clearance comes from roles)" 'sensitivityClearance' 'apps/api/src/**' 'packages/api-core/src/**'
  ext_has "$KB_REPO" "verifier uses createRemoteJWKSet" 'createRemoteJWKSet' 'packages/api-core/src/**' 'apps/api/src/**'
  ext_has "$KB_REPO" "verifier pins EdDSA" 'algorithms:\s*\[\s*["'"'"']EdDSA["'"'"']\s*\]' 'packages/api-core/src/**' 'apps/api/src/**'
  ext_has "$KB_REPO" "verifier checks typ at+jwt" 'at\+jwt' 'packages/api-core/src/**' 'apps/api/src/**'
  ext_has "$KB_REPO" "token from the pp_at_knowledge cookie" 'pp_at_knowledge' 'packages/api-core/src/**' 'apps/api/src/**'
  local b; b="$(ext_base "$KB_REPO")"
  newmig="$(git -C "$KB_REPO" diff --name-only --diff-filter=A "$b" -- apps/api/src/migrations | xargs -I{} cat "$KB_REPO/{}" 2>/dev/null)"
  grep -qiE 'drop table( if exists)? auth_token_denylist' <<<"$newmig" && grep -qiE 'drop table( if exists)? auth_session_activity' <<<"$newmig" \
    && grep -qiE 'drop column( if exists)? password_hash' <<<"$newmig" && grep -qi 'platform_username' <<<"$newmig" \
    && grn "new migration drops the denylist/session tables and password_hash, adds platform_username" || red "no new migration dropping auth_token_denylist, auth_session_activity, user_account.password_hash and adding platform_username"
  grep -qE "base:\s*['\"]/knowledge/['\"]" "$KB_REPO/apps/web/vite.config.ts" && grn "vite base /knowledge/" || red "apps/web/vite.config.ts base is not '/knowledge/'"
  ext_has "$KB_REPO" "web calls /api/knowledge/" '/api/knowledge/' 'apps/web/src/**'
  hits="$(ext_grep "$KB_REPO" '["'"'"'`]/api/v[0-9]+/' 'apps/web/src/**' | grep -v '/api/v1/platform/auth/token' | head -3)"
  [ -z "$hits" ] && grn "web has no API path outside /api/knowledge/ (except the platform token refresh)" || red "web calls API paths outside /api/knowledge/: $hits"
  ext_has "$KB_REPO" "web refreshes via /api/v1/platform/auth/token (D-P1-3)" '/api/v1/platform/auth/token' 'apps/web/src/**'
  ext_has "$KB_REPO" "web sends 401 to the platform /login?return_to= (D-P1-3)" 'return_to' 'apps/web/src/**'
  ext_lacks "$KB_REPO" "web has no password input" 'type=["'"'"']password["'"'"']' 'apps/web/src/**'
  ext_test_has "$KB_REPO" "tests cover the platform token verifier" 'pp_at_knowledge|createRemoteJWKSet|at\+jwt' 'apps/api/src' 'packages/api-core/src'
}
