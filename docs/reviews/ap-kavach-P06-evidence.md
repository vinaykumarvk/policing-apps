# AP KAVACH P06 — Forensic report-publish step-up (FR-015 WP-5; PC-001 / FR-001 R-5): evidence

*Executor run 2026-12-02/03 · branch `ap-kavach-p06` (worktree), base `feat/ap-kavach-p01` @ `78e53c8` · gate: **human***

## 1. Phase-executor block

```text
objective: Forensic report-publish MFA step-up: platform POST /api/v1/platform/auth/reverify + ReverifyDialog,
  GET /domains/forensic?stepup=report_publish (stale TOTP -> /?reverify=1&next=..., fresh -> at/sa launch claims),
  forensic exchange creates the 15-min stepup_session row, and PUBLISH requires and consumes it in the publish
  transaction (FR-015 WP-5 / D-9, AC-015-2; discharges PC-001 / FR-001 R-5).
changed_files: §3 (commits §2)
tests_run:
  - npm --workspace apps/platform-api run test -- reverify launch                     -> 18/18 (2 files)
  - npm --workspace apps/platform-api run test                                        -> 114/114
  - npm run test:forensic -- stepup report-publish                                    -> 20/20 (2 files), DB_READY
  - npm run test:forensic                                                             -> 426/426 (51 files)
  - npm run test:dopams && npm run test:forensic && npm run test:social-media         -> 411/411, 426/426, 569/569
  - npm --workspace apps/platform-web run test                                        -> 19/19
  - npm --workspace packages/api-core run test                                        -> 117/117
  - npx playwright test e2e/tests --grep 'step-up'                                    -> 5/5
  - node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs               -> 0 errors / 0 findings
  - bash docs/spec/ap-kavach/pipeline/checks/p06.sh                                   -> exit 0, GREEN (§5)
results: P06-X1..X5 GREEN; P06-V baseline + UI static GREEN
traceability_updates: §6 (docs/spec/traceability.json is not present in this repo; mapping kept here)
remaining_risks: §8
verification_gaps: §7
```

## 2. Commits (this phase)

| SHA | Subject |
|---|---|
| `50e3a2b` | platform reverify endpoint and forensic step-up launch |
| `1a6fe9d` | forensic PUBLISH requires and consumes a step-up session |
| `424069c` | platform-web ReverifyDialog for step-up launches |
| `48534d5` | forensic-ui publish step-up dialog and return route |
| `aeffe3c` | step-up publish browser flow (TC-UI-007, TC-UI-009) and forensic bottom-sheet modal |
| `a7c0274` | security review fixes (task-route publish bypass, one step-up per TOTP) |
| `fbc752f` | task-action publish test creates its own open SUPERVISOR task |
| (this commit) | evidence + manifest phase record |

## 3. Changed files → LLD (docs/spec/ap-kavach/lld/FR-015.md WP-5, l.192-220; §5 l.316)

| File | What | LLD |
|---|---|---|
| `apps/platform-api/src/auth/crypto.ts` | session `ma`; `createSessionToken(…, method, mfaAtMs)`; `reissueSessionToken` (same `s`/`e`); sessions without `ma` = stale | WP-5 "Platform session" l.193 |
| `apps/platform-api/src/auth/gateway.ts` | `POST /api/v1/platform/auth/reverify`: 401 AUTH_REQUIRED, JSON-only, 6-digit → else 400 LOGIN_FIELDS_REQUIRED / LOGIN_BODY_INVALID, shared lockout → 429, **single-use TOTP via `consumeTotpStep` (AM-015-2)**, cookie re-issued with same s/e, evidence `platform.auth:reverify`; login sets `ma`; a minted step-up launch re-issues the session without `ma` | WP-5 l.195-196; A-2; AM-015-2 |
| `apps/platform-api/src/auth/launch-routes.ts` | `stepup=report_publish` honoured only for `/domains/forensic`; `ma` > 300 s or missing → 302 `/?reverify=1&next=%2Fdomains%2Fforensic%3Fstepup%3Dreport_publish`; else `at = floor(ma/1000)`, `sa` in the EdDSA `launch+jwt` token (AM-015-1 mint unchanged); evidence path records the step-up | WP-5 l.198; A-3/A-4 |
| `apps/forensic-api/src/routes/auth.routes.ts` | `onSession: createReportPublishStepUp` → `createStepUpSession(user, 'report_publish')` when `sa` and `now − at ≤ 300 s` | WP-5 l.209 |
| `apps/forensic-api/src/routes/report.routes.ts` | `publishWithStepUp`: one transaction — lock report + re-read state, role + FR-11 findings re-check, `SELECT … stepup_session … FOR UPDATE`, transition on the same client, `DELETE` row, COMMIT; none → ROLLBACK + 403 `MFA_REQUIRED` `details.action=report_publish` | WP-5 l.211; §5 l.316 |
| `apps/forensic-api/src/workflow-bridge/{index.ts,transitions.ts}` | single enforcement point: any transition that can reach PUBLISHED (report route, task-action route, future callers) goes through the registered publish handler; fail-closed MFA_REQUIRED | WP-5 l.211-212 (security review F-1) |
| `packages/api-core/src/routes/task-routes.ts` | `MFA_REQUIRED` from the transition → 403 with `details` (no other app returns it) | error-taxonomy MFA_REQUIRED |
| `apps/platform-web/src/{App.tsx,components/ReverifyDialog.tsx,platform-api.ts,styles.css,locales/{en,te}.ts}` | ReverifyDialog on `reverify=1` (signed in); `next` only if `^/domains/[a-z-]+\?stepup=[a-z_]+$` else `/`; errors `errors.login_failed/login_locked`, `common.network_error`; bottom sheet < 48rem (sticky safe-area footer, 3rem buttons), centred `min(100%,36rem)` above; offline disables Confirm | WP-5 l.200-206 |
| `apps/forensic-ui/src/{views/ReportDetail.tsx,sso.ts,useAuth.ts,locales/{en,hi,pa,te}.ts,design-system.css}` | 403 MFA_REQUIRED(report_publish) → ConfirmDialog `stepup.*`; Continue saves hash to `sessionStorage.forensic_return_route` and goes to `<platform>/domains/forensic?stepup=report_publish`; route restored after the SSO exchange (`^#/[A-Za-z0-9/_-]{0,200}$`, FR-008 §9.4); no automatic replay; forensic modals flush bottom sheet < 48rem | WP-5 l.214-220 |
| tests: `apps/platform-api/src/__tests__/reverify.test.ts`, `apps/forensic-api/src/__tests__/stepup-report-publish.test.ts`, `apps/platform-web/src/__tests__/reverify.test.tsx`, `e2e/tests/stepup-publish.spec.ts` (NEW); `report-publish-validation.test.ts`, `report-approval.test.ts` (precondition, §4b) | §6 | FR-015-tests WP-5 |
| `docs/reviews/security-review-ap-kavach-p06-2026-12-02.md` (NEW), `docs/reviews/fr015-requirement-driven-test-changes.md` (#4) | review + record | security-review skill; X-03 |

## 4. Exit criteria → command output

Log dir of the GREEN run: `docs/spec/ap-kavach/pipeline/logs/checks/p06-20261203-001030/` (gitignored).

| ID | Command | Result |
|---|---|---|
| P06-X1 | `npm --workspace apps/platform-api run test -- reverify launch && npm run test:forensic -- stepup report-publish` | exit 0 — `Tests 18 passed (18)`; `Tests 20 passed (20)` (`P06-X1.log`) |
| P06-X2 | `npm run test:forensic` | exit 0 — `Test Files 51 passed (51) / Tests 426 passed (426)` (`P06-X2.log`) |
| P06-X3 | `npx playwright test e2e/tests --grep 'step-up'` | exit 0 — `5 passed` (`P06-X3.log`) |
| P06-X4 | `node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs` | exit 0 — `20 locale files, 0 errors, 0 warnings`; `17 files scanned, 0 findings` |
| P06-X5 | `rg -n "stepup_session" apps/forensic-api/src/routes/report.routes.ts \| wc -l` | `6` (≥ 1) |
| P06-V | baseline `test:dopams && test:forensic && test:social-media` | 411/411, 426/426, 569/569; DB_READY in all three |

**C-2 release hold:** X1 and X5 pass. Lifting the hold is the human gate's decision; the executor has not lifted it.

### 4b. Requirement-driven test change (record #4 in `docs/reviews/fr015-requirement-driven-test-changes.md`)
FR-001 TC-039 (`report-publish-validation.test.ts`) and the TC-040 fixture (`report-approval.test.ts`) published as
supervisor1 with no step-up. That was the interim behaviour that FR-001 R-5 itself time-boxed until FR-015. Both now
add the **precondition** `createStepUpSession(supervisor, 'report_publish')`, which is the production function the
step-up launch calls. **Every assertion is unchanged**, and no test was skipped or deleted.

## 5. Last output of `bash docs/spec/ap-kavach/pipeline/checks/p06.sh` (2026-12-03 00:10, exit 0)

```text
== P06 exit-criteria ==
  ok   apps/platform-web/src/components/ReverifyDialog.tsx
  ok   apps/forensic-api/src/routes/report.routes.ts
  ok   P06-X5 stepup_session referenced in report.routes.ts (6)
  ok   P06-X1 platform-api reverify/launch + forensic stepup/report-publish
  ok   P06-X2 forensic suite (FR-001 report-publish tests still green)
  ok   P06-X3 playwright step-up
  ok   P06-X4 check-locales + check-i18n-usage
  ok   P06-V baseline regression (test:dopams, test:forensic, test:social-media)
  ok   P06-V DB_READY in all three suites
  ok   dir apps/platform-web/src
  ok   dir apps/forensic-ui/src
  ok   P06-UI no px media-query breakpoints in apps/platform-web/src apps/forensic-ui/src (0)
  ok   P06-UI no 100vh in apps/platform-web/src apps/forensic-ui/src (0)
  ok   P06-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  HUMAN C-2: release hold on forensic-api may be lifted only when X1 and X5 pass — human decision at this gate
  HUMAN security-review: step-up only for forensic + report_publish; single-use row consumed in the publish txn; ReverifyDialog bottom sheet
  HUMAN release: confirm per-user 15-min step-up row is acceptable (FR-015 O-7)
== GREEN — P06 exit-criteria met ==
```

**Environment.** `KV_ENV_APP_PORT=56661 KV_ENV_PROBE_PORT=56662 bash docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh up`
was run only after `docker ps` showed no `kv-env-*`/`kv-verify-*` container (P07 shares these names). Each check run
used a freshly built environment, which was torn down afterwards (`… down`). The exports were kept in a mode-600
scratch file during the run and deleted afterwards; nothing was committed. Signing keys are generated per test run,
and the TOTP fixture is the public RFC 6238 vector. A grep of the check logs for a private JWK `"d"` member found none.

**Run history (honest).** Run 1 (00:00) was RED on P06-V only. In the third forensic pass, the pre-existing
`crud.test.ts` TC-044 failed. It did not recur in 3 targeted re-runs or in the final run (§8 R-4). Run 2 (00:08) was
RED: the new F-1 task-route test assumed an open task existed. The test now creates its own task. Run 3 (00:10) was
GREEN.

## 6. Traceability (TC / acceptance → test file:line)

| Case | Test |
|---|---|
| TC-050 | `apps/platform-api/src/__tests__/reverify.test.ts:97` |
| TC-051 | `reverify.test.ts:134` |
| TC-052 | `reverify.test.ts:185` |
| TC-053 | `reverify.test.ts:211` |
| TC-054 | `reverify.test.ts:278` |
| (F-2) one TOTP → one step-up launch | `reverify.test.ts:247` |
| TC-055 | `apps/forensic-api/src/__tests__/stepup-report-publish.test.ts:102` |
| TC-056 | `stepup-report-publish.test.ts:140` |
| TC-057 (+ concurrency, rollback keeps row) | `stepup-report-publish.test.ts:177` |
| (F-1) task-action route needs the step-up | `stepup-report-publish.test.ts:222` |
| TC-058 | `stepup-report-publish.test.ts:254` |
| TC-059 | `stepup-report-publish.test.ts:263` |
| TC-060 | `apps/platform-web/src/__tests__/reverify.test.tsx:10`; browser: `e2e/tests/stepup-publish.spec.ts:314` |
| TC-UI-007 | `e2e/tests/stepup-publish.spec.ts:236` (360x640 + 1280x800) |
| TC-UI-009 (reverify dialog axe, en + te) | `stepup-publish.spec.ts:236`, `:304` |
| TS-FR015-INT-01 (reverify + forensic PUBLISH → 403 MFA_REQUIRED) | the reverify and stepup-report-publish files above |
| AT-FR015-06 (re-run) | `apps/forensic-api/src/__tests__/direct-login.test.ts` (shared suite, inside `test:forensic` 426/426), plus dopams / social-media in P06-V; step-up tokens are minted only for a TOTP session (`reverify.test.ts:185-245`) |
| FR-001 TC-039 / TC-040 (still green) | `report-publish-validation.test.ts:106`, `report-approval.test.ts` (P06-X2) |

## 7. Verification gaps
- The browser test mocks the platform launch redirect with an HTML `location.replace` instead of a real 302, because
  Chromium does not route the follow-up of a synthetic 3xx. The real 302 is asserted in `reverify.test.ts:185`.
- E2E runs on desktop Chromium with a mobile viewport. No real iOS safe-area or real-device run was done.
- No end-to-end run against live platform-api + forensic-api processes. The two halves meet through the launch-token
  contract, which is tested on both sides (`reverify.test.ts:211`, `stepup-report-publish.test.ts:102`).
- hi/pa `stepup.*` texts are drafts, marked for review (te/en are the LLD texts).

## 8. Remaining risks / security review status
Fresh-context review: `docs/reviews/security-review-ap-kavach-p06-2026-12-02.md` (verdict before fixes: NOT READY).
- **F-1 (P1) fixed** (`a7c0274`): the generic `POST /api/v1/tasks/:id/action` could PUBLISH without a step-up. Every
  path to PUBLISHED now goes through `publishWithStepUp`, and the workflow bridge fails closed. Test: `stepup-report-publish.test.ts:222`.
- **F-2 (P2) fixed**: one fresh TOTP now buys one step-up launch (the session is re-issued without `ma`). Residual:
  login sets `ma`, so a step-up is available for 300 s after sign-in without a second code. The LLD intends this (D-9).
- **F-3 (P3) fixed**: the role and FR-11 findings checks are re-run under the report lock.
- **F-4 (P3) partly**: rejections are logged (`stepup_rejected`, jti only). The 300 s / 300 s windows are kept as the
  LLD specifies; an `ma` aged 299 s can make the user loop once (fails closed).
- **F-5 (P3) partly**: the launch evidence records `?stepup=report_publish`, and creation/consumption are logged
  (ids only). Open: no forensic `audit_event` row for step-up creation/consumption, and a denied reverify's evidence
  claims carry `mfa.verified_at = now`. Left for an LLD audit-spec decision.
- **F-6 (P3) fixed**: reverify accepts `application/json` only (Origin check not added).
- **R-4 (pre-existing, outside P06)**: `packages/api-core/src/middleware/idempotency.ts` writes the cache in
  `onResponse`, after the reply. An immediate replay can miss it, so `crud.test.ts` TC-044 failed once under load.
  Moving the write to `onSend` broke `idempotency.test.ts` (async handlers that `send()` without returning), so the
  change was reverted. This needs its own fix.
- **O-7 (operator)**: the step-up row is per user, not per session, for 15 min.

## 9. Operator / human items
- C-2 release hold on forensic-api: X1 + X5 pass. The human gate decides whether to lift it.
- Confirm FR-015 O-7: a per-user (not per-session) 15-minute step-up row is acceptable.
- Review the hi/pa `stepup.*` drafts.
- Decide on F-5 audit rows (needs an LLD/audit amendment) and on R-4 (idempotency race).

## 10. Update 2026-12-03 — step-up audit + window (coordinator request; closes F-4 / F-5)

- **Audit.** Platform reverify: every outcome (allow, LOGIN_FAILED, LOGIN_LOCKED) is already written as
  `platform.auth:reverify` evidence (`gateway.ts` reverify; asserted at `reverify.test.ts` TC-050/TC-051). Forensic
  writes hash-chained `audit_event` rows through the new `writeStepUpAudit` (`workflow-bridge/audit-writer.ts`):
  `forensic.stepup:create` when the exchange creates a `stepup_session` (`auth.routes.ts`), and
  `forensic.stepup:consume` inside the publish transaction (`report.routes.ts`, before COMMIT). Both rows use
  entity `stepup_session` = the session id. The payload holds ids only (action, jti/at or reportId/transitionId) and
  never a token. Tests: `stepup-report-publish.test.ts` TC-055 (create row, entity id, no JWS) and TC-057 (consume row
  linked to the created one and the published report). The review's "denied reverify carries mfaVerifiedAt" point
  does not apply: `adminDecisionEvidence` snapshots only subject / session_id / source_version.
- **Window.** The platform mints a step-up launch only when the MFA age is ≤ 240 s (`STEPUP_MAX_MFA_AGE_MS`). Forensic
  stays at ≤ 300 s, so a token minted at the edge is still accepted. Forensic logs
  `{event:"stepup_rejected", jti, reason}` (TOTP_TOO_OLD / AT_MISSING / AT_IN_FUTURE) with no token. Tests:
  `reverify.test.ts` (241 s → reverify redirect, 240 s mints) and TC-055 (log shape, token absent). **Note for the spec
  owner:** LLD FR-015 WP-5 l.198 still says 300 s for the platform. The implementation now follows the coordinator's
  240 s; the LLD needs an amendment, and the executor has not edited it.
- **Known flaky (deferred, not touched):** `packages/api-core/src/middleware/idempotency.ts` caches in `onResponse`,
  so `crud.test.ts` TC-044 can fail under load (§8 R-4).
- **Check:** `bash docs/spec/ap-kavach/pipeline/checks/p06.sh` → exit 0, GREEN (2026-12-03 00:18; log dir
  `docs/spec/ap-kavach/pipeline/logs/checks/p06-20261203-001816/`: X1 19/19 + 20/20, X2 426/426, X3–X5 ok, baseline +
  DB_READY ok). One earlier run in this update was RED because the new tests pushed the exchange route over its
  10/min rate limit. The direct-only cases now call the hook directly.
