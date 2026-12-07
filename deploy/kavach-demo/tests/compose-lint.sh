#!/usr/bin/env bash
# Static checks of the demo bundle (lld/FR-007-tests.md TC-007-01..05; LLD FR-015 WP-7/WP-8; P19-X2). CI-safe: reads files
# and `docker compose config` output only — nothing is started, nothing needs secrets (env_file entries are optional).
#   bash deploy/kavach-demo/tests/compose-lint.sh
# Exit 1 on any failure (each printed as FAIL <id> <reason>).
set -uo pipefail
ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "$0")/../../.." && pwd))"
cd "$ROOT"
B=deploy/kavach-demo
fail=0
ok(){ echo "ok   $*"; }
bad(){ echo "FAIL $*"; fail=1; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

command -v docker >/dev/null || { echo "FAIL docker CLI required for 'docker compose config'"; exit 1; }
# every profile, so tools/alt services are linted too
docker compose -f $B/docker-compose.yml --profile alt --profile tools config --format json >"$TMP/bundle.json" 2>"$TMP/bundle.err" \
  && ok "bundle compose renders (all profiles)" || { bad "bundle compose does not render: $(head -3 "$TMP/bundle.err")"; exit 1; }
docker compose -f $B/docker-compose.test.yml config --format json >"$TMP/test.json" 2>"$TMP/test.err" \
  && ok "test compose renders" || bad "test compose does not render: $(head -3 "$TMP/test.err")"

# TC-007-01 / TC-080 — only kavach-proxy publishes, exactly 443 + 80 (plus the proxy-config rules)
node scripts/check-published-ports.mjs --file "$TMP/bundle.json" --proxy-conf $B/nginx/kavach.conf \
  && ok "TC-007-01 only kavach-proxy publishes 443/80 (all profiles)" || bad "TC-007-01 published ports"

# TC-007-02 — TLS 1.3 only; port 80 only redirects (also enforced by the checker above)
c=$(grep -cE '^\s*ssl_protocols\s+TLSv1\.3\s*;' $B/nginx/kavach.conf)
o=$(grep -E 'ssl_protocols' $B/nginx/kavach.conf | grep -cE 'TLSv1(\.[012])?[^.0-9]|TLSv1\s*;|SSLv')
[ "$c" = 1 ] && [ "$o" = 0 ] && ok "TC-007-02 ssl_protocols TLSv1.3 only" || bad "TC-007-02 ssl_protocols ($c TLSv1.3 lines, $o older)"
grep -qE 'ssl_session_tickets\s+off' $B/nginx/kavach.conf && grep -q 'Strict-Transport-Security' $B/nginx/kavach.conf \
  && ok "TC-007-02 session tickets off + HSTS" || bad "TC-007-02 session tickets / HSTS"
grep -qE 'X-Forwarded-For\s+\$remote_addr' $B/nginx/kavach.conf && ! grep -q 'proxy_add_x_forwarded_for' $B/nginx/kavach.conf \
  && ok "AM-P12-TRUSTPROXY proxy overwrites X-Forwarded-For with \$remote_addr" || bad "AM-P12-TRUSTPROXY X-Forwarded-For must be \$remote_addr"

python3 - "$TMP/bundle.json" "$TMP/test.json" "$B/.env.example" docs/spec/ap-kavach/contracts/env-contract.yaml $B/docker-compose.yml $B/docker-compose.test.yml <<'PY' || fail=1
import json, re, sys, yaml
bundle, test = (json.load(open(p)) for p in sys.argv[1:3])
env_example, contract_file, *compose_files = sys.argv[3:]
fail = False
def ok(m): print("ok   " + m)
def bad(m):
    global fail; fail = True; print("FAIL " + m)
# TC-007-03 pinned images (LLD FR-007 §3.2 tags) and no :latest
PINNED = {
  "kafka": "apache/kafka:3.8.1", "minio": "kavach-demo/minio-source:RELEASE.2025-04-22T22-12-26Z", "minio-init": "kavach-demo/minio-source:RELEASE.2025-04-22T22-12-26Z",  # E-2: from-source build at the LLD tags
  "martin": "ghcr.io/maplibre/martin:v0.15.0", "kavach-proxy": "nginx:1.27-alpine",
}
for name, doc in (("bundle", bundle), ("test", test)):
    for svc, s in doc["services"].items():
        img = s.get("image", "")
        if img.endswith(":latest") or (img and ":" not in img.split("/")[-1] and not s.get("build")):
            bad(f"TC-007-03 {name}:{svc} image '{img}' is not pinned")
        if svc in PINNED and img != PINNED[svc]:
            bad(f"TC-007-03 {name}:{svc} image '{img}' != LLD tag {PINNED[svc]}")
for f in compose_files:
    if re.search(r":latest\b", open(f).read()): bad(f"TC-007-03 {f} mentions :latest")
if not fail: ok("TC-007-03 third-party images pinned to the LLD tags; no :latest")
# TC-007-04 Kafka auto-create off in both files
for name, doc in (("bundle", bundle), ("test", test)):
    v = doc["services"].get("kafka", {}).get("environment", {}).get("KAFKA_AUTO_CREATE_TOPICS_ENABLE")
    (ok if v == "false" else bad)(f"TC-007-04 {name} KAFKA_AUTO_CREATE_TOPICS_ENABLE = {v!r}")
# TC-007-05 .env.example + ${…} closure against env-contract.yaml (A-2 container variables allowed via secrets/minio-root.env)
names = {v["name"] for v in yaml.safe_load(open(contract_file))["variables"]}
A2 = {"MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD", "MINIO_KMS_SECRET_KEY"}
keys = [l.split("=", 1)[0].strip() for l in open(env_example) if re.match(r"^\s*[A-Z][A-Z0-9_]*=", l)]
miss = sorted({k for k in keys if k not in names})
(bad if miss else ok)(f"TC-007-05 .env.example keys ({len(keys)}) all in env-contract" + (f": not listed {miss}" if miss else ""))
refs = set()
for f in compose_files:
    refs |= set(re.findall(r"\$\{([A-Z][A-Z0-9_]*)", open(f).read()))
miss = sorted(r for r in refs if r not in names and r not in A2)
(bad if miss else ok)(f"TC-007-05 compose ${{…}} references ({len(refs)}) all in env-contract" + (f": not listed {miss}" if miss else ""))
# environment keys of the bundle services (stricter than TC-007-05): contract names, the Kafka KRaft literals of the
# third-party image (LLD FR-007 A-2), PORT/NODE_ENV (TRUST_PROXY is in env-contract since the E-1 amendment, 2026-12-05)
PENDING = set()
env_keys = {k for s in bundle["services"].values() for k in (s.get("environment") or {})}
odd = sorted(k for k in env_keys if k not in names and not k.startswith("KAFKA_") and k not in PENDING and k != "PLATFORM_API_HOST")
(bad if odd else ok)("bundle environment keys in env-contract (Kafka A-2 literals, PLATFORM_API_HOST of the platform-web image)" + (f": {odd}" if odd else ""))
missing_ex = sorted(r for r in refs if r not in keys)
(bad if missing_ex else ok)("every compose ${…} has an .env.example line" + (f": missing {missing_ex}" if missing_ex else ""))
sys.exit(1 if fail else 0)
PY

# bootstrap-roles.sql stays a copy of data-model/schema-roles.sql (every GRANT/REVOKE line of the copied sections)
missing=0
while IFS= read -r line; do
  grep -qxF -- "$line" docs/spec/ap-kavach/data-model/schema-roles.sql || { missing=$((missing+1)); echo "     not in schema-roles.sql: $line"; }
done < <(grep -E '^(GRANT|REVOKE) ' apps/kavach-api/scripts/bootstrap-roles.sql | grep -v 'martin_rt')
[ "$missing" = 0 ] && ok "bootstrap-roles.sql GRANT/REVOKE lines are verbatim from schema-roles.sql (martin_rt section excepted)" || bad "bootstrap-roles.sql drifted from schema-roles.sql ($missing lines)"

# secrets never tracked; ignore rules present
for p in deploy/kavach-demo/.env deploy/kavach-demo/secrets/ deploy/kavach-demo/run/ deploy/kavach-demo/tls/ deploy/tls/certs/; do
  git check-ignore -q "$p" 2>/dev/null || git check-ignore -q "${p}x" 2>/dev/null && ok "gitignored: $p" || bad "not gitignored: $p"
done
tracked=$(git ls-files deploy/kavach-demo/secrets deploy/kavach-demo/run deploy/kavach-demo/tls deploy/tls/certs deploy/kavach-demo/.env | wc -l | tr -d ' ')
[ "$tracked" = 0 ] && ok "no secret/run/TLS file tracked" || bad "$tracked secret/run/TLS file(s) tracked"
git ls-files | grep -E '\.(key|pem)$' | grep -E '^deploy/' && bad "a private key is tracked under deploy/" || ok "no *.key/*.pem tracked under deploy/"

# scripts parse
for s in $B/install.sh $B/uninstall.sh $B/gen-env.sh $B/health-report.sh $B/scripts/check-disk-encryption.sh $B/minio/init.sh deploy/tls/make-dev-cert.sh; do
  bash -n "$s" 2>/dev/null && ok "bash -n $s" || bad "bash -n $s"
done
# AM-CLOUDSQL-NOTSDB (supersedes WP-8 "Apache-only"): no TimescaleDB feature anywhere (also P19-X2's first half)
node scripts/check-no-timescale.mjs >/dev/null && ok "AM-CLOUDSQL-NOTSDB check-no-timescale" || bad "AM-CLOUDSQL-NOTSDB check-no-timescale"
grep -qx 'FROM postgres:15-bookworm' deploy/kavach-db/Dockerfile && grep -q 'postgresql-15-postgis-3 postgresql-15-pgvector' deploy/kavach-db/Dockerfile \
  && ! grep -v '^#' deploy/kavach-db/Dockerfile | grep -qiE 'timescale|shared_preload_libraries' \
  && ! grep -qiE 'timescale|shared_preload_libraries' $B/docker-compose.yml $B/docker-compose.test.yml \
  && ok "kavach-db: stock PostgreSQL 15 + PostGIS + pgvector (Cloud SQL parity; no preload library in image or bundle command)" || bad "kavach-db image is not stock PostgreSQL 15 + PostGIS + pgvector"
grep -q '"tag": "postgres:15-bookworm"' $B/image-digests.json && ok "image-digests: kavach-db base postgres:15-bookworm" || bad "image-digests kavach-db base tag"

echo "== compose-lint: $([ $fail = 0 ] && echo PASS || echo FAIL) =="
exit $fail
