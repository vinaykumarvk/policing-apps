#!/usr/bin/env python3
"""Oracle-owned invariants of an external repo's platform-conformance.yaml (checks/kit-contract.md section 2).
The kit proves the service matches its manifest; these rules stop a manifest from describing something trivial or
something other than the repo's own image.  usage: _manifest_check.py <iqw|knowledge> <manifest>"""
import sys, yaml

svc, path = sys.argv[1], sys.argv[2]
probs = []
try:
    m = yaml.safe_load(open(path))
except Exception as e:  # noqa: BLE001
    print(f"       manifest unreadable: {e}"); sys.exit(1)
def p(msg): probs.append(msg)
if m.get("kit_manifest") != 1: p("kit_manifest must be 1")
if m.get("service") != svc or m.get("audience") != svc: p(f"service and audience must both be {svc}")
if m.get("tenant") != "ap": p("tenant must be ap")
if m.get("kit_host") != "kit": p("kit_host must be kit (contract section 2)")
start = (m.get("start") or {}).get("command", "")
if start.count("docker run") != 1 or "${SERVICE_IMAGE}" not in start: p("start.command must be exactly one 'docker run ... ${SERVICE_IMAGE}' (the oracle-built image)")
if "--add-host=kit:host-gateway" not in start: p("start.command must pass --add-host=kit:host-gateway")
env = (m.get("start") or {}).get("env") or {}
if any(k.endswith("DATABASE_URL") and k != "DATABASE_URL" for k in env): p("start.env carries another *DATABASE_URL")
for k, v in env.items():
    if isinstance(v, str) and k.upper().endswith(("SECRET", "PASSWORD", "KEY")) and v and "${" not in v and not v.startswith("test-"):
        p(f"start.env {k} holds a literal secret (use a test- prefixed throwaway value)")
db = m.get("database") or {}
if db.get("url_env") != "DATABASE_URL": p("database.url_env must be DATABASE_URL")
for k in ("url", "stop_command", "start_command"):
    if not db.get(k): p(f"database.{k} missing")
tok = m.get("token") or {}
if not tok.get("nodes"): p("token.nodes must be non-empty")
sc = m.get("scope") or {}
cases = {c.get("name"): c for c in sc.get("cases") or []}
if sorted(cases) != ["district", "other", "state", "station"]: p("scope.cases must be exactly station, district, state, other")
elif not sc.get("request") or not sc.get("ids"): p("scope.request and scope.ids required")
else:
    S = {k: set(map(str, cases[k].get("expect_ids") or [])) for k in cases}
    N = {k: list(cases[k].get("nodes") or []) for k in cases}
    within = lambda n, ps: any(n == q or n.startswith(q + ".") for q in ps)
    if any(len(N[k]) != 1 for k in N): p("each scope case has exactly one node")
    else:
        st, di, sa, ot = N["station"][0], N["district"][0], N["state"][0], N["other"][0]
        if sa != "ap": p("state node must be ap")
        if not within(st, [di]) or st == di: p("station node must descend from the district node")
        if not within(di, [sa]) or di == sa: p("district node must descend from the state node")
        if within(ot, [di]) or within(di, [ot]) or within(st, [ot]): p("other node must be outside the district")
        if ot.count(".") != di.count("."): p("other node must be another district (same depth as the district node)")
    common = S["station"] & S["district"] & S["state"] & S["other"]
    if svc == "iqw":
        if S["other"]: p("iqw: other must expect no ids (another district sees none of these records)")
    else:
        if not common: p("knowledge: at least one reference document must be visible to every case (OD-2)")
        if S["other"] != common: p("knowledge: other must expect exactly the reference documents")
    if not (S["station"] - common): p("station must see at least one scoped record")
    if not (S["station"] < S["district"] < S["state"]): p("expect_ids must grow strictly: station < district < state")
    if (S["district"] - common) & (S["other"] - common): p("other overlaps the district's scoped records")
    if not sc.get("node_field"): p("scope.node_field required (the P6-09 journey checks every record's node)")
au = m.get("audit") or {}
if not au.get("action") or not au.get("denied"): p("audit.action and audit.denied required")
if "audit.event.v1" not in ((m.get("events") or {}).get("topics") or []): p("events.topics must include audit.event.v1")
ss = m.get("static_scan") or {}
if ss.get("root", ".") not in (".", "./") or ss.get("exclude"): p("static_scan must scan the whole repo (root ., no exclude)")
for x in probs: print(f"       {svc} manifest: {x}")
sys.exit(1 if probs else 0)
