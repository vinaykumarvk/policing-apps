# Test Specification: FR-003 — CCTNS simulator REST interface
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-003.md` | Suites: TS-FR003-CONTRACT-01, TS-FR003-INT-01 (+ white-box unit/integration below)*

## Setup
- TH-DB-READY harness (as FR-002-tests). Database built by `bootstrap-roles.sql` + `migrate` (001–005) and loaded with `generate -- --seed 42 --firs 1000 --profile train`.
- In-process tests use `buildServer()` + `app.inject()` with env: `CCTNS_SIM_DATABASE_URL` (login `cctns_sim_app`), `CCTNS_SIM_TOKEN_SECRET=<32+ chars test value>`, `CCTNS_SIM_CLIENTS` with clients `kavach-connector` (all scopes), `contract-test` (all scopes), `contract-test-limited` (`cctns.fir.read`), hashes produced by `scripts/hash-secret.ts` in the setup.
- Fault tests inject `now`/`rand` into `faultHook` (no wall-clock sleeps longer than 200 ms).

## Test cases

| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-001 | Token, Basic auth | Integration (`oauth.test.ts`) | `POST /cctns/v1/oauth/token` Basic `kavach-connector:<secret>`, `grant_type=client_credentials` | 200; `token_type` Bearer; `expires_in` 900; `scope` = 3 scopes; `Cache-Control: no-store`; JWT `iss`/`aud`/`sub` per D-2 |
| TC-002 | Token, body credentials + scope subset | Integration | body `client_id`, `client_secret`, `scope=cctns.fir.read` | 200, `scope` = `cctns.fir.read` |
| TC-003 | Both credential styles | Integration | Basic + body creds | 400 `invalid_request` (ENV-OAUTH2 body) |
| TC-004 | Wrong secret / unknown client | Integration | wrong secret; client `nobody` | 401 `invalid_client`, `WWW-Authenticate: Basic realm="cctns"`; response times within 2× of each other (both run scrypt) |
| TC-005 | Unsupported grant | Integration | `grant_type=password` | 400 `unsupported_grant_type` |
| TC-006 | Missing grant | Integration | no `grant_type` | 400 `invalid_request` |
| TC-007 | Scope not granted | Integration | limited client asks `cctns.changes.read` | 400 `invalid_scope` |
| TC-008 | Wrong content type | Integration | JSON body | 400 `invalid_request` |
| TC-009 | Inactive client | Integration | restart with client removed from `CCTNS_SIM_CLIENTS` | `oauth_client.active = false`; token request 401 `invalid_client`; previously issued token → 401 `CCTNS_TOKEN_INVALID` (after ≤ 30 s cache; test stubs cache TTL 0) |
| TC-010 | No bearer | Integration (`firs.test.ts`) | `GET /cctns/v1/firs` | 401 `CCTNS_AUTH_REQUIRED`, `WWW-Authenticate: Bearer realm="cctns"` |
| TC-011 | Expired / tampered token | Integration | token with `exp` in the past (signed in test); one byte changed | 401 `CCTNS_TOKEN_INVALID` |
| TC-012 | Insufficient scope | Integration | limited token on `/persons` and `/changes` | 403 `CCTNS_SCOPE_INSUFFICIENT` with `insufficient_scope` header |
| TC-013 | FIR search paging | Integration | `page_size=7` loop until `next_page_token` null | union of pages = all 1 000+ FIR ids, strictly ascending, no duplicates |
| TC-014 | FIR search filters | Integration | `dist_cd=2814`, `crime_head_cd=PRP` (top-level), `fir_status_cd=CS`, `reg_from=2023-01-01T00:00:00`, `reg_to=2023-12-31T23:59:59` | every item satisfies all filters (verified by SQL); `reg_from=2023-01-01T00:00:00Z` equals IST `05:30` boundary |
| TC-015 | Page token reused with other filters | Integration | token from `dist_cd=2814` used with `dist_cd=2801` | 400 `VALIDATION_ERROR` |
| TC-016 | Validation | Integration | `page_size=0`, `page_size=201`, `fir_status_cd=XX`, `reg_from > reg_to`, unknown param `foo=1` | 400 `VALIDATION_ERROR` each |
| TC-017 | FIR detail | Integration | existing id | 200; all `CctnsFirDetail` required arrays present; `ETag "<id>:<v>"`; persons' `uid_no_masked` length 4 or null; no field named `uid_no`/`mobile_no` in body |
| TC-018 | FIR detail 304 | Integration | `If-None-Match` = ETag | 304 empty body |
| TC-019 | FIR detail not found / bad id | Integration | `9223372036854775807`; `abc`; `0` | 404 `CCTNS_NOT_FOUND`; 400 `VALIDATION_ERROR`; 400 `VALIDATION_ERROR` |
| TC-020 | Detail is one consistent version | Integration | concurrently `UPDATE t_fir_registration` + insert `t_arrest` in one txn while fetching 50 times | every response's `record_version` matches the arrests it contains (never new arrest with old version) |
| TC-021 | Person search | Integration (`persons.test.ts`) | `name=Kot` (house-name prefix), `role_cd=ACC`; Telugu prefix `name=కొత్` | only matching persons; one item per (person, role); masking as TC-017 |
| TC-022 | Person LIKE escape | Integration | `name=%%%` | 200 with 0 items (wildcards literal) |
| TC-023 | Person name too short | Integration | `name=ab` | 400 `VALIDATION_ERROR` |
| TC-024 | Changes from start | Integration (`changes.test.ts`) | `after=0&limit=100` | ascending `change_seq`; `next_after` = last; `has_more` true; every item has `ps_cd`, `fir_reg_num`; `watermark ≥ next_after` |
| TC-025 | Changes paging to the end | Integration | loop `after=next_after` | union = all outbox rows; final page `has_more=false`, empty page returns `next_after = after` |
| TC-026 | Bad cursor | Integration | `after=-1`, `after=abc`, `after=<max+1>` | 400 `CCTNS_CURSOR_INVALID` each; `limit=0` / `limit=1001` → 400 `VALIDATION_ERROR` |
| TC-027 | Rolled-back FIR never appears | Integration | `inject.ts --count 10 --rollback-ratio 0.5 --seed 9` then poll | no item for any `ROLLED_BACK` reg number; every `COMMITTED` (fir_id, version) appears exactly once |
| TC-028 | **Late commit not skipped** (D-5) | Integration | client A: `BEGIN; INSERT t_person …` (A gets an xid first) — client B: insert FIR X, commit — client A: insert FIR Y (waits for nothing: B released the lock at commit), keep A open; poll `/changes` from the pre-test cursor; commit A; poll again from the first poll's `next_after` | first poll returns neither X nor Y (X's txid ≥ xmin = A's xid; Y uncommitted) and `next_after` = pre-test cursor; second poll returns X then Y exactly once, ascending `change_seq`; nothing skipped |
| TC-029 | Watermark excludes in-flight txn | Integration | open txn inserting a FIR (holds lock); poll | in-flight row absent; `watermark` < its `change_seq` |
| TC-030 | Advisory lock serialises writers | DB | two concurrent FIR inserts | second waits until first commits (`pg_locks` shows advisory lock 7300201 wait) |
| TC-031 | Outage window | Integration (`fault-injection.test.ts`) | `CCTNS_SIM_OUTAGE_WINDOWS` covering `now` | every `/cctns/v1/*` incl. token → 503 `CCTNS_UNAVAILABLE`, `Retry-After` = seconds to window end; `/health` 200; `/ready` 200 |
| TC-032 | Error rate | Integration | `CCTNS_SIM_ERROR_RATE=1` | data routes 500 `INTERNAL_ERROR`; token route 200 |
| TC-033 | Latency | Integration | `CCTNS_SIM_LATENCY_MS=150,0` | response ≥ 150 ms; `150,50` with `rand=()=>1` → ≥ 200 ms |
| TC-034 | Fault config validation | Unit (`config.test.ts`) | `LATENCY_MS=abc`, `ERROR_RATE=2`, window end < start, `TOKEN_SECRET` 10 chars | startup throws `FATAL: <VAR NAME>` without the value |
| TC-035 | Rate limit | Integration | 601 requests in 1 min from one client (test lowers limit via env-free option `buildServer({rateLimitMax: 5})`) | 429 `RATE_LIMITED` with `Retry-After` |
| TC-036 | DB down | Integration | stop DB (pool pointed at closed port) | data routes 503 `CCTNS_UNAVAILABLE`, `Retry-After: 5`; `/ready` 503 `{"status":"down","checks":{"db":"down"}}` |
| TC-037 | Unknown route | Integration | `GET /cctns/v1/nope` | 404 `NOT_FOUND` |
| TC-038 | No secrets in logs | Integration | capture logger output for TC-001/TC-010 | no `Authorization` header value, no `client_secret`, no token string |
| TC-039 | Contract suite (AC-003-2) | Contract | TS-FR003-CONTRACT-01 against local simulator | every (operation, documented status) pair has a passing driver except 429/500/503 (covered by TC-031/032/035); every body validates (ajv) against `apps/cctns-simulator/openapi.yaml` |
| TC-040 | openapi.yaml in sync | Unit | `npx tsx apps/cctns-simulator/scripts/extract-openapi.ts --check` | exit 0 |
| TC-041 | Migrations 004/005 idempotent | DB | migrate twice | 0 applied; `fir_change.txid` NOT NULL; `oauth_client` CHECKs reject `client_id='A'` and scopes `{cctns.admin}` |

## SQL invariants (return 0)
```sql
SELECT change_seq FROM cctns_outbox.fir_change WHERE txid IS NULL;
SELECT client_id FROM cctns_api.oauth_client WHERE NOT (scopes <@ ARRAY['cctns.fir.read','cctns.person.read','cctns.changes.read']);
-- every outbox row refers to an existing FIR (no deletes in the simulator)
SELECT o.change_seq FROM cctns_outbox.fir_change o LEFT JOIN cctns.t_fir_registration f USING (fir_id) WHERE f.fir_id IS NULL;
-- versions per FIR are contiguous 1..n in the outbox
SELECT fir_id FROM cctns_outbox.fir_change GROUP BY fir_id HAVING max(record_version) <> count(*) OR min(record_version) <> 1;
```

## Verification commands
```bash
npm --workspace apps/cctns-simulator run test -- oauth firs persons changes paging config     # TC-001..030, 034..038, 041
npm --workspace apps/cctns-simulator run test -- fault-injection                             # TS-FR003-INT-01 (TC-031..033, 035, 036)
npm --workspace apps/cctns-simulator run start &                                              # PORT=8090
CCTNS_SIM_BASE_URL=http://localhost:8090/cctns/v1 npm --workspace apps/cctns-simulator run test:contract   # TS-FR003-CONTRACT-01 (TC-039)
npx tsx apps/cctns-simulator/scripts/extract-openapi.ts --check                               # TC-040
```

## Coverage checklist
- [x] Happy paths per operation · [x] every taxonomy code the simulator emits (TC-003..012, 019, 026, 031, 032, 035..037) · [x] auth valid/invalid/scope · [x] validation required/format/boundary (page_size 0/201, limit 0/1001) · [x] concurrency (TC-020, 028–030) · [x] external-failure behaviour (TC-031..036) · [x] SQL invariants
