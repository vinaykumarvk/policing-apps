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
entries["error-taxonomy.yaml"] = et["errors"] + et["envelopes"] + [et["db_exception_mapping"], et["platform_envelope_mapping"]]
entries["testing-contract.yaml"] = [tc["harness"], tc["e2e_config"]] + tc["global_gates"] + tc["suites"]
entries["env-contract.yaml"] = env["variables"] + [env["authority"]]
entries["shared-utilities.yaml"] = su["utilities"]
entries["dependency-register.yaml"] = [dr["licence_policy"]] + dr["dependencies"]
entries["nfr-thresholds.yaml"] = nfr["nfrs"] + nfr["accuracy_and_capacity"] + nfr["model_thresholds"]["models"]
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
# ── 6. closure: states used in api exist in state-machines ──
machines = {m["id"]: m for m in sm["machines"]}
by_entity = {"ai_output": "SM-AI-OUTPUT", "recommendation": "SM-RECOMMENDATION", "model_version": "SM-MODEL-VERSION",
             "evaluation_run": "SM-EVALUATION-RUN", "user_posting": "SM-USER-POSTING", "alert": "SM-ALERT"}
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

# ── report ──
for name in FILES:
    print(f"{name:28s} {counts[name]:4d} entries")
print(f"operations: {len(ops)}; auth rows: {len(rows)}; error codes: {len(codes)}; state machines: {len(machines)}; env vars: {len(env_names)}")
print(f"env vars found in architecture/requirements: {sorted(t for t in expanded if t not in not_env)}")
if errors:
    print(f"\nFAIL — {len(errors)} problem(s):")
    print("\n".join(f"  - {e}" for e in errors))
    sys.exit(1)
print("\nPASS — all closure checks hold")
