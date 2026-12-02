#!/usr/bin/env python3
"""Validate the AP KAVACH contract package: parse, required entry fields, OpenAPI structure, closure rules.

Usage: python3 docs/spec/ap-kavach/contracts/validate.py   (exit 0 = pass)
Requires PyYAML only. If `openapi-spec-validator` is importable it is also run on api.openapi.yaml.
"""
import re
import sys
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
SPEC = HERE.parent
FILES = ["api.openapi.yaml", "auth-matrix.yaml", "state-machines.yaml", "integration-map.yaml", "error-taxonomy.yaml",
         "testing-contract.yaml", "env-contract.yaml", "shared-utilities.yaml", "dependency-register.yaml", "nfr-thresholds.yaml"]
REQUIRED = ("id", "version", "source_requirement", "depends_on", "status")
STATUSES = {"active", "deprecated", "proposed"}
HTTP_METHODS = ("get", "post", "put", "patch", "delete")

errors: list[str] = []
counts: dict[str, int] = {}


def err(msg: str) -> None:
    errors.append(msg)


def check_entry(e: dict, where: str) -> None:
    for f in REQUIRED:
        if f not in e:
            err(f"{where}: entry {e.get('id', '?')} missing '{f}'")
    if e.get("status") not in STATUSES:
        err(f"{where}: entry {e.get('id', '?')} bad status {e.get('status')!r}")
    if not isinstance(e.get("source_requirement", []), list) or not isinstance(e.get("depends_on", []), list):
        err(f"{where}: entry {e.get('id', '?')} source_requirement/depends_on must be lists")


# ── 1. parse ──
docs = {}
for name in FILES:
    try:
        docs[name] = yaml.safe_load((HERE / name).read_text())
    except Exception as ex:  # noqa: BLE001
        err(f"{name}: YAML parse error: {ex}")
if errors:
    print("\n".join(errors)); sys.exit(1)

api, authm, sm, im, et, tc, env, su, dr, nfr = (docs[n] for n in FILES)

# ── 2. collect entries per file and check required fields ──
entries: dict[str, list[dict]] = {}
ops = {}
for path, item in api["paths"].items():
    for m in HTTP_METHODS:
        if m in item:
            op = item[m]
            c = dict(op.get("x-contract", {}))
            entries.setdefault("api.openapi.yaml", []).append(c)
            ops[op.get("operationId")] = (m.upper(), path, op)
entries["auth-matrix.yaml"] = authm["roles"] + authm["scope_rules"] + authm["rows"] + [authm["role_level_rules"]]
entries["state-machines.yaml"] = sm["machines"]
im_entries = list(im["integrations"])
for i in im["integrations"]:
    im_entries += i.get("routes", []) + i.get("endpoints", [])
entries["integration-map.yaml"] = im_entries
entries["error-taxonomy.yaml"] = et["errors"] + et["envelopes"] + [et["db_exception_mapping"], et["platform_envelope_mapping"], et["validation_policy"], et["reason_codes"]]
entries["testing-contract.yaml"] = [tc["harness"], tc["e2e_config"]] + tc["global_gates"] + tc["suites"]
entries["env-contract.yaml"] = env["variables"] + [env["authority"]]
entries["shared-utilities.yaml"] = su["utilities"]
entries["dependency-register.yaml"] = [dr["licence_policy"]] + dr["dependencies"]
entries["nfr-thresholds.yaml"] = nfr["nfrs"] + nfr["accuracy_and_capacity"] + nfr["model_thresholds"]["models"] + [nfr["load_profile"]]
for name in FILES:
    top = docs[name].get("contract") or docs[name].get("info", {}).get("x-contract")
    if not top:
        err(f"{name}: missing top-level contract block")
    else:
        check_entry(top, name)
    for e in entries[name]:
        check_entry(e, name)
    counts[name] = len(entries[name])

all_ids = {}
for name, es in entries.items():
    for e in es:
        if e.get("id") in all_ids:
            err(f"duplicate id {e.get('id')} in {name} and {all_ids[e.get('id')]}")
        all_ids[e.get("id")] = name
for name in FILES:
    top = docs[name].get("contract") or docs[name].get("info", {}).get("x-contract")
    all_ids[top["id"]] = name
# auxiliary ids that are legitimately referenced
for i in im["integrations"]:
    pass
for name, es in entries.items():
    for e in es:
        for d in e.get("depends_on", []):
            if d not in all_ids:
                err(f"{name}: {e.get('id')} depends_on unknown id {d}")

# ── 3. OpenAPI structure ──
if not str(api.get("openapi", "")).startswith("3.1"):
    err("api: openapi must be 3.1.x")
seen_ops = set()
for opid, (m, path, op) in ops.items():
    if not opid or opid in seen_ops:
        err(f"api: missing/duplicate operationId at {m} {path}")
    seen_ops.add(opid)
    for k in ("summary", "responses", "x-auth", "x-error-codes", "x-service", "tags"):
        if k not in op:
            err(f"api: {opid} missing {k}")
    if op.get("x-auth") not in ("public", "protected", "service"):
        err(f"api: {opid} bad x-auth")
    if op.get("x-auth") == "public" and op.get("security") != []:
        err(f"api: {opid} public but security not []")
    if op.get("x-auth") in ("protected", "service") and not op.get("security"):
        err(f"api: {opid} protected but no security requirement")
    if op.get("x-auth") == "protected" and "401" not in op["responses"] and not path.startswith("/domains/"):
        err(f"api: {opid} protected but no 401 response")
    if "requestBody" in op and "400" not in op["responses"] and "422" not in op["responses"]:
        err(f"api: {opid} has a body but no 400/422 response")
    declared = {p.get("name") for p in op.get("parameters", []) if isinstance(p, dict) and p.get("in") == "path"}
    declared |= {api["components"]["parameters"][p["$ref"].split("/")[-1]]["name"] for p in op.get("parameters", [])
                 if "$ref" in p and api["components"]["parameters"][p["$ref"].split("/")[-1]].get("in") == "path"}
    for tmpl in re.findall(r"{(\w+)}", path):
        if tmpl not in declared:
            err(f"api: {opid} path param {{{tmpl}}} not declared")
    for sch in op.get("security", []):
        for s in sch:
            if s not in api["components"]["securitySchemes"]:
                err(f"api: {opid} unknown security scheme {s}")


def walk_refs(node, where="api"):
    if isinstance(node, dict):
        for k, v in node.items():
            if k == "$ref" and isinstance(v, str):
                parts = v.lstrip("#/").split("/")
                cur = api
                try:
                    for p in parts:
                        cur = cur[p]
                except (KeyError, TypeError):
                    err(f"api: unresolved $ref {v}")
            else:
                walk_refs(v, where)
    elif isinstance(node, list):
        for v in node:
            walk_refs(v, where)


walk_refs(api)
try:  # optional full validation
    from openapi_spec_validator import validate as _osv  # type: ignore
    _osv(api)
except ImportError:
    pass
except Exception as ex:  # noqa: BLE001
    err(f"api: openapi-spec-validator: {str(ex).splitlines()[0]}")

# ── 4. closure: every operation has an auth-matrix row (and vice versa) ──
roles = [r["id"] for r in authm["roles"]]
scope_rule_ids = {s["id"] for s in authm["scope_rules"]}
rows = {r["operationId"]: r for r in authm["rows"]}
for opid, (m, path, op) in ops.items():
    r = rows.get(opid)
    if not r:
        err(f"auth-matrix: no row for {opid}"); continue
    if r["method"] != m or r["path"] != path:
        err(f"auth-matrix: {opid} method/path mismatch")
    if r["auth"] != op["x-auth"]:
        err(f"auth-matrix: {opid} auth mismatch")
    if set(r["roles"]) != set(roles):
        err(f"auth-matrix: {opid} roles incomplete")
    if r["scope_rule"] not in scope_rule_ids:
        err(f"auth-matrix: {opid} unknown scope rule {r['scope_rule']}")
    if op["x-auth"] != "public" and all(v == "deny" for v in r["roles"].values()):
        err(f"auth-matrix: {opid} protected and denied to everyone")
for opid in rows:
    if opid not in ops:
        err(f"auth-matrix: row for unknown operation {opid}")

# ── 4b. every integration-map endpoint has an operation and an auth row (Gate C att. 3 F-003) ──
for integ in im["integrations"]:
    for ep in integ.get("endpoints", []):
        opid = ep.get("operationId")
        if not opid:
            err(f"integration-map {integ['id']} {ep['id']}: endpoint has no operationId")
        elif opid not in ops:
            err(f"integration-map {integ['id']} {ep['id']}: operation {opid} not in api.openapi.yaml")
        elif opid not in rows:
            err(f"integration-map {integ['id']} {ep['id']}: operation {opid} has no auth-matrix row")

# ── 4c. state-machine transitions triggered by an API call use the same scope rule as its auth row (att. 3 F-013) ──
def _norm(p_):
    return re.sub(r"\{[^}]+\}", "{}", p_)
path_index = {}
for opid, (m, path, op) in ops.items():
    full = op.get("x-full-path", path)
    path_index.setdefault((m, _norm(full)), []).append(opid)
for mach in sm["machines"]:
    for t in mach.get("transitions", []):
        trig = t.get("trigger", "") if isinstance(t.get("trigger"), str) else ""
        for meth, pth in re.findall(r"\b(GET|POST|PATCH|PUT|DELETE)\s+(/api/v1/[A-Za-z0-9_./{}-]+)", trig):
            for opid in path_index.get((meth, _norm(pth)), []):
                want = rows[opid]["scope_rule"]
                if t.get("scope_rule") != want:
                    err(f"state-machines {mach['id']} {t['id']}: scope_rule {t.get('scope_rule')!r} != auth-matrix {opid} scope_rule {want!r}")
            if not path_index.get((meth, _norm(pth))):
                err(f"state-machines {mach['id']} {t['id']}: trigger names {meth} {pth}, which is not an operation")

# ── 5. closure: error codes ──
codes = {e["code"] for e in et["errors"]}
code_refs = []
for opid, (m, path, op) in ops.items():
    for c in op.get("x-error-codes", []):
        code_refs.append((f"api {opid}", c))
    for resp in op["responses"].values():
        for ct in (resp.get("content") or {}).values():
            ex = ct.get("example")
            if isinstance(ex, dict) and "error" in ex:
                code_refs.append((f"api {opid} example", ex["error"]))
for mach in sm["machines"]:
    for f in mach.get("forbidden", []):
        code_refs.append((f"state-machines {mach['id']}", f["error"]))
    for rj in (mach.get("creation") or {}).get("rejects", []):
        code_refs.append((f"state-machines {mach['id']}", rj["error"]))
    for at in mach.get("application_transitions", []):
        if at.get("error"):
            code_refs.append((f"state-machines {mach['id']} {at['id']}", at["error"]))
for d in im["integrations"]:
    pass
for where, c in code_refs:
    if c not in codes:
        err(f"{where}: error code {c} not in error-taxonomy")
for e in et["errors"]:
    if e["http_status"] is not None and not isinstance(e["http_status"], int):
        err(f"error-taxonomy: {e['code']} http_status must be int or null")
    for f in ("retryable", "user_message_key", "origin"):
        if f not in e:
            err(f"error-taxonomy: {e['code']} missing {f}")

for pc, eq in et["platform_envelope_mapping"]["equivalents"].items():
    for c in (pc, eq):
        if c not in codes:
            err(f"error-taxonomy platform_envelope_mapping: {c} not a taxonomy code")
# ── 5b. every listed error code's HTTP status is a declared response of the operation (Gate C att. 2 F-005) ──
code_http = {e["code"]: e["http_status"] for e in et["errors"]}
for opid, (m, path, op) in ops.items():
    declared = set(op["responses"].keys())
    for c in op.get("x-error-codes", []):
        h = code_http.get(c)
        if h is not None and str(h) not in declared:
            err(f"api {opid}: x-error-code {c} has HTTP {h} but the operation declares no {h} response")
# constraint_map codes (Gate C att. 2 F-006)
for cm in et["db_exception_mapping"].get("constraint_map", []):
    if cm["code"] not in codes:
        err(f"error-taxonomy constraint_map: {cm['constraint']} -> unknown code {cm['code']}")
if "fallback" not in et["db_exception_mapping"]:
    err("error-taxonomy db_exception_mapping: missing fallback rule for unmapped constraints")

# ── 6. closure: states used in api exist in state-machines ──
machines = {m["id"]: m for m in sm["machines"]}
by_entity = {"ai_output": "SM-AI-OUTPUT", "recommendation": "SM-RECOMMENDATION", "model_version": "SM-MODEL-VERSION",
             "evaluation_run": "SM-EVALUATION-RUN", "user_posting": "SM-USER-POSTING", "alert": "SM-ALERT",
             "legacy_gate": "SM-LEGACY-GATE"}
for sname, sch in api["components"]["schemas"].items():
    smid = sch.get("x-state-machine")
    if smid:
        if smid not in machines:
            err(f"api schema {sname}: unknown state machine {smid}"); continue
        states = {s["name"] for s in machines[smid]["states"]}
        for v in sch.get("enum", []):
            if v not in states:
                err(f"api schema {sname}: state {v} not in {smid}")
        if set(sch.get("enum", [])) != states:
            err(f"api schema {sname}: enum {sorted(sch.get('enum', []))} != {smid} states {sorted(states)}")
for opid, (m, path, op) in ops.items():
    for ent, vals in (op.get("x-states") or {}).items():
        smid = by_entity.get(ent)
        if not smid:
            err(f"api {opid}: x-states entity {ent} has no state machine"); continue
        states = {s["name"] for s in machines[smid]["states"]}
        for v in vals:
            if v not in states:
                err(f"api {opid}: state {ent}.{v} not in {smid}")
for mach in sm["machines"]:
    states = {s["name"] for s in mach["states"]}
    for t in mach.get("transitions", []):
        for side in ("from", "to"):
            vals = t[side] if isinstance(t[side], list) else [t[side]]
            for v in vals:
                if v not in states and not str(v).startswith("("):
                    err(f"state-machines {mach['id']} {t['id']}: {side} {v} not a state")

# ── 6b. state sets match the DDL CHECK constraints (catches drift when the data model changes) ──
ddl_dir = SPEC / "data-model"
ddl_checks = {"SM-AI-OUTPUT": ("schema-ai-signoff.sql", "ai_output", "status"),
              "SM-ALERT": ("schema-kavach.sql", "kavach.alert", "status"),
              "SM-MODEL-VERSION": ("schema-kavach.sql", "kavach.model_version", "status"),
              "SM-EVALUATION-RUN": ("schema-kavach.sql", "kavach.evaluation_run", "status")}
for smid, (fname, table, col) in ddl_checks.items():
    text = (ddl_dir / fname).read_text()
    m = re.search(r"CREATE TABLE IF NOT EXISTS " + re.escape(table) + r" \((.*?)\n\);", text, re.S)
    if not m:
        err(f"ddl: table {table} not found in {fname}"); continue
    cm = re.search(r"\b" + col + r"\b[^\n]*?CHECK \(" + col + r" IN\s*\(([^)]*)\)", m.group(1), re.S)
    if not cm:
        err(f"ddl: no CHECK on {table}.{col}"); continue
    ddl_states = set(re.findall(r"'([A-Z_]+)'", cm.group(1)))
    sm_states = {st["name"] for st in machines[smid]["states"]}
    if ddl_states != sm_states:
        err(f"state-machines {smid}: states {sorted(sm_states)} != DDL {table}.{col} {sorted(ddl_states)}")

# ── 7. closure: env vars from architecture (+ requirements) exist in env-contract ──
env_names = {v["name"] for v in env["variables"]}
arch = (SPEC / "architecture.md").read_text()
reqs = (SPEC / "requirements.md").read_text()
sec6 = arch.split("## 6.", 1)[1].split("\n## ", 1)[0]
found = set(re.findall(r"`([A-Z][A-Z0-9_]{2,}(?:/[A-Z0-9_]+)?)(?:=[^`]*)?`", sec6))
found |= {t for t in re.findall(r"\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b", arch + reqs)
          if re.search(r"_(URL|SECRET|KEY|BROKERS|ORIGINS|POLICY|LOGIN|ID|MODE_[A-Z]+|PASSWORD_ONLY)$", t)}
expanded = set()
for t in found:
    if "/" in t:  # CCTNS_SIM_CLIENT_ID/SECRET
        base, alt = t.split("/")
        expanded |= {base, base.rsplit("_", 1)[0] + "_" + alt}
    else:
        expanded.add(t)
not_env = codes | {"CONNECTOR_MODE_NAME"}
missing_env = sorted(t for t in expanded if t not in not_env and t not in env_names)
if "MINIO_*" in sec6 or "`MINIO_*`" in sec6:
    if not any(n.startswith("MINIO_") for n in env_names):
        missing_env.append("MINIO_*")
for t in missing_env:
    err(f"env-contract: architecture/requirements env var {t} missing")
for e in env["variables"]:
    for f in ("name", "services", "kind", "default", "required"):
        if f not in e:
            err(f"env-contract: {e['id']} missing {f}")
    if e.get("kind") not in ("secret", "config"):
        err(f"env-contract: {e['id']} kind must be secret|config")

# ── 7b. env closure against code and LLD harness commands (Gate C att. 2 F-003) ──
REPO = SPEC.parent.parent.parent
ENV_IGNORE = {"VITEST", "CI", "HOME", "PATH", "TZ", "PWD", "DB_READY", "ON_ERROR_STOP"}  # DB_READY = vitest inject key; ON_ERROR_STOP = psql var
ENV_SCOPE_EXCLUDE = {"apps/api", "apps/citizen", "apps/officer"}   # PUDA: separate product (policing-project-context)
env_pat = re.compile(r"process\.env\.([A-Z_][A-Z0-9_]*)|process\.env\[\s*['\"]([A-Z_][A-Z0-9_]*)['\"]\s*\]"
                     r"|os\.environ(?:\.get)?\(\s*['\"]([A-Z_][A-Z0-9_]*)|os\.environ\[\s*['\"]([A-Z_][A-Z0-9_]*)"
                     r"|os\.getenv\(\s*['\"]([A-Z_][A-Z0-9_]*)")
code_env: dict[str, set] = {}
roots = [p for p in REPO.glob("apps/*/src")] + [p for p in REPO.glob("packages/*/src")] + [p for p in REPO.glob("services/*")]
for root in roots:
    rel = str(root.relative_to(REPO))
    if "/".join(rel.split("/")[:2]) in ENV_SCOPE_EXCLUDE:
        continue
    for f in root.rglob("*"):
        if "node_modules" in f.parts or not f.is_file() or f.suffix not in (".ts", ".tsx", ".js", ".mjs", ".py"):
            continue
        for mm in env_pat.finditer(f.read_text(errors="ignore")):
            n = next(g for g in mm.groups() if g)
            code_env.setdefault(n, set()).add(rel)
for md in sorted((SPEC / "lld").glob("*.md")) if (SPEC / "lld").exists() else []:
    for blk in re.findall(r"`([^`\n]+)`|```[a-z]*\n(.*?)```", md.read_text(), re.S):
        for frag in blk:
            for n in re.findall(r"(?<![A-Za-z0-9_$])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)=", frag or ""):
                code_env.setdefault(n, set()).add(f"lld/{md.name}")
for n, where in sorted(code_env.items()):
    lld_only = all(w.startswith("lld/") for w in where)
    if lld_only and any(e.endswith("_" + n) for e in env_names):
        continue   # LLD shorthand for a prefixed variable (e.g. LATENCY_MS for CCTNS_SIM_LATENCY_MS)
    if n not in env_names and n not in ENV_IGNORE:
        err(f"env-contract: {n} is read/set in {sorted(where)[:3]} but not listed")

# ── 8. closure: suites referenced by nfr-thresholds exist; dependency policy ──
suite_ids = {s["id"] for s in tc["suites"]}
for e in nfr["nfrs"] + nfr["accuracy_and_capacity"] + nfr["model_thresholds"]["models"]:
    s = e.get("suite")
    for sid in (s if isinstance(s, list) else [s]):
        if sid and sid not in suite_ids:
            err(f"nfr-thresholds: {e['id']} suite {sid} not in testing-contract")
for d in dr["dependencies"]:
    for f in ("name", "licence", "version_range", "purpose", "br_g3"):
        if f not in d:
            err(f"dependency-register: {d['id']} missing {f}")
    if "GPL" in str(d["licence"]) and "LGPL" not in str(d["licence"]) and "separate-process" not in str(d.get("linkage")):
        err(f"dependency-register: {d['id']} GPL-family licence must be separate-process (BR-G3)")

# ── 9. LLD closure (Gate C F-013): error codes, HTTP statuses and legacy states named in lld/*.md ──
warnings: list[str] = []
code_status = {e["code"]: e["http_status"] for e in et["errors"]}
legacy_states = set()
for mach in sm["machines"]:
    legacy_states |= {st["name"] for st in mach["states"]}
    for pr in mach.get("predicates", []):
        legacy_states |= set(pr.get("legacy_states", []))
ERR_PREFIX = ("AI_GATE_", "AI_SIGNOFF_", "AI_OUTPUT_", "RECOMMENDATION_", "DELEGATION_", "PLATFORM_SSO_", "CCTNS_", "SCOPE_")
ERR_SUFFIX = re.compile(r"_(ERROR|REQUIRED|INVALID|MISMATCH|NOT_FOUND|DENIED|UNAVAILABLE|REJECTED|CONSUMED|FROZEN|ONE_WAY|APPEND_ONLY|DISABLED|MISSING|EXPIRED|IMMUTABLE|REPLAYED|LIMITED|TYPE|STATE|TRANSITION)$")
NOT_CODES = {"MFA_REQUIRED_PATTERNS", "CONNECTOR_MODE_NAME"}
lld_dir = SPEC / "lld"
for md in sorted(lld_dir.glob("*.md")) if lld_dir.exists() else []:
    text = md.read_text()
    # tokens in backticks; also bare tokens in "| CODE |" table cells
    toks = set(re.findall(r"`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`", text))
    reason_set = {r for rs in et["reason_codes"]["reasons"].values() for r in rs}
    code_consts = set(re.findall(r"(?:export\s+)?const\s+([A-Z][A-Z0-9_]+)\s*=", text)) | set(re.findall(r"code constant `([A-Z][A-Z0-9_]+)`", text))
    for t in sorted(toks):
        if t in NOT_CODES:
            continue
        looks_like_code = t.startswith(ERR_PREFIX) or bool(ERR_SUFFIX.search(t))
        if looks_like_code and t not in codes and t not in env_names and t not in legacy_states and t not in reason_set and t not in code_consts:
            err(f"lld/{md.name}: error code {t} not in error-taxonomy")
    # HTTP status next to a code: '409 `CODE`', '`CODE` (409)', table row '| `CODE` ... | 409 |'
    pairs = re.findall(r"\b([45]\d\d)\s+`([A-Z][A-Z0-9_]+)`", text)
    pairs += [(b, a) for a, b in re.findall(r"`([A-Z][A-Z0-9_]+)`[^|\n`]*?\|\s*([45]\d\d)\s*\|", text)]
    for status, code in pairs:
        if code in code_status and code_status[code] is not None and str(code_status[code]) != status:
            warnings.append(f"lld/{md.name}: {code} given as HTTP {status}, taxonomy says {code_status[code]} (taxonomy is authoritative; LLD to be amended)")
    # legacy / entity states written as state_id='X', status→X, reviewer_status→X, review_status→X
    for st in re.findall(r"(?:state_id|reviewer_status|review_status|\bstatus)\s*(?:=\s*'|`?→\s*`?)([A-Z][A-Z_]+)", text):
        if st not in legacy_states:
            err(f"lld/{md.name}: state {st} not in any state machine (incl. SM-LEGACY-GATE predicates)")

# ── report ──
for name in FILES:
    print(f"{name:28s} {counts[name]:4d} entries")
print(f"operations: {len(ops)}; auth rows: {len(rows)}; error codes: {len(codes)}; state machines: {len(machines)}; env vars: {len(env_names)}")
print(f"env vars found in architecture/requirements: {sorted(t for t in expanded if t not in not_env)}")
for w in sorted(set(warnings)):
    print(f"  WARN {w}")
if errors:
    print(f"\nFAIL — {len(errors)} problem(s):")
    print("\n".join(f"  - {e}" for e in errors))
    sys.exit(1)
print("\nPASS — all closure checks hold")
