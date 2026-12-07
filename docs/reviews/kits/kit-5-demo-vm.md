# Kit 5 — Demo VM: provisioning, disk encryption, TLS, P19 on the VM, rehearsal runs (P19-X3 / X4 / X5)

## 1. Purpose

P19 (demo bundle and security release R3) cannot go green from a laptop. Three criteria need the real demo VM and
people:

| Criterion | What it proves | Where it runs |
|---|---|---|
| **P19-X3** | Two REHEARSAL dry runs and one alternate-schema (ALT_SCHEMA) run were done, scored by reviewers, and reported | Demo VM (rehearsal container) + human reviewers |
| **P19-X4** | The public endpoint offers TLS 1.3 only (no TLS 1.2 or lower, no SSL) | Against the demo host, with `testssl.sh` |
| **P19-X5** | Every data path of the bundle is on a LUKS2 `aes-xts-plain64` 512-bit encrypted disk | On the demo VM, as root |

This kit is the runbook for all three, plus the prerequisites. It follows `deploy/kavach-demo/README.md` and
`deploy/kavach-demo/RELEASE-CHECKLIST.md` §G and adds the exact evidence each check looks for.

## 2. Who should do it

| Role | Qualification | Does |
|---|---|---|
| VM operator (lead) | Linux system administrator: Ubuntu 24.04, LUKS / cryptsetup, Docker, TLS certificates, sudoers. Holds the operator secret store (LLM key, LUKS passphrase, TOTP secrets). | Sections 5.1–5.6, runs the rehearsal commands, commits the evidence |
| Rehearsal operator | Can run a documented command line; named in the run header (`--operator`) | Section 5.7 (can be the VM operator) |
| Presentation reviewer(s) (AMB-12) | Police domain user (analyst / SHO level) who can judge whether an answer is presented clearly; reads Telugu for the Telugu items | Scores the `score` column of each presentation CSV (section 5.8) |
| Certificate owner | Whoever issues the demo host's TLS certificate (department CA or public CA) | Provides `tls.crt` + `tls.key` |

## 3. Time estimate

| Block | Effort | Elapsed |
|---|---|---|
| VM provisioning, disk, Docker, DNS, certificate | 2–4 h | depends on the certificate issuer |
| Install (`install.sh`, first time builds MinIO from source) | ≈ 85 min budget (must be < 2 h, AT-FR007-01) | |
| Checks: health report, disk encryption, testssl, P19 on the VM | 1 h for the first three; the full `p19.sh` re-runs every phase check and takes several hours | |
| Freeze question sets (README §10) | 2–4 h (needs the Telugu review, kit 3) | |
| Dry run 1 + ALT_SCHEMA run + presentation scoring | 2–3 h + reviewer 2 h | |
| Dry run 2 (fresh VM or purge + reinstall) + scoring + report | 3–4 h + reviewer 2 h | **both dry runs within 48 h**, measured from run 1 install start to run 2 finish |

## 4. Inputs (exact paths)

| Input | Path / source |
|---|---|
| Runbook | `deploy/kavach-demo/README.md` (§2–§14) |
| Release checklist | `deploy/kavach-demo/RELEASE-CHECKLIST.md` (A2, A5, B1–B8, §G) |
| Host profile | `deploy/kavach-demo/host-profile.json` (AMB-10: 8 vCPU, 32 GB RAM, 200 GB SSD, Ubuntu 24.04, Docker Engine ≥ 26 with compose v2) |
| Install / env / health | `deploy/kavach-demo/install.sh`, `deploy/kavach-demo/gen-env.sh`, `deploy/kavach-demo/health-report.sh`, `deploy/kavach-demo/uninstall.sh` |
| Disk check | `deploy/kavach-demo/scripts/check-disk-encryption.sh` (read-only) |
| P19 check | `docs/spec/ap-kavach/pipeline/checks/p19.sh` (X3, X4, X5) |
| Question sets | `apps/kavach-api/eval/sets/rehearsal.v1.json` (50 items), `apps/kavach-api/eval/sets/alt-schema.v1.json` (10 items); both `"status": "draft"` today |
| Operator secrets (never in git) | LLM key (`GEMINI_API_KEY` or `OPEN_AI_API_KEY`), LUKS passphrase, TLS key, platform admin TOTP, `run/rehearsal-credentials.json` |

## 5. Step-by-step

### 5.1 Provisioning prerequisites

- [ ] VM meets AMB-10 (`host-profile.json`): 8 vCPU, 32 GB RAM, 200 GB SSD, **Ubuntu 24.04 LTS**, plus a **separate
      data disk** for LUKS.
- [ ] DNS name for the demo host (`<demo-host>`), resolvable from the reviewers' machines **and from the VM itself**
      (testssl runs from the VM in section 5.5).
- [ ] TLS certificate + key for `<demo-host>` (RELEASE-CHECKLIST A3). The `gen-env.sh` self-signed pair (30 days) is
      only a placeholder.
- [ ] Inbound firewall: 443 and 80 only (`sudo ufw allow 443/tcp && sudo ufw allow 80/tcp && sudo ufw enable`; README
      §4). Allow SSH from the admin network only.
- [ ] Outbound: github.com and the Docker / npm registries for the first build (the MinIO image is built from source,
      decision E-2); the LLM endpoint during runs.
- [ ] Time sync on (`timedatectl` shows `System clock synchronized: yes`): TOTP sign-in fails with clock skew.
- [ ] To run `p19.sh` on the VM (section 5.6), the developer toolchain as well: git, Node 22 + npm (`npm ci` at the
      repo root), Python 3 with `pip-licenses` (P19-X6 licence gate), Playwright browsers (`npx playwright install
      --with-deps`), `testssl.sh` on `PATH`, and `GEMINI_API_KEY` in the shell (the P13/P14/P17 re-runs call the LLM).
- [ ] Start the install clock first (README §2): `date -u +%FT%TZ > ~/kavach-install-start`.

### 5.2 LUKS2 data disk (README §3) and its verification (P19-X5)

Create (this **erases** the disk):

```bash
sudo cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512 /dev/<disk>
sudo cryptsetup open /dev/<disk> kavachdata
sudo mkfs.ext4 /dev/mapper/kavachdata
sudo mkdir -p /srv/kavach && sudo mount /dev/mapper/kavachdata /srv/kavach
echo '{ "data-root": "/srv/kavach/docker" }' | sudo tee /etc/docker/daemon.json   # BEFORE Docker's first start
```

Store the passphrase in the operator secret store only. Then install Docker (README §4).

Verify, after the bundle is installed (the check looks at the bundle's named volumes):

```bash
sudo cryptsetup luksDump /dev/<disk> | grep -E '^Version|cipher:|Key:'     # Version: 2, cipher aes-xts-plain64, Key: 512 bits
lsblk -o NAME,TYPE,FSTYPE,MOUNTPOINT /dev/<disk>                            # crypt device mounted on /srv/kavach
docker info -f '{{.DockerRootDir}}'                                         # /srv/kavach/docker
sudo /usr/local/sbin/kavach-check-disk-encryption; echo "exit $?"   # must print "ok" for every path and exit 0
```

`check-disk-encryption.sh` checks the Docker root and the volumes `kavach-demo_kavach_pgdata`,
`kavach-demo_kafka_data`, `kavach-demo_minio_data` and `kavach-demo_analytics_artifacts`. For each, it requires
`type: LUKS2`, `cipher: aes-xts-plain64`, `keysize: 512 bits`. Exit 1 names any path that fails; exit 2 means a
missing tool or not root.

Record the decision on unlocking after a reboot: manual passphrase (most secure, the demo needs an operator at
boot) or a key file. A key file stored on the unencrypted root disk defeats the purpose.

### 5.3 Configure and install (README §5–§8)

```bash
git clone <repo> kavach && cd kavach && git checkout <release tag>
deploy/kavach-demo/scripts/fetch-basemap.sh
cd deploy/kavach-demo
./gen-env.sh <demo-host>                       # then: LLM key into .env (mode 600, never committed); enrol PLATFORM_ADMIN_TOTP_SECRET
cp <issued cert> tls/tls.crt && cp <issued key> tls/tls.key
./install.sh --with-alt --dry-run-no 1
./health-report.sh                             # must end HEALTHY
```

### 5.4 Rehearsal analyst (README §9)

In the platform admin UI, create `rehearsal.analyst` at state node `ap` with the Analyst role and the KAVACH
entitlement, and enrol TOTP. Then write `run/rehearsal-credentials.json` with `umask 077` (README §9). Never commit it.

### 5.5 TLS with testssl.sh (P19-X4, RELEASE-CHECKLIST A2)

Install a released testssl.sh (pin and record the version), and put it on `PATH` as `testssl.sh`. P19-X4 calls that
exact command name:

```bash
git clone --depth 1 --branch <release tag, e.g. v3.2.x> https://github.com/testssl/testssl.sh ~/testssl
sudo ln -s ~/testssl/testssl.sh /usr/local/bin/testssl.sh
testssl.sh --version
export P19_DEMO_HOST=<demo-host>
testssl.sh --quiet --protocols "$P19_DEMO_HOST:443"     # expect: TLS 1.3 offered; SSLv2, SSLv3, TLS 1, 1.1, 1.2 not offered
curl -si "http://$P19_DEMO_HOST/api/v1/auth/config" | head -5   # expect 308 and Location: https://…
openssl s_client -connect "$P19_DEMO_HOST:443" -servername "$P19_DEMO_HOST" -tls1_3 </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates -ext subjectAltName                   # the issued certificate, not the self-signed one
```

P19-X4 passes when its log has a "TLS 1.3 … offered" line and every "SSLv2/SSLv3/TLS 1/1.1/1.2" line says
"not offered". Known open point E-3: the 80 → 308 redirect carries nginx's small default body (RELEASE-CHECKLIST F-3).

### 5.6 Run the P19 check on the VM (X4 + X5 together)

`p19.sh` runs X5 as `sudo -n /usr/local/sbin/kavach-check-disk-encryption` (override with `P19_DISK_CHECK`), non-interactively
(`-n`: it fails instead of asking for a password). That file is a **root-owned copy** of the reviewed repo script;
`p19.sh` refuses to run it unless it is identical to `deploy/kavach-demo/scripts/check-disk-encryption.sh`, owned by
root and not writable by the operator. The sudoers rule therefore names one absolute file the operator cannot change
(fixed 2026-12-07; it used to be `bash <relative path>`, which was effectively a root grant).

```bash
# install the reviewed script as a root-owned copy (repeat after any change to the repo script)
sudo install -o root -g root -m 0755 deploy/kavach-demo/scripts/check-disk-encryption.sh /usr/local/sbin/kavach-check-disk-encryption
# add (visudo validates the syntax); replace <operator> with the login that runs p19.sh
sudo visudo -f /etc/sudoers.d/kavach-p19
#   <operator> ALL=(root) NOPASSWD: /usr/local/sbin/kavach-check-disk-encryption
sudo -n -l /usr/local/sbin/kavach-check-disk-encryption    # prints the command if the rule matches

# run from the repository root
P19_DEMO_HOST=<demo-host> P19_ON_DEMO_VM=1 bash docs/spec/ap-kavach/pipeline/checks/p19.sh 2>&1 | tee ~/p19-$(date -u +%F).log

# the rule may stay (it grants only the read-only check); remove it when the VM is handed over
sudo rm /etc/sudoers.d/kavach-p19
```

Why it must be temporary: the rule names a *relative* path, so it runs whatever file has that path under the current
directory. The operator could create such a file anywhere and run it as root. Keep it only for the run. Why `bash`
must be `/usr/bin/bash`: on Ubuntu 24.04, sudo's `secure_path` finds `/usr/bin` before `/bin`. Confirm with
`sudo -n -l`.

Other things to know before running `p19.sh` on the VM:
- **Port 8090 can collide.** The P03 re-run (inside P19-X6) starts the CCTNS simulator on port 8090, and
  `deploy/kavach-demo/docker-compose.test.yml` also publishes `127.0.0.1:8090`. If anything on the VM holds 8090, set
  `CCTNS_SIM_PORT=<free port>` (read by `checks/p03.sh` only; the default stays 8090).
- P19-X6 builds throwaway test and evaluation containers (ports 56511/56512 for `eval-env.sh`) next to the running
  bundle. Check free memory and disk first.
- The bundle publishes only 443/80, so the bundle and the throwaway containers should not clash on ports, apart from
  8090 above.

Disk-encryption evidence (RELEASE-CHECKLIST A5): save the output of the `check-disk-encryption.sh` run with host,
reviewer and date as `docs/reviews/<YYYY-MM-DD>-disk-encryption.md`. Save the testssl output similarly as
`docs/reviews/<YYYY-MM-DD>-tls-testssl.md`; no file name is prescribed for it.

### 5.7 Freeze the sets, then two REHEARSAL runs + an ALT_SCHEMA run (P19-X3)

1. **Freeze the sets** (README §10): compute the REHEARSAL expected rows on this bundle's D-SIM-100K and review them,
   fill the document hashes and image `mustInclude`, complete the Telugu review (kit 3), set `"status": "frozen"` in
   both set files, commit, `docker compose build kavach-api`, re-run `./install.sh`. A set that is not frozen makes
   `rehearsal run` exit 4.
2. **Dry run 1** (from `deploy/kavach-demo`):

   ```bash
   docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal run --set REHEARSAL --dry-run-no 1 --operator "<name>"
   docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal run --set ALT_SCHEMA --schema fixture_cctns_alt --dry-run-no 1 --operator "<name>"
   ```

   Each run prints its run id and writes `docs/reviews/kavach-rehearsal-<runId>-presentation.csv` in the repository
   on the VM (the container mounts `docs/reviews` as `/reviews`). Exit codes: 0 done, 2 usage, 3 sign-in failed,
   4 set not loaded / not frozen.
3. **Presentation scoring** (section 5.8) for each CSV.
4. **Dry run 2 within 48 h.** Use a fresh VM (preferred: repeat 5.1–5.4 with `--dry-run-no 2`), or on the same VM,
   **operator only**, run `KAVACH_UNINSTALL_CONFIRM=yes ./uninstall.sh --purge`, then README steps 2 and 6–13 with
   `--dry-run-no 2`. `--purge` deletes `run/` and `secrets/`. Copy the CSVs of run 1 out of `docs/reviews/` or commit
   them **before** purging if you are unsure. Then run the REHEARSAL command with `--dry-run-no 2` (and optionally
   ALT_SCHEMA again).
5. **Report** (README §13), once all runs are scored:

   ```bash
   docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal report \
     --runs <run1Id>,<run2Id>,<altRunId> --out /reviews/kavach-rehearsal-<YYYY-MM-DD>.md
   ```

6. **Commit** the report and every presentation CSV under `docs/reviews/`.

### 5.8 Presentation scoring (AMB-12 reviewer)

The reviewer opens each `kavach-rehearsal-<runId>-presentation.csv` (columns
`question_id, id, category, question, answer_text, score`), and enters **1** (well presented) or **0** in `score` for
every row. A blank or missing row makes the import change nothing and exit 2. Then:

```bash
docker compose --profile tools run --rm --user "$(id -u):$(id -g)" rehearsal score-presentation \
  --run <runId> --file /reviews/kavach-rehearsal-<runId>-presentation.csv --reviewer "<name>"
```

## 6. Results form

| # | Item | Value / evidence | Done by | Date |
|---|---|---|---|---|
| 1 | VM: vCPU / RAM / disk / OS (from `run/host-profile.json`) | | | |
| 2 | Install start → healthy duration (< 2 h) run 1 / run 2 (`run/bundle.json`) | | | |
| 3 | `health-report.sh` = HEALTHY (run 1 / run 2) | | | |
| 4 | `check-disk-encryption.sh` exit 0; file `docs/reviews/kavach-disk-encryption-<YYYY-MM-DD>.md` | | | |
| 5 | testssl: TLS 1.3 offered, ≤ 1.2 not offered; testssl version; file | | | |
| 6 | Certificate subject / issuer / expiry | | | |
| 7 | `p19.sh` on the VM: X4 ok, X5 ok (log path) | | | |
| 8 | sudoers rule removed after the run | | | |
| 9 | Sets frozen (commit) | | | |
| 10 | Dry run 1: REHEARSAL run id; answers correct / 50; presentation scored by | | | |
| 11 | ALT_SCHEMA run id; 10/10 using only `fixture_cctns_alt` | | | |
| 12 | Dry run 2: REHEARSAL run id; answers correct / 50; presentation scored by | | | |
| 13 | Run 1 install start → run 2 finish (≤ 48 h) | | | |
| 14 | Report file `docs/reviews/kavach-rehearsal-<date>.md`, verdict | | | |
| 15 | Commit hash with report + CSVs | | | |

## 7. Pass criteria

- `health-report.sh` HEALTHY; only 443/80 listening (`ss -ltnp` in the report).
- `check-disk-encryption.sh` exit 0 for the Docker root and all four volumes.
- TLS 1.3 offered; SSLv2/v3 and TLS 1.0/1.1/1.2 not offered; the issued certificate is served.
- P19-X3, X4 and X5 print `ok` in a `p19.sh` run on the VM.
- Rehearsal report PASS (README §13): every flow completed; ≥ 90 % answers correct; presentation scored for every
  item; each install < 2 h; run 1 install start → run 2 finish ≤ 48 h; alternate schema 10/10 using only
  `fixture_cctns_alt` relations. P19-X3 itself checks only the file shapes below; these numbers are judged at the gate.

## 8. How the result closes the item

| Criterion | File(s) and exact pattern the check looks for |
|---|---|
| **P19-X3** | Reports: files matching `docs/reviews/kavach-rehearsal-*.md` whose content has a line starting `# KAVACH rehearsal dry-run report` (the header `rehearsal report` writes). Across those files: **≥ 2** lines matching `^### Run <id> — REHEARSAL ` and **≥ 1** line matching `^### Run <id> — ALT_SCHEMA ` (the report writes `### Run <runId> — REHEARSAL (synthetic)`). Note the em dash. Presentation CSVs: **≥ 2** files matching `docs/reviews/kavach-rehearsal-*-presentation.csv`. |
| **P19-X4** | No file: `testssl.sh --quiet --protocols $P19_DEMO_HOST:443` must run during `p19.sh` (`P19_DEMO_HOST` set, `testssl.sh` on `PATH`). Keep `docs/reviews/<date>-tls-testssl.md` as the human evidence. |
| **P19-X5** | No file: `p19.sh` with `P19_ON_DEMO_VM=1` runs `sudo -n /usr/local/sbin/kavach-check-disk-encryption` (root-owned copy, identical to the repo script), which must exit 0. Human evidence: `docs/reviews/<YYYY-MM-DD>-disk-encryption.md` (RELEASE-CHECKLIST A5). |

Blockers and checklist lines closed: `RELEASE-CHECKLIST.md` A1–A3, A5, A9, A11 (VM parts), B1–B3, B6–B8, §G steps
2–10; done report §8 item 4; manifest `operator_inputs_needed` "AMB-10 VMs, TLS cert, LUKS2 data disk", "image-check
and presentation reviewers", "demo users' TOTP enrolment". P19 as a whole still needs the other human notes it prints
(Telugu review signed, PPB-001 decision recorded, uninstall operator-only).

### Residual to know about: cross-app sign-off with more than one kavach-api replica (PPB-002, O-8)

The demo bundle runs **one** kavach-api replica and does not configure cross-app sign-off, so nothing needs doing for
the demo. If kavach-api is ever run with **more than one replica**: the logout deny-list and rate limits are already
shared through the database (AM-PPB002), but the `aud=kavach` **delegation token store is still in process memory**.
Cross-app sign-off from KAVACH into a domain app (FR-012) then needs **sticky sessions** at the proxy (operator item
O-8, LLD FR-015). Without them a request that lands on another replica gets "delegation unavailable" (fail closed) and
loses the `/auth/me` display name. See kit 6 for the options.

## 9. What to send back

1. The results form (section 6), filled.
2. Commit hash of the commit holding `docs/reviews/kavach-rehearsal-<date>.md`, all
   `docs/reviews/kavach-rehearsal-*-presentation.csv`, `docs/reviews/<date>-disk-encryption.md` and
   `docs/reviews/<date>-tls-testssl.md`.
3. The `p19.sh` log from the VM (`~/p19-<date>.log`), or at least its X3/X4/X5 lines and the final verdict line.
4. Names of the presentation reviewers and the rehearsal operator.
5. Confirmation that `/etc/sudoers.d/kavach-p19` was removed and that no secret (`.env`, `secrets/`, `tls/tls.key`,
   `run/rehearsal-credentials.json`) was committed.
