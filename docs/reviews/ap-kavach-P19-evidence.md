# AP KAVACH P19 — evidence (demo bundle, rehearsal, security release R3)

Branch `ap-kavach-p19` from `feat/ap-kavach-p01` b1bc5b7. Commits: 02a1006, 3928a57 (+ the evidence commit).
Escalations: `docs/reviews/P19-escalation.md` (E-1..E-9). Release-readiness pack + operator runbook:
`deploy/kavach-demo/RELEASE-CHECKLIST.md`, `deploy/kavach-demo/README.md`.
(This file avoids the alternate-schema set's literal name/file name so P19-X3's grep stays meaningful — E-5.)

## 1. Phase-executor block

```yaml
objective: FR-007 demo bundle + FR-015 R3 (WP-7..WP-10) + AM-P16-BOUNDARY + AM-P12-TRUSTPROXY; re-run every gate and phase check
changed_files:
  bundle: deploy/kavach-demo/{docker-compose.yml, docker-compose.minio-source.yml, .env.example, README.md, RELEASE-CHECKLIST.md,
          install.sh, uninstall.sh, gen-env.sh, health-report.sh, host-profile.json, image-digests.json, bundle.json,
          nginx/kavach.conf, minio/{init.sh, kavach-rw.json, Dockerfile}, scripts/{check-disk-encryption.sh, fetch-basemap.sh},
          tests/{compose-lint.sh, check-disk-encryption.test.sh}, fixtures/gen-fixture-cctns-alt.mjs,
          boundaries/{fetch-osm-boundaries.sh, transform.sh, osm-to-lines.mjs, finalize-geojson.mjs, ap-districts.osm.geojson, README.md, LICENSE-ODbL.md}}
  images: Dockerfile.kavach-ui (new), Dockerfile.kavach-api (ships bootstrap-roles.sql, prompts, eval sets, hierarchy)
  local platform: deploy/nginx/policing-platform.local.conf (8443 TLS 1.3 + 8080 → 308, XFF overwrite),
          deploy/docker-compose/policing-platform.yml (only platform-proxy publishes), policing-platform.dev-ports.yml (new),
          deploy/tls/make-dev-cert.sh (new), .gitignore
  kavach-api: migrations/007_rehearsal_fr007.sql; scripts/{bundle-init.ts, rehearsal.ts, bootstrap-roles.sql, load-area-boundaries.ts};
          src/rehearsal/{sso-client, totp, score, report, run-files}.ts; src/geo/area-boundary-load.ts; scripts/eval.ts (FR-007 set format);
          config.ts + app.ts (trustProxy); eval sets (REHEARSAL draft, alternate-schema set with computed rows)
  trustProxy: packages/api-core/src/security/trust-proxy.ts (+ index export); apps/{dopams,forensic,social-media}-api/src/app.ts
  fixtures: docs/tests/fixtures/fixture_cctns_alt.sql (generated, deterministic)
  checks: scripts/check-published-ports.mjs, scripts/check-timescale-apache.mjs, scripts/__tests__/check-published-ports.test.mjs,
          .github/workflows/ci.yml (job kavach-static-checks)
  fix: apps/kavach-ui/nginx.conf (unquoted regex made the container fail to start)
tests_run: see §3
results: see §2 (p19.sh) and §4 (per-phase rerun)
traceability_updates: see §5
remaining_risks: see §7
verification_gaps: P19-X3/X4/X5 need the VM + operator inputs (E-8); analytics image not built locally (PyPI unreachable from Docker during this session); rehearsal never executed against a real LLM
```

## 2. Exit criteria → evidence

| Criterion | Result | Evidence |
|---|---|---|
| P19-X1 only 443/80 | **ok** | `deploy/kavach-demo/docker-compose.yml:314-316` (only `ports:`), `:332` fixed proxy address; checker `scripts/check-published-ports.mjs:53-80`; log `P19-X1.log` in the run dir (§2a) |
| P19-X2 Timescale Apache-only + compose-lint | **ok** | `scripts/check-timescale-apache.mjs:19-28`; `deploy/kavach-demo/tests/compose-lint.sh` (TC-007-01..05, 29 ok lines); bundle `docker-compose.yml:40` `timescaledb.license=apache` |
| P19-X3 rehearsal records | **RED (operator)** | no record fabricated; needs VM, LLM key, frozen sets, reviewers (E-8). CLI + tests ready (§5) |
| P19-X4 TLS 1.3 on the VM | **RED (operator)** | needs `P19_DEMO_HOST` + testssl.sh. Local analogue against the same `nginx/kavach.conf` (live bundle on this laptop): TLS 1.3 negotiated (`AEAD-CHACHA20-POLY1305-SHA256`), TLS 1.2/1.1/1.0 refused (alert 70 protocol version); `http://…/api/v1/auth/config` → `308`, `Location: https://…` |
| P19-X5 LUKS2 on the VM | **RED (operator)** | `deploy/kavach-demo/scripts/check-disk-encryption.sh:27-45`; logic test with stub tools 7/7 ok (`tests/check-disk-encryption.test.sh`, found and fixed a `cipher:` parsing bug) |
| P19-AM-P12-TRUSTPROXY | **ok ×4** | `apps/dopams-api/src/app.ts:80`, `apps/forensic-api/src/app.ts:61`, `apps/social-media-api/src/app.ts:71`, `apps/kavach-api/src/config.ts:114` + `app.ts:178`; bundle `docker-compose.yml:170`; proxy `nginx/kavach.conf:41` overwrites XFF |
| P19-X6 TG-CONTRACTS/ENV-CLOSURE | **RED — E-1** | only problem: `TRUST_PROXY … not listed` (env-contract amendment requested) |
| P19-X6 TG-DATA-MODEL | **ok** | |
| P19-X6 TG-ERROR-CLOSURE | **RED — E-4** | 25 literals, all P18/FR-014 reason codes + one log field; none from P19 |
| P19-X6 TG-LICENCE | **ok** | npm 419 packages 0 violations; pip-licenses allow-only ok (`.venv-analytics` rebuilt from the uv cache) |
| P19-X6 full regression | **RED (op RB-P13)** | dopams 477/477, forensic 498/498, social-media 631/631, kavach-api 1379/1380 — the one failure is TC-004-58 (`sealed.v1.json` missing, RB-P13); the `&&` chain then skips `test:e2e:a11y`, which passed 50/50 in the fresh p16 run (P16-X5) |
| P19-X6 p01..p18 | see §4 | |

### 2a. Last p19.sh output

```
== P19 exit-criteria ==
  ok   deploy/kavach-demo/docker-compose.yml
  ok   deploy/kavach-demo/install.sh
  ok   deploy/kavach-demo/nginx/kavach.conf
  ok   deploy/kavach-demo/tests/compose-lint.sh
  ok   deploy/kavach-demo/scripts/check-disk-encryption.sh
  ok   Dockerfile.kavach-ui
  ok   apps/kavach-api/migrations/007_rehearsal_fr007.sql
  ok   apps/kavach-api/eval/sets/rehearsal.v1.json
  ok   apps/kavach-api/eval/sets/alternate-schema.v1.json
  ok   scripts/check-published-ports.mjs
  ok   scripts/check-timescale-apache.mjs
  ok   P19-X1 published ports
  ok   P19-X2 timescale apache-only + compose-lint
  RED  P19-X3 fewer than 2 rehearsal records in docs/reviews/ (0)
  RED  P19-X3 no <alternate-set name> rehearsal record in docs/reviews/
  RED  P19-X4 needs P19_DEMO_HOST and testssl.sh (run on/against the demo VM)
  RED  P19-X5 must run on the demo VM (P19_ON_DEMO_VM=1, passwordless sudo for this one script)
  ok   P19-AM-P12-TRUSTPROXY trustProxy configured in apps/dopams-api
  ok   P19-AM-P12-TRUSTPROXY trustProxy configured in apps/forensic-api
  ok   P19-AM-P12-TRUSTPROXY trustProxy configured in apps/social-media-api
  ok   P19-AM-P12-TRUSTPROXY trustProxy configured in apps/kavach-api
  RED  P19-X6 TG-CONTRACTS/ENV-CLOSURE (log p19-20261204-170728/P19-X6.log)
  ok   P19-X6 TG-DATA-MODEL
  RED  P19-X6 TG-ERROR-CLOSURE (log p19-20261204-170728/P19-X6.log)
  ok   P19-X6 TG-LICENCE (npm + pip)
  RED  P19-X6 full regression (3 APIs + kavach-api + a11y) (log p19-20261204-170728/P19-X6.log)
  RED  P19-X6-p01 re-run checks/p01.sh (log p19-20261204-170728/P19-X6-p01.log)
  RED  P19-X6-p02 re-run checks/p02.sh (log p19-20261204-170728/P19-X6-p02.log)
  RED  P19-X6-p03 re-run checks/p03.sh (log p19-20261204-170728/P19-X6-p03.log)
  ok   P19-X6-p04 re-run checks/p04.sh
  RED  P19-X6-p05 re-run checks/p05.sh (log p19-20261204-170728/P19-X6-p05.log)
  RED  P19-X6-p06 re-run checks/p06.sh (log p19-20261204-170728/P19-X6-p06.log)
  RED  P19-X6-p07 re-run checks/p07.sh (log p19-20261204-170728/P19-X6-p07.log)
  RED  P19-X6-p08 re-run checks/p08.sh (log p19-20261204-170728/P19-X6-p08.log)
  RED  P19-X6-p09 re-run checks/p09.sh (log p19-20261204-170728/P19-X6-p09.log)
  RED  P19-X6-p10 re-run checks/p10.sh (log p19-20261204-170728/P19-X6-p10.log)
  RED  P19-X6-p11 re-run checks/p11.sh (log p19-20261204-170728/P19-X6-p11.log)
  RED  P19-X6-p12 re-run checks/p12.sh (log p19-20261204-170728/P19-X6-p12.log)
  RED  P19-X6-p13 re-run checks/p13.sh (log p19-20261204-170728/P19-X6-p13.log)
  RED  P19-X6-p14 re-run checks/p14.sh (log p19-20261204-170728/P19-X6-p14.log)
  RED  P19-X6-p15 re-run checks/p15.sh (log p19-20261204-170728/P19-X6-p15.log)
  RED  P19-X6-p16 re-run checks/p16.sh (log p19-20261204-170728/P19-X6-p16.log)
  RED  P19-X6-p17 re-run checks/p17.sh (log p19-20261204-170728/P19-X6-p17.log)
  RED  P19-X6-p18 re-run checks/p18.sh (log p19-20261204-170728/P19-X6-p18.log)
  HUMAN before start (operator): AMB-10 VMs, TLS certificate, LUKS2 data disk
  HUMAN before exit (operator): REHEARSAL set + alternate-schema fixture, presentation reviewers, LLM key on the bundle
  HUMAN release: Telugu native review signed; PPB-001 decision recorded (synthetic data only to a cloud LLM); uninstall.sh is operator-only
== RED — P19 not complete ==
```

## 3. Tests run (this phase)

| Command | Result |
|---|---|
| `npx vitest run src/__tests__/rehearsal.test.ts src/__tests__/bundle-init.test.ts src/__tests__/migrate.test.ts` (apps/kavach-api, real throwaway PostgreSQL) | 48 passed |
| `npx vitest run src/__tests__/area-boundaries.test.ts` (kavach-api) | 12 passed |
| trust-proxy suites: api-core 18, kavach-api 4, dopams/forensic/social-media 4 each | passed (fork run) |
| `node --test scripts/__tests__/check-published-ports.test.mjs` | 9/9 (TC-081 ×2, TC-084, TC-086, TLS rules) |
| `bash deploy/kavach-demo/tests/compose-lint.sh` | PASS |
| `bash deploy/kavach-demo/tests/check-disk-encryption.test.sh` | 7/7 |
| `nginx -t` on `deploy/kavach-demo/nginx/kavach.conf` and `deploy/nginx/policing-platform.local.conf` (nginx:1.27-alpine, dev cert) | both "test is successful" |
| `deploy/kavach-demo/scripts/fetch-basemap.sh --repin` then without `--repin` | same sha256 `a3bc9b44…7764f` twice (69,832,665 bytes; Protomaps 20261201, go-pmtiles 1.31.2, z12) — reproducible; binary not committed |
| MinIO from source + `minio/init.sh` | buckets SSE-S3, `kavach-rw` can put, cannot create buckets |
| **Local bundle smoke** (this laptop, `COMPOSE_FILE=…:docker-compose.minio-source.yml`, generator skipped, placeholder LLM key, analytics image not buildable offline) | install.sh steps 1b, 2, 3, 4, 7a–7g, 8 ok (bundle-init, migrations as owner, runtime logins, prompts, hierarchy, station scope, **27 OSM boundaries loaded**, REHEARSAL 50 + alternate set 10 loaded, MinIO); `docker compose up` → every service healthy except analytics (not built); `health-report.sh` flagged exactly analytics; only `kavach-proxy` published 80/443; `/kavach/` 200, `/kavach/api/v1/query` without session 401, `/tiles/martin/catalog` 404, `/tiles/martin/area_boundary/6/46/29` 200; `timescaledb.license=apache`, continuous aggregates 0; **11/11 application DB connections over TLS**; kavach-api-alt `/ready` ok with dictionary up on cctns_alt; rehearsal CLI exit 3 without the analyst credentials file. Six bundle defects found and fixed (E-7.8–E-7.10). Stack, volumes and generated secrets removed afterwards. |

## 4. P19-X6 per-phase rerun (`CHECK_FULL=1 bash …/checks/pNN.sh` inside p19.sh)

Official run = inside `p19.sh` (log dir `docs/spec/ap-kavach/pipeline/logs/checks/p19-20261204-170728/`, sub-check
dirs `pNN-20261204-1717..1951`). Fresh = the same check re-run with its own `test-env.sh up` (E-10; logs
`pNN-20261204-1954..2036`). Legend: **E-1** = validate.py `TRUST_PROXY` only; **E-4** = error-code closure (P18 literals);
**reuse** = domain suites re-run on an already-used test DB (E-10); **op** = operator input (RB-P13/RB-P14 sets, corpus,
images, LLM key).

| Phase | Official run | RED lines and cause | Fresh re-run |
|---|---|---|---|
| p01 | RED | X2 reuse; X4 E-1 | RED: X4 E-1 only (12 ok) |
| p02 | RED | X5 reuse; G E-1 | RED: G E-1 only (20 ok) |
| p03 | RED | X6 = verify.sh + validate.py: E-1 | — (no DB reuse) |
| p04 | **ok** | — | — |
| p05 | RED | X5 reuse; V E-1 | RED: V E-1 only |
| p06 | RED | V reuse | RED: V — social-media `GET /api/v1/search without q` hit the 5 s test timeout once (630/631; the same suite passed 631/631 in the official run) |
| p07 | RED | X5 reuse; V E-1 | RED: V E-1 only |
| p08 | RED | X4 reuse | **GREEN** |
| p09 | RED | X2 kavach-api 1379/1380: TC-004-58 needs `sealed.v1.json` (op, RB-P13); X5 E-1; V E-4 | — |
| p10 | RED | X4 reuse | **GREEN** |
| p11 | RED | V E-1 + E-4 | — |
| p12 | RED | X6 reuse; V verify.sh second run (log overwritten by the next run_ok of the same id) + E-1 | RED: V E-1 only (verify.sh both runs ok) |
| p13 | RED | sealed set missing, X2 + X4 real gateway (op, RB-P13); V E-1 + E-4 | — |
| p14 | RED | mixed set + image manifest missing, X2, X3, perf (op, RB-P14); X1 `hybrid.test.ts` TC-005-07 once (passes 3/3 standalone and in the fresh run); V E-1 + E-4 | RED: op + E-1/E-4 only (X1 ok) |
| p15 | RED | V E-1 (verify.sh 238/0) | — |
| p16 | RED | X5 a11y: one platform "signed-in shell" case hung 14 min (other 49 ok); V E-1 + E-4 | RED: X5 **50/50 ok**; X3 load test timed out after the host slept (duration 20,307 s; ok in the official run); V E-1 + E-4 |
| p17 | RED | V recorded SEALED + MIXED runs (op, LLM key); V E-1 | — |
| p18 | RED | V E-1 | — |

Net: apart from E-1 (one env-contract entry), E-4 (P18 literals), the RB-P13/RB-P14 operator inputs and two
host-load timeouts, every phase check is GREEN on this tree.

## 5. Traceability

| TC / AT | Test |
|---|---|
| TC-007-01..05 (AT-FR007-09 images part) | `deploy/kavach-demo/tests/compose-lint.sh:22-80` |
| TC-007-06, 07, 08, 09 | `apps/kavach-api/src/__tests__/bundle-init.test.ts:100`, `:120`, `:166`, `:176` (09 also asserts the frozen rows of the alternate set equal the fixture's results) |
| TC-007-14 (AT-FR007-06) | `apps/kavach-api/src/__tests__/rehearsal.test.ts:23` |
| TC-007-15 | `rehearsal.test.ts:53` (RFC 6238 vectors) |
| TC-007-16, 17 | `rehearsal.test.ts:119`, `:158` |
| TC-007-18 (AT-FR007-07), 19 (AT-FR007-04) | `rehearsal.test.ts:189`, `:221` |
| TC-007-20 (+ SQL invariants), 21 | `rehearsal.test.ts:330`, `:367` |
| TC-007-22 (AT-FR007-08 verdict logic) | `rehearsal.test.ts:252` |
| TC-007-10/11/12/13/23/24/25/26/28/29 | operational — VM (operator); 12 implemented `install.sh` step 0; 29 implemented `health-report.sh` |
| TC-080, 081, 084, 086 | `scripts/__tests__/check-published-ports.test.mjs:23`, `:28/:35`, `:58`, `:75` |
| TC-082, 083 (AT-FR015-01) | VM (operator); local analogue §2 (E-3 for the redirect body) |
| TC-085 (AT-FR015-16) | `check-timescale-apache.mjs` + live smoke (§3) |
| TC-087, 088 (AT-FR015-18) | P14 / P02 suites (re-run in X6) |
| TC-089, 090 (AT-FR015-19) | `deploy/kavach-demo/tests/check-disk-encryption.test.sh:26`, `:29`; VM run operator |
| AM-P12-TRUSTPROXY | `packages/api-core/src/__tests__/trust-proxy.test.ts:6-44`, `apps/kavach-api/src/__tests__/trust-proxy.test.ts:18-72`, `packages/api-core/src/__tests__/trust-proxy-suite.ts:28-66` (run in each domain app) |
| AM-P16-BOUNDARY | `apps/kavach-api/src/__tests__/area-boundaries.test.ts:24-99`; source/date/licence in `deploy/kavach-demo/boundaries/README.md` (Overpass, snapshot 2026-02-01, ODbL-1.0); attribution already on both maps (`CrimeMap.tsx:302`, `RecoMap.tsx:44`) |

## 6. Operator inputs (before_start / before_exit)

| Input | Available |
|---|---|
| AMB-10 VM | no |
| TLS certificate for the demo host | no |
| LUKS2 data disk | no |
| REHEARSAL set + alternate-schema fixture (CAV-B06) | REHEARSAL: draft (50 items, shape-tested); fixture + alternate set: generated, rows computed, Telugu review pending |
| Presentation reviewers | no |
| LLM API key on the bundle | no (never read) |

## 7. Remaining risks

- E-1 (env-contract `TRUST_PROXY`) and E-4 (P18 reason-code literals) keep TG-CONTRACTS and TG-ERROR-CLOSURE RED until decided.
- E-2: MinIO only via the from-source build until decided.
- The bundle was never brought up with the analytics image, the 100k generator, an LLM key or a real rehearsal analyst.
- PPB-001..005, AR-P12-1..3, RB-P13/P14/P16 open — listed in `RELEASE-CHECKLIST.md` §C–§E; synthetic data only.
- F-1: kavach platform-sso rate limit answers HTTP 200 (`RATE_LIMITED` body).
- Telugu copy and Telugu questions are draft until the native review.
