# Test Specification: FR-008 — AP police hierarchy and jurisdiction scoping
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-008.md` | Suites: TS-FR008-UNIT-01, TS-FR008-INT-01, TS-FR008-INT-02, TS-FR008-E2E-01, TS-AUTHZ-01 (platform rows) | Black-box oracle: AT-FR008-01 … 16, AT-FR008-E01 … E04*

## Setup
- **Unit** (`npm --workspace packages/authz run test`): pure functions; no DB.
- **platform-api integration** (`npm --workspace apps/platform-api run test -- hierarchy postings registry`): TH-DB-READY pattern copied into platform-api (`vitest.config.ts` globalSetup `src/test-global-setup.ts`): fresh `kavach-db:pg15` container, database `policing_platform`, `migrate-runner` (migrations 001-006, `seedHierarchy`, `syncAppRegistry`). App built with `createPlatformApp({ now: () => clock.now() })`; the gateway receives the same `now` (D-2). Fake clock `clock` starts at `2026-12-02T04:30:00Z` (10:00 IST). Admin cookie via `loginAs('admin', pw)` (password + TOTP, existing helper). In CI `DB_READY=false` fails the job.
- **Cross-service** (`TS-FR008-INT-02`): kavach-api `posting-change` test and `npm run test:dopams -- scope` (and forensic/social-media `scope`) use per-run Ed25519 keys (FR-001 D-2 pattern) to mint launch tokens with chosen `j`/`postings`.
- Personas (acceptance fixtures): P-ADMIN, P-DGP (`ap`), P-IG-R1 (`ap.rng_guntur`), P-SP-GNT (`…dst_2814`), P-SP-KRS (`…dst_2812`), P-SDPO-GNT1, P-CI-GNT1A, P-SHO-PS1, P-AN-GNT (analyst at Guntur), P-NOPOST.

## Test cases

| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-001 | Scope enum widened additively | Unit `claims.test.ts` | claims with scope `station`, `district`, `state`, `national`, `circle`, `subdivision`, `range`; and `county` | first seven valid; `county` → issue text "jurisdiction.scope must be station, circle, subdivision, district, range, state, or national" |
| TC-002 | `paths` validation | Unit | paths `["ap.rng_guntur"]`, `["AP.X"]`, 65 entries, absent | valid; invalid ("must be ltree paths"); invalid; valid (legacy claim) |
| TC-003 | `isWithinScope` = ltree `<@` | Unit `scope.test.ts` | (`ap.rng_guntur.dst_2814`, [`ap.rng_guntur`]) ; (`ap.rng_gunturx`, [`ap.rng_guntur`]) ; (`ap`, [`ap.rng_guntur`]) ; (x, []) | true ; false (label boundary) ; false ; false |
| TC-004 | `resolveScopePaths` union + reduction (D-5, AMB-13) | Unit | postings at `ap.rng_guntur.dst_2814`, `ap.rng_guntur`, `ap.rng_eluru.dst_2812` (additional charge) | `["ap.rng_guntur","ap.rng_eluru.dst_2812"]` (`dst_2814` absorbed; ordered by nlevel, then lexical) |
| TC-005 | Posting claim rank table (D-6) | Unit | each of 11 roles | rank_level/rankCode equal RLR-POSTING; analyst `rank:null, rank_level:null`; designation `"Superintendent of Police, Guntur"` for sp@Guntur |
| TC-006 | `roleAllowedAtLevel` | Unit | sho@DISTRICT, ci@CIRCLE, analyst@POLICE_STATION, sp@STATEWIDE_UNIT, cp@STATEWIDE_UNIT | false, true, true, true, false |
| TC-007 | Entitlement: legacy district request unchanged | Unit `entitlements.test.ts` | existing PB fixtures | identical decisions to the pre-change snapshot (all existing tests pass unmodified) |
| TC-008 | Entitlement: state-level module request (D-11) | Unit | AP claim scope `district`, paths `[…dst_2814]`, request `{IN, AP}`; same with paths `[]` | allow; deny |
| TC-009 | Entitlement: path request | Unit | request path `…dst_2812` with paths `[…dst_2814]` | deny; path `…dst_2814.sdv_281401` → allow |
| TC-010 | Migration 005 is a byte copy | Unit | sha256 of `005_hierarchy_postings.sql` vs `schema-amendments.sql` l.3-61 | equal |
| TC-011 | Seed loads the FR-002 file verbatim (AT-FR008-01) | Integration | after migrate | node count = file nodes + 5; for every station node `path`, `cctns_ps_cd`, coordinates equal the file; every station's ancestor levels in order STATE, RANGE\|COMMISSIONERATE, DISTRICT, SUB_DIVISION, CIRCLE; `code` unique |
| TC-012 | State-wide units (AT-FR008-02) | Integration | `SELECT … WHERE level='STATEWIDE_UNIT'` | 5 rows `SWU_CID, SWU_CYBER, SWU_GRP, SWU_WOMEN, SWU_INT`, parent `AP`, paths `ap.swu_*` |
| TC-013 | Seed idempotent | Integration | run `migrate-runner` again | 0 new migrations; hierarchy row count and `md5(string_agg(path::text||name_en||name_te, ',' ORDER BY node_id))` unchanged |
| TC-014 | Moved node refused | Integration | edit a copy of the file: one station's path changed; run `seedHierarchy` | throws "moved"; table unchanged (txn rolled back) |
| TC-015 | Node absent from file deactivated | Integration | file copy without one circle's subtree | those nodes `active=false`; not deleted |
| TC-016 | Path trigger (F-009) | Integration (SQL as migrator) | insert `ap.rng_guntur.x` with parent `AP` | P0001 `HIERARCHY_PATH_INVALID` |
| TC-017 | Parent-level trigger (CAV-B10, D-7) | Integration | insert POLICE_STATION under a DISTRICT; DISTRICT under STATE; CIRCLE under SUB_DIVISION | P0001 `HIERARCHY_PATH_INVALID`; P0001; ok |
| TC-018 | App registry synced (CAV-B10) | Integration | after migrate: `SELECT * FROM platform.app_registry WHERE app_id='kavach'` | 1 row: state pilot, launch_url `/domains/kavach`, gate passed, enforced true, evidence `P15-kavach-platform-sso` |
| TC-019 | Registry CHECK blocks a bad entry | Integration | `syncAppRegistry` with a test entry `state:'planned', launch_url:'/domains/x'` | throws 23514; no partial rows |
| TC-020 | Node search en/te/code | Integration | `GET /hierarchy/nodes?q=Gun`, `?q=గుంటూరు`, `?q=2814`, `?q=g` | Guntur district first (nlevel order); same node; same; 400 `ADMIN_BODY_INVALID` |
| TC-021 | Node search filters | Integration | `?under=ap.rng_guntur&level=DISTRICT` | only Guntur-range districts; `?limit=201` → 400 `ADMIN_BODY_INVALID` |
| TC-022 | Node search wildcard escaping | Integration | `?q=%25_` | 200, 0 nodes (no wildcard match-all) |
| TC-023 | Node with ancestors | Integration | `GET /hierarchy/nodes/<ps>` | ancestors STATE…CIRCLE in order; unknown id → 404 `HIERARCHY_NODE_NOT_FOUND` |
| TC-024 | Hierarchy read unauthenticated | Integration | no cookie | 401 `AUTH_REQUIRED` |
| TC-025 | Create posting happy path (T-UP-01) | Integration | P-ADMIN: `{nodeId:'2814', roleTemplate:'sp', effectiveFrom:today}` for P-SP-GNT user | 201; status ACTIVE; evidence row action `platform.admin.posting:create` with user, node, dates, additional charge (AT-FR008-15) |
| TC-026 | Future posting SCHEDULED | Integration | effectiveFrom = today+3 | 201 status SCHEDULED |
| TC-027 | Non-admin refused (AT-FR008-15) | Integration | P-DGP cookie POST | 403 `USER_MANAGE_PERMISSION_REQUIRED`; 0 rows inserted |
| TC-028 | Unknown property / bad date | Integration | body + `{foo:1}`; `effectiveFrom:'2026-02-30'` | 400 `ADMIN_BODY_INVALID` each |
| TC-029 | Unknown role | Integration | `roleTemplate:'constable'` | 400 `ROLE_TEMPLATE_UNKNOWN` |
| TC-030 | Back-dated start (D-4) | Integration | effectiveFrom = yesterday | 400 `POSTING_DATES_INVALID` |
| TC-031 | to < from | Integration | from today+5, to today+2 | 400 `POSTING_DATES_INVALID` |
| TC-032 | Unknown user / node | Integration | userId `nope`; nodeId `NOPE`; inactive node | 404 `USER_NOT_FOUND`; 404 `HIERARCHY_NODE_NOT_FOUND`; 404 `HIERARCHY_NODE_NOT_FOUND` |
| TC-033 | Role/level mismatch (AT-FR008-E02 server side) | Integration | sho on district node `2814` | 400 `POSTING_ROLE_LEVEL_MISMATCH` |
| TC-034 | Overlapping substantive (AT-FR008-14) | Integration | second substantive posting overlapping the active one | 409 `POSTING_OVERLAP`; body `error.conflict.postingId` = the active posting; row count unchanged |
| TC-035 | Additional charge may overlap (AT-FR008-13) | Integration | `isAdditionalCharge:true` at Palnadu (2815) while Guntur active | 201 |
| TC-036 | Concurrent substantive creates | Integration | two simultaneous POSTs, overlapping dates, same user | exactly one 201, one 409 `POSTING_OVERLAP` |
| TC-037 | End ACTIVE posting immediately (T-UP-03) | Integration | posting from today−10; PATCH effectiveTo = yesterday | 200 status ENDED; evidence `platform.admin.posting:end` |
| TC-038 | Shorten ACTIVE, still active (T-UP-05) | Integration | effectiveTo today+30 then today+10 | 200 ACTIVE |
| TC-039 | Extend ACTIVE refused | Integration | effectiveTo today+10 → today+20 | 409 `POSTING_HISTORY_IMMUTABLE` |
| TC-040 | ENDED immutable | Integration | PATCH on an ENDED posting | 409 `POSTING_HISTORY_IMMUTABLE` |
| TC-041 | Correct SCHEDULED (T-UP-04) | Integration | SCHEDULED, extend effectiveTo | 200 SCHEDULED |
| TC-042 | PATCH to < from | Integration | effectiveTo = from − 1 | 400 `POSTING_DATES_INVALID` |
| TC-043 | PATCH other user's posting | Integration | posting of user A via user B's path | 404 `POSTING_NOT_FOUND` |
| TC-044 | PATCH body extra field | Integration | `{effectiveTo, nodeId}` | 400 `ADMIN_BODY_INVALID`; row unchanged |
| TC-045 | Status by IST date (D-2) | Integration | clock 2026-12-02T19:00:00Z (= 03 Dec 00:30 IST); posting from 2026-12-03 | status ACTIVE (not SCHEDULED) |
| TC-046 | List postings ordering | Integration | 3 postings | newest `effective_from` first, statuses derived |
| TC-047 | Claims carry paths + postings (§7.1) | Integration | P-SP-GNT with Guntur substantive + Palnadu additional | `/api/v1/platform/me` claims `jurisdiction.paths` = both, scope `district`, `postings[]` two entries with `additionalCharge` |
| TC-048 | me/scope (API-PLAT-006) | Integration | same user | paths, rankLevel 4, primaryPosting = Guntur |
| TC-049 | Future posting grants nothing (AT-FR008-11) | Integration | P-NOPOST with posting from today+1; claims at today and at today+1 (clock advanced) | `paths: []` then `[…dst_2812]` |
| TC-050 | Role templates listing (AT-FR008-03) | Integration | `GET /admin/users/role-templates` | `posting_roles` = 11 entries matching RLR-POSTING; `platform_administrator` template present with no posting role |
| TC-051 | Kavach registry entry (AT-FR008-16) | Integration | `GET /api/v1/platform/apps` as P-SP-GNT; as a PB persona without kavach entitlement | kavach listed with launch_url `/domains/kavach`; not listed |
| TC-052 | Kavach launch fragment | Integration | `GET /domains/kavach` as P-SP-GNT with `PLATFORM_LAUNCH_TARGETS={"kavach":"https://k.test"}` | 302 `Location` = `https://k.test/#sso=<jws>&dlg=<jws>`; no `?` query; launch claims `a=kavach`, `j`, `postings`; dlg `aud=kavach`, `exp-iat=900`, `sub=u` |
| TC-053 | Kavach launch, no target | Integration | target unset | 503 HTML; no token minted (no `sso_launch_nonce` concern; launch evidence recorded) |
| TC-054 | Kavach launch, AP user without postings | Integration | P-NOPOST | launch allowed (the `ap_officer` template's stored scope is `state`, D-11) → 302 with `j:[]`; the kavach-api exchange answers 403 `SCOPE_NOT_RESOLVED` (FR-015 §2.3a) and domain apps refuse data (TC-060) |
| TC-055 | Launch claims for domain apps | Integration | `GET /domains/dopams` as P-SP-GNT | launch token carries `j`, `postings` |
| TC-056 | Domain path scoping (AT-FR008-09) | Integration (`test:dopams -- scope`, same in forensic, social-media) | seeded alerts/cases on units mapped to Guntur PS, Palnadu PS, Krishna PS; SSO sessions for P-IG-R1, P-SDPO-GNT1, P-CI-GNT1A | IG sees Guntur + Palnadu, not Krishna; SDPO/CI only own subtree; counts equal SQL ground truth |
| TC-057 | Out-of-scope single read (IDOR) | Integration | P-SP-GNT `GET /api/v1/alerts/<krishna alert>` in dopams | app's existing 404 code; body has no Krishna data |
| TC-058 | Unmapped unit = state (D-9) | Integration | alert on a unit with `hierarchy_path NULL`; P-SP-GNT and P-DGP | invisible to SP; visible to DGP |
| TC-059 | Legacy mode preserved (D-8) | Integration | direct-login session (`AUTH_DIRECT_LOGIN=true`, test env) | existing route tests unchanged and green (FR-001 baseline) |
| TC-060 | AP SSO session without postings | Integration | launch token `t=ap-police`, `j=[]`: dopams alerts list; kavach-api `POST /api/v1/auth/platform-sso` | 403 `SCOPE_NOT_RESOLVED` for both (AT-FR008-05) |
| TC-061 | Non-AP tenant SSO without paths | Integration | `t=kerala-police`, `j=[]` | legacy unit filter applies (same rows as before FR-008) |
| TC-062 | Posting change within 15 min (AT-FR008-10, THR-FR008-SCOPE-LATENCY) | Integration (fake clock, kavach-api `posting-change`) | user U session from launch at t0 (Guntur); admin ends Guntur (to = yesterday) and adds Krishna (from today) at t0+1 min | session `exp − iat ≤ 900`; at t0+14 min the old session still returns Guntur only (expected, bounded); at expiry the session is rejected; re-launch at t0+15 min returns Krishna only; no service holds scope past its credential |
| TC-063 | Ended posting removes scope (AT-FR008-12) | Integration | only posting ended (to = yesterday); re-launch | `j=[]` → `SCOPE_NOT_RESOLVED` |
| TC-064 | Backfill idempotent, column-only | Integration (each app) | run migrate twice with a 3-row CSV | 3 rows updated then 0; checksum of all other `organization_unit` columns unchanged; unmapped units logged |
| TC-065 | Backfill unknown node code | Integration | CSV row with `node_code` `NOPE` | migrate exits non-zero; no row updated |
| TC-066 | Silent re-launch scheduling (D-10) | Unit (vitest + jsdom, each UI auth module) | exp = now+120 s, visible, active 1 min ago | `location.assign` called at now+60 s with the platform launch URL; route saved in sessionStorage; hidden tab → not called; storage throwing → still calls assign |
| TC-067 | Return route restore | Unit | sessionStorage `#/alerts`; `javascript:x` | navigates to `#/alerts`; ignores the invalid value → role home |

## SQL invariant queries (must return 0)
```sql
-- no node whose path is not parent path + 1 label
SELECT count(*) FROM platform.hierarchy_node c JOIN platform.hierarchy_node p ON p.node_id = c.parent_id
WHERE subpath(c.path, 0, nlevel(c.path) - 1) <> p.path;
-- parent-level order holds
SELECT count(*) FROM platform.hierarchy_node c JOIN platform.hierarchy_node p ON p.node_id = c.parent_id
WHERE NOT ((c.level IN ('RANGE','COMMISSIONERATE','STATEWIDE_UNIT') AND p.level='STATE') OR (c.level='DISTRICT' AND p.level IN ('RANGE','COMMISSIONERATE'))
  OR (c.level='SUB_DIVISION' AND p.level='DISTRICT') OR (c.level='CIRCLE' AND p.level='SUB_DIVISION') OR (c.level='POLICE_STATION' AND p.level='CIRCLE'));
-- every posting's role matches its node level (RLR-POSTING)
SELECT count(*) FROM platform.user_posting u JOIN platform.hierarchy_node n ON n.node_id = u.node_id
WHERE u.role_template <> 'analyst' AND NOT (
  (u.role_template='dgp' AND n.level='STATE') OR (u.role_template='addl_dgp' AND n.level IN ('STATE','STATEWIDE_UNIT'))
  OR (u.role_template IN ('range_ig','range_dig') AND n.level IN ('RANGE','COMMISSIONERATE'))
  OR (u.role_template='cp' AND n.level='DISTRICT') OR (u.role_template='sp' AND n.level IN ('DISTRICT','STATEWIDE_UNIT'))
  OR (u.role_template IN ('sdpo','acp') AND n.level='SUB_DIVISION') OR (u.role_template='ci' AND n.level='CIRCLE')
  OR (u.role_template='sho' AND n.level='POLICE_STATION'));
-- no overlapping substantive postings (the constraint, checked independently)
SELECT count(*) FROM platform.user_posting a JOIN platform.user_posting b ON a.user_id=b.user_id AND a.posting_id<b.posting_id
WHERE NOT a.is_additional_charge AND NOT b.is_additional_charge
  AND daterange(a.effective_from, COALESCE(a.effective_to,'infinity'),'[]') && daterange(b.effective_from, COALESCE(b.effective_to,'infinity'),'[]');
-- every station node's cctns code exists in the simulator hierarchy file (checked in TC-011) and every app_registry launch row passes its gate
SELECT count(*) FROM platform.app_registry WHERE launch_url IS NOT NULL AND (platform_claim_gate_status <> 'passed' OR NOT server_side_claims_enforced);
```
Audit completeness for posting writes is asserted per request in TC-025 and TC-037 (evidence row with action, actor, target and detail).

## UI test scenarios (TS-FR008-E2E-01, `e2e/tests/platform-posting-editor.spec.ts`, 360×640 and 1280×800, en and te)
| TC | Page/Component | Action | Expected |
|---|---|---|---|
| TC-UI-001 | UsersPanel | Load as P-ADMIN | each row has a visible "Postings" button ≥ 44 px; table becomes cards < 48rem (`data-label` present) |
| TC-UI-002 | PostingEditor (AT-FR008-E01) | Open; search `గుంటూరు`, then `2814` | combobox lists Guntur with level badge and path; result count announced |
| TC-UI-003 | PostingEditor | Pick a CIRCLE node; open Role | only CI and Analyst offered (AT-FR008-E02) |
| TC-UI-004 | PostingEditor | Add overlapping substantive | inline `posting.conflict` naming the posting; "Mark as additional charge" sets the switch and Save succeeds |
| TC-UI-005 | PostingEditor | Save valid posting | toast `posting.saved` + `posting.scope_delay`; card shows status + dates; focus on the new card |
| TC-UI-006 | PostingEditor | End posting → ConfirmDialog | default date = yesterday; after confirm the card moves to History |
| TC-UI-007 | PostingEditor mobile | 360×640 | bottom sheet ≤ 90dvh; Save bar sticky with safe-area padding; no horizontal scroll at 320 px |
| TC-UI-008 | PostingEditor offline | `context.setOffline(true)` | Save/End disabled with `common.network_error` banner |
| TC-UI-009 | PostingEditor keyboard | Tab through | order: title, Close, End buttons, Unit, Role, From, To, Additional charge, Save, History; Esc closes and returns focus to the row button |
| TC-UI-010 | Shell branding | Load login and shell | "Andhra Pradesh Police" texts; no "Kerala" string and no `lang="ml"` element in the DOM |
| TC-UI-011 | Launcher (AT-FR008-E03) | P-SP-GNT clicks KAVACH | kavach-ui SsoGate then District dashboard; no login form |
| TC-UI-012 | axe | each state of the editor | 0 serious/critical violations (NFR-6) |

## Coverage checklist
- [x] Happy path (TC-025, 037, 052, 056)
- [x] Every named error code: `AUTH_REQUIRED` 024, `CLAIMS_DENIED` (TS-AUTHZ-01 generated row), `USER_MANAGE_PERMISSION_REQUIRED` 027, `ADMIN_BODY_INVALID` 020/028/044, `ROLE_TEMPLATE_UNKNOWN` 029, `POSTING_DATES_INVALID` 030/031/042, `POSTING_ROLE_LEVEL_MISMATCH` 033, `USER_NOT_FOUND`/`HIERARCHY_NODE_NOT_FOUND` 032, `POSTING_NOT_FOUND` 043, `POSTING_OVERLAP` 034/036, `POSTING_HISTORY_IMMUTABLE` 039/040, `HIERARCHY_PATH_INVALID` 016/017, `SCOPE_NOT_RESOLVED` 060/063, `OUT_OF_SCOPE` (kavach route suites, AT-FR008-08)
- [x] Auth: valid and invalid role (025/027, TS-AUTHZ-01 rows AUTH-PLAT-001..008)
- [x] Validation required/format (028-031)
- [x] Boundaries (TC-020 q length, TC-021 limit, TC-045 IST midnight)
- [x] State transitions valid T-UP-01/03/04/05 and invalid (039, 040)
- [x] Concurrency (036)
- [x] Scope latency (062) and SQL invariants
