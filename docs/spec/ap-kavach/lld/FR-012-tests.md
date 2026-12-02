# Test Specification: FR-012 — AI sign-off gate core
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-012.md` (legacy paths: `FR-012-legacy-enforcement.md` §10) | Suites: TS-FR012-DB-01, TS-FR012-UNIT-01, TS-FR012-INT-01, TS-FR012-INT-02, TS-FR012-INT-03, TS-FR012-INT-04, TS-FR012-E2E-01, TS-AUDIT-01, TS-AUTHZ-01 | Date: 2026-12-02*

Every case must pass before FR-012 merges. DB suites follow TH-DB-READY (`DB_READY=false` in CI is a failure). Black-box oracle: `acceptance/acceptance-cases.yaml` AT-FR012-01…35, E01…E09 — this file is the white-box layer under them.

## Environment
```bash
docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db
export NODE_ENV=test AUTH_DIRECT_LOGIN=true DATABASE_SSL=false
npm --workspace packages/ai-signoff run build
npm --workspace packages/ai-signoff run test -- unit db routes single-write-path      # TS-FR012-UNIT-01, TS-FR012-DB-01
npm --workspace apps/kavach-api run test -- signoff-queue signoff-expiry audit authz-matrix   # TS-FR012-INT-01 (kavach part), TS-AUDIT-01, TS-AUTHZ-01
npm run test:dopams -- signoff delegation && npm run test:forensic -- signoff delegation && npm run test:social-media -- signoff delegation
npx playwright test --config=e2e/playwright.kavach.config.ts signoff-queue           # TS-FR012-E2E-01
```
DB fixtures (`packages/ai-signoff/src/__tests__/fixtures.ts`): a fresh DB per suite built from `001` + `003` (kavach-shaped) and, for the domain-app suites, the app migrations + `001` + `002` + `003`; login `dopams_api` (member of `ai_signoff_runtime`, not owner) for every denial probe. Principals (`principal(username, postings[], source)`): `sp_gnt` (SP, rank 4, `ap.rng_guntur.2807`), `ig_r1` (Range IG, 5, `ap.rng_guntur`), `dgp` (7, `ap`), `sdpo_gnt1` (3, `ap.rng_guntur.2807.280701`), `ci_gnt1a` (2, `…280701.28070101`), `sho_ps1` (1, `…28070101.2807000101`), `sp_krs` (4, Krishna district), `analyst_gnt` (analyst posting, rank null), `admin` (`platform_administrator`, no postings), `svc_ci` (service), `system:risk-scoring`. Output factory `raise(type, nodePath, requestedBy, expiresAt?)` via `raiseOutput`.

## Test cases

| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-001 | Raise adverse type → PENDING_REVIEW (AT-FR012-01) | DB | `raiseOutput` for each of the 6 protected types (patrol with expiry) | status `PENDING_REVIEW`; `requested_by` lower-cased/trimmed; client-supplied status in a direct INSERT ignored |
| TC-002 | Raise informational type | DB | `TREND_SUMMARY` | status `INFORMATIONAL`; `ai_output_is_usable` true; `usablePayload` returns payload (AT-FR012-13) |
| TC-003 | Patrol output without expiry | DB | `raiseOutput(PATROL_RECOMMENDATION, expiresAt: undefined)` | `SignoffError` `AI_OUTPUT_EXPIRY_REQUIRED` (500); no row |
| TC-004 | Unknown output type | DB | `raiseOutput('NOT_A_TYPE')` | `AI_OUTPUT_TYPE_UNKNOWN` (404) |
| TC-005 | CONCUR happy path (T-SO-01, T-AO-01) | DB | `RISK_FLAG` at `…2807` by `system:risk-scoring`; `signOffAndApply` by `sp_gnt`, basis 30 chars two words | one `ai_signoff` row, `signed_at` within 5 s of DB `now()`, signer rank `SP`, level 4, node `ap.rng_guntur.2807`; output `SIGNED_CONCUR`; `usablePayload` = original payload |
| TC-006 | MODIFY (T-AO-02, AMB-18) | DB | kavach `PATROL_RECOMMENDATION` + stub validator that accepts; modifiedPayload `{areas:[…]}` | status `SIGNED_MODIFIED`; `usablePayload` returns `modified_payload`, never the original |
| TC-007 | REJECT (T-AO-03) | DB | REJECT by `sp_gnt` | status `REJECTED`; `ai_output_is_usable` false; `usablePayload` → `AI_GATE_SIGNOFF_REQUIRED`; `assertUsable` → `AI_GATE_SIGNOFF_REQUIRED` (AT-FR012-24) |
| TC-008 | Self sign-off (AMB-13, AT-FR012-14/15) | DB | output requested by `SP_GNT ` (case/space); signer `sp_gnt` whose principal also holds an additional-charge posting at `ap.rng_guntur` | 403 `AI_SIGNOFF_SELF` before insert; DB direct INSERT with the same id → `AI_SIGNOFF_SELF` |
| TC-009 | Rank boundary (AT-FR012-16) | DB | `LEGAL_SECTION_SUGGESTION` (min 2) by `sho_ps1` (1) and `ci_gnt1a` (2) at the station node | 403 `AI_SIGNOFF_RANK`; CI → 201 |
| TC-010 | Out of jurisdiction, ranked (D-3, AT-FR012-17) | DB | `RISK_FLAG` at Guntur district; signer `sp_krs` | 403 `AI_SIGNOFF_OUT_OF_SCOPE`; `ig_r1` → success |
| TC-011 | Signer posted below the node (AT-FR012-18) | DB | `RISK_FLAG` at district `…2807`; signer `sdpo_gnt1` | 403 `AI_SIGNOFF_OUT_OF_SCOPE` (posting does not cover the district) |
| TC-012 | No ranked posting (AT-FR012-19) | DB | signers `analyst_gnt`, `admin`, principal with no postings | 403 `SIGNER_POSTING_REQUIRED` each; no row |
| TC-013 | Service / system principal (AMB-17, AT-FR012-10) | Unit+DB | principal `svc_ci` source `session`; `system:risk-scoring`; delegation principal with sub `svc_kavach_api` | 403 `FORBIDDEN`; no transaction opened (pool client query log has no `BEGIN`) |
| TC-014 | Second sign-off (forbidden ABSENT→RECORDED) | DB | sign twice | second → 409 `AI_SIGNOFF_NOT_PENDING` (AT-FR012-21) |
| TC-015 | Concurrent sign-off (AT-FR012-23) | DB | two `signOffAndApply` by `ig_r1` and `dgp` started together (barrier) | exactly one success; the other 409 `AI_SIGNOFF_NOT_PENDING` (via `FOR UPDATE` wait or `ai_signoff_output_id_key`) |
| TC-016 | Expired output (AC-012-5, AT-FR012-20) | DB (fake clock not possible in DB: raise with `expires_at = now() + 2 s`, sleep 3 s) | sign after expiry | 409 `AI_SIGNOFF_EXPIRED`; afterwards `SELECT status` = `EXPIRED` immediately (D-6 single-row expire); `list(status=PENDING_REVIEW)` excludes it before and after |
| TC-017 | Basis rules (AMB-24, AT-FR012-05/06) | Routes | basis missing; 19 chars; 4001 chars; 25 chars `"1234567890 !!!!! 12345678"`; Telugu `"ఈ సమాచారం నిజమని నేను తనిఖీ చేశాను"` | 400 `VALIDATION_ERROR` ×3; 400 `AI_SIGNOFF_BASIS_INVALID`; Telugu → 201 |
| TC-018 | Forbidden body fields (AT-FR012-07) | Routes | body + `signedAt`, `signerRank`, `signerNodePath` (each alone) | 400 `VALIDATION_ERROR`; no row |
| TC-019 | Direct backdating (AT-FR012-08) | DB | `INSERT INTO ai_signoff (…, signed_at) VALUES (…, '2020-01-01')` as owner | row `signed_at` = DB `now()` (±5 s) |
| TC-020 | Immutability (AT-FR012-09, TS-FR012-DB-01) | DB as `dopams_api` | UPDATE/DELETE `ai_signoff`; UPDATE `ai_output.payload`; DELETE `ai_output`; `UPDATE ai_output SET status='SIGNED_CONCUR'` without sign-off; status change on a final row; `EXPIRED` before `expires_at`; TRUNCATE each gate table; `ALTER TABLE ai_signoff DISABLE TRIGGER ALL` | `AI_SIGNOFF_IMMUTABLE`; `AI_OUTPUT_IMMUTABLE` ×2; `AI_OUTPUT_NO_SIGNOFF`; `AI_OUTPUT_STATUS_FINAL`; `AI_OUTPUT_NOT_EXPIRED`; `AI_GATE_NO_TRUNCATE` / permission denied; `42501` permission denied  Runtime login (`dopams_api`): statements it holds no privilege for (UPDATE/DELETE `ai_signoff`, UPDATE `ai_output.payload`, DELETE `ai_output`) → 42501; the trigger codes (`AI_SIGNOFF_IMMUTABLE`, `AI_OUTPUT_IMMUTABLE`) are asserted **as the owner** (P02 finding C). |
| TC-021 | Final status and status mismatch (forbidden rows) | DB as owner | (a) `UPDATE ai_output SET status = 'REJECTED'` on a `SIGNED_CONCUR` row; (b) one transaction: `ALTER TABLE ai_signoff DISABLE TRIGGER trg_ai_signoff_apply` (owner-only probe), INSERT a REJECT sign-off for a pending output, `UPDATE ai_output SET status = 'SIGNED_CONCUR'`, then ROLLBACK | (a) `AI_OUTPUT_STATUS_FINAL`; (b) `AI_OUTPUT_STATUS_MISMATCH` |
| TC-022 | MODIFY rules (D-5) | Unit+DB | MODIFY without payload; REJECT with payload; MODIFY on kavach `RISK_FLAG`; MODIFY on kavach patrol with no validator registered; validator throws `VALIDATION_ERROR` | 400 `AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED`; 400 `VALIDATION_ERROR`; 422 `AI_SIGNOFF_MODIFY_NOT_ALLOWED` ×2; 400 `VALIDATION_ERROR`; no row in every case |
| TC-023 | Registry before insert | Unit | kavach output with `subject_ref 'unknown_table:…'` while registry lacks it; domain output whose table maps to `'NO_LEGACY_STATE'` | 500 `INTERNAL_ERROR`; zero inserts (query log) |
| TC-024 | assertRegistryComplete | DB | dopams DB with migration 002 and a registry missing `unocross_draft`; kavach registry `{recommendation: handler}` | throws `AI_SIGNOFF_REGISTRY_INCOMPLETE: unocross_draft`; kavach throws; complete registries pass |
| TC-025 | signerFromClaims selection | Unit | postings: SP `…2807` (4), additional charge IG `ap.rng_guntur` (5), analyst `…280701` (null); outputs at `…280701` and at `ap.rng_guntur` | `…280701` → SP `…2807` (longest covering ranked path); `ap.rng_guntur` → IG; tie of two equal-length covering postings → higher rank, then path ascending |
| TC-026 | isSignableBy reasons | Unit | items: own request; min rank 4 vs SDPO; outside scope; expired; signed | `OWN_REQUEST`, `RANK`, `OUT_OF_SCOPE`, `EXPIRED`, `NOT_PENDING`; signable item → `{signable:true}` |
| TC-027 | Infrastructure failure (§5 row 9, AT-FR012-25) | DB | pool client whose `query` throws `{code:'57P01'}` on the `INSERT INTO ai_signoff`; and `{code:'40001'}` | 503 `AI_SIGNOFF_WRITE_FAILED`, `Retry-After: 5`; ROLLBACK issued; output `PENDING_REVIEW`; no `ai_signoff` row |
| TC-028 | Legacy apply failure rolls back | DB (dopams) | handler.apply throws | no `ai_signoff`, no `ai_output_use`, output pending |
| TC-029 | Single write path (static) | Unit | grep `/insert\s+into\s+ai_signoff\b/i` in `apps/**/src`, `packages/**/src` | only `packages/ai-signoff/src/signoff.ts` |
| TC-030 | DB error map coverage (TS-FR012-UNIT-01) | Unit | every `db-trigger` code in error-taxonomy, every `constraint_map` entry | `mapDbError` returns the taxonomy code and status; unmapped 23505 → 500 `INTERNAL_ERROR`, body has no raw DB text; `SIGNOFF_HTTP` equals the YAML |
| TC-031 | list scope + own filter | DB | outputs at `…2807`, `…2808`, `ap`; principals `sdpo_gnt1`, `sp_gnt`, `analyst_gnt` (own 1 of 2) | only `<@` scope rows; analyst sees only own requests; `nodePath` outside scope → 403 `OUT_OF_SCOPE`; empty scope → 403 `SCOPE_NOT_RESOLVED` |
| TC-032 | list keyset + order | DB | 120 pending outputs with equal `created_at` pairs | pages of 50/50/20 with no duplicate/missing ids; ascending `(created_at, output_id)`; status `REJECTED` list descending; malformed cursor → 400 `VALIDATION_ERROR` |
| TC-033 | get out of scope | Routes | `GET /api/v1/ai-outputs/:id` for a Krishna output as `sp_gnt`; POST signoff for it | 404 `NOT_FOUND` both; no row |
| TC-034 | Output-type admin (AT-FR012-11/12, T-OT-01/02) | Routes+DB | PATCH `RISK_FLAG {informational:true}`; `PATCH SUSPECT_LINK {adverseCapable:false}`; `PATCH PATROL_RECOMMENDATION {minRankLevel:3}`; `{minRankLevel:5}`; `PATCH TREND_SUMMARY {informational:false}` then `{informational:true}`; `PATCH TRANSLATION {adverseCapable:true}`; `PATCH NOPE {…}`; non-admin | 409 `AI_OUTPUT_TYPE_PROTECTED` ×3; 200 (rank raised); 200 ×2 with 2 audit rows (`app_user_id` = admin) + app audit `ai_output_type.update`; 422 `AI_OUTPUT_TYPE_FLAGS_INVALID`; 404 `AI_OUTPUT_TYPE_UNKNOWN`; 403 `FORBIDDEN` |
| TC-035 | Type audit append-only | DB as `dopams_api` and as the owner | UPDATE/DELETE `ai_output_type_audit` | runtime: 42501 (no privilege); owner: `AUDIT_APPEND_ONLY` (P02 finding C) |
| TC-036 | Expiry sweep (T-AO-04) | DB | 3 pending outputs, 2 past expiry; two concurrent `startExpirySweep` ticks | 2 rows `EXPIRED`, return 2 once (other tick skipped by advisory lock); kavach job writes audit `ai_output.expire {expired: 2}` |
| TC-037 | Federated queue merge (AT-FR012-31) | INT (kavach + 3 stub apps on random ports implementing API-SIGN-001 with the package) | 7 kavach, 5 dopams, 3 forensic, 2 SM pending items with interleaved `created_at`; `limit=6` | page 1 = 6 oldest across apps, D-10 order; `sources` lists 4 apps `available:true`; following `nextCursor` pages return every item exactly once; last page `nextCursor: null` |
| TC-038 | Source unavailable (AT-FR012-32) | INT | dopams stub returns 500 / times out (4.5 s) | 200; dopams `available:false, error:'SIGNOFF_APP_UNAVAILABLE'`; others listed; composite cursor keeps dopams' previous value; when dopams recovers, its items appear on the next page call with nothing skipped |
| TC-039 | Platform exchange down | INT | stub platform-api 503 | non-kavach sources `DELEGATION_UNAVAILABLE`; kavach items listed |
| TC-040 | Token expiry retry (D-11) | INT | dopams stub answers 401 `DELEGATION_TOKEN_EXPIRED` once | exactly one re-mint and one retry; success |
| TC-041 | Delegation cache | INT | two queue calls within 60 s | one exchange call per app; after advancing time to `exp − 29 s` a new exchange |
| TC-042 | Forward relay (AT-FR012-33) | INT | forward CONCUR to dopams stub; stub answers 201, 403 `AI_SIGNOFF_RANK`, 409 `AI_GATE_SIGNOFF_REQUIRED`, 503 `AI_SIGNOFF_WRITE_FAILED`, then times out | statuses/bodies relayed unchanged ×4; timeout → 502 `SIGNOFF_APP_UNAVAILABLE`; no automatic retry (stub received 1 call) |
| TC-043 | Forward carries officer identity | INT | inspect stub request | `Authorization: Bearer <jwt aud=dopams, sub = officer>`; `X-Request-Id` = kavach request id; body has no rank/node/time |
| TC-044 | kavach local sign via queue | INT (kavach DB) | patrol output; POST `/signoff/queue/kavach/:id/signoff` as `ig_r1` | 201; one `kavach.audit_event` `signoff.submit` ALLOWED (no duplicate from the package) |
| TC-045 | Queue filters | INT | `app=forensic`; `nodePath` outside scope; bad cursor (non-base64, `v:2`, unknown key, > 2000 chars) | only forensic fetched; 403 `OUT_OF_SCOPE`; 400 `VALIDATION_ERROR` ×4 |
| TC-046 | Queue item detail | INT | `GET /signoff/queue/dopams/:id` stub 200, 404; stub down; platform down | relayed 200/404; 502 `SIGNOFF_APP_UNAVAILABLE`; 502 `DELEGATION_UNAVAILABLE` |
| TC-047 | Delegation token as kavach credential (F-005) | INT | bearer aud=kavach token on kavach `GET /api/v1/ai-outputs` | 403 `DELEGATION_TOKEN_AUDIENCE` |
| TC-048 | Domain app accepts delegation (SR-DELEGATED) | INT (dopams) | exchanged aud=dopams token on `GET /api/v1/ai-outputs`; token for aud=forensic; expired; tampered | 200 scoped by token jurisdiction; 403 `DELEGATION_TOKEN_AUDIENCE`; 401 `DELEGATION_TOKEN_EXPIRED`; 401 `DELEGATION_TOKEN_INVALID` |
| TC-049 | countSignable | INT | 3 signable, 1 own request, 1 above rank, forensic down | `{count:3, partial:true, unavailableApps:['forensic']}`; second call within 60 s served from cache (no source calls) |
| TC-050 | Rate limit | Routes | 61 sign-off POSTs in one minute by one user | 61st → 429 `RATE_LIMITED` |
| TC-051 | Audit of sign-off and refusal (AT-FR012-35, TS-AUDIT-01) | INT | one success; one `AI_SIGNOFF_RANK`; one forwarded via delegation | kavach/app audit rows with actor, action `signoff.submit`, resource `ai_output:<id>`, outcome ALLOWED / DENIED (`errorCode`), scope, request id; domain row has `delegationJti` and kavach's `X-Request-Id` |
| TC-052 | CAV-B09 grants | DB (kavach, logins in roles `kavach_api_runtime` / `kavach_worker_runtime`) | api login `SELECT * FROM analytics.risk_score`; `SELECT * FROM analytics.v_risk_score_usable`; worker login `UPDATE analytics.risk_score SET output_id = …` | `42501` permission denied; allowed; allowed |
| TC-053 | Runtime role has no destructive privilege (CAV-B05) | DB | `dopams_api`: DELETE `ai_output`; TRUNCATE `ai_signoff`; `CREATE TRIGGER` on `ai_output` | `42501` / `AI_GATE_NO_TRUNCATE` each  The `ai_output_use` clause moves to P12 with TC-074 (P02 finding B). |
| TC-054 | Migration list | Unit | `aiSignoffMigrations('kavach')`, `('dopams')` | `[001, 003]`; `[001, 002, 003]`; files 001/002 byte-equal to the data-model files |
| TC-055 | Startup exits on incomplete registry | INT (forensic) | start app with `report` handler removed | process exit code 1, log line `AI_SIGNOFF_REGISTRY_INCOMPLETE: report` |

## SQL invariants (0 rows after every DB/INT test)
```sql
-- no signed status without the matching sign-off
SELECT o.output_id FROM ai_output o LEFT JOIN ai_signoff s USING (output_id)
 WHERE (o.status = 'SIGNED_CONCUR'   AND s.decision IS DISTINCT FROM 'CONCUR')
    OR (o.status = 'SIGNED_MODIFIED' AND s.decision IS DISTINCT FROM 'MODIFY')
    OR (o.status = 'REJECTED'        AND s.decision IS DISTINCT FROM 'REJECT');
-- no sign-off on an output that was not pending at the time (signed outputs only)
SELECT s.signoff_id FROM ai_signoff s JOIN ai_output o USING (output_id) WHERE o.status IN ('PENDING_REVIEW','EXPIRED','INFORMATIONAL');
-- signer never the requester; signer node covers the output; rank meets the type minimum
SELECT s.signoff_id FROM ai_signoff s JOIN ai_output o USING (output_id) JOIN ai_output_type t USING (output_type)
 WHERE s.signer_user_id = o.requested_by OR NOT (o.node_path <@ s.signer_node_path) OR s.signer_rank_level < t.min_rank_level;
-- no expiry-requiring output without expiry; nothing pending past expiry after a sweep
SELECT o.output_id FROM ai_output o JOIN ai_output_type t USING (output_type) WHERE t.requires_expiry AND o.expires_at IS NULL;
-- signatures never precede the output
SELECT s.signoff_id FROM ai_signoff s JOIN ai_output o USING (output_id) WHERE s.signed_at < o.created_at;
-- protected types keep their flags
SELECT output_type FROM ai_output_type WHERE is_protected AND (informational OR NOT adverse_capable);
```

## UI test scenarios (TS-FR012-E2E-01; 360×800 and 1280×800; en and te)
| TC | Screen | Action | Expected |
|---|---|---|---|
| TC-UI-001 | SCR-009 | load as `ig_r1` with items from 4 apps | cards sorted by expiry then age; app chips with counts; patrol card shows countdown; nothing preselected anywhere |
| TC-UI-002 | SCR-009 | one app stub down | warning banner `queue.app_unavailable` (role=status) with Retry; empty state still shows the banner (AT-FR012-32) |
| TC-UI-003 | SCR-009 | as requester `sp_gnt` / as `sdpo_gnt1` for a patrol plan | `queue.own_request` / `queue.rank_view_only` text; detail opens without the form (AT-FR012-E02) |
| TC-UI-004 | SCR-010 | open item | no radio checked; submit disabled; enabling requires decision + valid basis; label follows decision (AT-FR012-E01) |
| TC-UI-005 | SCR-010 | Telugu basis of 2 words ≥ 3 letters, ≥ 20 chars | accepted end to end; recorded panel shows server time (AT-FR012-E05) |
| TC-UI-006 | SCR-010 | server 503 `AI_SIGNOFF_WRITE_FAILED` (route stub) | Alert in decision section; decision and basis kept; status still Pending (AT-FR012-E03) |
| TC-UI-007 | SCR-010 | someone else signs first (409 `AI_SIGNOFF_NOT_PENDING`) | recorded sign-off read-only + collapsible "Your unsent note" with the typed text (AT-FR012-E09) |
| TC-UI-008 | SCR-010 | expired patrol item | read-only expired panel with link to SCR-011 (AT-FR012-E09) |
| TC-UI-009 | SCR-010 phone | focus basis (virtual keyboard emulated by viewport 360×400) | sticky action bar visible, bottom padding ≥ safe-area inset (AT-FR012-E04) |
| TC-UI-010 | SCR-010 | domain item | `signoff.applies_action` sentence names the action and app |
| TC-UI-011 | SCR-009/010 | offline | cached queue with timestamp; submit disabled with `common.offline_action_disabled` |
| TC-UI-012 | SCR-010 | keyboard only | order: Back, heading, output, why, sources, radios, basis, submit; ConfirmDialog focuses Cancel; Esc closes; focus returns |
| TC-UI-013 | all | axe scan en/te | 0 serious/critical; touch targets ≥ 2.75rem; no horizontal overflow at 320px (TS-UI-A11Y-01) |

## Coverage checklist
- [x] Happy path CONCUR / MODIFY / REJECT and informational
- [x] Every error code in LLD §10 (TC-003…TC-053)
- [x] Auth: roles, service principals, delegation accept/reject, scope 404 vs 403
- [x] Validation: required, length, word rule, forbidden fields, cursor
- [x] State transitions T-AO-01..05, T-SO-01, T-OT-01..03 and every forbidden row
- [x] External failures: platform exchange, app down, timeout, token expiry
- [x] Concurrency: double sign-off, concurrent sweep
- [x] SQL invariants
- [x] UI: states, a11y, mobile, Telugu, offline
