# AP KAVACH demo release R3 — release-readiness pack and checklist

LLD FR-015 §11 R3 (WP-7..WP-10) + LLD FR-007; phased plan P19. Every line is either **verified in P19** (with the
evidence location), or an **operator item** that must be signed on the demo VM before release. Nothing here is
"done" until its evidence column is filled. Phase evidence: `docs/reviews/ap-kavach-P19-evidence.md`; escalations:
`docs/reviews/P19-escalation.md`.

**Release verdict today: NOT RELEASABLE** — the operator items below (VM, TLS certificate, LUKS2 disk, LLM key, frozen
question sets, two dry runs, presentation reviewers, Telugu review, PPB/RB decisions) are open. The bundle may run
**synthetic data only** (PPB-001).

## A. Security release R3 (FR-015 WP-7..WP-10; AT-FR015-01/16/17/18/19/20)

| # | Check | How | Status / evidence |
|---|---|---|---|
| A1 | Only 443 and 80 published (AMB-19, AT-FR015-01) | `docker compose -f deploy/kavach-demo/docker-compose.yml config --format json \| node scripts/check-published-ports.mjs` (P19-X1); `./health-report.sh` (`ss -ltnp`) on the VM | static: verified in P19 (all profiles, compose-lint TC-007-01); VM `ss`: **operator** |
| A2 | TLS 1.3 only, 80 → 308 (AC-015-1, TC-082/083) | on the VM: `testssl.sh --protocols <host>:443`; `curl -si http://<host>/api/v1/auth/config` | config: verified (`nginx -t`, local handshake probe: 1.3 negotiated, 1.2/1.1/1.0 refused); **VM run: operator (P19-X4)** |
| A3 | Demo TLS certificate | operator-provided `tls/tls.crt` + `tls.key` (never committed) | **operator** |
| A4 | No TimescaleDB (AC-015-3 / AT-FR015-16 as amended by AM-CLOUDSQL-NOTSDB, 2026-12-08) | `node scripts/check-no-timescale.mjs` (P19-X2); on the VM the kavach extensions are exactly `ltree,plpgsql,postgis,vector` (`health-report.sh`) | static: verified; runtime: bundle-init refuses any other extension in `kavach`; VM: **operator** |
| A5 | AES-256 LUKS2 data disk (AMB-20, CAV-009, AT-FR015-19) | `sudo /usr/local/sbin/kavach-check-disk-encryption` (root-owned copy of `scripts/check-disk-encryption.sh`, kit 5 §5.6) → exit 0; attach output to `docs/reviews/kavach-disk-encryption-<YYYY-MM-DD>.md` with host, reviewer, date | script logic tested with stubs (`tests/check-disk-encryption.test.sh`); **VM run: operator (P19-X5)** |
| A6 | Field encryption of image storage keys (AT-FR015-18, WP-9) | P14 (TC-087) + `PII_ENCRYPTION_KEY` set by gen-env.sh | verified in P14; bundle wires the key |
| A7 | Audit append-only (NFR-5, WP-10) | runtime logins DML-only (bundle-init TC-007-07: no runtime login owns a table); `kavach.audit_event` trigger | verified (P02/P11/P12 + P19 TC-007-07) |
| A8 | Every new endpoint authenticated + audited (AT-FR015-20) | P19 adds **no** HTTP endpoint (CLI + bundle only) | n/a — verified by diff |
| A9 | Database TLS inside the bundle | kavach-db `ssl=on`, `ssl_min_protocol_version=TLSv1.3`, bundle-local CA; clients verify (`DATABASE_SSL_CA_PATH` / `sslmode=verify-full`) | config in P19; VM: **operator** (health-report) |
| A10 | Real client IP behind the proxy (AM-P12-TRUSTPROXY) | `TRUST_PROXY` = proxy address in kavach-api (bundle: 172.30.19.10) and in dopams-/forensic-/social-media-api deployments; proxy overwrites `X-Forwarded-For` | code + tests in P19; env-contract entry pending (E-1); domain-app deployments: **operator** (set `TRUST_PROXY`) |
| A11 | MinIO SSE-S3 + least-privilege app user | `minio/init.sh`, `minio/kavach-rw.json` | config in P19; VM: **operator** |
| A12 | MinIO image availability | upstream images not pullable (E-2); docker-compose.yml builds MinIO from source by default (operator decision E-2, 2026-12-05); builds the pinned tags from source | **operator decision E-2** |

## B. Demo bundle and rehearsal (FR-007; AT-FR007-01..09)

| # | Check | Status / evidence |
|---|---|---|
| B1 | Fresh-VM install < 2 h, every service healthy (AT-FR007-01, TC-007-10) | **operator** (README §2–§8; `run/bundle.json` install duration) |
| B2 | Install refuses without an embedding key (TC-007-12) | install.sh step 0 (code); VM: operator |
| B3 | Install resumable (TC-007-13) | install.sh `run/steps/<n>.done` (code); VM: operator |
| B4 | Least-privilege logins, rotation, alternate schema (TC-007-06..09) | verified in P19 (`apps/kavach-api/src/__tests__/bundle-init.test.ts`, real PostgreSQL) |
| B5 | Rehearsal set ≥ 50 items, rubric, ALT schema-only, run header, presentation, report verdicts (TC-007-14..22) | verified in P19 (`apps/kavach-api/src/__tests__/rehearsal.test.ts`) |
| B6 | Question sets frozen | **operator**: REHEARSAL expected rows on D-SIM-100K, corpus sha256s, 6 test images, Telugu review (README §10); alternate-schema rows computed and tested, Telugu review pending |
| B7 | Two dry runs ≤ 48 h, ≥ 50 scored per run, alternate schema 10/10 (AT-FR007-07/08, P19-X3) | **operator** (README §11–§14); report + CSVs committed to `docs/reviews/` |
| B8 | Presentation reviewers (AMB-12) | **operator** |
| B9 | Licence gate (AT-FR007-09) | `npm run check:licences` + pip-licenses (P19-X6); container licences in `image-digests.json` |
| B10 | Offline basemap pinned (AC-011-5) | `scripts/fetch-basemap.sh` (go-pmtiles 1.31.2, Protomaps build 20261201, sha256 pinned and re-verified) |
| B11 | OSM boundaries loaded (AM-P16-BOUNDARY) | `boundaries/` (snapshot 2026-02-01, ODbL-1.0) + install step 7f; **operator**: Survey of India depiction check (AMB-28, RB-P16) |
| B12 | Rows first (AM-NFR1-ROWSFIRST, adopted 2026-12-07; NFR-1 v3) | `KAVACH_ROWS_FIRST: ${KAVACH_ROWS_FIRST:-true}` on `kavach-api` (and `kavach-api-alt`, same environment); rehearsal follows the 202 to `GET /api/v1/query/{id}/result`; one api replica (more needs sticky routing for that route) | config + `rehearsal.test.ts` (AM-NFR1-ROWSFIRST cases); VM: **operator** (P13-X4 / P14-V-perf run with it on) |

## C. Open pre-production blockers (manifest `pre_production_blockers`) — NOT fixed in P19

| ID | Blocker | Effect on this release |
|---|---|---|
| PPB-001 | Telugu-name masking gap (FR-004/005): no real data to a cloud LLM until closed | bundle runs **synthetic data only**; record the PPB-001 decision before any real data **Closed 2026-12-06** (operator gate; residual risks accepted, see manifest). Cloud LLM use stays limited to synthetic/public data under UD-001. |
| PPB-002 | **Fixed (AM-PPB002)**: the logout deny-list (`kavach.session_revocation`) and every kavach-api rate limiter (`kavach.rate_limit_counter`) live in the kavach DB (migration 015), shared by all replicas, fail closed (503 `AUTH_STATE_UNAVAILABLE`); the domain sign-off limiters use `ai_signoff_rate_limit` (ai-signoff 004, P11 S4). `TRUST_PROXY` = kavach-proxy (172.30.19.10) verified | the bundle still runs one replica. O-8 sticky sessions are **no longer needed for the deny-list or rate limits**; they are needed only for the in-process delegation store (cross-app sign-off, not configured in this bundle; without them a second replica loses only the `/auth/me` display name) |
| PPB-003 | Domain apps still accept `Authorization: Bearer` session tokens; browser sessions must become cookie-only (P12 E-3) | domain apps are not in the bundle; blocker before their production use **Closed 2026-12-06 (AM-PPB003)**: domain sessions are cookie-only. |
| PPB-004 | `POST /api/v1/reports/generate/pdf` (social-media, dopams) renders arbitrary markdown without sign-off, role guard, watermark or audit | not in the bundle; blocker before production **Closed 2026-12-06 (AM-PPB004)**: role guard, DRAFT watermark, audit, limits. |
| PPB-005 | Social-media `AUTO_ACCEPTED` classification drives alert auto-creation without sign-off (P12 E-4) | not in the bundle; decide gating before production **Closed 2026-12-06 (AM-PPB005)**: AI-draft alerts need classification sign-off. |

## D. Accepted risks (manifest `accepted_risks`)

| ID | Risk |
|---|---|
| AR-P12-1 | An officer can paste LLM draft text into a report without sending `outputId`; the database cannot tell. Accepted 2026-12-04. |
| AR-P12-2 | A runtime role with TEMP could pre-consume a pending output via a `pg_temp` trigger calling `ai_gate_enforce` (needs runtime SQL access). Low; revisit with the DB grants review. |
| AR-P12-3 | Legacy routes return 403 `AI_SIGNOFF_OUT_OF_SCOPE` rather than 404 for out-of-jurisdiction ids (enumeration). Low. |

## E. Release blockers carried from provisional merges (manifest `release_blockers`)

| ID | Needs |
|---|---|
| RB-P13 | LLM key (shell env only) + `sealed.v1.json` (50 items, ≥ 15 Telugu, written by a person); P13-X2 (≥ 45/50) and P13-X4 real-gateway p95 ≤ 15 s (NFR-1 v3, AM-NFR1-ROWSFIRST adopted 2026-12-07: SQL = rows-ready p95, measured with `KAVACH_ROWS_FIRST=true`; full-answer p50/p90/p95 and withdrawn count reported, not gated; hybrid / image p95 ≤ 25 s unchanged) |
| RB-P14 | OpenAI/Gemini key, licensed corpus + manifest, `mixed.v1.json`, 10 test images + manifest, image reviewer; P14-X2/X3 + real-gateway perf; revisit UD-001 (unmasked images) |
| RB-P16 | Survey of India depiction check (AMB-28) on the OSM boundaries loaded in P19; manual keyboard + screen-reader pass (AT-FR011-17) |

## F. Findings recorded in P19 (not fixed here unless stated)

| ID | Finding | Disposition |
|---|---|---|
| F-1 | kavach-api `POST /api/v1/auth/platform-sso` answers a rate-limited caller with the `RATE_LIMITED` body but HTTP 200 (domain apps return 429); the request is still blocked | open — contract says 429; fix in kavach auth error mapping **Closed 2026-12-06 (PPB-006)**: 429 RATE_LIMITED. |
| F-2 | `apps/kavach-ui/nginx.conf` Martin location regex was unquoted (`{1,2}`), so the kavach-ui container could not start | **fixed in P19** (quoted regex; container smoke: `/kavach/` 200, `/tiles/martin/catalog` 404) |
| F-3 | Port-80 redirect carries nginx's 164-byte default redirect page; TC-083 says "empty body" while WP-7 fixes the block to `return 308` only | escalated (E-3) — no content is served |
| F-4 | `minio/minio`, `minio/mc` images no longer pullable | escalated (E-2); from-source override provided |
| F-5 | `TRUST_PROXY` is not in env-contract.yaml (validate.py fails until added) | escalated (E-1) |

## G. Operator runbook — remaining steps, in order

1. Decide E-1 (env-contract `TRUST_PROXY`), E-2 (MinIO source build or another pinned source), E-3 (redirect body).
2. Provision the AMB-10 VM; LUKS2 data disk (README §3); Docker (§4); firewall 443/80 only.
3. Demo host DNS name + TLS certificate into `deploy/kavach-demo/tls/`.
4. `./gen-env.sh <host>`; LLM key(s) in `.env` (shell/`.env` only, never committed); enrol the admin TOTP.
5. `./install.sh --with-alt --dry-run-no 1`; `./health-report.sh` → HEALTHY; `sudo install -o root -g root -m 0755 scripts/check-disk-encryption.sh /usr/local/sbin/kavach-check-disk-encryption`;
   `sudo /usr/local/sbin/kavach-check-disk-encryption` → exit 0 and file `docs/reviews/kavach-disk-encryption-<YYYY-MM-DD>.md`.
6. `testssl.sh --protocols <host>:443` and `curl -si http://<host>/` → record; then run the P19 check on the VM with
   `P19_DEMO_HOST=<host> P19_ON_DEMO_VM=1` (passwordless sudo for `/usr/local/sbin/kavach-check-disk-encryption` only).
   **The P19 check is not Docker-only:** the same run re-executes every phase check (P19-X6), so the VM needs the
   developer toolchain too: git, Node 22 + npm (`npm ci`), Python 3 + `pip-licenses`, Playwright browsers, Docker for
   the throwaway test databases, `testssl.sh`, and the LLM key in the shell for P13/P14/P17. Port 8090 may collide
   with the CCTNS simulator test (set `CCTNS_SIM_PORT`). See kit 5 for the checklist.
7. Create `rehearsal.analyst` + TOTP; write `run/rehearsal-credentials.json` (README §9).
8. Freeze the question sets (README §10): REHEARSAL expected rows on D-SIM-100K, corpus sha256s, six images, Telugu review.
9. Dry run 1: rehearsal REHEARSAL + alternate schema; presentation scoring by the reviewers.
10. Dry run 2 within 48 h (fresh VM, or `uninstall.sh --purge` — destructive, operator only); scoring; `rehearsal report`;
    commit report + CSVs to `docs/reviews/`.
11. Survey of India depiction check of the OSM boundaries (AMB-28) and the manual a11y pass (RB-P16).
12. RB-P13 / RB-P14 operator inputs and their checks; Telugu native review signed; PPB-001 decision recorded.
13. For any deployment of dopams-/forensic-/social-media-api behind a proxy: `TRUST_PROXY=<proxy address>`; PPB-003/004/005
    decisions before production.
