"""Throwaway LOCAL databases for the offline CLIs and the DB test suite (TH-DB-READY; the P03 local-fallback pattern).

Used only when ANALYTICS_DATABASE_URL / CCTNS_TRUTH_DATABASE_URL are not set and NODE_ENV is not "production".
Two fresh kavach-db:pg15 containers on 127.0.0.1 (names `p15-analytics-<tag>-kavach|cctns`, ports 575xx):
  kavach    database `kavach`, built the deployed way — superuser extensions + schemas, DBA bootstrap
            (deploy/db-roles/bootstrap.sql: kavach_migrator owns; logins kavach_api / kavach_worker / kavach_analytics),
            then the real migrate runner (api-core entry point + apps/kavach-api/src/migration-manifest.ts) as kavach_migrator and, optionally, the
            station scope (apps/kavach-api/scripts/load-station-scope.ts) as kavach_worker;
  cctns     database `cctns_sim` — apps/cctns-simulator/scripts/bootstrap-roles.sql, migrate as cctns_sim_migrator,
            then the FR-002 generator (seed 42, train profile) as the owner.
Logins handed to the caller: kavach_analytics on `kavach` (ANALYTICS_DATABASE_URL) and kavach_analytics (member of
kavach_eval only) on `cctns_sim` (CCTNS_TRUTH_DATABASE_URL). Every password is generated per run and lives only in the
containers and this process; nothing is written to disk or logged. Containers are removed with their volumes.
Safety: refuses NODE_ENV=production and binds 127.0.0.1 only.
"""
from __future__ import annotations

import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

import psycopg

# repository root in a source checkout; in the image (/app/kavach_analytics) there is no repository and the local
# throwaway-database helpers are unusable anyway, so fall back to the package's parent instead of an import-time IndexError
_PARENTS = Path(__file__).resolve().parents
REPO = _PARENTS[3] if len(_PARENTS) > 3 else _PARENTS[-1]
IMAGE = "kavach-db:pg15"
PORTS = {"dev": (57510, 57511), "test": (57520, 57521), "train": (57530, 57531),
         # FR-013 (P17): the evaluation CLI's local fallback and the evaluation DB suite
         "eval": (57710, 57711), "evaltest": (57720, 57721), "eval45": (57712, 57713), "design": (57740, 57741),
         # FR-014 (P18): the AN-005 DB cases of tests/test_recommend.py (kavach DB only; no FIRs generated)
         "reco": (57810, 57811)}
NAME_PREFIX = {"eval": "p17-analytics-eval", "evaltest": "p17-analytics-test", "eval45": "p17-analytics-eval45",
               "design": "p17-analytics-design",
               "reco": "p18-analytics-reco"}


def _say(msg: str) -> None:
    print(f"[devenv] {msg}", file=sys.stderr, flush=True)


def _run(cmd: list[str], env: dict | None = None, input_text: str | None = None, quiet: bool = True) -> str:
    r = subprocess.run(cmd, cwd=REPO, env=env, input=input_text, text=True, capture_output=True)
    if r.returncode != 0:
        tail = "\n".join((r.stdout + "\n" + r.stderr).strip().splitlines()[-15:])
        raise RuntimeError(f"command failed ({cmd[0]} {cmd[1] if len(cmd) > 1 else ''}): {_mask(tail)}")
    return r.stdout


def _mask(text: str) -> str:
    import re

    return re.sub(r"(://[^:/@\s]+:)[^@\s]+@", r"\1***@", text)


def docker_available() -> bool:
    # The docker CLI's own engine selection applies (DOCKER_HOST is not an env-contract variable and is not read
    # here). Containers publish on 127.0.0.1 only, so a non-local engine leaves them unreachable and the run fails.
    r = subprocess.run(["docker", "version", "--format", "{{.Server.Version}}"], capture_output=True, text=True)
    return r.returncode == 0


def _child_env(extra: dict[str, str]) -> dict[str, str]:
    env = dict(os.environ)
    for k in ("ANALYTICS_DATABASE_URL", "CCTNS_TRUTH_DATABASE_URL", "KAVACH_DATABASE_URL"):
        env.pop(k, None)
    env.update({"DATABASE_SSL": "false", "NODE_ENV": "test"})
    env.update(extra)
    return env


def _ensure_packages_built() -> None:
    need = [p for p in ("packages/api-core/dist/index.js", "packages/ai-signoff/dist/index.js",
                        "packages/api-integrations/dist/index.js") if not (REPO / p).is_file()]
    if need:
        _say("building workspace packages (dist missing): npm run build:packages")
        _run(["npm", "run", "build:packages"])


def _ensure_image() -> None:
    if subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True).returncode != 0:
        _say(f"building {IMAGE} from deploy/kavach-db")
        _run(["docker", "build", "-q", "-t", IMAGE, str(REPO / "deploy" / "kavach-db")])


def _remove(name: str) -> None:
    names = subprocess.run(["docker", "ps", "-a", "--format", "{{.Names}}"], capture_output=True, text=True).stdout.split()
    if name in names:
        subprocess.run(["docker", "rm", "-f", "-v", name], capture_output=True)


def _start(name: str, port: int, su_pw: str) -> str:
    _remove(name)
    _run(["docker", "run", "-d", "--name", name, "-e", f"POSTGRES_PASSWORD={su_pw}", "-p", f"127.0.0.1:{port}:5432", IMAGE])
    base = f"postgresql://postgres:{su_pw}@127.0.0.1:{port}"
    last = ""
    for _ in range(120):
        try:
            with psycopg.connect(base + "/postgres", connect_timeout=3) as c:
                c.execute("SELECT 1")
            time.sleep(1.5)  # the image restarts once after its init phase
            with psycopg.connect(base + "/postgres", connect_timeout=3) as c:
                c.execute("SELECT 1")
            return base
        except Exception as e:  # noqa: BLE001
            last = type(e).__name__
            time.sleep(1.0)
    raise RuntimeError(f"{name} did not become ready ({last})")


def _psql_file(container: str, db: str, sql_file: Path, variables: dict[str, str]) -> None:
    cmd = ["docker", "exec", "-i", container, "psql", "-U", "postgres", "-d", db, "-X", "-q", "-v", "ON_ERROR_STOP=1"]
    for k, v in variables.items():
        cmd += ["-v", f"{k}={v}"]
    cmd += ["-f", "-"]
    _run(cmd, input_text=sql_file.read_text(encoding="utf-8"))


@dataclass
class LocalStack:
    tag: str
    kavach_container: str
    cctns_container: str
    kavach_admin: str  # superuser URL of database kavach
    cctns_admin: str  # superuser URL of database cctns_sim
    analytics_url: str  # kavach_analytics @ kavach        (ANALYTICS_DATABASE_URL)
    worker_url: str  # kavach_worker @ kavach
    api_url: str  # kavach_api @ kavach
    migrator_url: str  # kavach_migrator @ kavach
    truth_url: str  # kavach_analytics (kavach_eval) @ cctns_sim  (CCTNS_TRUTH_DATABASE_URL)
    cctns_owner_url: str  # cctns_sim_migrator @ cctns_sim
    cctns_api_url: str  # cctns_sim_api @ cctns_sim
    artifact_dir: str
    extra: dict = field(default_factory=dict)

    def env(self) -> dict[str, str]:
        return {"ANALYTICS_DATABASE_URL": self.analytics_url, "CCTNS_TRUTH_DATABASE_URL": self.truth_url,
                "ANALYTICS_ARTIFACT_DIR": self.artifact_dir}


def provision(tag: str = "dev", firs: int = 20000, seed: int = 42, station_scope: bool = True,
              artifact_dir: str | None = None, holdout_firs: int = 0, holdout_seed: int = 43) -> LocalStack:
    if (os.environ.get("NODE_ENV") or "").lower() == "production":
        raise RuntimeError("FATAL: local throwaway databases refused in production")
    if not docker_available():
        raise RuntimeError("docker (local engine) is not available")
    _ensure_image()
    _ensure_packages_built()
    kport, cport = PORTS[tag]
    prefix = NAME_PREFIX.get(tag, f"p15-analytics-{tag}")
    kname, cname = f"{prefix}-kavach", f"{prefix}-cctns"
    pw = {k: secrets.token_hex(18) for k in ("su_k", "su_c", "migrator", "login", "c_mig", "c_app", "c_query", "c_eval")}
    _say(f"starting throwaway containers {kname} (127.0.0.1:{kport}) and {cname} (127.0.0.1:{cport})")
    kbase = _start(kname, kport, pw["su_k"])
    cbase = _start(cname, cport, pw["su_c"])

    # ── kavach ──
    with psycopg.connect(kbase + "/postgres", autocommit=True) as c:
        c.execute("CREATE DATABASE kavach")
    with psycopg.connect(kbase + "/kavach", autocommit=True) as c:
        for ext in ("ltree", "postgis", "vector"):
            c.execute(f"CREATE EXTENSION IF NOT EXISTS {ext}")
        c.execute("CREATE SCHEMA IF NOT EXISTS kavach")
        c.execute("CREATE SCHEMA IF NOT EXISTS analytics")
    _psql_file(kname, "kavach", REPO / "deploy" / "db-roles" / "bootstrap.sql", {
        "db": "kavach", "migrator": "kavach_migrator", "logins": "kavach_api,kavach_worker,kavach_analytics",
        "schemas": "public,kavach,analytics", "migrator_password": pw["migrator"], "login_password": pw["login"]})
    with psycopg.connect(kbase + "/postgres", autocommit=True) as c:
        c.execute("GRANT CONNECT ON DATABASE kavach TO kavach_api, kavach_worker, kavach_analytics")
    host_k = f"127.0.0.1:{kport}/kavach"
    migrator_url = f"postgresql://kavach_migrator:{pw['migrator']}@{host_k}"
    worker_url = f"postgresql://kavach_worker:{pw['login']}@{host_k}"
    _say("kavach migrations (npm --workspace apps/kavach-api run migrate: api-core entry point + kavach manifest, as kavach_migrator)")
    _run(["npm", "--workspace", "apps/kavach-api", "run", "-s", "migrate"], env=_child_env({"KAVACH_MIGRATOR_DATABASE_URL": migrator_url}))
    if station_scope:
        _run(["npx", "tsx", "apps/kavach-api/scripts/load-station-scope.ts", "--file", "apps/cctns-simulator/data/ap-hierarchy.json"],
             env=_child_env({"KAVACH_WORKER_DATABASE_URL": worker_url}))

    # ── cctns_sim ──
    with psycopg.connect(cbase + "/postgres", autocommit=True) as c:
        c.execute("CREATE DATABASE cctns_sim")
    _psql_file(cname, "cctns_sim", REPO / "apps" / "cctns-simulator" / "scripts" / "bootstrap-roles.sql", {
        "db": "cctns_sim", "migrator_pw": pw["c_mig"], "app_pw": pw["c_app"], "query_pw": pw["c_query"], "eval_pw": pw["c_eval"]})
    host_c = f"127.0.0.1:{cport}/cctns_sim"
    owner_url = f"postgresql://cctns_sim_migrator:{pw['c_mig']}@{host_c}"
    _say("cctns_sim migrations + generator")
    _run(["npx", "tsx", "apps/cctns-simulator/scripts/migrate.ts"], env=_child_env({"CCTNS_SIM_MIGRATOR_DATABASE_URL": owner_url}))
    if firs > 0:
        _run(["npm", "--workspace", "apps/cctns-simulator", "run", "generate", "--", "--seed", str(seed), "--firs", str(firs),
              "--profile", "train"], env=_child_env({"CCTNS_SIM_MIGRATOR_DATABASE_URL": owner_url}))
    if holdout_firs > 0:
        # FR-013: the hold-out profile (2025, different generator parameters, AC-002-7) for the evaluation sets
        _say(f"cctns_sim holdout profile (seed {holdout_seed}, {holdout_firs} FIRs)")
        _run(["npm", "--workspace", "apps/cctns-simulator", "run", "generate", "--", "--seed", str(holdout_seed), "--firs",
              str(holdout_firs), "--profile", "holdout"], env=_child_env({"CCTNS_SIM_MIGRATOR_DATABASE_URL": owner_url}))
    art = artifact_dir or tempfile.mkdtemp(prefix=f"{prefix}-artifacts-")
    return LocalStack(
        tag=tag, kavach_container=kname, cctns_container=cname,
        kavach_admin=kbase + "/kavach", cctns_admin=cbase + "/cctns_sim",
        analytics_url=f"postgresql://kavach_analytics:{pw['login']}@{host_k}",
        worker_url=worker_url, api_url=f"postgresql://kavach_api:{pw['login']}@{host_k}", migrator_url=migrator_url,
        truth_url=f"postgresql://kavach_analytics:{pw['c_eval']}@{host_c}",
        cctns_owner_url=owner_url, cctns_api_url=f"postgresql://cctns_sim_api:{pw['c_app']}@{host_c}",
        artifact_dir=art, extra={"own_artifact_dir": artifact_dir is None},
    )


def teardown(stack: LocalStack) -> None:
    for name in (stack.kavach_container, stack.cctns_container):
        _remove(name)
    if stack.extra.get("own_artifact_dir"):
        shutil.rmtree(stack.artifact_dir, ignore_errors=True)
    _say(f"removed {stack.kavach_container}, {stack.cctns_container} (with volumes)")


@contextmanager
def local_stack(tag: str = "dev", **kw):
    stack = provision(tag, **kw)
    try:
        yield stack
    finally:
        teardown(stack)
