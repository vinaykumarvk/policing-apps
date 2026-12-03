# AP KAVACH P12 — Legacy approval enforcement (FR-012-legacy): evidence

Branch `ap-kavach-p12` (base `2dcd64b`; merged `feat/ap-kavach-p01` at `fba2fd1`). Check:
`CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p12.sh` → **exit 0, GREEN, 34 ok / 0 RED**
(first GREEN 2026-12-04 00:54, log dir `docs/spec/ap-kavach/pipeline/logs/checks/p12-20261204-005430`; **after the security repair round (§7a) GREEN again 2026-12-04 01:28, 34 ok / 0 RED, log dir `docs/spec/ap-kavach/pipeline/logs/checks/p12-20261204-012847`**; PUDA no-new-failures 821 passed / 11 known / 0 new, `p12-puda-20261204-013310`), on a fresh
`checks/lib/test-env.sh up` environment with `P12_PROBE_{DOPAMS,FORENSIC,SM}_URL` = the owner URLs of the app DBs
(the P12-X3 query reads `ai_output_use`, which runtime logins cannot read — TC-074).

## 1. Phase-executor block

```text
objective: FR-012-legacy in one release — migration 002 (byte copy) for dopams/forensic/social-media, every §5
  signOffAndApply wrapper (D-*, F-1..F-7, S-1..S-14), legacyStateRegistry for 12 tables, route registration +
  expiry sweep, UI decision sheets with basis; amendments AM-P02-B, CAV-P02-D, AM-P05-M2, AM-P07-NL (part).
changed_files: §3 (commits §2)
tests_run (GREEN run p12-20261204-005430 + this session):
  - P12-X2 INT-01..04: ai-signoff routes, 3x signoff, kavach signoff-queue, delegation (authz, platform, 3 apps),
    3x legacy-gate + single-write-path, 3x legal-mappings-read + subject-signoff — all exit 0, DB-backed
  - P12-X6 baseline: dopams 470/470 (nl-query-scope 6/6 after fix), forensic 490/490, social-media 622/622,
    DB_READY x3; verify.sh RESULT 238 passed, 0 failed (twice)
  - Playwright: kavach signoff-queue + forensic-legal-mapping-signoff (P12-V ok); session-cookie-only 6/6;
    WIP specs verified this session: forensic-legal-mapping-signoff + dopams-escalation-signoff +
    social-media-legal-mapping-signoff = 9 passed
  - AM-P02-B ai-output-use 6/6; CAV-P02-D audit-append-only 3/3 x3 apps; AM-P07-NL search-scope 3/3
  - contracts/validate.py: PASS — all closure checks hold
results: p12.sh GREEN, every criterion ok (§5)
traceability_updates: §6 (docs/spec/traceability.json absent — table here)
remaining_risks: §8
verification_gaps: §9
```

## 2. Commits

| SHA | Subject |
|---|---|
| `a70967a` | migration 002 (byte copy, per-app sections), CAV-C03b/c prerequisites, CAV-P02-D raising audit triggers, legacy sign-off helpers, createDelegationAuth |
| `aab8288` | createDelegationAuth unit tests (TS-FR012-INT-02 domain-app clauses) |
| `bb1503f` | AM-P05-M2 cookie-only domain sessions and same-origin /api proxy |
| `45b112f` | domain UI sign-off decision sheets with basis |
| `2c2e5b4` | forensic-api legacy gate F-1..F-7, registry, delegation auth, expiry sweep, search hierarchy scope (AM-P07-NL) |
| `d496947` | dopams-api legacy gate D-1..D-14, registry, delegation auth, expiry sweep |
| `d48c281` | social-media-api legacy gate S-1..S-14, registry, escalation_source, delegation auth, expiry sweep |
| `56b573f` | runtime-login probes via bootstrap + SET LOCAL ROLE (env-contract closure) |
| `4881de1` | security review fixes S-01, S-03, S-04, S-05, S-07, S-08, S-09 |
| `e2f4259` | dopams/social-media sign-off E2E specs, playwright projects, introspection refresh (verified this session) |
| `fba2fd1` | merge `feat/ap-kavach-p01` (P13–P18, amendments) — no textual conflicts |
| `c03dd0f` | nl-query-scope tests (from the merge) read the session from the HttpOnly cookie |
| `07a8c8d` | evidence + manifest |
| `22db848` | security repair round R1–R6 + escalation E-1..E-4 (§7a) |
| (merge) | `feat/ap-kavach-p01` again (test-env.sh exports P12_PROBE_*) |
| `8ddaf77` | R3 sm test re-runnable (fresh ids); evidence refresh |
| (this) | final GREEN log dirs |

## 3. What was built (path:line)

| Area | Evidence | Spec |
|---|---|---|
| Migration 002 | `packages/ai-signoff/migrations/002_ai_signoff_links.sql` (cmp-identical to `data-model/schema-ai-signoff-links.sql`, P12-X1); domain apps apply `[001, 002, 003]` — `packages/ai-signoff/src/migrations.ts:30-32`; kavach refused 002 — `migrations.ts:50` | §6 step 5 |
| CAV-C03b/c | `apps/dopams-api/migrations/068_legacy_gate_prereqs.sql` (alert escalation columns, mapping_source ⊇ RULE_ENGINE); `apps/social-media-api/migrations/070_legal_mapping_rule_engine.sql` | schema-amendments.sql |
| CAV-P02-D | raising append-only audit trigger: dopams `069_`, forensic `050_`, social-media `071_audit_append_only_trigger.sql`; tests `apps/*-api/src/__tests__/audit-append-only.test.ts` | amendment |
| Shared wrapper helpers | `packages/ai-signoff/src/legacy.ts:47` (body schema; decision + basis required), `:94` `runLegacySignoff` (→ `signOffAndApply`), `:113` `sendOutcome`, `:161` `raiseAndLink` | §4, §5 |
| Registries (12 tables) | dopams `apps/dopams-api/src/ai-signoff-registry.ts:113,187,254,328,373` → `:399`; forensic `apps/forensic-api/src/ai-signoff-registry.ts:133,174,257` → `:289`; social-media `apps/social-media-api/src/ai-signoff-registry.ts:143,200,272,348` → `:403` | §4.3 (dopams 5, forensic 3, sm 4) |
| Route registration | `apps/dopams-api/src/app.ts:295`, `apps/forensic-api/src/app.ts:239`, `apps/social-media-api/src/app.ts:258` (`register*AiSignoff`, incl. startup registry check) | §4 startup check |
| Expiry sweep | `apps/dopams-api/src/index.ts:70`, `apps/forensic-api/src/index.ts:71`, `apps/social-media-api/src/index.ts:75` | FR-012 §4 |
| DOPAMS wrappers | `routes/alert.routes.ts:137,318`, `routes/escalation.routes.ts:104,123`, `routes/legal.routes.ts:142,575`, `routes/unocross.routes.ts:575` | D-* |
| Forensic wrappers | `routes/legal.routes.ts:180,237,252`, `routes/finding.routes.ts:103`, `routes/report.routes.ts:571` (PUBLISH keeps step-up ahead of the gate: `report.routes.ts:564,620`, PC-001) | F-1..F-7 |
| SM wrappers | `routes/alert.routes.ts:144`, `routes/escalation.routes.ts:22`, `routes/legal.routes.ts:120`, `routes/report.routes.ts:625` | S-1..S-14 |
| Audit module | `apps/{dopams,forensic,social-media}-api/src/ai-signoff-audit.ts` | files_expected.new |
| UI decision sheets | `apps/{dopams,forensic,social-media}-ui/src/components/SignoffDecisionForm.tsx` + `signoff-decision.css` (bottom sheet < 48rem, safe-area footer `forensic-ui/.../signoff-decision.css:164`); used in dopams `AlertDetail.tsx:5`, `EscalationQueue.tsx:6`, `ReportEditor.tsx:8`; forensic `CaseDetail.tsx:6`, `FindingDetail.tsx:5`, `ReportDetail.tsx:6`; sm `AlertDetail.tsx:5`, `ReportDetail.tsx:5`, `ReportEditor.tsx:8`; locales en/hi/pa/te | §5 UI |
| AM-P05-M2 | cookie-only sessions (SameSite=Strict), same-origin `/api` proxy (vite + `nginx.conf`), `e2e/tests/session-cookie-only.spec.ts` | amendment |
| AM-P02-B | `packages/ai-signoff/src/__tests__/ai-output-use.db.test.ts` (renamed from `.p12-pending.ts`) | TC-074, TC-053 |
| AM-P07-NL | forensic search hierarchy filter + `apps/forensic-api/src/__tests__/search-scope.test.ts` | amendment |
| E2E | `e2e/tests/forensic-legal-mapping-signoff.spec.ts`, `dopams-escalation-signoff.spec.ts`, `social-media-legal-mapping-signoff.spec.ts` | TS-FR012-E2E-01, AT-FR012-E06..E08 |

## 4. Merge of `feat/ap-kavach-p01` (this session)

- `git merge feat/ap-kavach-p01` → `fba2fd1`, **no textual conflicts**; no migration-number collisions with P12's
  migrations (the pre-existing duplicate `055_*` pair in social-media is from main, untouched).
- Semantic conflict found by the check: the merged `nl-query-scope.test.ts` (dopams + forensic, AM-P07-NL from P07)
  read the session token from the platform-sso JSON body, which AM-P05-M2 removed → 4 × 401 in dopams. Fixed in
  `c03dd0f` with the same cookie read the P12 branch already used in `packages/api-core/src/__tests__/fr008-scope-suite.ts`
  (assertions unchanged; no test weakened).
- Environment: stale `packages/*/dist` after the merge (`isDbUnavailable is not a function` in kavach-api) → `npm ci`
  + `npm run build:packages` (no code change).

## 5. Last output of `CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p12.sh` (exit 0)

```text
== P12 exit-criteria ==
  ok   packages/ai-signoff/migrations/002_ai_signoff_links.sql
  ok   e2e/tests/forensic-legal-mapping-signoff.spec.ts
  ok   apps/dopams-api/src/ai-signoff-audit.ts
  ok   apps/forensic-api/src/ai-signoff-audit.ts
  ok   apps/social-media-api/src/ai-signoff-audit.ts
  ok   P12-X1 002 byte copy of schema-ai-signoff-links.sql
  ok   P12-X4 INSERT INTO ai_signoff outside packages/ai-signoff (0)
  ok   P12-X5a <Field label={t(...)}> in citizen (0)
  ok   P12-X5b apps/dopams-ui/src: 148 <= baseline 148 (no new t() field labels)
  ok   P12-X5b apps/forensic-ui/src: 23 <= baseline 23 (no new t() field labels)
  ok   P12-X5b apps/social-media-ui/src: 148 <= baseline 148 (no new t() field labels)
  ok   P12-X2 TS-FR012-INT-01 signoff routes (package, 3 apps, kavach queue)
  ok   P12-X2 TS-FR012-INT-02 delegation
  ok   P12-X2 TS-FR012-INT-03 legacy-gate + single-write-path
  ok   P12-X2 TS-FR012-INT-04 legal-mappings-read + subject-signoff
  ok   P12-X3 legacy SQL invariants on each domain test DB
  ok   P12-X6 baseline regression (test:dopams, test:forensic, test:social-media)
  ok   P12-X6 DB_READY in all three suites
  ok   P12-X6 data-model/verify.sh
  ok   P12-V playwright signoff-queue + forensic-legal-mapping-signoff
  ok   P12-V data-model/verify.sh second run
  ok   P12-V contracts/validate.py
  ok   dir apps/dopams-ui/src
  ok   dir apps/forensic-ui/src
  ok   dir apps/social-media-ui/src
  ok   P12-UI no px media-query breakpoints in apps/dopams-ui/src apps/forensic-ui/src apps/social-media-ui/src (0)
  ok   P12-UI no 100vh in apps/dopams-ui/src apps/forensic-ui/src apps/social-media-ui/src (0)
  ok   packages/ai-signoff/src/__tests__/ai-output-use.db.test.ts
  ok   AM-P02-B pending file renamed
  ok   P12-AM-P02-B ai_output_use hidden from runtime logins (TC-074, TC-053)
  ok   P12-CAV-P02-D audit append-only raises for runtime logins (TC-073 strict)
  ok   P12-AM-P05-M2 session cookie-only, token never in JSON or localStorage (Playwright)
  ok   P12-AM-P05-M2-src localStorage token writes in domain UIs (0)
  ok   P12-AM-P07-NL forensic search returns no out-of-scope rows
  HUMAN reviewer: every §5 path is a thin wrapper over signOffAndApply; old one-click calls -> 400; SLA/OFFICER not gated
  HUMAN PC-001: P06 merged first; PUBLISH keeps the step-up check ahead of the gate wrapper
  HUMAN release R2 (operator): runtime-login URL switch + GRANT ai_signoff_runtime before 002; approvals paused; post-deploy verify.sh
== GREEN — P12 exit-criteria met ==
```

Note: `run_ok` reuses one log file per criterion id, so `P12-X2.log`, `P12-X6.log` and `P12-V.log` hold only the
last command of each id (INT-04, verify.sh, validate.py); the earlier commands' pass is the `ok` line above.

Exit criterion → evidence: X1 `cmp` (ok line); X2 four `ok` lines; X3 `P12-X3.log` "GREEN — P12-X3 legacy
invariants"; X4 count 0; X5 counts 0/148/23/148; X6 `ok` + DB_READY x3 + `P12-X6.log` "RESULT: 238 passed, 0 failed".

## 6. Traceability

| Test / case | Where |
|---|---|
| TS-FR012-INT-01 | `apps/{dopams,forensic,social-media}-api/src/__tests__/signoff.test.ts`, `packages/ai-signoff/src/__tests__/routes.test.ts`, `apps/kavach-api/src/__tests__/signoff-queue.test.ts` |
| TS-FR012-INT-02 | `apps/*-api/src/__tests__/delegation.test.ts`, `packages/authz` delegation, `apps/platform-api` delegation-tokens* |
| TS-FR012-INT-03 (TC-024, TC-028, TC-048; §10 app-test table) | `apps/*-api/src/__tests__/legacy-gate.test.ts`, `packages/ai-signoff/src/__tests__/single-write-path.test.ts` |
| TS-FR012-INT-04 | `apps/*-api/src/__tests__/{legal-mappings-read,subject-signoff}.test.ts` |
| §10 SQL invariants (AT-FR012-31 on test DBs) | `checks/lib/p12-legacy-invariants.sh` → P12-X3 |
| TS-FR012-E2E-01 forensic part; AT-FR012-E06..E08 | `e2e/tests/{forensic-legal-mapping,dopams-escalation,social-media-legal-mapping}-signoff.spec.ts` |
| TC-074 / TC-053 | `packages/ai-signoff/src/__tests__/ai-output-use.db.test.ts` |
| TC-073 strict | `apps/*-api/src/__tests__/audit-append-only.test.ts` |
| TG-DATA-MODEL | `data-model/verify.sh` x2, 238/0 |

## 7. Security review findings and fixes (`4881de1`)

| ID | Finding | Fix |
|---|---|---|
| S-01 | "copy the AI suggestion as MANUAL" bypassed the gate | manual mapping restricted to officer/legal roles (403) and refused (409 CONFLICT) while an AI suggestion for the same entity+statute is pending — `apps/dopams-api/src/routes/legal.routes.ts` (MANUAL_MAPPING_ROLES), same in forensic/sm `legal.routes.ts` |
| S-03 | nginx appended client X-Forwarded-For (spoofable) | `nginx.conf` overwrites with `$remote_addr`; Fastify `trustProxy` = proxy address is a deploy item |
| S-04 | forensic report could adopt another officer's unbound draft output | `requested_by` must equal the caller — `apps/forensic-api/src/routes/report.routes.ts` |
| S-05 | HTTP caller could raise an AI-sourced AUTO_ESCALATE (attributed to system) | HTTP AUTO_ESCALATE without decision → 403; raise only from `services/auto-escalation.ts` — `apps/social-media-api/src/routes/alert.routes.ts` |
| S-07 | LDAP/OIDC session cookie not Strict | `cookieSameSite: "strict"` in all three `app.ts` |
| S-08 | audit write failures swallowed | structured error log + `audit_write_failed_total` — `apps/*-api/src/ai-signoff-audit.ts` |
| S-09 | populating an AI-assisted social-media report changed content without re-raising its DRAFTED_DOCUMENT (signed content ≠ stored content) | content UPDATE + re-raise/link in one transaction — `apps/social-media-api/src/routes/report.routes.ts` (populate) |
| S-02, S-06 | no record left by the interrupted executor; not in the fix commit | **reviewer to confirm** (treated as no-action / not reproduced) |

Gate probes as `dopams_api` / `forensic_api` / `sm_api` (DISABLE TRIGGER denied, `ai_output_use` denied) run via
`asRuntimeLogin` (bootstrap + `SET LOCAL ROLE`, `56b573f`) in the legacy-gate and ai-output-use suites.

## 7a. Security repair round (independent review of P12, 2026-12-04; commit `22db848`)

| ID | Finding (severity) | Fix | Regression test |
|---|---|---|---|
| R1 | HIGH: after expiry, the requester's approve lazily re-raised as `system:<app>:legacy-backfill`, so AI_SIGNOFF_SELF passed (escalation, unocross, forensic report — undid S-04 — and sm report_instance) | `lazyRaiseRequester` (`packages/ai-signoff/src/legacy.ts:205`): order is last human requester of the subject, then the row's requester/creator, then backfill. Every registry `lazyRaise` uses it (dopams/forensic/social-media `ai-signoff-registry.ts`) | `legacy-gate.test.ts` "security repair P12-R1 …": dopams `:120`, forensic `:361` and `:387` (author via created_by), social-media `:408`. Each checks expire → requester 403 AI_SIGNOFF_SELF → another eligible officer 200 |
| R2 | MEDIUM: the S-01 duplicate check compared entity_type literally (`alert` vs `dopams_alert`), was not atomic, and did not check the entity or its scope | `apps/*-api/src/services/legal-manual-mapping.ts` `addManualMappingGuarded`: type normalised to canonical (case/space-insensitive); duplicate check across all aliases; one transaction with `pg_advisory_xact_lock` on (type, entity, statute) and `FOR UPDATE` on pending AI rows; entity must exist and be in the caller's FR-008 scope, else 404. The AI auto-map writers take the same lock. dopams `/legal/map` stores the canonical type; reads match all aliases | `legacy-gate.test.ts` "security repair P12-R2 …": dopams `:238` (alias rows `alert`/`alerts`/` ALERT ` → 409; unknown type 400; missing / out-of-scope 404; canonical write; `/legal/map` canonical), forensic `:221`, social-media `:228` |
| R3 | MEDIUM: sign-off audit failures were swallowed; the sm AI_OUTPUT_RAISE audit was written on a separate connection before the caller committed | `logAuditFailure` (`packages/ai-signoff/src/routes.ts:132`) replaces every `.catch(() => undefined)` on `deps.audit`. App `auditSignoff` logs a structured error with `audit_write_failed_total` (all three `ai-signoff-audit.ts`). sm `auditRaiseInTx` (`apps/social-media-api/src/ai-signoff-audit.ts:94`) writes inside the save transaction under a SAVEPOINT (`services/report-ai-draft.ts` linkGeneratedDraft) | `legacy-gate.test.ts` "security repair P12-R3 …" in all three apps (failing store → logged, not thrown); sm "AI_OUTPUT_RAISE audit … in the save transaction" (rolled back → 0 rows, committed → 1, audit failure does not abort the transaction) |
| R4 | MEDIUM: the OIDC callback returned the session token in the JSON body | `createOidcRoutes({ …, omitTokenInBody })` (`packages/api-core/src/routes/oidc-routes.ts`); the three domain apps pass `true` (`app.ts`). PUDA and kavach are unaffected (they do not use the OIDC routes) | `packages/api-core/src/__tests__/oidc-routes.test.ts` (body has no token; HttpOnly cookie carries it; default unchanged) |
| R5 | LOW: a dopams REJECTED AI legal mapping could be lazily re-raised and approved | `legalMappingHandler.lazyRaise` refuses REJECTED (409 AI_SIGNOFF_NOT_PENDING); the approve UPDATE is guarded `reviewer_status IS DISTINCT FROM 'REJECTED'` (`apps/dopams-api/src/ai-signoff-registry.ts`), matching forensic/sm | dopams `legacy-gate.test.ts:178`: the prior executor's re-approve assertion became the refusal (row and output unchanged). See escalation E-2 |
| R6 | PLAUSIBLE: re-classification overwrote signed (REVIEWED) classification rows | Verified: the ingestion upsert is unreachable (new content_id each run; duplicates refused by `idx_content_platform_post_unique`), but `services/classifier.ts`, `routes/actor.routes.ts` and `routes/pipeline.routes.ts` could re-score a REVIEWED row. All four writers now skip REVIEWED rows | sm `legacy-gate.test.ts:538` "security repair P12-R6 …" |

Escalated in `docs/reviews/P12-escalation.md` (spec silent or departing from LLD wording; no oracle edited):

- **E-1:** the LLD §4.4 backfill requester wording (R1).
- **E-2:** whether REJECTED is terminal (R5).
- **E-3:** domain apps still accept `Authorization: Bearer` session tokens. AM-P05-M2 / FR-015 §2.3 do not require refusing them; refusing would change every domain route's auth and the bearer-based baseline suites. Not changed; decision requested.
- **E-4:** what `AUTO_ACCEPTED` means for the gate (only REVIEWED is approval).

Repair-round test runs on a throwaway DB (container `p12r-apps`, removed): dopams 473/473, forensic 494/494,
social-media 627/627, api-core 133/133, ai-signoff unit + routes + single-write-path 35/35, validate.py PASS.

## 8. Remaining risks / open items

- S-01's role allow-list for MANUAL mappings and S-05's 403 for HTTP AUTO_ESCALATE are behaviour restrictions the
  human gate should confirm against `auth-matrix.yaml` (no new error codes; FORBIDDEN/CONFLICT exist).
- LLD FR-015 §2.3 amendment request (AM-P05-M2): platform-sso returns `{ user }` only, the session JWT travels only in
  the HttpOnly SameSite=Strict cookie; UIs use same-origin `/api`. The conductor amends the spec.
- Fastify `trustProxy` must be set to the nginx address at deploy (S-03).
- docs/spec/traceability.json absent — traceability kept in §6.

- Residual risks taken to the human gate by the conductor (not fixed in P12):
  - AI text pasted into an ungated report (accepted risk, FR-012-legacy line 155).
  - `POST /reports/generate/pdf` renders arbitrary markdown with no gate, role check or audit (sm + dopams; pre-existing; spec gap).
  - Fastify `trustProxy` unset: behind nginx the per-IP login limit collapses to one bucket (deploy item).
  - A temp-table trigger could pre-consume a pending output via `ai_gate_enforce`. This needs runtime SQL access.
  - 403 `AI_SIGNOFF_OUT_OF_SCOPE` (legacy wrappers) vs 404: enumeration of subject existence.
- Escalations E-1..E-4 (`docs/reviews/P12-escalation.md`).

## 9. Verification gaps

- Domain UI unit tests / `vite build` of the three UIs not separately re-run after the merge (Playwright specs built
  and exercised them: session-cookie-only 6/6, sign-off specs 9/9).
- `:hover` has `:active` and 320px overflow are reviewer items (only the machine part, P12-UI, is checked).
- No production-like DB was used; P12-X3 ran on throwaway test DBs with `P12_CUTOVER` unset (`-infinity`).

## 10. Operator release runbook — R2 (FR-012-legacy §6)

Never deploy migration 002 without the wrappers in this branch: they ship together.

1. **Pre-release (operator):** switch each domain app's runtime DB URL to the runtime login (`dopams_api`,
   `forensic_api`, `sm_api`) and `GRANT ai_signoff_runtime` to them (FR-012 O-2, FR-015 O-4). Confirm
   `organization_unit.hierarchy_path` is backfilled (CAV-B04). Set Fastify `trustProxy` to the nginx address.
2. **Maintenance window:** pause approvals (announce; old app versions fail closed with `AI_GATE_SIGNOFF_REQUIRED`
   between the migration and the new version starting).
3. **Deploy one release:** pre-start migration as `<app>_migrator` (applies the app migrations incl. dopams 068/069,
   forensic 050, sm 070/071, then ai-signoff 001 → 002 → 003), then start the new app version (startup registry check
   exits 1 if any `trg_gate` table lacks a registry entry) and the new UIs + nginx `/api` proxy.
4. **Post-deploy:** run `docs/spec/ap-kavach/data-model/verify.sh` against a production-like copy, the §10 app tests,
   and the §10 SQL invariants (`checks/lib/p12-legacy-invariants.sh` with `P12_CUTOVER` = release time). Monitor
   `AI_GATE_*` 409 rates and `audit_write_failed_total`.
5. **Rollback (operator approval only):** `DROP TRIGGER trg_gate ON <table>` per gated table restores legacy
   behaviour; columns, indexes and the ledger stay (additive). Rolling back the app without dropping the triggers leaves
   approvals fail-closed. The executor never runs this.
