#!/usr/bin/env python3
"""Oracle-owned static scan: every data path of an external app goes through its one scope helper (D-P6-4, D-P6-7).
  _scope_scan.py iqw <repo>        every non-test *.py at the repo root (and routers/) that registers routes and reads
                                   the database (plus cases.py and senior_dashboard.py) must import scope.py and call
                                   is_within_scope / scope_clause
  _scope_scan.py knowledge <repo>  every non-test apps/api/src/**/*.ts with SQL over document or chunk must call
                                   documentScopeClause (apps/api/src/scope/document-scope.ts)
A file may opt out with a line comment `scope-exempt: <reason of 20+ characters>`; exemptions are printed."""
import os, re, sys

app, repo = sys.argv[1], sys.argv[2]
EXEMPT = re.compile(r"scope-exempt:\s*(.{20,})")
bad, ok, exempt = [], [], []
def rel(p): return os.path.relpath(p, repo)
if app == "iqw":
    helper = os.path.join(repo, "scope.py")
    if not os.path.isfile(helper): print("       scope.py missing at the repo root"); sys.exit(1)
    src = open(helper).read()
    for fn in ("is_within_scope", "scope_clause"):
        if not re.search(rf"^def {fn}\(", src, re.M): bad.append(f"scope.py does not define {fn}()")
    REQUIRED = {"cases.py", "senior_dashboard.py"}  # the two modules that scope locally today (baseline_facts.iqw)
    files = [os.path.join(repo, f) for f in os.listdir(repo) if f.endswith(".py")]
    rdir = os.path.join(repo, "routers")
    if os.path.isdir(rdir): files += [os.path.join(rdir, f) for f in os.listdir(rdir) if f.endswith(".py")]
    for f in sorted(files):
        b = os.path.basename(f)
        if b.startswith("test_") or b in ("scope.py", "migrations.py", "models.py", "conftest.py"): continue
        t = open(f, encoding="utf-8", errors="replace").read()
        routes = re.search(r"@(app|router|[a-z_]*router)\.(get|post|put|patch|delete|api_route)\(", t)
        reads = re.search(r"\bselect\(|\.execute\(|\.query\(|\bsa\.text\(|\btext\(\s*[\"'](?:\s*)(SELECT|WITH)", t, re.I)
        if not ((routes and reads) or b in REQUIRED): continue
        m = EXEMPT.search(t)
        if m: exempt.append(f"{rel(f)}: {m.group(1).strip()}"); continue
        imp = re.search(r"^\s*(from\s+scope\s+import|import\s+scope\b)", t, re.M)
        call = re.search(r"\b(is_within_scope|scope_clause)\(", t)
        (ok if imp and call else bad).append(rel(f) + ("" if imp and call else ": routes read the database without scope.py"))
else:
    helper = os.path.join(repo, "apps/api/src/scope/document-scope.ts")
    if not os.path.isfile(helper) or not re.search(r"export\s+function\s+documentScopeClause\b", open(helper).read()):
        print("       apps/api/src/scope/document-scope.ts must export function documentScopeClause"); sys.exit(1)
    sql = re.compile(r"\b(FROM|JOIN)\s+(document|chunk)\b(?!_)", re.I)
    for root, dirs, names in os.walk(os.path.join(repo, "apps/api/src")):
        dirs[:] = [d for d in dirs if d not in ("__tests__", "migrations", "node_modules", "dist")]
        for n in names:
            if not n.endswith(".ts") or ".test." in n: continue
            f = os.path.join(root, n)
            if os.path.abspath(f) == os.path.abspath(helper): continue
            t = open(f, encoding="utf-8", errors="replace").read()
            if not sql.search(t): continue
            m = EXEMPT.search(t)
            if m: exempt.append(f"{rel(f)}: {m.group(1).strip()}"); continue
            (ok if "documentScopeClause" in t else bad).append(rel(f) + ("" if "documentScopeClause" in t else ": SQL over document/chunk without documentScopeClause"))
for x in ok: print(f"  ok   scoped data path: {x}")
for x in exempt: print(f"  ok   scope-exempt (reported): {x}")
for x in bad: print(f"  RED  {x}")
if not ok: print("  RED  no scoped data path found"); sys.exit(1)
sys.exit(1 if bad else 0)
