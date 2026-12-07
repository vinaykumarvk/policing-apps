# AP KAVACH demo bundle — operator runbook

LLD FR-007 §6 (runbook), FR-015 R3 (WP-7..WP-10). One Ubuntu 24.04 VM, one Docker Compose project, < 2 h from a fresh
VM to rehearsal-ready (AC-007-1, NFR-4). **Synthetic data only** (BR-G1): PPB-001 closed 2026-12-06, but the demo stays on synthetic
data: cloud LLM use is limited to synthetic/public data (UD-001). Telugu UI copy and Telugu rehearsal questions are **draft** until
the Telugu native review is signed.

Release sign-off steps (TLS, LUKS2, ports, DB extensions, audit, blockers) are in [`RELEASE-CHECKLIST.md`](RELEASE-CHECKLIST.md).

## 1. Scope and budget

| | |
|---|---|
| Services | `kavach-proxy` (nginx, the only published service: 443 TLS 1.3 + 80 → 308), `kavach-api`, `kavach-worker`, `kavach-ui`, `analytics`, `cctns-simulator`, `platform-api`, `platform-web`, `kavach-db` (stock PostgreSQL 15 + PostGIS + pgvector — Cloud SQL parity, no TimescaleDB: AM-CLOUDSQL-NOTSDB), `kafka` (KRaft), `minio`, `martin`; profile `alt`: `kavach-api-alt`; profile `tools`: `bundle-init`, `rehearsal`, `minio-init` |
| Not included | DOPAMS / Forensic / Social-media apps (their URLs are `.invalid`, D-7.13), Prometheus (NFR-4) |
| Host | AMB-10: 8 vCPU, 32 GB RAM, 200 GB SSD, Ubuntu 24.04 ([`host-profile.json`](host-profile.json)) |
| Budget | build ≈ 30 min, D-SIM-100K generation ≤ 30 min, rest ≈ 25 min — total ≈ 85 min |
| Retrieval service | the pgvector store inside `kavach-db` (ADR-K4; LLD FR-007 A-7) — no separate container |

## 2. Start the clock (first command — AT-FR007-01)

```bash
date -u +%FT%TZ > ~/kavach-install-start
```

## 3. Data volume encryption (AMB-20; verified by `scripts/check-disk-encryption.sh`)

On the attached data disk `/dev/<disk>` (this ERASES the disk):

```bash
sudo cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512 /dev/<disk>
sudo cryptsetup open /dev/<disk> kavachdata
sudo mkfs.ext4 /dev/mapper/kavachdata
sudo mkdir -p /srv/kavach && sudo mount /dev/mapper/kavachdata /srv/kavach
echo '{ "data-root": "/srv/kavach/docker" }' | sudo tee /etc/docker/daemon.json   # before Docker's first start (step 4)
```

Record the LUKS passphrase in the operator's secret store (never in the repository). After the install (step 7) run
`sudo /usr/local/sbin/kavach-check-disk-encryption` — a root-owned copy of `deploy/kavach-demo/scripts/check-disk-encryption.sh`
(`sudo install -o root -g root -m 0755 deploy/kavach-demo/scripts/check-disk-encryption.sh /usr/local/sbin/kavach-check-disk-encryption`); it must exit 0 (P19-X5).

## 4. Docker

Ubuntu 24.04 apt repository install (commands from docs.docker.com, "Install using the apt repository"):

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker "$USER" && newgrp docker
```

Firewall: allow inbound 443 and 80 only (`sudo ufw allow 443/tcp && sudo ufw allow 80/tcp && sudo ufw enable`).

## 5. Code

```bash
git clone <repo> kavach && cd kavach && git checkout <release tag>
deploy/kavach-demo/scripts/fetch-basemap.sh     # offline AP basemap (ODbL), verified against the pinned sha256
cd deploy/kavach-demo
```

MinIO: `minio/minio` and `minio/mc` can no longer be pulled anonymously, so `docker-compose.yml` builds both from
source at the pinned release tags (`minio/Dockerfile`; operator decision E-2, 2026-12-05). The first install needs
github.com reachable for that build; later installs reuse the local image.

## 6. Configuration

```bash
./gen-env.sh <public-host>
```

Then edit `.env` (mode 600; never commit it):
- set `OPEN_AI_API_KEY` **or** `GEMINI_API_KEY` (required: embeddings, D-7.11); `ANTHROPIC_API_KEY` optional (text routes);
- enrol `PLATFORM_ADMIN_TOTP_SECRET` in an authenticator app (platform admin sign-in needs password + TOTP).

Replace `tls/tls.crt` + `tls/tls.key` with the demo host certificate (operator input; the generated pair is self-signed,
30 days). Synthetic data only (BR-G1).

**Client addresses (AM-P12-TRUSTPROXY).** `kavach-proxy` has the fixed address `172.30.19.10` on the bundle network
(subnet `172.30.19.0/24`; change both in `docker-compose.yml` if it collides with a host network). `kavach-api` trusts
only that address (`TRUST_PROXY`), and the proxy overwrites `X-Forwarded-For` with the client address, so per-IP sign-in
limits and audit IPs see the real client and a client-supplied `X-Forwarded-For` is ignored. For the domain APIs
(dopams-, forensic-, social-media-api) on any deployment behind a reverse proxy: set `TRUST_PROXY` to that proxy's
address (comma-separated IPs/CIDRs; never `true`, `*` or `/0` — the APIs refuse to start) and make the proxy overwrite
`X-Forwarded-For` with `$remote_addr`. Unset = trust nothing (the socket address is the client).

**Rows first (AM-NFR1-ROWSFIRST, adopted 2026-12-07).** `kavach-api` runs with `KAVACH_ROWS_FIRST=true`
(`docker-compose.yml`, overridable from `.env`; the code default is `false`). A database question answers with the
executed SQL and rows first ("Results — explanation in progress"); the answer and rationale follow from
`GET /api/v1/query/{id}/result`. NFR-1 v3 gates SQL questions on this rows-ready p95 (≤ 15 s); the full-answer time is
reported. The outcome store is in process: if you run more than one `kavach-api` replica, route
`/api/v1/query/{id}/result` stickily to the replica that took the POST (a miss returns 404 and the UI falls back to the
stored record). Set `KAVACH_ROWS_FIRST=false` in `.env` to return to answer-only responses.

## 7. Install

```bash
./install.sh --with-alt --dry-run-no 1
```

Resumable: re-running skips completed steps (`run/steps/<n>.done`). Steps: 0 preconditions · 1 build · 1b client-secret
hashes · 2 kavach-db/kafka/minio · 3 databases · 4 simulator migrate · 6 D-SIM-100K · 7a kavach migrate · 7b runtime logins ·
7c prompts · 7d/7e hierarchy + station scope · 7f OSM boundaries (ODbL) · 7g eval sets · 8 MinIO · 10 up + healthy ·
11 corpus (when present) · 12 alternate schema · 13 run records (`run/bundle.json`, `run/image-digests.json`,
`run/host-profile.json`).

## 8. Verify

```bash
./health-report.sh
sudo /usr/local/sbin/kavach-check-disk-encryption   # root-owned copy of scripts/check-disk-encryption.sh (§3)
```

`health-report.sh` must end `HEALTHY` (every `/ready`/`/health`, published ports = 443/80 only, `ss -ltnp` shows Docker on
80/443 only, kavach extensions = `ltree,plpgsql,postgis,vector`). Browser: `https://<host>/` → sign in (password + TOTP) → launch KAVACH → ask
a question.

## 9. Rehearsal analyst (operator)

In the platform admin UI (signed in as `PLATFORM_ADMIN_USERNAME` with TOTP) create user `rehearsal.analyst`, posted at
the state node `ap` with the Analyst role and the KAVACH entitlement, and enrol a TOTP secret. Write the credentials file
(read only by the rehearsal container; never commit it):

```bash
umask 077; printf '{"username":"rehearsal.analyst","password":"%s","totpSecret":"%s"}\n' '<password>' '<base32 secret>' > run/rehearsal-credentials.json
```

## 10. Freeze the question sets (operator inputs)

`rehearsal run` refuses a set whose `status` is not `frozen` (exit 4). Before dry run 1:

1. Compute the REHEARSAL expected rows on this bundle's D-SIM-100K and review them:
   `docker compose --profile tools run --rm --user "$(id -u):$(id -g)" -e CCTNS_QUERY_DATABASE_URL --entrypoint node -v "$PWD/../../apps/kavach-api/eval:/app/apps/kavach-api/eval" kavach-api apps/kavach-api/dist/scripts/rehearsal.js compute-expected --set REHEARSAL`
2. DOCS / MIXED items: fill `documents` with the sha256 of the corpus documents (RB-P14 corpus manifest).
3. IMAGE items: place the six licensed images under `docs/tests/fixtures/images/` and fill `mustInclude` (RB-P14 reviewer).
4. Telugu native review of every `te` question (release item).
5. Alternate-schema set: expected rows are already computed from the fixture (`docs/tests/fixtures/fixture_cctns_alt.sql`);
   review the two Telugu questions.
6. Set `"status": "frozen"` in both set files, commit, rebuild (`docker compose build kavach-api`), and re-run
   `./install.sh` (it reloads the sets; a changed question needs a new set version).

## 11. Rehearsal (TS-FR007-E2E-02)

```bash
docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal run --set REHEARSAL --dry-run-no <n> --operator "<name>"
docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal run --set ALT_SCHEMA --schema fixture_cctns_alt --dry-run-no <n> --operator "<name>"
```

Exit codes: 0 completed (pass/fail is in the report), 2 usage, 3 sign-in failed, 4 set not loaded / not frozen.
Each run writes `docs/reviews/kavach-rehearsal-<runId>-presentation.csv`.

## 12. Presentation scoring (AMB-12 reviewer)

The reviewer fills the `score` column (0/1) of each CSV, then:

```bash
docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal score-presentation --run <runId> --file /reviews/kavach-rehearsal-<runId>-presentation.csv --reviewer "<name>"
```

A blank score or a missing row changes nothing and exits 2.

## 13. Report

After both dry runs (and the alternate-schema run):

```bash
docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal report --runs <run1>,<run2>,<altRun> --out /reviews/kavach-rehearsal-<YYYY-MM-DD>.md
```

Commit the report and the CSVs (P19-X3). PASS needs: every flow completed, ≥ 90 % answers correct, presentation scored
for every item, each install < 2 h, run 1 install start → run 2 finish ≤ 48 h, alternate schema 10/10 using only
`fixture_cctns_alt` relations. Every metric is labelled synthetic.

## 14. Second dry run

A fresh AMB-10 VM (preferred: steps 2–13 again) or, on the same VM, **operator only**:
`KAVACH_UNINSTALL_CONFIRM=yes ./uninstall.sh --purge` (deletes every volume, the built images, `run/` and `secrets/`),
then steps 2, 6–13 with `--dry-run-no 2`. The whole pair within 48 h.

## 15. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| install step 0 "OPEN_AI_API_KEY or GEMINI_API_KEY" | set an embedding-capable key in `.env` (D-7.11) |
| `/ready` `dictionary: down` | `docker compose run --rm --entrypoint node kavach-api apps/kavach-api/dist/scripts/discover-schema.js`; check the query login's grants |
| retrieval down / DOCS answers 503 | embedding key missing or corpus not ingested (step 11) |
| worker not ready, no Kafka topics | the worker creates its topics on start (FR-009 `ensureTopics`); `KAFKA_AUTO_CREATE_TOPICS_ENABLE` stays `false` |
| image questions refused | `IMAGE_POLICY` is `testing` in the bundle; `restricted` refuses every upload (AMB-08) |
| step 2 MinIO build fails | needs github.com reachable for the source build (deploy/kavach-demo/minio/Dockerfile, E-2) |
| rehearsal exit 4 | set not frozen or not loaded (§10) |
| rehearsal exit 3 | `run/rehearsal-credentials.json` missing/wrong, or TOTP clock skew (`timedatectl`) |
| proxy restarts | `tls/tls.crt` / `tls.key` missing; or 172.30.19.0/24 collides with a host network |
