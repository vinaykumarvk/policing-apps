# P02 escalation — oracle contradictions block P02-X2 / P02-X3

> **RESOLVED 2026-12-02.** Decided by the coordinator and committed on `feat/ap-kavach-p01` as `20ef911`
> ("AP KAVACH: amendments from P02/P08 escalations"; phased-plan.yaml `amendments` AM-P02-A..D), merged into
> `ap-kavach-p02` (`7f9579e`). A → option 1 (bootstrap pre-creates the group roles NOLOGIN and grants them to the
> migrator WITH ADMIN OPTION; migrator stays NOCREATEROLE). B → TC-074 and the ai_output_use clause of TC-053 move
> to P12 (`packages/ai-signoff/src/__tests__/ai-output-use.p12-pending.ts`, not collected in P02). C → runtime rows
> 42501, trigger codes as the owner. D → 0-row result accepted on domain DBs when the row is unchanged and the login
> has no privilege (CAV-P02-D: P12 replaces the rules). After the rework `checks/p02.sh` is GREEN — see
> `docs/reviews/ap-kavach-P02-evidence.md` §4. The record below is kept unchanged as the history of the stop.

*Phase P02 (Gate DDL foundation + DB role split for domain DBs). Branch `ap-kavach-p02` (based on `feat/ap-kavach-p01` @ `1f10ff6`). Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*escalate_when triggered: "An oracle (test, acceptance case, contract, LLD) appears wrong or contradicts another — request an amendment, do not edit it" and "Any need to … change grants on a non-throwaway database" (finding A needs a bootstrap/role design decision). No oracle file was edited; no test was weakened, skipped or deleted.*

## Status at the stop

`bash docs/spec/ap-kavach/pipeline/checks/p02.sh` (last run 2026-12-02 14:26, log dir `docs/spec/ap-kavach/pipeline/logs/checks/p02-20261202-142617/`):

| Criterion | Result | Cause |
|---|---|---|
| artefacts (9 files + `check:licences`) | ok | — |
| P02-X4 grants.sql byte copy ×3 | ok | — |
| P02-X1 verify.sh ×2 | ok (`RESULT: 233 passed, 0 failed` both runs) | — |
| **P02-X2** ai-signoff db tests | **RED** — 21 failed / 25 passed | findings A, B, C, D (7 cases × 3 DBs) |
| **P02-X3** runtime-login probes | **RED** — 39 ok / 9 RED | findings B (TC-074 ×6) and D (TC-073 DELETE ×3) |
| P02-X5 baseline | ok — dopams 388 + 3 skipped (PII key unset) / 391, forensic 393/393, social-media 549/549; DB_READY ×3 | — |
| P02-G validate.py, error closure + licences | ok | — |

Every RED line maps to exactly one of the four findings below; nothing else fails. The implementation is committed (see evidence file) so the phase can resume as soon as the amendments are decided.

## Finding A — the migrator cannot run 003 / grants.sql (LLD FR-015 WP-6 vs bootstrap vs FR-012 §3.2)

**Oracles in conflict**
- `lld/FR-015.md` WP-6 bootstrap (l.235–249): the migrator is created `NOSUPERUSER NOCREATEDB NOCREATEROLE`; "Group roles (`ai_signoff_runtime`, `kavach_*_runtime`) are created by the FR-012 migrations, not here."
- `lld/FR-015.md` WP-6 l.254, l.262: "The migrate runner applies each copy as the migrator after every run"; runners connect with `<PREFIX>_MIGRATOR_DATABASE_URL`.
- `lld/FR-012.md` §3.2 (003) and `data-model/schema-roles.sql` "gate runtime"/"domain runtime": `CREATE ROLE ai_signoff_runtime`, `CREATE ROLE <prefix>_runtime`, `GRANT ai_signoff_runtime TO <prefix>_runtime`, `GRANT <prefix>_runtime TO <prefix>_api/_worker`.

**Evidence (PostgreSQL 16.16, deploy/kavach-db)**
- Fresh DB, bootstrap then migrate as `dopams_migrator`: `[MIGRATE] Fatal error: Error: ai-signoff/003_runtime_grants.sql: permission denied to create role` (Only roles with the CREATEROLE attribute may create roles).
- Existing DB (migrated as owner, then bootstrap — the R2 upgrade path), compiled prod runner `node apps/dopams-api/dist/migrate-runner.js` with `DOPAMS_MIGRATOR_DATABASE_URL`: `[MIGRATE] Fatal error: Error: grants.sql (always-apply): permission denied to grant role "ai_signoff_runtime"` (Only roles with the ADMIN option on role "ai_signoff_runtime" may grant this role). Because the image CMD runs the migrate runner before the server, **every container start fails once the operator switches the migrate job to `<app>_migrator`** (FR-015 O-4).
- Tests: `db.test.ts` "migrate job as the migrator … succeed" and "TC-076 …" fail ×3 with the same message.

**Decision needed (one of)**
1. bootstrap.sql pre-creates the group roles (`ai_signoff_runtime`, `<prefix>_runtime`; kavach `kavach_*_runtime`) and grants them to the migrator `WITH ADMIN OPTION` (verified locally as an uncommitted experiment: with this addition the fixture builds by migrate-as-migrator ×2 succeed and A disappears); amend FR-015 WP-6 "not here" sentence;
2. migrator gets `CREATEROLE` (PG16 limits it to roles it created/has ADMIN on); amend FR-015 WP-6 bootstrap attributes;
3. grants.sql is applied by the DBA (superuser), not by the migrate job; amend FR-015 WP-6 l.254 and the runners.

Also affects P03 (cctns_sim section), P09 (kavach section) and the R2 operator step.

## Finding B — `ai_output_use` does not exist in P02 (plan scope vs TC-074 / TC-053 / P02-X3 probe)

- `phased-plan.yaml` P02 `files_expected.notes` + goal constraint: "migrations.ts returns [001, 003] in this phase; 002 is P12's". `ai_output_use` is created only by `schema-ai-signoff-links.sql` (= 002, common section l.27).
- `lld/FR-015-tests.md` TC-074 and `lld/FR-012-tests.md` TC-053 (assigned to P02) and `checks/lib/p02-runtime-login-probes.sh` expect `INSERT INTO ai_output_use` / `SELECT … FROM ai_output_use` → 42501.
- Actual: `ERROR 42P01 relation "ai_output_use" does not exist` → probe RED ×6, tests RED ×6.

**Decision needed:** move TC-074 and the `ai_output_use` clause of TC-053 (and the probe lines) to P12, or accept "relation does not exist" as the P02 outcome, or ship 002's `ai_output_use` table early (plan change). Not something the executor may decide.

## Finding C — TC-020 / TC-035 expected trigger codes are unreachable for the runtime login (FR-012-tests vs schema-roles.sql vs verify.sh)

- `lld/FR-012-tests.md` TC-020 (l.41) "DB as `dopams_api`": UPDATE/DELETE `ai_signoff` → `AI_SIGNOFF_IMMUTABLE`; UPDATE `ai_output.payload`, DELETE `ai_output` → `AI_OUTPUT_IMMUTABLE`. TC-035 (l.56) "DB as `dopams_api`": UPDATE/DELETE `ai_output_type_audit` → `AUDIT_APPEND_ONLY`.
- `schema-roles.sql` "gate runtime" / FR-012 §3.2 give `ai_signoff_runtime` only SELECT, INSERT on `ai_signoff` and `ai_output_type_audit`, `UPDATE (status)` on `ai_output`, no DELETE — so PostgreSQL refuses with `42501 permission denied` before any trigger fires. `data-model/verify.sh` l.255 itself expects `permission denied` for `update ai_signoff` as `dopams_api`, and TC-078 expects 42501 for the same statement.
- The trigger layer is proven separately as the owner (`db.test.ts` "TC-020 trigger layer as the owner (migrator)": AI_SIGNOFF_IMMUTABLE, AI_OUTPUT_IMMUTABLE, AI_GATE_NO_TRUNCATE, AUDIT_APPEND_ONLY — passes ×3). The reachable TC-020 rows as the runtime (AI_OUTPUT_NO_SIGNOFF, AI_OUTPUT_STATUS_FINAL, AI_OUTPUT_NOT_EXPIRED, TRUNCATE, DISABLE TRIGGER) pass ×3.

**Decision needed:** amend TC-020/TC-035 expected outcomes for the runtime login to "42501 (privilege layer); trigger code as the owner" — or state that these rows run as the owner.

## Finding D — legacy `DO INSTEAD NOTHING` rules make audit UPDATE/DELETE succeed silently (TC-073 / AT-FR015-21 / probe vs existing migrations)

- `apps/dopams-api/migrations/020_audit_hash_chain.sql:132-135`, `apps/forensic-api/migrations/019_audit_hash_chain.sql:132-135`, `apps/social-media-api/migrations/019_audit_hash_chain.sql:133-136`: `CREATE RULE audit_*_no_update/no_delete AS ON UPDATE/DELETE … DO INSTEAD NOTHING`.
- With the rule, the rewritten query is empty and no privilege is checked: `UPDATE audit_event …` / `DELETE FROM audit_event` as `dopams_api` return success (0 rows) although the login holds only `ar` (`\dp audit_event`: `dopams_runtime=ar/dopams_migrator`). Rows are never changed (append-only holds), but the statement is not refused.
- `lld/FR-015-tests.md` TC-073 expects 42501; the probe's `deny TC-073 … DELETE FROM $at` expects a refusal → RED ×3; `db.test.ts` TC-073 RED ×3. The privilege-based checks (`has_table_privilege` UPDATE/DELETE = false, `role_table_grants` = 0) pass.

**Decision needed:** accept "no row changes + no UPDATE/DELETE privilege" as the AT-FR015-21 outcome (amend TC-073 and the probe), or drop/replace the legacy rules with a raising trigger (a DDL change to deployed tables → operator decision, `destructive_db_ops_need_operator`).

## Related plan/oracle notes (not blocking)

- TC-077 (startup DB guard) is listed under P02 but its file `packages/api-core/src/auth/startup-guard.ts` is in P05's `files_expected` (phased-plan.yaml l.287); not implemented here.
- TC-075 (app suites as the runtime login) is not run: `apps/*/src/__tests__/migration-runner.test.ts` creates schemas (needs CREATE), so it would require harness changes; recorded as a verification gap.
- P02-X4 in the plan uses `sed '/gate runtime/,/kavach runtime/p' | head -n -1`, which also matches header l.10–11 and is GNU-only; `checks/p02.sh` already anchors on the banners (no action).

## Attempts

1. Fixture built by migrate-as-migrator on a throwaway server (port 56202): failed at 003 (finding A).
2. Same with an uncommitted candidate bootstrap (finding A option 1): fixture ok; remaining failures = B, C, D only. Candidate reverted (`deploy/db-roles/bootstrap.sql` is the LLD text).
3. Fixture redesigned to the LLD FR-012 §3.2 model (owner-migrated test DB, bootstrap + grants + `SET LOCAL ROLE` in rolled-back transactions, contract env vars only): A, B, C, D reproduce exactly; 33 of 54 package tests pass.

No fourth attempt: every remaining failure needs an oracle amendment or an operator decision.
