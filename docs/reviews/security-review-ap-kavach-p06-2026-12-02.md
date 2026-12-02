# Security review — AP KAVACH P06 (FR-015 WP-5 forensic report-publish step-up)

- Date: 2026-12-02
- Scope: `git diff feat/ap-kavach-p01..HEAD` on branch `ap-kavach-p06` (commits 50e3a2b..aeffe3c). Not a full-codebase sweep.
- Method: `.claude/skills/security-review/SKILL.md` (authn, authz, input, data, audit, bugs), scoped to the diff and to the code paths the diff relies on.
- Spec: `docs/spec/ap-kavach/lld/FR-015.md` (D-9, WP-5, §5, AM-015-1..5); contracts `api.openapi.yaml` (platformReverify), `auth-matrix.yaml`, `error-taxonomy.yaml`.
- Tests run: `npm --workspace apps/platform-api run test -- reverify launch` (16/16 pass); `npm --workspace apps/platform-web run test` (19/19 pass). Forensic DB tests and E2E not run (they need a DB or docker).

## Verdict

**NOT READY** until F-1 is fixed. The step-up the diff introduces is enforced only on `POST /api/v1/reports/:id/transition`. A SUPERVISOR can still publish through the generic task-action route without any step-up. The rest of the implementation is sound: session `ma` is HMAC-protected, login and reverify share single-use TOTP, the step-up is limited to forensic + report_publish, the row lock and delete happen in the same transaction as the transition, and the `next` and return-route allow-lists are tight.

## Findings

### F-1 (P1, high confidence) — PUBLISH bypasses the step-up via `POST /api/v1/tasks/:id/action`

Evidence:
- `apps/forensic-api/src/workflow-definitions/forensic_report.json`: state `APPROVED` is `taskRequired: true, roleId: "SUPERVISOR"`; `PUBLISH` goes `APPROVED -> PUBLISHED`.
- `packages/workflow-engine/src/core/engine.ts:178-200`: the engine's safety net creates an open task whenever the target state is `taskRequired`, so every APPROVED report has a PENDING SUPERVISOR task.
- `apps/forensic-api/src/routes/task.routes.ts` + `packages/api-core/src/routes/task-routes.ts:58-92`: `POST /api/v1/tasks/:id/action {action:"PUBLISH"}` calls `executeTransition(task.entity_id, task.entity_type, action, ...)` directly. It does no step-up lookup and no `stepup_session` consumption. It also skips the unreviewed-findings check and `requireReportPublish` (both pre-existing gaps).
- `apps/forensic-api/src/middleware/auth.ts:70-80`: `MFA_REQUIRED_PATTERNS` no longer covers report transitions and never covered `/tasks/`.

Impact: any SUPERVISOR session (for example a stolen 15-minute forensic session) can bypass the D-9 / PC-001 control ("publishing needs that row and consumes it") without a fresh TOTP.

Fix: send every transition to `PUBLISHED` through one enforcement point. The simplest option is to move `publishWithStepUp` (or a "requires step-up" check) into `apps/forensic-api/src/workflow-bridge/index.ts::executeTransition`, keyed on `entityType === "forensic_report" && transitionCanReach(..., "PUBLISHED")`. Alternatively, wrap the `executeTransition` passed to `createTaskRoutes` so that a `forensic_report` action that can reach PUBLISHED is either refused or delegated to `publishWithStepUp`, returning 403 MFA_REQUIRED. Apply the FR-11 unreviewed-findings rule at the same point. Add an integration test: APPROVE, then task action PUBLISH without a step-up, then expect 403/409 with the state still APPROVED.

### F-2 (P2, high confidence) — one TOTP verification yields unlimited step-up rows (not single-use per TOTP)

Evidence: on every `GET /domains/forensic?stepup=report_publish` while `ma` is 300 s old or less, `apps/platform-api/src/auth/launch-routes.ts:205-215` mints `at = floor(ma/1000)` without consuming `ma`. `apps/forensic-api/src/routes/auth.routes.ts:24-29` then creates a new 15-minute `stepup_session` row for each such launch token. Only the launch nonce is single-use; `at` is not.

Impact: after one login or reverify, repeating the launch N times within 5 minutes creates N rows. Each row authorises one publish for 15 minutes, so one TOTP authorises N publishes over about 20 minutes. A fresh login also works this way because login sets `ma = now` (`gateway.ts:217`). A step-up is therefore available for 5 minutes after sign-in without a second code. The spec intends this, but the owner should know it. Each launch is a top-level GET, and SameSite=Lax sends the cookie on that, so a cross-site link can also create step-up rows for a user who signed in recently.

Fix (either option):
- (a) The platform consumes `ma` on a successful step-up launch: re-issue the session cookie with `ma` removed (same `s`/`e`) in the 302 response.
- (b) Forensic removes duplicates by TOTP time: store `(user_id, at)` in `stepup_session` with a unique index and `ON CONFLICT DO NOTHING`, or delete the user's older `report_publish` rows before inserting.

Option (a) also stops the cross-site link from creating rows. Record the choice against O-7.

### F-3 (P3, high confidence) — role guard and FR-11 findings check skipped when the best-effort state read is stale

Evidence: `apps/forensic-api/src/routes/report.routes.ts:460-476` runs `requireReportPublish` and the unreviewed-findings check only when an unlocked read gives `target?.toStateId === "PUBLISHED"`. Line 489 still sends the request to `publishWithStepUp` via `transitionCanReach`. That function re-checks the state under lock but does not re-check the role guard or the findings rule. If a concurrent APPROVE lands between the read and the transaction, PUBLISH goes ahead without the findings check. The engine's `ACTOR_ROLE SUPERVISOR` guard still applies and the step-up is still required, so the impact is limited to the FR-11 rule, and the gap is largely pre-existing.

Fix: inside `publishWithStepUp`, after locking the report, run the findings count and the role check on the same client before consuming the step-up.

### F-4 (P3, medium confidence) — freshness windows have no headroom; silent no-op on the forensic side

Evidence: the platform accepts an `ma` age of up to 300 000 ms (`launch-routes.ts:207`) and floors `at` to whole seconds. Forensic requires `now - at <= 300 s` (`auth.routes.ts:26-27`) and silently creates nothing when that fails. A launch at 299.x s therefore produces a token that forensic accepts for login but ignores as a step-up. The user presses Publish, gets MFA_REQUIRED again and goes round once more. This fails closed, so it cannot be exploited; it affects only UX and observability.

Fix: have the platform require 240 s or less (60 s token life plus 5 s clock-skew headroom), or have forensic accept up to 300 + 65 s. When `sa` is present but `at` is out of window, log `{event:"stepup_rejected", jti, reason}` (without the token).

### F-5 (P3, high confidence) — step-up issuance and consumption are not auditable end to end

Evidence:
- The launch evidence (`launch-routes.ts` `launchDecisionEvidence`) records only `path`. It records neither the `stepup` query nor the 302-to-reverify outcome.
- Forensic `createReportPublishStepUp` writes no audit event.
- `publishWithStepUp` deletes the row without recording which `session_id` authorised the publish.
- The reverify endpoint itself is audited correctly (`gateway.ts:282,289,295`), with no code or token in the evidence.
- `mintFor` puts `mfaVerifiedAt = now` into the evidence claims of a *denied* reverify, so the record reads as if MFA succeeded.

Fix: add `stepup: "report_publish"` and `outcome: "reverify_required"` to the launch evidence. Insert a forensic `audit_event` when a step-up is created (user, jti, at). Include the consumed `stepup_session.session_id` in the PUBLISH transition remarks or audit payload. For deny decisions, pass claims without `mfaVerifiedAt` (or omit the claims).

### F-6 (P3, medium confidence) — reverify accepts any Content-Type (same-site CSRF / lockout nuisance)

Evidence: `gateway.ts:251` calls `request.json()` without checking `Content-Type` or `Origin`. The cookie is `SameSite=Lax` (`gateway.ts:349`), so cross-site POSTs carry no cookie and cross-site CSRF is blocked. However, sibling hosts under the same registrable domain (`police-*.adssoftek.com`, see `DEFAULT_LAUNCH_TARGETS`) count as *same-site*. A compromised sibling could send `text/plain` simple requests that use up the victim's shared login/reverify failure counter (5 failures give a 5-minute lockout). Gaining anything still requires a valid TOTP.

Fix: require `content-type: application/json` (which forces a CORS preflight) and/or check `Origin` against the platform origin for `POST /auth/reverify` (and `/auth/login`).

## Checked and found sound

- **Session `ma` forgery:** `ma` is inside the HMAC-signed payload (`crypto.ts` `encodeSession`/`verifySessionToken`, timing-safe compare). A non-number or non-finite `ma` is dropped and the session counts as stale. Pre-release sessions without `ma` go to reverify.
- **TOTP replay across login/reverify:** both use `matchTotpStep` + `store.consumeTotpStep` (AM-015-2). A code used at login cannot be reused at reverify, and the reverse also holds.
- **Cookie re-issue:** `reissueSessionToken` keeps `u`, `s`, `e` and `m`. `Max-Age` is set to the remaining lifetime, so the session is never extended.
- **Lockout:** reverify checks and records failures in the shared `failures` map by username. The lock check runs before the TOTP is evaluated, and the outcome is audited.
- **Scope of step-up:** only `slug === "forensic"` with `stepup === "report_publish"` adds `at`/`sa`, and the token `aud` is the slug. `packages/authz/src/delegation.ts:408-422` checks that `at` is an integer and `sa` is in the enum. Forensic `onSession` acts only on `sa === "report_publish"`, and it runs after the nonce is consumed and the user is mapped (`platform-sso.ts:142-160`).
- **Single use / transaction:** `publishWithStepUp` locks the report row, re-checks that the report can be published, and locks the newest unexpired step-up row. It then runs the engine on the same client (`txn-manager.ts:7` joins the existing transaction), deletes the row and commits. Concurrent publishes run one after another. The loser gets 0 rows (PG `LIMIT ... FOR UPDATE` re-check) and so MFA_REQUIRED, or INVALID_STATE if both target the same report. A failed transition rolls back and keeps the row. No post-commit hooks are configured, so joining the transaction loses nothing.
- **Open redirect / XSS:** the server builds the platform-web `next` value as a constant, and the client re-validates it against `^/domains/[a-z-]+\?stepup=[a-z_]+$` (a path only, so it cannot be `//host`). The forensic return route must match `^#/[A-Za-z0-9/_-]{0,200}$` and is applied with `history.replaceState` (same origin). The forensic step-up URL is built from the server-supplied `platformLoginUrl`.
- **Logging:** the launch log contains only `jti` and `sa`. Nothing in the diff logs a token, code or cookie, and the reverify request body is never logged or placed in evidence.
