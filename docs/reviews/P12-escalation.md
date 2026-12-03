# P12 escalation — security repair round (2026-12-04)

Not a blocker: `p12.sh` is GREEN after the repair round. These are oracle questions where the spec is silent or the
repair departs from LLD wording. They need a human decision or a spec amendment. No spec, contract or test oracle was
edited.

## E-1 LLD FR-012-legacy §4.4: requested_by of lazily raised outputs (repair P12-R1)

- **LLD says:** lazily raised outputs carry `requested_by = system:<app>:legacy-backfill` (§4.4).
- **Defect found in review:** this lets the officer who requested an approval wait until the output expires and then
  sign the lazily raised replacement. `AI_SIGNOFF_SELF` compares the signer against the system requester, so it passes.
- **Implemented:** `lazyRaiseRequester` (`packages/ai-signoff/src/legacy.ts`) resolves the requester in this order:
  1. the latest human requester of an earlier output for the same subject;
  2. the row's own requester or creator (`alert.approval_requested_by`, `escalation_request.requested_by`,
     `unocross_draft.created_by`, forensic `report.created_by`, sm `report_instance.created_by`);
  3. only then `legacy-backfill`.

  Consequence: the author of a report or draft cannot sign it even when it was never raised through the gate.
- **Request:** amend §4.4 to the resolution order above, or rule otherwise.

## E-2 dopams REJECTED legal_mapping is terminal (repair P12-R5)

- **LLD is ambiguous:** §4.2 (line 222) says "If the row is not approved, R5 allows a later raise to swap the link", but
  says nothing about whether a REJECTED dopams AI mapping may be re-raised and approved. Forensic and sm already refuse
  this (`refuseDecided`).
- **Implemented:** forensic/sm parity — `409 AI_SIGNOFF_NOT_PENDING`, plus a state guard in `apply`.
- **Test change:** the prior executor's test `legacy-gate.test.ts` "REJECT keeps ai_output_id …" asserted the old
  re-approve. It now asserts the refusal, with the row and output unchanged. This tightens the test; it does not
  weaken it.
- **Request:** confirm in §4.3 that REJECTED is terminal for legal_mapping in all three apps.

## E-3 Bearer session tokens still accepted by the domain apps (repair P12-R4, not implemented)

- **Current state:** the domain-app session middleware (`packages/api-core/src/middleware/auth-middleware.ts:226-228`)
  accepts the session JWT from the cookie or from `Authorization: Bearer`.
- **What the spec says:** AM-P05-M2 requires cookie-only sessions: HttpOnly, Secure, SameSite=Strict, no token in the
  JSON body, no token in localStorage. All of that is now met, including the OIDC callback (P12-R4). Neither AM-P05-M2
  nor FR-015 §2.3 says the API must refuse a bearer session token.
- **Why it is not implemented:**
  - Since the token is no longer readable by page script, accepting bearer gives no script-theft path.
  - Refusing bearer would change the auth contract of every domain route.
  - It would also invalidate the bearer-based API suites (TS-FR001-INT-01 baseline, FR-008 scope suites).
- **Request:** operator or spec decision. If bearer must be refused, add an opt-in `cookieOnly` flag to
  `createAuthMiddleware` for the three domain apps. Delegation tokens on `/api/v1/ai-outputs*` already authenticate
  before that middleware and would be unaffected. The test suites would move to cookies in the same change.

## E-4 social-media `classification_result.review_status = AUTO_ACCEPTED` (repair P12-R6)

- **How the gate treats it:** the gate (`gate_sm_classification_fn`, migration 002) treats only `REVIEWED` as approval.
  `AUTO_ACCEPTED` is written by ingestion (`connectors/ingestion-pipeline.ts`, score ≥ threshold) and needs no sign-off.
- **What that means:** an AI RISK_FLAG classification is relied on (it drives alert auto-creation in
  `routes/classify.routes.ts`) with no human sign-off.
- **What the spec says:** LLD §3 row S-11 lists AUTO_ACCEPTED as a legacy state and §4.3 gates only REVIEWED. The LLD
  is silent on whether AUTO_ACCEPTED counts as "use" of an AI output.
- **Not changed:** semantics were left as they are.
- **Request:** decide whether AUTO_ACCEPTED should be gated, treated as informational, or renamed.
- **Fixed in P12-R6 (no semantics change):** re-classification no longer overwrites a REVIEWED (signed) row in
  `services/classifier.ts`, `routes/actor.routes.ts`, `routes/pipeline.routes.ts` or `connectors/ingestion-pipeline.ts`.
  The ingestion upsert itself was unreachable in practice: each run inserts a new `content_item`, and duplicates are
  refused by `idx_content_platform_post_unique`.
