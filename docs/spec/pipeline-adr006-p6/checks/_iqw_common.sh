# Sourced by p6-03..05: guards common to every IQW phase (G-P6-002/004/005/007/008).
iqw_guards(){
  ext_guard "$IQW_REPO" "$IQW_BRANCH" iqw
  local b; b="$(ext_base "$IQW_REPO")"
  removed="$(git -C "$IQW_REPO" diff "$b" -- migrations.py | grep -E '^-[^-]' | head -3)"
  [ -z "$removed" ] && grn "iqw migrations.py: existing migrations untouched, entries only appended (G-P6-002)" || red "iqw migrations.py lines removed/edited (G-P6-002): $removed"
  ext_secret_guard "$IQW_REPO" iqw
  ext_deleted_tests_named "$IQW_REPO" iqw
  hits="$(git -C "$IQW_REPO" diff "$b" -- '*.py' ':!tests/**' ':!**/tests/**' | grep -E '^\+' | grep -E 'https?://[^"'"'"' ]*(dopams|forensic|social|case-fir|kavach|entity-registry|read-side|read-models)' | head -2)"
  [ -z "$hits" ] && grn "iqw: no service-to-service HTTP call added (G-P6-008)" || red "iqw: new HTTP call to a platform service: $hits"
  [ -z "$(changed "$CAT")" ] && grn "monorepo catalogue untouched" || red "catalogue changed"
}
# P6-03 rules, re-checked by P6-04 and P6-05.
iqw_signin_static(){
  [ ! -e "$IQW_REPO/hrms.py" ] && grn "hrms.py removed" || red "hrms.py still present"
  ext_lacks "$IQW_REPO" "no PLATFORM_SSO_SECRET / APP_ADMIN_* / HRMS login config" 'PLATFORM_SSO_SECRET|APP_ADMIN_(USER|PASS|PASSWORD|NAME)|HRMS_(LOGIN|AUTH)' '*.py' 'deploy/**' 'Dockerfile' '*.yaml' '*.yml' '*.sh'
  ext_lacks "$IQW_REPO" "no SessionMiddleware" 'SessionMiddleware' '*.py'
  ext_lacks "$IQW_REPO" "no local JWT issuing (jwt.encode)" 'jwt\.encode\(' '*.py'
  ext_lacks "$IQW_REPO" "no password hashing library in use" 'passlib|bcrypt\.(hashpw|checkpw|gensalt)|CryptContext' '*.py'
  grep -qiE '^(passlib|bcrypt)' "$IQW_REPO/requirements.txt" && red "requirements.txt still lists passlib/bcrypt" || grn "passlib/bcrypt dropped from requirements.txt"
  grep -qiE '^PyJWT\[crypto\]' "$IQW_REPO/requirements.txt" && grn "PyJWT[crypto] in requirements.txt" || red "requirements.txt lacks PyJWT[crypto]"
  ext_lacks "$IQW_REPO" "no credential route decorators (login/logout/refresh/sso/sso-token/password/ldap/support)" \
    '@[a-z_]*\.(get|post|put|patch|delete|api_route)\(\s*f?["'"'"'][^"'"'"']*/(login|logout|refresh|sso|sso-token|password|ldap|support|forgot|reset-password)([/"'"'"'?]|$)' '*.py'
  ext_has "$IQW_REPO" "token verifier uses PyJWKClient" 'PyJWKClient' '*.py'
  ext_has "$IQW_REPO" "token verifier pins EdDSA" 'algorithms\s*=\s*\[\s*["'"'"']EdDSA["'"'"']\s*\]' '*.py'
  ext_has "$IQW_REPO" "token verifier checks typ at+jwt" 'at\+jwt' '*.py'
  ext_has "$IQW_REPO" "token from the pp_at_iqw cookie" 'pp_at_iqw' '*.py'
  ext_has "$IQW_REPO" "users.platform_username migration" 'platform_username' 'migrations.py'
  ext_has "$IQW_REPO" "migration drops users.password_hash" 'DROP COLUMN( IF EXISTS)? password_hash' 'migrations.py'
  ext_test_has "$IQW_REPO" "tests cover the platform token dependency" 'pp_at_iqw|PyJWKClient|at\+jwt' 'tests'
  node -e '
const t=require("fs").readFileSync(process.argv[1],"utf8");const bad=[];
if(/type\s*=\s*["\x27]password["\x27]/i.test(t))bad.push("a password input");
const m=t.match(/["\x27`]\/api\/(?!iqw\/|v1\/platform\/auth\/token)[A-Za-z0-9_\/-]*/g)||[];if(m.length)bad.push("API paths outside /api/iqw/: "+[...new Set(m)].slice(0,4).join(" "));
if(!/\/api\/iqw\//.test(t))bad.push("no /api/iqw/ call");
if(!/\/iqw\//.test(t.replace(/\/api\/iqw\//g,"")))bad.push("no /iqw/ base path");
if(!/\/api\/v1\/platform\/auth\/token/.test(t))bad.push("no token refresh (POST /api/v1/platform/auth/token, D-P1-3)");
if(!/\/login\?/.test(t)||!/return_to/.test(t))bad.push("no redirect to the platform /login?return_to= on 401 (D-P1-3)");
if(bad.length){console.log("  RED  index.html: "+bad.join("; "));process.exit(1)}console.log("  ok   index.html: no login form, every API call under /api/iqw/ (plus the platform token refresh), base /iqw/, 401 refreshes or goes to /login?return_to=")' "$IQW_REPO/index.html" || fail=1
}
