# Test Specification: FR-014 — Patrol and resource recommendations
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-014.md` | Suites: TS-FR014-INT-01, TS-FR014-E2E-01, TS-AN-AUTH-01 (AN-005), TS-SM-01 (SM-RECOMMENDATION), TS-AUTHZ-01, TS-AUDIT-01, analytics pytest | Date: 2026-12-02*

Every case must pass before FR-014 merges. DB suites follow TH-DB-READY. Black-box oracle: AT-FR014-01…08, E01…E03 and AT-FR012-02/03/20/22/34 (recommendation parts).

## Environment
```bash
docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db
export NODE_ENV=test DATABASE_SSL=false
npm --workspace apps/kavach-api run migrate
npx tsx apps/kavach-api/scripts/load-station-scope.ts --file apps/cctns-simulator/data/ap-hierarchy.json
npx tsx apps/kavach-api/scripts/load-hierarchy-ref.ts --file apps/cctns-simulator/data/ap-hierarchy.json
npx tsx apps/kavach-api/scripts/load-station-strength.ts --file apps/cctns-simulator/data/ap-hierarchy.json
cd services/analytics && pytest -q tests/test_recommend.py && cd -                                # analytics unit + DB
npm --workspace apps/kavach-api run test -- recommendations state-machines authz-matrix audit       # TS-FR014-INT-01, TS-SM-01
npx playwright test --config=e2e/playwright.kavach.config.ts recommendations                       # TS-FR014-E2E-01
```
Fixtures: `insertFirEvent` (FR-011 fixture) to place OCCURRENCE FIRs with chosen IST hours; an APPROVED `hotspot_kde` model version with `params.bandwidth_m = 500`; stub analytics (for kavach-api tests) returning a canned AN-005 body / 503 / timeout; principals `sp_gnt` (requester), `ig_r1` (signer), `dgp`, `sdpo_gnt1`, `ci_gnt1a`, `sho_ps1`, `sho_ps9`, `sp_krs`; fake clock for kavach-api (`vi.setSystemTime`) where noted — DB expiry cases use real short shifts by inserting plans with `expires_at = now() + 3 s` through the create path with a stubbed `shiftWindow`.

## Test cases

| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-001 | Shift windows (AMB-29) | Unit (py + ts) | 2026-12-03 MORNING/EVENING/NIGHT | UTC `[00:30, 08:30)`, `[08:30, 16:30)`, `[16:30, 2026-12-04 00:30)` |
| TC-002 | Shift hour filter | Unit (py) | FIRs at IST 05:59, 06:00, 13:59, 14:00, 21:59, 22:00, 23:30 | MORNING {06:00, 13:59}; EVENING {14:00, 21:59}; NIGHT {05:59, 22:00, 23:30} |
| TC-003 | Cell assignment | Unit (py) | lat 16.30999999, lon 80.44 | cell (1630, 8044); polygon ring `[[80.44,16.30],[80.45,16.30],[80.45,16.31],[80.44,16.31],[80.44,16.30]]` |
| TC-004 | Time-decay weight | Unit (py) | ages 0, 14, 28 days | weights 1.0, 0.5, 0.25 |
| TC-005 | Ranking + determinism (AT-FR014-01) | Unit (py) | 3 dense cells, 10 sparse; `topN=5`; run twice | 5 cells ordered by risk desc (ties i, j asc); top risk 1.0; identical output both runs |
| TC-006 | Station of a cell | Unit (py) | cell with PS1 ×3, PS2 ×3 | `psCd` = smaller of PS1/PS2 |
| TC-007 | D'Hondt with caps (AC-014-3) | Unit (py) | weights [1.0, 0.5, 0.25], total 8, cap 4 | [4, 3, 1]; total 20 → [4, 4, 4]; weights all 0 → [0, 0, 0] |
| TC-008 | Strength bound (AT-FR014-05) | Unit (py) | PS1 strength 8 officers / 2 vehicles, 4 PS1 cells | Σ officers ≤ 8, Σ vehicles ≤ 2, all ≥ 0; every area has ≥ 1 reason incl. `STATION_STRENGTH` |
| TC-009 | Zero / missing strength (AT-FR014-06) | Unit (py) | PS1 strength 0/0; PS2 no row | PS1 areas 0/0; PS2 areas 0/0 with `NO_STRENGTH_DATA` |
| TC-010 | Reasons content | Unit (py) | cell with 6 shift FIRs of 10 total, inside DBSCAN hotspot 2 | `RECENT_FIRS.count 6`, `SHIFT_SHARE.share 0.6`, `TOP_CRIME_HEADS` ≤ 3 entries, `IN_HOTSPOT.clusterNo 2` |
| TC-011 | AN-005 contract | Integration (FastAPI TestClient + DB) | no token; `topN=51`; unknown district; no APPROVED `hotspot_kde`; no FIRs in lookback | 401 `AUTHENTICATION_REQUIRED`; 400 `VALIDATION_ERROR` ×2; 503 `ANALYTICS_UNAVAILABLE` reason `NO_APPROVED_MODEL`; 200 `areas: []` |
| TC-012 | Create happy path (AT-FR014-01, AT-FR014-03) | INT | `sp_gnt` POST `{districtPath: Guntur, shiftDate: today, shift: next}` with stub AN-005 of 10 areas | 201 status `PENDING_SIGNOFF`, `outputStatus PENDING_REVIEW`; one `ai_output` PATROL_RECOMMENDATION with `node_path` Guntur, `requested_by sp_gnt`, `expires_at` = shift end; `recommendation.expires_at` equal; 10 area rows equal to payload areas; `subject_ref recommendation:<id>`; audit `recommendation.create` |
| TC-013 | Create scope/role (AT-FR014-02) | INT | `sp_gnt` for Krishna; `sdpo_gnt1`; `districtPath` = a sub-division | 403 `OUT_OF_SCOPE`; 403 `FORBIDDEN`; 400 `VALIDATION_ERROR`; nothing created |
| TC-014 | Plannable shifts (D-8) | INT (fake clock) | ended shift; shift starting in 25 h; current shift; next shift | 400 `VALIDATION_ERROR` ×2; 201 ×2 |
| TC-015 | One live plan (D-9) | INT | create twice for the same slot; two concurrent creates; create after REJECT | 409 `CONFLICT` with `details.recommendationId`; exactly one 201 of the two; 201 after REJECT |
| TC-016 | Analytics down / empty (AT-FR014-08) | INT | stub 503, timeout (11 s), `areas: []`, area with a `psCd` outside the district | 503 `ANALYTICS_UNAVAILABLE` (reason passed through, `Retry-After: 30`) ×2, nothing created; 409 `CONFLICT` `noCandidateCells`; 500 `INTERNAL_ERROR`, nothing created |
| TC-017 | Guard rejects at creation (SM-RECOMMENDATION creation rejects) | DB | direct inserts: recommendation for a `RISK_FLAG` output; district outside the output node; expiry differs; output already signed; patrol output without expiry | `RECOMMENDATION_OUTPUT_TYPE`, `RECOMMENDATION_OUTPUT_SCOPE`, `RECOMMENDATION_EXPIRY_MISMATCH`, `RECOMMENDATION_OUTPUT_NOT_PENDING`, `AI_OUTPUT_EXPIRY_REQUIRED` |
| TC-018 | Sign CONCUR (T-RC-01; amended 2026-12-03 for R-04/R-05) | INT | plan requested by the district analyst (or `system:kavach:patrol-scheduler`); district SP `sp_gnt` CONCUR via `/signoff/queue/kavach/:outputId/signoff` | 201; GET → status `SIGNED`, `signoff` block filled; the requesting analyst signing → 403 `AI_SIGNOFF_SELF` when the analyst is the requester, otherwise 403 `AI_SIGNOFF_RANK` (no rank-4 posting); `sdpo_gnt1` (rank 3, covering the district) → 403 `AI_SIGNOFF_RANK`; an SP of another district → 404 from the queue (outputs outside the caller's scope are not visible, FR-012) |
| TC-019 | Sign MODIFY (AMB-18, AT-FR012-34) | INT | `ig_r1` MODIFY area 1 officers 3 → 4 (within PS1 strength 8) | 201 `SIGNED_MODIFIED`; GET area 1 `beatOfficers 4`, `originalBeatOfficers 3`; after issue, `sho_ps1` sees 4 and no original fields |
| TC-020 | Sign REJECT (T-RC-02, AT-FR012-24) | INT | REJECT | status `REJECTED`; issue → 409 `RECOMMENDATION_NOT_SIGNED` |
| TC-021 | Expiry (T-RC-03, AT-FR012-20) | INT | plan with `expires_at = now() + 3 s`; wait 4 s; sign; run `ai-output-expire` job | sign → 409 `AI_SIGNOFF_EXPIRED`; GET status `EXPIRED` immediately; issue → 409 `RECOMMENDATION_NOT_SIGNED`; job leaves it `EXPIRED` |
| TC-022 | Issue (T-RC-04, AT-FR014-04) | INT | signed plan with areas at PS1 and PS2, not PS9; `sp_gnt` issues | 201 status `ISSUED`, `issue.signoffId` = the output's sign-off; audit `recommendation.issue`; `sho_ps1` list `status=ISSUED&shiftDate=today` → plan with PS1 areas only; `sho_ps9` → empty |
| TC-023 | Issue before sign-off (AT-FR014-03, AT-FR012-02) | INT | pending plan | 409 `RECOMMENDATION_NOT_SIGNED`; no issue row; SHOs see nothing |
| TC-024 | Another output's sign-off (AT-FR012-22, AT-FR012-03; amended 2026-12-03) | DB | plans A (signed) and B; (1) B pending: INSERT issue for B with B's output and A's `signoff_id` (and, separately, with A's output → `RECOMMENDATION_OUTPUT_MISMATCH`, output checked first); (2) B signed: INSERT issue for B with B's output and A's signoff; (3) B signed: random signoff id | (1) `RECOMMENDATION_NOT_SIGNED` (issue guard fires before the FK); (2) `RECOMMENDATION_OUTPUT_MISMATCH` (composite FK `fk_issue_signoff` mapped); (3) `RECOMMENDATION_OUTPUT_MISMATCH` (FK mapped); 0 rows in every case |
| TC-025 | Second issue | INT | issue twice; two concurrent issues | 409 `RECOMMENDATION_ALREADY_ISSUED`; exactly one 201 |
| TC-026 | Issue immutable | DB | UPDATE/DELETE `recommendation_issue` | `RECOMMENDATION_ISSUE_IMMUTABLE` |
| TC-027 | Recommendation immutable | DB | UPDATE/DELETE `recommendation`; UPDATE/DELETE area; INSERT area after sign-off | `RECOMMENDATION_IMMUTABLE` each |
| TC-028 | Issue after shift end (D-15, CAV-B10) | INT + DB | signed plan, clock past `expires_at`; direct INSERT issue as owner | API 409 `RECOMMENDATION_NOT_SIGNED`; DB guard raises `RECOMMENDATION_NOT_SIGNED` |
| TC-029 | Truncate blocked | DB | TRUNCATE the three tables | `AI_GATE_NO_TRUNCATE` |
| TC-030 | Issue body ignored | INT | POST issue with JSON `{signoffId: <A's>, outputId: <A's>}` for plan B pending | 409 `RECOMMENDATION_NOT_SIGNED` (body not read) |
| TC-031 | MODIFY validator (AT-FR014-07) | INT | PS1 strength 8: MODIFY PS1 areas to total 9 officers; missing rankNo; extra rankNo; extra key; unchanged values; negative | 400 `VALIDATION_ERROR` (`details.psCd`, field, available 8, requested 9); 400 ×3; 400 `AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED`; 400; plan still `PENDING_SIGNOFF`, no `ai_signoff` row |
| TC-032 | Visibility (D-13) | INT | issued plan; GET list/get as DGP, IG R1, SP Guntur, SDPO GNT1, CI GNT1A, SHO PS1, SP Krishna; pending plan as SDPO | full view for the first three; station view (ISSUED only, in-scope areas) for SDPO/CI/SHO; SP Krishna 404/empty; SDPO pending → 404 |
| TC-033 | List filters and paging | INT | 60 plans across dates/shifts/statuses | `status` filter on derived status; `districtPath` filter outside scope → 403 `OUT_OF_SCOPE`; SHO filter by own district allowed; keyset pages without overlap |
| TC-034 | Strength loader | INT | run twice; station weight 2.0 and 0.6 | rows per station × 3 shifts; MORNING 12/2 and 6/1; NIGHT 9/2 and 5/1; second run no change, `is_synthetic` true |
| TC-035 | Audit (TS-AUDIT-01) | INT | create, failed create (OUT_OF_SCOPE), issue | `recommendation.create` ALLOWED + DENIED, `recommendation.issue` ALLOWED with actor, resource, scope |
| TC-036 | FR-011 consumers | INT | issued MODIFIED plan | FR-011 ISSUED_PLAN tile and RECO_STATUS reflect effective allocation and `ISSUED` |

## SQL invariants (0 rows after every INT/DB test)
```sql
-- every recommendation bound to its own patrol output with equal expiry, district inside the output node
SELECT r.recommendation_id FROM kavach.recommendation r JOIN ai_output o ON o.output_id = r.output_id
 WHERE o.output_type <> 'PATROL_RECOMMENDATION' OR r.expires_at <> o.expires_at OR NOT (r.district_path <@ o.node_path)
    OR o.subject_ref IS DISTINCT FROM 'recommendation:' || r.recommendation_id;
-- issues only for usable outputs, with the output's own sign-off, before expiry
SELECT i.recommendation_id FROM kavach.recommendation_issue i JOIN kavach.recommendation r USING (recommendation_id)
  JOIN ai_signoff s ON s.signoff_id = i.signoff_id
 WHERE i.output_id <> r.output_id OR s.output_id <> r.output_id OR s.decision = 'REJECT' OR i.issued_at >= r.expires_at;
-- original allocation within the snapshot strength
SELECT a.recommendation_id, a.ps_cd FROM kavach.recommendation_area a JOIN kavach.recommendation r USING (recommendation_id)
  JOIN ai_output o ON o.output_id = r.output_id
  CROSS JOIN LATERAL jsonb_to_recordset(o.payload -> 'stations') AS st("psCd" text, "availableOfficers" int, "availableVehicles" int)
 WHERE st."psCd" = a.ps_cd
 GROUP BY a.recommendation_id, a.ps_cd, st."availableOfficers", st."availableVehicles"
HAVING sum(a.beat_officers) > st."availableOfficers" OR sum(a.vehicles) > st."availableVehicles";
-- areas belong to the district's stations; risk in [0,1]; counts non-negative
SELECT a.recommendation_id FROM kavach.recommendation_area a JOIN kavach.recommendation r USING (recommendation_id)
  LEFT JOIN kavach.station_scope ss ON ss.ps_cd = a.ps_cd
 WHERE ss.ps_cd IS NULL OR ss.district_path <> r.district_path OR a.predicted_risk < 0 OR a.predicted_risk > 1
    OR a.beat_officers < 0 OR a.vehicles < 0;
-- at most one live plan per district × date × shift
SELECT r.district_path, r.shift_date, r.shift FROM kavach.recommendation r JOIN ai_output o ON o.output_id = r.output_id
  LEFT JOIN kavach.recommendation_issue i USING (recommendation_id)
 WHERE i.recommendation_id IS NOT NULL OR o.status IN ('SIGNED_CONCUR','SIGNED_MODIFIED')
    OR (o.status = 'PENDING_REVIEW' AND o.expires_at > now())
 GROUP BY 1, 2, 3 HAVING count(*) > 1;
```

## UI test scenarios (TS-FR014-E2E-01; 360×800 and 1280×800; en and te)
| TC | Screen | Action | Expected |
|---|---|---|---|
| TC-UI-001 | SCR-011 | SP Guntur generates (confirm) | progress text, then Pending sign-off with `reco.pending_note`; no Issue button; 'Open in sign-off queue' link (AT-FR014-E01) |
| TC-UI-002 | SCR-010 | SP opens own plan in the queue | view-only `queue.own_request`, no decision form (AT-FR014-E01) |
| TC-UI-003 | SCR-010 | IG R1 MODIFY with a total above strength | inline `reco.validation_strength`; submit disabled; within strength → signed with changes |
| TC-UI-004 | SCR-011 | after sign-off, Issue (confirm lists stations) | status Issued; issued by/at shown; Issue gone (AT-FR014-E02) |
| TC-UI-005 | SCR-011 | detail | ranked areas, risk word + value, 'changed from' for modified values, used-of-available totals, reasons, synthetic badge (AT-FR014-E03) |
| TC-UI-006 | SCR-011 | analytics down | Alert + Retry; Generate disabled 30 s |
| TC-UI-007 | SCR-011 | pick an ended shift / a shift 2 days ahead | `reco.validation_shift_past` / `reco.validation_shift_future`; Generate disabled |
| TC-UI-008 | SCR-011 | SDPO/CI/SHO direct route | PermissionNotice `reco.no_access` |
| TC-UI-009 | SCR-011 | offline | cached plan readable; Generate/Issue disabled with reason |
| TC-UI-010 | SCR-011 | keyboard + axe en/te; 320 px | shift radios reachable; ConfirmDialog focuses Cancel; 0 serious/critical; no horizontal overflow; table → cards with `data-label` |

## Coverage checklist
- [x] Happy path create → sign → issue
- [x] Every error code of LLD §9
- [x] Auth per role (create/issue district+, station view below district)
- [x] Validation: shifts, district level, MODIFY payload
- [x] SM-RECOMMENDATION: creation rejects, T-RC-01..04, every forbidden row
- [x] External failure: analytics down / no model / empty result
- [x] Concurrency: double create, double issue
- [x] Algorithm units: shift windows, cells, weights, ranking, D'Hondt, reasons, determinism
- [x] SQL invariants
- [x] UI: states, mobile, a11y, Telugu, offline
