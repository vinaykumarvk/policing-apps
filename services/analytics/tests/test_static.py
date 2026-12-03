"""Static guards: TC-029 (serving never opens the truth DB), env closure, no PII in log calls, DML-only SQL."""
from __future__ import annotations

import ast
import re
from pathlib import Path

PKG = Path(__file__).resolve().parents[1] / "kavach_analytics"


def _module_file(name: str) -> Path | None:
    rel = name.split(".")[1:]
    p = PKG.joinpath(*rel)
    if p.with_suffix(".py").is_file():
        return p.with_suffix(".py")
    if (p / "__init__.py").is_file():
        return p / "__init__.py"
    return None


def _imports(path: Path, modname: str) -> set[str]:
    tree = ast.parse(path.read_text())
    out = set()
    pkg_parts = modname.split(".")
    is_pkg = path.name == "__init__.py"
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out |= {a.name for a in node.names if a.name.startswith("kavach_analytics")}
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = pkg_parts[: len(pkg_parts) - node.level + (1 if is_pkg else 0)]
                target = ".".join(base + ([node.module] if node.module else []))
            else:
                target = node.module or ""
            if target.startswith("kavach_analytics"):
                out.add(target)
                for a in node.names:
                    out.add(f"{target}.{a.name}")
    return out


def _closure(root: str) -> dict[str, Path]:
    seen: dict[str, Path] = {}
    todo = [root]
    while todo:
        m = todo.pop()
        f = _module_file(m)
        if f is None or m in seen:
            continue
        seen[m] = f
        todo.extend(_imports(f, m))
    return seen


def test_tc029_serving_never_references_truth_connect():
    for root in ("kavach_analytics.app", "kavach_analytics.scheduler"):
        mods = _closure(root)
        assert "kavach_analytics.train" not in mods and "kavach_analytics.devenv" not in mods
        for m, f in mods.items():
            tree = ast.parse(f.read_text())
            names = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | \
                    {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)} | \
                    {a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names}
            if m == "kavach_analytics.db":
                continue  # the definition itself
            assert "truth_connect" not in names, f"{m} references truth_connect"
            assert "CCTNS_TRUTH_DATABASE_URL" not in f.read_text() or m == "kavach_analytics.config", m


ENV_DECLARED = {"ANALYTICS_DATABASE_URL", "CCTNS_TRUTH_DATABASE_URL", "ANALYTICS_SERVICE_TOKEN", "ANALYTICS_ARTIFACT_DIR",
                "PORT", "NODE_ENV"}


def test_only_env_contract_variables_are_read():
    pat = re.compile(r"os\.environ(?:\.get)?\(\s*['\"]([A-Z_]+)|os\.environ\[\s*['\"]([A-Z_]+)|os\.getenv\(\s*['\"]([A-Z_]+)")
    found = set()
    for p in PKG.rglob("*.py"):
        for m in pat.finditer(p.read_text()):
            found.add(next(g for g in m.groups() if g))
    assert found <= ENV_DECLARED, found - ENV_DECLARED


def test_log_calls_never_carry_person_references():
    bad = re.compile(r"log\.(?:info|warning|error|debug)\([^)]*(person_ref|personRef|name_en|mobile|uid_no)", re.S)
    for p in PKG.rglob("*.py"):
        assert not bad.search(p.read_text()), p


def test_service_sql_is_dml_only():
    ddl = re.compile(r"\b(CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE)\s+(TABLE|SCHEMA|ROLE|INDEX|VIEW|DATABASE|FUNCTION|EXTENSION)\b", re.I)
    for p in PKG.rglob("*.py"):
        if p.name == "devenv.py":
            continue  # throwaway local containers only (superuser bootstrap of a fresh test database)
        assert not ddl.search(p.read_text()), p


def test_model_status_is_never_set_by_fr010_code():
    for p in PKG.rglob("*.py"):
        t = p.read_text()
        assert not re.search(r"SET\s+status\s*=", t, re.I), p
        assert not re.search(r"UPDATE\s+kavach\.model_version", t, re.I), p
        for ins in re.findall(r"INSERT INTO kavach\.model_version.*?RETURNING", t, re.S):
            assert "'CANDIDATE'" in ins and not re.search(r"'(APPROVED|REJECTED|RETIRED)'", ins), p
