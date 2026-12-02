# Test Specification: FR-011 — Crime map, alert rules, alerts and role dashboards
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-011.md` | Suites: TS-FR011-INT-01, TS-FR011-E2E-01, TS-SM-01 (SM-ALERT), TS-AUTHZ-01, TS-AUDIT-01, TS-NFR-PERF-02, TS-UI-A11Y-01, TS-FR016-I18N-01 | Date: 2026-12-02*

Every case must pass before FR-011 merges. DB suites follow TH-DB-READY. Black-box oracle: AT-FR011-01…19, E01…E11, AT-FR009-10/E01 (map side), AT-FR008-06 (scope matrix).

## Environment
```bash
docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db cctns-simulator kafka
export NODE_ENV=test DATABASE_SSL=false ALERT_AUTO_CLOSE_DAYS=7
npm --workspace apps/kavach-api run migrate
npx tsx apps/kavach-api/scripts/load-station-scope.ts --file apps/cctns-simulator/data/ap-hierarchy.json
npx tsx apps/kavach-api/scripts/load-hierarchy-ref.ts --file apps/cctns-simulator/data/ap-hierarchy.json
npm --workspace apps/kavach-api run test -- map alerts alert-rules dashboards trends kpi-views state-machines   # TS-FR011-INT-01, TS-SM-01
npm --workspace apps/kavach-api run test:load -- dashboards                                                   # TS-NFR-PERF-02
npx playwright test --config=e2e/playwright.kavach.config.ts crime-map alert-rules alerts role-dashboard     # TS-FR011-E2E-01
```
Fixtures (`apps/kavach-api/src/__tests__/fixtures/fr011.ts`): `insertFirEvent({firId, version, registeredAt, psCd, head, lon, lat, precision, status, finalReportAt, arrests[]})` writes `analytics.fir_event` directly (h3 cells computed with h3-js) — used where Kafka is not under test; `refreshKpi()` = `SELECT analytics.refresh_kpi_views()`; stub analytics server implementing AN-001 (configurable: ok / 503 `NO_APPROVED_MODEL` / timeout); principals as in FR-012-tests plus `sho_ps9` (station outside GNT1, same district), `sho_krs` (Krishna). Synthetic data only; names/places from the FR-002 generator.

## Test cases

| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-001 | Live incidents window + NONE excluded (AT-FR011-01, AT-FR009-10) | INT | FIRs at now, now−23h59m, now−24h01m, and one NONE in GNT1; `GET /map/incidents?areaPath=<Guntur>` as `sp_gnt` | features = the 2 in-window with precision; properties `fir_id, crime_head_cd, ps_cd, geo_precision, registered_at`; provenance synthetic |
| TC-002 | Incidents use latest version | INT | FIR v1 BOD, v2 PRP (same registration) | one feature with `crime_head_cd` of v2 |
| TC-003 | Incident window bounds | INT | `from`>`to`; span 8 days | 400 `VALIDATION_ERROR` |
| TC-004 | Scope on every map route (AT-FR008-06, NFR-5) | INT | `areaPath=<Krishna>` as `sp_gnt` on incidents, heatmap, hotspots, grid-counts, data-quality, compute | 403 `OUT_OF_SCOPE` each; analyst/admin (non-DQ) → 403 `FORBIDDEN`; no posting → 403 `SCOPE_NOT_RESOLVED` |
| TC-005 | Grid counts H3 + scope | INT | FIRs in 3 H3-8 cells incl. one STATION-precision and one NONE; caller SDPO GNT1 with a FIR just outside GNT1 in a shared cell | counts per cell from in-scope FIRs only; `count_station` = 1; NONE absent; polygon ring closed; `H3_7` aggregates parents |
| TC-006 | Grid counts metric grid | INT | `cell=GRID_1KM`, `GRID_500M` | cells are 1000/500 m squares in EPSG:3857 (envelope width = 1000/500 after transform back); counts equal manual SQL |
| TC-007 | Grid counts MVT | INT | `format=mvt` | `application/vnd.mapbox-vector-tile`, `X-Tile` header; decoded layer `grid_counts` has the same cell count as GeoJSON |
| TC-008 | Stored layer fresh district batch (D-5) | INT | KDE + DBSCAN batches for Guntur window 30 d computed 2 h ago; request area = Guntur | served; `stale:false`; `computedAt` = batch time; `heat_level` 5 for the top fifth |
| TC-009 | Below-district clip + recount | INT | same batch; request area GNT1 as `sdpo_gnt1`; one hotspot straddling GNT1 boundary with 10 FIRs (6 inside) | geometry clipped to GNT1 polygon; `fir_count` = 6; hotspots entirely outside dropped |
| TC-010 | On-demand compute when stale | INT | only a 30 h old batch; stub AN-001 ok | AN-001 called with `areaPath` = request area and window = now−W..now; new batch served `stale:false` |
| TC-011 | Analytics down → last layer (§5 row 7, AT-FR011-E02) | INT | stale batch only; stub AN-001 503 / timeout | 200 with the old batch, `stale:true`, `computedAt` old; no batch at all → empty features, `stale:true`, `computedAt:null` |
| TC-012 | State-level layers (AT-FR011-02) | INT | batches for 3 districts, one missing | DGP `areaPath=ap` → union of district features; no AN-001 call; `stale:true` because one district has none |
| TC-013 | Recompute | INT | `sdpo_gnt1` POST compute DBSCAN `params {eps_m: 600}`; `params {k: 5}`; stub 503 `NO_APPROVED_MODEL`; CI caller | 200 MapLayer + audit `analytics.hotspots.compute`; 400 `VALIDATION_ERROR`; 503 `ANALYTICS_UNAVAILABLE` reason `NO_APPROVED_MODEL`, `Retry-After: 30`; 403 `FORBIDDEN` |
| TC-014 | Data quality | INT | 5 OCCURRENCE, 3 STATION, 2 NONE in window; Kafka admin unreachable | counts `{5,3,2}`; lag/dlq null; admin with `areaPath=ap` → counts state-wide; admin `areaPath=<district>` → 403 `OUT_OF_SCOPE` |
| TC-015 | Consumer delta (F-014) | INT (Kafka + simulator) | FIR with 2 arrests (ARR, SUR), final report CS, then a child-table change | `fir_event` row has `fir_status_cd`, `final_report_at_utc` = earliest report (UTC), `arrest_at_utc` sorted (2), `h3_r8`, `h3_r7 = cellToParent(h3_r8, 7)`; NONE precision → h3 null |
| TC-016 | MV refresh function | DB | empty MVs; call twice; call as `kavach_api_runtime` login | first non-concurrent, second concurrent; `mv_refresh_log` rows for both MVs; api login → `42501` |
| TC-017 | Dashboard per level (AT-FR011-09) | INT | D-SIM-1K-like fixture; each role at own level | 200; FIR_COUNT, PENDENCY_*, ARRESTS, GEO_UNRESOLVED equal hand SQL over `fir_current` for the node (ground truth); provenance synthetic |
| TC-018 | KPI set per level (AT-FR011-10, CAV-002) | INT | 6 levels | tile `kpi` list equals §6.1 table in order; `labelKey` = `dashboard.kpi.<lower>` |
| TC-019 | Level and scope rules (SR-DASHBOARD-LEVEL) | INT | `/STATE?nodePath=ap` as `sp_gnt`; `/DISTRICT?nodePath=<Krishna>` as `sp_gnt`; `/DISTRICT?nodePath=<GNT1 sub-division>`; `/RANGE?nodePath=cpt_vjwd` (COMMISSIONERATE) as DGP | 403 `OUT_OF_SCOPE` ×2; 400 `VALIDATION_ERROR`; 200 |
| TC-020 | Period validation | INT | from > to; 366-day span | 400 `VALIDATION_ERROR` |
| TC-021 | Pendency as-of logic | Unit (SQL) | FIR registered T−70 d without report; T−95 d with report at T−10 d; T−95 d with report at T+1 d | PENDENCY_60 = 2 (first and third), PENDENCY_90 = 1 (third); baseline evaluated at F |
| TC-022 | Arrests attributed by FIR node | Unit (SQL) | FIR at PS1 with arrests in and before window | ARRESTS counts only timestamps in `[F,T)`; baseline previous window |
| TC-023 | Not-available tiles (D-12) | INT | no APPROVED anomaly/forecast versions; no DBSCAN batch | ANOMALIES, FORECAST_4W, HOTSPOTS_ACTIVE `value:null`; response still 200 |
| TC-024 | FORECAST_4W scope | INT | serving forecast; DISTRICT, SUB_DIVISION, STATE | `scope` OWN_DISTRICT / CONTAINING_DISTRICT (district path of containing district) / SUM_OF_DISTRICTS with null bounds; 4 weeks from current IST week |
| TC-025 | PENDING_SIGNOFFS tile | INT | countSignable stub `{count:3, partial:true}`; all sources fail | value passthrough; all fail → `null` |
| TC-026 | RECO_STATUS / ISSUED_PLAN | INT | current-shift plans: 1 pending, 1 issued (MODIFIED allocation) at PS1 | district tile counts `{PENDING_SIGNOFF:1, ISSUED:1}`; station `sho_ps1` ISSUED_PLAN shows the modified officers; `sho_ps9` → `plans: []` |
| TC-027 | Current shift at midnight | Unit | IST 02:30 on 2026-12-03 | NIGHT of 2026-12-02 (AMB-29) |
| TC-028 | Dashboard cache | INT | two calls within 30 s; data change between | second identical (cache); after 31 s new value |
| TC-029 | Trends district with STL | INT | serving forecast version with trend_component rows for Guntur PRP | weeks with trend/seasonal/resid; forecast 4 rows; `forecastScope.level OWN_DISTRICT` |
| TC-030 | Trends below district (Q-006, OI-15) | INT | `nodePath=<GNT1>`, `crimeHead=PRP` | counts = sum of `mv_weekly_node_counts` under GNT1 per IST week (zeros filled); components null; forecast of Guntur with `CONTAINING_DISTRICT` + district names en/te |
| TC-031 | Trends leaf head / state / no model | INT | `crimeHead=PRP_THF`; `nodePath=ap` with no serving version | leaf → MV counts, `forecast:[]`, level NONE; state no model → MV counts, NONE |
| TC-032 | IST week boundary (A-10) | Unit | FIR at 2025-01-05T18:31Z | counted in week 2025-01-06 |
| TC-033 | Anomaly list | INT | flagged rows at PS1, PS9, Krishna; `areaPath=GNT1` | only PS1 row; order week desc, score desc; cursor pages without overlap |
| TC-034 | Crime heads endpoint (Q-008) | INT | normal; DB down with cache; DB down no cache | 200 en/te names; stale cache served; 503 `CCTNS_DB_UNAVAILABLE` + `Retry-After: 30` |
| TC-035 | Hierarchy nodes endpoint | INT | `q=Tenali` as `sdpo_gnt1`; `under=<Krishna>`; `q` with `%` | only nodes in scope with bbox; 403 `OUT_OF_SCOPE`; `%` matched literally |
| TC-036 | Rule config roles (AT-FR011-03) | INT | POST rule as SDPO, SP, IG, DGP, CI, SHO, analyst | 201 ×4; 403 `FORBIDDEN` ×3 |
| TC-037 | Rule area rules (AT-FR011-04) | INT | SDPO GNT1: `nodePath=<GNT2>`; `nodePath=GNT1, areaPath=<PS in GNT2>`; `areaGeom` outside GNT1 polygon; self-intersecting polygon; unknown crime head `ZZZ` | 403 `OUT_OF_SCOPE`; 422 `ALERT_RULE_AREA_OUTSIDE_NODE` ×2; 400 `VALIDATION_ERROR` ×2 |
| TC-038 | Rule fires at threshold (AT-FR011-05) | INT (hook) | rule GNT1 theft 24 h threshold 5; 4 theft GNT1; 1 burglary GNT1; 1 theft Krishna; 1 theft GNT1 registered 25 h ago; 5th theft GNT1 | no alert until the 5th; then exactly 1 alert `observed_count 5`, `node_path` GNT1, `window_from` = IST-aligned 24 h bucket |
| TC-039 | Top-head rule matches leaves (D-8) | INT | rule `crime_heads ['PRP']`, events `PRP_THF`, `PRP_BUR` | both counted |
| TC-040 | One alert per bucket | INT | 3 more matching events after TC-038 | still 1 alert (UNIQUE no-op) |
| TC-041 | Sweep raises without event (AT-FR011-06) | INT | rule disabled, 5 matching events; enable; run `alert-rule-sweep` | alert raised by the sweep; second run no duplicate |
| TC-042 | Hook isolation (D-10) | INT | force hook error (rename a rule column via test-only failing stub `evaluate`) | `fir_event` and `consumed_event` committed; metric incremented; no alert; next sweep raises it after the stub is removed |
| TC-043 | Anomaly alerts (D-11) | INT | 2 flagged rows for serving version; run job twice | 2 ANOMALY alerts at station nodes with IST week window and observed count; second run no duplicates; no serving version → none, log `NO_APPROVED_MODEL` |
| TC-044 | Recipients (AMB-16, AT-FR011-07 amended) | INT | alert at GNT1; list as SDPO GNT1, SP Guntur, IG R1, DGP, CI GNT1A, SHO PS1, SP Krishna, SHO PS9 | listed for the first 6; not for SP Krishna, SHO PS9 |
| TC-045 | Acknowledge (T-AL-01, AT-FR011-08) | INT | SDPO acknowledges; SP acknowledges again; SHO PS9 acknowledges | 200 with who/when + audit `alert.acknowledge`; 409 `ALERT_STATUS_INVALID` (first acknowledger unchanged); 404 `NOT_FOUND` |
| TC-046 | Close (T-AL-02, T-AL-03) | INT | close OPEN as SHO PS1; close ACKNOWLEDGED as SP; close CLOSED | 200 (`acknowledged_by` null, `closed_by` = SHO); 200; 409 `ALERT_STATUS_INVALID` |
| TC-047 | Forbidden transitions (SM-ALERT) | INT | acknowledge CLOSED; acknowledge ACKNOWLEDGED; reopen attempt (no route exists → 404 route) | 409 `ALERT_STATUS_INVALID` ×2 |
| TC-048 | Auto-close (T-AL-04, T-AL-05) | INT | OPEN alert raised 8 d ago with no newer matching event; ACKNOWLEDGED 8 d ago; OPEN alert 8 d ago with a matching event 2 d ago | first two CLOSED by `system`, audit `alert.auto_close` actor `system`; third stays OPEN |
| TC-049 | Alert list filters and paging | INT | 120 alerts | keyset pages 50/50/20; filters status/source/crimeHead/from/to/nodePath; `nodePath` outside scope → 403 `OUT_OF_SCOPE`; response has `ruleThreshold`, `ruleWindowMinutes`, `closedBy` |
| TC-050 | Rule list + editable flag | INT | rules at district (by SP) and at GNT1; list as SDPO GNT1 | sees GNT1 rule only (district rule node not in scope); `editable:true`; PATCH district rule → 404 |
| TC-051 | Rule patch | INT | owner SP changes threshold; SDPO GNT1 patches a rule at GNT1 owned by SP | 200 + audit `alert_rule.update {changed:['threshold']}`; 200 (configurer, SR-RULE-CONFIG) |
| TC-052 | Audit (TS-AUDIT-01) | INT | create/update rule, acknowledge, close, recompute, denied acknowledge | one `kavach.audit_event` each with actor, action, resource, scope, outcome ALLOWED/DENIED |
| TC-053 | CAV-B09 review rule | Unit | grep `apps/kavach-api/src/{routes,map,dashboards,alerts}` for `analytics.risk_score` | 0 matches |
| TC-054 | Martin catalogue (INT-TILES) | INT | `GET ${TILE_SERVER_URL}/catalog`; Martin login `SELECT` on `analytics.fir_event` | only `area_boundary`; permission denied |
| TC-055 | NFR-3 load (TS-NFR-PERF-02) | Perf | LOAD-PROFILE, 100 connections, mix of NFR-3, MV refresh running every 5 min | p95 ≤ 2000 ms, error rate ≤ 1 %, ≥ 1000 requests per endpoint |
| TC-056 | NFR-2 end to end (AT-FR009-E01, map side) | INT (Kafka + simulator) | insert FIR in simulator | visible in `/map/incidents` ≤ 60 s |

## SQL invariants (0 rows after every INT test)
```sql
-- alert status values and stamps are consistent
SELECT alert_id FROM kavach.alert WHERE (status = 'ACKNOWLEDGED' AND (acknowledged_by IS NULL OR acknowledged_at IS NULL))
   OR (status = 'CLOSED' AND (closed_by IS NULL OR closed_at IS NULL)) OR (status = 'OPEN' AND closed_at IS NOT NULL);
-- rule alerts sit at their rule's area node; anomaly alerts have no rule
SELECT a.alert_id FROM kavach.alert a LEFT JOIN kavach.alert_rule r ON r.rule_id = a.rule_id
 WHERE (a.source = 'RULE' AND (r.rule_id IS NULL OR a.node_path <> coalesce(r.area_path, r.node_path)))
    OR (a.source = 'ANOMALY' AND a.rule_id IS NOT NULL);
-- no rule alert below its threshold; window length equals the rule window
SELECT a.alert_id FROM kavach.alert a JOIN kavach.alert_rule r USING (rule_id)
 WHERE a.observed_count < r.threshold OR a.window_to - a.window_from <> make_interval(mins => r.window_minutes);
-- rule areas inside rule nodes
SELECT rule_id FROM kavach.alert_rule WHERE area_path IS NOT NULL AND NOT (area_path <@ node_path);
-- MV equals the view after refresh
(SELECT fir_id, record_version FROM analytics.fir_current EXCEPT SELECT fir_id, record_version FROM analytics.mv_fir_kpi)
UNION ALL (SELECT fir_id, record_version FROM analytics.mv_fir_kpi EXCEPT SELECT fir_id, record_version FROM analytics.fir_current);
-- every station of station_scope has a hierarchy reference
SELECT ss.ps_cd FROM kavach.station_scope ss LEFT JOIN kavach.hierarchy_node_ref h ON h.node_path = ss.node_path WHERE h.node_path IS NULL;
```

## UI test scenarios (TS-FR011-E2E-01; 360×800 and 1280×800; en and te)
| TC | Screen | Action | Expected |
|---|---|---|---|
| TC-UI-001 | SCR-005 | load as SP Guntur | basemap from `/tiles/ap.pmtiles` and boundaries from `/tiles/martin/…`; zero requests to any other host (AT-FR011-12/13); attribution visible at both widths (AT-FR011-14) |
| TC-UI-002 | SCR-005 | toggle layers with keyboard | `aria-pressed` toggles; per-layer Loading text; legend lists active layers with computed time (AT-FR011-E01) |
| TC-UI-003 | SCR-005 | tampered `?area=<Krishna>` | resets to own node + toast `errors.out_of_scope` |
| TC-UI-004 | SCR-005 | analytics stub down | StaleDataNotice "computed at {{time}}"; Recompute disabled with reason (AT-FR011-E02) |
| TC-UI-005 | SCR-005 | offline | basemap still renders; layers from cache; `map.live_paused` (AT-FR011-E03) |
| TC-UI-006 | SCR-005 | List view | incidents + hotspots in a table/cards with `data-label`; station-precision incidents rendered as hollow rings on the map (AT-FR011-E04) |
| TC-UI-007 | SCR-006 | empty name, no crime head, window 10 min, threshold 0; server 422 area | inline errors + summary; area error on the Area field (AT-FR011-E05) |
| TC-UI-008 | SCR-006 | as CI/SHO/analyst | no nav entry; direct route PermissionNotice `rules.no_access` (AT-FR011-E06) |
| TC-UI-009 | SCR-006→007 | create rule, inject 5 FIRs, acknowledge | alert appears (pill), acknowledge updates in place (AT-FR011-E07) |
| TC-UI-010 | SCR-007 | as SHO PS1 | alert at GNT1 listed; Close visible (OI-09); ConfirmDialog focuses Cancel |
| TC-UI-011 | SCR-008 | each level | tiles in §6.1 order, synthetic label, delta sentences, drill-downs open the right screens (AT-FR011-E08) |
| TC-UI-012 | SCR-008 | as SHO | "Today's patrol plan" card first; `dashboard.no_plan` when none (AT-FR011-E09) |
| TC-UI-013 | SCR-008 | trend card | text summary + Show as table; forecast dashed and labelled; below district shows `dashboard.forecast_district_only` (AT-FR011-E10) |
| TC-UI-014 | SCR-007/008 | offline | cached with timestamp; acknowledge/close disabled (AT-FR011-E11) |
| TC-UI-015 | all four | axe + mobile checks en/te | 0 serious/critical; targets ≥ 2.75rem; no 320px overflow; inputs ≥ 1rem; every `:hover` has `:active` (AT-FR011-16/18) |
| TC-UI-016 | all four | locale parity | every key in en exists in te (AT-FR011-19, TS-FR016-I18N-01) |

## Coverage checklist
- [x] Happy paths for every endpoint
- [x] Every error code of LLD §11
- [x] Auth per role and scope (403/404 rules)
- [x] Validation: required, ranges, geometry, crime heads, cursors
- [x] SM-ALERT: T-AL-01..05 and every forbidden row
- [x] External failure: analytics down / no model, CCTNS DB down, Kafka admin down
- [x] Concurrency/idempotency: one alert per bucket, anomaly de-dup, MV concurrent refresh
- [x] SQL invariants
- [x] UI: states, offline, a11y, mobile, Telugu
