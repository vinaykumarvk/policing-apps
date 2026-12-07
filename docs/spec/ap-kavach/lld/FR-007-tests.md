# Test Specification: FR-007 — Demo bundle and rehearsal
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-007.md` | Suites: TS-FR007-E2E-01, TS-FR007-E2E-02 (+ unit/integration for the CLI and bundle-init) | Date: 2026-12-02*

Black-box oracle: AT-FR007-01..09. Operational cases run on an AMB-10 VM (8 vCPU, 32 GB RAM, 200 GB SSD, Ubuntu 24.04, outbound internet); unit/integration cases run in CI against `deploy/kavach-demo/docker-compose.test.yml` plus a fake platform/kavach HTTP server for the CLI.

```bash
npm --workspace apps/kavach-api run test -- rehearsal bundle-init                   # CLI scoring, SSO client, TOTP, bundle-init (CI)
bash deploy/kavach-demo/tests/compose-lint.sh                                        # static checks on the compose files (CI)
# on the VM (TS-FR007-E2E-01 / -02):
date -u +%FT%TZ > ~/kavach-install-start && ./install.sh --with-alt --dry-run-no 1 && ./health-report.sh
docker compose -f deploy/kavach-demo/docker-compose.yml --profile tools run --rm rehearsal --set REHEARSAL --dry-run-no 1 --operator "<name>"
docker compose -f deploy/kavach-demo/docker-compose.yml --profile tools run --rm rehearsal --set ALT_SCHEMA --schema fixture_cctns_alt --dry-run-no 1 --operator "<name>"
```

## Test cases
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-007-01 | Only the kavach-proxy publishes ports (AMB-19) | Static (CI) | `docker compose config --format json` of the bundle | only service `kavach-proxy` has `ports` (same rule as LLD FR-015 `check-published-ports.mjs`), exactly `443` and `80`; no `ports` on kavach-db, kafka, minio, martin, any app |
| TC-007-02 | TLS 1.3 only | Static (CI) | `nginx/kavach.conf` | `ssl_protocols TLSv1.3;` and no other protocol; port 80 server only `location / { return 308 … }` (FR-015 testssl run on the VM confirms) |
| TC-007-03 | Pinned images | Static (CI) | compose files | no `:latest`; third-party images exactly the tags of LLD §3.2 |
| TC-007-04 | Kafka auto-create off | Static (CI) | bundle + test compose | `KAFKA_AUTO_CREATE_TOPICS_ENABLE: "false"` in both |
| TC-007-05 | `.env.example` closure | Static (CI) | every key in `.env.example` and every `${…}` in the compose files | each is a name in env-contract.yaml, or one of the amendment A-2 container variables read only from `secrets/minio-root.env` |
| TC-007-06 | bundle-init databases + extensions | Integration | test kavach-db; `--phase databases` twice | DBs `cctns_sim`, `kavach`, `policing_platform` with owners from the URLs; extensions present; second run no error (idempotent) |
| TC-007-07 | bundle-init logins | Integration | after sim + kavach migrations, `--phase logins` | on cctns_sim `kavach_api` is a member of `kavach_query`, `kavach_scope_binder` and no other cctns_sim group; `cctns_sim_api` member of `cctns_writer`; `kavach_api` / `kavach_worker` / `kavach_analytics` members of `kavach_api_runtime` / `kavach_worker_runtime` / `kavach_analytics_runtime` respectively, none owner of any table (`SELECT count(*) FROM pg_tables WHERE tableowner = <login>` = 0) |
| TC-007-08 | Password rotation | Integration | change a URL password, re-run `--phase logins` | role password updated (login with new password succeeds) |
| TC-007-09 | Alt phase (D-7.3) | Integration | `--phase alt` with the fixture | `cctns_alt` exists; as `kavach_api`: discovery returns schemas `["fixture_cctns_alt"]` only; `run/alt.env` has the same login and database `cctns_alt` |
| TC-007-10 | Fresh-VM install ≤ 2 h (AT-FR007-01, NFR-4) | Operational | runbook verbatim on a fresh AMB-10 VM | `run/bundle.json` install duration < 2 h; every service healthy in `health-report.sh` (cctns-simulator, kavach-api, kavach-worker, kavach-ui, analytics, kafka, kavach-db incl. pgvector/PostGIS (no TimescaleDB, AM-CLOUDSQL-NOTSDB), minio, martin, platform-api, platform-web, proxy); deviations from the runbook recorded |
| TC-007-11 | Single host, self-sufficient (AT-FR007-02/03) | Operational | inspect compose; run rehearsal with outbound access limited to the LLM endpoint | one compose project; no item fails with connection refused / missing service |
| TC-007-12 | Install refuses without an embedding key (D-7.11) | Integration | `.env` with only `ANTHROPIC_API_KEY` | `install.sh` exits 1 at step 0 with the message naming `OPEN_AI_API_KEY` / `GEMINI_API_KEY` |
| TC-007-13 | Install is resumable | Operational | kill `install.sh` during step 6; re-run | completed steps skipped (`run/steps/<n>.done`); install completes |
| TC-007-14 | Rehearsal set shape (AT-FR007-06) | Unit | `eval/sets/rehearsal.v1.json` | ≥ 50 items; per-category minimums COUNT 10, TREND 8, JOIN 8, TELUGU 8, DOCS 5, MIXED 5, IMAGE 6; every item has an expected answer; every image file exists under `docs/tests/fixtures/` |
| TC-007-15 | TOTP | Unit | RFC 6238 Appendix B SHA-1 vectors (secret `12345678901234567890`, times 59, 1111111109, 1111111111, 1234567890, 2000000000) | codes 287082, 081804, 050471, 005924, 279037 (6-digit truncation of the RFC 8-digit values) |
| TC-007-16 | SSO sign-in flow | Integration | fake platform (login 200 + cookie; `/domains/kavach` 302 to `https://h/kavach/#sso=T&dlg=D`) and fake kavach (`platform-sso` echo) | requests in order with the right bodies; Bearer token used afterwards; login 401 near a window edge → one retry in the next window; second failure → exit 3 |
| TC-007-17 | 401 mid-run re-auth | Integration | fake kavach returns 401 on item 3 once | re-sign-in once; item 3 retried and scored; a second consecutive 401 → item `flowOk:false`, score 0 |
| TC-007-18 | Scoring rubric (AT-FR007-07) | Unit | rows item correct; rows item with deliberately wrong expected answer; docs item with citation from another document; mixed with SQL right and docs wrong; image with plate missing; error 503 item | 3+1; 0+1 (wrong answer scores 0, justification still checked); 0+1; 0+1; 0+1; 0+0 |
| TC-007-19 | ALT schema-only check | Unit | ALT item whose `sql` references `cctns.t_fir_registration` | answer 0, `detail.checks.schemaOnly = false` |
| TC-007-20 | Run header + results written (CAV-B10) | Integration | mini set (3 items) against the test stack | one `rehearsal_run` row with set sha = FR-013 rule, `bundle_commit`, `image_digests`, `host_profile` from run-dir, `finished_at`, totals; 3 `rehearsal_result` rows with `score_presentation = 0`, `scored_by = 'rehearsal-cli@1'`, `query_id` set for query items; presentation CSV written |
| TC-007-21 | score-presentation | Integration | CSV with all rows; CSV with a blank score; CSV missing a row | first: all rows updated with reviewer and time; second and third: exit 2, nothing changed |
| TC-007-22 | Report verdicts (AMB-12, D-7.9) | Unit | two runs: 50 items, 46 correct, flows ok, presentation scored, installs 85/95 min, 30 h apart; variants with 44 correct, a flow failure, unscored presentation, 49 h window, ALT 9/10 | PASS; then FAIL with the specific reason each; all metrics labelled synthetic |
| TC-007-23 | Alt schema answers (AT-FR007-04, AMB-11) | Operational | `rehearsal --set ALT_SCHEMA --schema fixture_cctns_alt`; record image digests before/after; `git status` | 10/10 answer = 3; every executed SQL references only `fixture_cctns_alt.`; digests unchanged; working tree clean |
| TC-007-24 | Corrupted alt schema fails visibly (AT-FR007-05) | Integration | fixture variant with every RLS disabled (or an FK to a missing table) loaded into a scratch `cctns_alt` | `discover-schema.js` exit 2 with problems; `kavach-api-alt /ready` 503 `dictionary: down`; a question → 500 `INTERNAL_ERROR`, no answer |
| TC-007-25 | Full rehearsal scored (AT-FR007-07) | Operational | `rehearsal --set REHEARSAL` on the bundle | every item has a result row; summary prints total and max (5 × items) |
| TC-007-26 | Two dry runs ≤ 48 h (AT-FR007-08, AC-007-4) | Operational | dry run 1 and 2 (fresh VM or `uninstall.sh --purge`), presentation scored, `report --runs r1,r2` | report committed in `docs/reviews/` with both runs' timestamps and scores, window ≤ 48 h, verdict PASS |
| TC-007-27 | Licence gate (AT-FR007-09) | CI | `npm run check:licences` + pip-licenses on main; negative branch adding a GPL npm package; image list | main passes; negative fails naming the package; `deploy/kavach-db/Dockerfile` is stock PostgreSQL 15 + PostGIS + pgvector with no TimescaleDB (AM-CLOUDSQL-NOTSDB; was the `-oss` Apache-2 build); GPL/AGPL components (PostGIS in DB process per BR-G3 note, MinIO, mc) only as separate containers |
| TC-007-28 | Uninstall purge | Operational | `uninstall.sh --purge` | no kavach-demo containers, volumes, locally built images, `run/` or `secrets/` remain |
| TC-007-29 | Health report port check | Integration | compose override publishing kavach-db 5432 | `health-report.sh` exits 1 naming `kavach-db` |

## SQL invariant queries (expected 0, kavach DB after any rehearsal)
```sql
SELECT count(*) FROM kavach.rehearsal_result r LEFT JOIN kavach.rehearsal_run h USING (run_id) WHERE h.run_id IS NULL;
SELECT count(*) FROM kavach.rehearsal_run WHERE finished_at IS NOT NULL AND items_total <> (SELECT count(*) FROM kavach.rehearsal_result r WHERE r.run_id = rehearsal_run.run_id);
SELECT count(*) FROM kavach.rehearsal_result WHERE score_presentation = 1 AND presentation_scored_by IS NULL;
SELECT count(*) FROM kavach.rehearsal_result r JOIN kavach.eval_question q USING (question_id)
 JOIN kavach.rehearsal_run h USING (run_id) WHERE q.question_set <> h.question_set;
SELECT count(*) FROM kavach.rehearsal_run WHERE install_finished_at < install_started_at;
```

## Coverage checklist
- [x] AC-007-1 install ≤ 2 h, all services — 10, 11, 13
- [x] AC-007-2 alt schema, no code change — 09, 23, 24
- [x] AC-007-3 rubric + set shape — 14, 18, 19, 25
- [x] AC-007-4 two dry runs ≤ 48 h — 22, 26
- [x] AMB-19 ports, TLS — 01, 02, 29
- [x] Credentials/logins least privilege — 07, 08
- [x] Failure paths: sign-in failure, 401 mid-run, missing key, corrupted schema — 12, 16, 17, 24
