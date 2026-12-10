# ADR-006 Phase 3 (chassis) — exit report

Phase: P3-06 of `docs/spec/adr006-p3/phased-plan.yaml`. Date: 2026-12-10. Branch `adr006-p3-run`
(P3-01 `d52ccb4`, P3-02 `307942e`/`06dbe00`, P3-03 `3f773e5`, P3-04 `1b23de2`/`da12a68`, P3-05 `3265057`, P3-06 this
commit; operator oracle amendments `0eca328`, `d0810e1`).
Verdict: **Done in code and on the local one-URL stack.** The five copied plumbing files are gone from
`apps/*-api/src`; the five production images boot on the api-core migration entry point and serve the Phase 2 one-URL
journey unchanged. The production rollout is the human-run image-only redeploy (`deploy-runbook.md`), which has
**not** been run, and requires the Phase 2 cutover first (or in the same window).

ADR exit criterion (`docs/adr/006-unified-police-platform-microservices.md:126`):
"Zero copies of the five files listed in D7 in `apps/*-api/src`" — logger.ts, redact.ts, auth.ts, migrate-runner.ts,
ai-signoff-registry.ts (plan header, `phased-plan.yaml:2-4`).

## 1. Exit criteria, the command that proves each, observed result

All commands run from the repository root; `checks/` = `docs/spec/pipeline-adr006-p3/checks/`. "GREEN in the
aggregate" means the line `ok aggregate: p3-0N still GREEN` (or `GREEN on retry`, section 2) in the final P3-06 run,
in which each earlier oracle was re-run in full. Observed 2026-12-10 in this session.

| # | Criterion | Command | Observed result (2026-12-10) |
|---|-----------|---------|------------------------------|
| E1 | Zero copies of **logger.ts** and **redact.ts** (and the other pure re-export shims errors.ts, log-context.ts) in `apps/*-api/src`; the domain APIs import `@puda/api-core` directly (D-P3-1). Baseline: 3 + 3 (+ 3 + 3) copies (`phased-plan.yaml:18-20`) | `bash checks/p3-01.sh` (`_chassis.mjs` copies + re-export scan, three domain suites); `find apps -path '*/node_modules' -prune -o -path 'apps/*-api/src/*' -type f \( -name logger.ts -o -name redact.ts -o -name auth.ts -o -name migrate-runner.ts -o -name ai-signoff-registry.ts \) -print` | GREEN in the aggregate; the `find` prints nothing (0 files for all five names) |
| E2 | Zero copies of **auth.ts** (`apps/{dopams,forensic,social-media}-api/src/middleware/auth.ts`, 25/101/23 lines at base); `registerPlatformAuth` and step-up (`registerStepUpEnforcement`, `STEP_UP_REQUIRED`) from api-core, forensic MFA patterns stay forensic config (D-P3-2) | `bash checks/p3-02.sh` (`_chassis_probe.mjs auth`: 401 TOKEN_MISSING, bad bearer 401, public /health,/ready, 403 STEP_UP_REQUIRED, fresh/stale step-up; CF-TOKEN, CF-NO-LOCAL-LOGIN; suites) | GREEN in the aggregate; `find` above: 0 |
| E3 | Health from the chassis (`registerHealthRoutes`, `packages/api-core/src/routes/health-routes.ts`) and the **CF-HEALTH CI gate** (D-P3-3): `.github/workflows/ci.yml:241` runs `node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN,CF-HEALTH --services dopams,forensic,social-media,kavach,identity-postings`; the conformance script tests (`ci.yml:236`) green again | `bash checks/p3-03.sh`; the CI command itself | GREEN in the aggregate; CI command: `ok … dopams/forensic/social-media/kavach/identity-postings CF-HEALTH: pass` (identity-postings CF-NO-LOCAL-LOGIN `n/a`), last line `ENFORCE OK` |
| E4 | Zero copies of **migrate-runner.ts** (5 at base) and of `apps/*-api/scripts/migrate.ts` (4); one api-core driver (`packages/api-core/src/migrations/{runner,manifest,cli}.ts`) driven by `apps/<svc>-api/src/migration-manifest.ts`; Dockerfile CMDs and package.json `migrate` invoke it (D-P3-4) | `bash checks/p3-04.sh`; `find` above; `find apps -path '*/node_modules' -prune -o -path 'apps/*-api/scripts/migrate.ts' -print` | GREEN in the aggregate; both `find`s print nothing |
| E5 | **Schema parity**: every database (dopams, forensic, social-media, kavach, platform) migrated by the new driver is byte-identical in schema (with privileges), ledger keys and row counts to the pre-Phase-3 fixtures `checks/fixtures/schema/<svc>.txt`, from source and from the built image, and a second run changes nothing (D-P3-4, R-P3-1) | `bash checks/schema.sh verify` and `bash checks/schema.sh image` (both inside `checks/p3-04.sh`) | GREEN in the aggregate (p3-04 re-run in full: `schema.sh verify` GREEN, `schema.sh image` GREEN). Standalone P3-04 run: `da12a68` message and `blockers.md` B-P3-04-1 resolution |
| E6 | Zero copies of **ai-signoff-registry.ts** (3 at base, 296–422 lines); shared sign-off plumbing in `@puda/ai-signoff` (`packages/ai-signoff/src/domain.ts`, 24 unit tests), each domain keeps only `ai-signoff-handlers.ts`; no 6-line normalized clone across the three domain sign-off modules (D-P3-6) | `bash checks/p3-05.sh` | GREEN in the aggregate; `find` above: 0 |
| E7 | **Images boot and the one-URL journey still works on the chassis** (ADR row 2 criterion still holds): one-URL stack from the production Dockerfiles (each image's start command migrates through the api-core entry point), journey probe, Playwright, no container log mentions a per-app runner, stack removed | `bash checks/p3-06.sh` (stack part: `deploy/docker-compose/one-url-up.sh`, `checks/_journey_probe.mjs`, `e2e/playwright.one-url.config.ts`, `one-url-down.sh`) | ok: `one-URL stack up on the Phase 3 images, EDGE_URL=https://localhost:9443`, 48 journey-probe lines ok (sign-in, four token endpoints, cookie Path/no Domain/flags, 200 with cookie, 401 without, `/domains/<slug>` 302, cross-audience 401, logout clears four paths), `Playwright one-URL journey green`, `policing-one-url-{kavach,forensic,dopams,platform}-api-1 started without a per-app migration runner`, `down script removed the stack` |
| E8 | No behaviour change (D-P3-5): routes, codes, bodies, log event names and database contents unchanged | domain suites, api-core, platform-api and kavach suites in `p3-01..05` (aggregate), E5 (data), E7 (journey) | GREEN in the aggregate (retries in section 2) |
| E9 | Deploy runbook: image-only redeploy of the five APIs in `policing-apps` / `asia-southeast1`, Phase 2 prerequisite, startup-log check (`[MIGRATE] Done. Processed 0`, kavach `Applied 0`, platform-api seeds without `Applied:`) before `update-traffic`, health/401 probes, rollback per service, no `--set-env-vars`/`--set-secrets` | `bash checks/p3-06.sh` (runbook lines) | ok on every runbook line |
| E10 | ADR row 3 links this report; status stays Accepted; every ADR link resolves; ADR edit limited to the note | `bash checks/p3-06.sh` (ADR lines) | ok (section 2) |
| E11 | Oracle untouched; frozen catalogues untouched (G-P3-001); no migration added, edited or deleted (G-P3-002); no key / password / OTP literal (G-P3-005) | `oracle_guard`, `frozen_guard`, `secret_guard` in `checks/p3-06.sh` | ok (section 2) |

## 2. Aggregate oracle run

`bash docs/spec/pipeline-adr006-p3/checks/p3-06.sh` checks the runbook, this report and the ADR, brings up the one-URL
stack on the Phase 3 images with the journey probe and Playwright, then re-runs `p3-01.sh` … `p3-05.sh` in full
(typecheck + full vitest suites, DB-backed suites on throwaway Postgres, image builds, `schema.sh verify` / `image`).
A RED earlier oracle is re-run once; a GREEN retry is printed with the first run's RED lines.

Verification runs, 2026-12-10 (this session, HEAD `3265057` + the three P3-06 documents):

| Run | Command | Result |
|-----|---------|--------|
| 1 | `bash checks/p3-06.sh` | exit 1, started before the runbook and this report existed: RED only on `missing/too-small` for both files, the 11 `runbook lacks …` and 10 `exit report lacks …` lines and `ADR phase 3 row has no exit-report link`. Every guard, stack, journey, Playwright and down line ok; `ok aggregate: p3-01 … p3-05 still GREEN` (all five on the first try) |
| 2 | `bash checks/p3-06.sh` | exit 0, 97 `ok` lines, 0 RED lines, output below |

**Aggregate retries printed by the oracle: none.** In both runs every earlier oracle printed `still GREEN` (no
`GREEN on retry` line, no `aggregate: p3-0N RED`). (Inside the earlier phases' own oracles, full-suite retries
were seen in P3-02, P3-04 and P3-05; see section 5 item 5 and `blockers.md`.) No code, test or oracle was changed
between runs 1 and 2; only the three documents were added (G-P3-004).

Output of run 2, exit code 0 (the 46 journey-probe lines between `platform sign-in at the edge` and `logout`, all `ok`,
are abridged; they are the same lines as E7 lists, for dopams, forensic, social-media and kavach):

```
== P3-06 exit-criteria ==
  ok   oracle files match oracle.sha256
  ok   pipeline dir clean vs HEAD
  ok   oracle.sha256 changed only by operator amendments
  ok   platform catalogues untouched (G-P3-001)
  ok   catalogue freeze check
  ok   no migration added, edited or deleted (G-P3-002)
  ok   no private key literals added (G-P3-005)
  ok   no one-URL password/OTP literal committed (G-P3-005)
  ok   docs/spec/adr006-p3/deploy-runbook.md
  ok   docs/spec/adr006-p3/exit-report.md
  ok   runbook uses no --set-env-vars/--set-secrets
  ok   runbook covers dopams-api
  ok   runbook covers forensic-api
  ok   runbook covers social-media-api
  ok   runbook covers kavach-api
  ok   runbook covers platform-api
  ok   runbook covers update-traffic
  ok   runbook covers Processed 0
  ok   runbook covers rollback\|Rollback
  ok   runbook covers --project policing-apps
  ok   runbook covers asia-southeast1
  ok   runbook covers Phase 2
  ok   exit report covers: logger.ts
  ok   exit report covers: redact.ts
  ok   exit report covers: auth.ts
  ok   exit report covers: migrate-runner.ts
  ok   exit report covers: ai-signoff-registry.ts
  ok   exit report covers: CF-HEALTH
  ok   exit report covers: schema
  ok   exit report covers: app.ts
  ok   exit report covers: legal.routes
  ok   exit report covers: report-pdf-gate
  ok   ADR phase 3 row links the exit report
  ok   ADR still Accepted
  ok   ADR links checked
  ok   ADR edit limited to the status note (1 lines removed)
  ok   docker available
  ok   one-URL stack up on the Phase 3 images, EDGE_URL=https://localhost:9443
  ok   platform sign-in at the edge
  …    (46 journey-probe lines, all ok)
  ok   logout
  ok   Playwright one-URL journey green
  ok   policing-one-url-kavach-api-1 started without a per-app migration runner
  ok   policing-one-url-forensic-api-1 started without a per-app migration runner
  ok   policing-one-url-dopams-api-1 started without a per-app migration runner
  ok   policing-one-url-platform-api-1 started without a per-app migration runner
  ok   down script removed the stack
  ok   aggregate: p3-01 still GREEN
  ok   aggregate: p3-02 still GREEN
  ok   aggregate: p3-03 still GREEN
  ok   aggregate: p3-04 still GREEN
  ok   aggregate: p3-05 still GREEN
== GREEN — P3-06 exit-criteria met ==
```

## 3. Residual duplication (D-P3-7, out of scope for Phase 3)

Measured 2026-12-10 with `wc -l` on the files below (HEAD of this branch).

| File | Copies (lines) | Why it stays / where it goes |
|---|---|---|
| `app.ts` bootstrap | `apps/dopams-api/src/app.ts` (308), `apps/forensic-api/src/app.ts` (267), `apps/social-media-api/src/app.ts` (271) | Each still builds Fastify by hand (helmet, CORS, rate limit, request id, error handler) and now calls `registerPlatformAuth`, `registerHealthRoutes` and `registerStepUpEnforcement` from the chassis. Adopting api-core `createApp` (as kavach does) is the next step; not in Phase 3 (D-P3-7). |
| `index.ts` | `apps/dopams-api/src/index.ts` (77), `apps/forensic-api/src/index.ts` (78), `apps/social-media-api/src/index.ts` (88) | Process start, listen, shutdown hooks; goes with `createApp` adoption. |
| `legal.routes.ts` | `apps/dopams-api/src/routes/legal.routes.ts` (580), `apps/social-media-api/src/routes/legal.routes.ts` (495), `apps/forensic-api/src/routes/legal.routes.ts` (285) | Domain legal-mapping routes share structure but carry domain SQL; a shared legal module needs its own design (D-P3-7). |
| `report-pdf-gate.ts` | `apps/dopams-api/src/services/report-pdf-gate.ts` (171), `apps/social-media-api/src/services/report-pdf-gate.ts` (171) | Two identical-length copies of the report PDF sign-off gate; candidate for `@puda/ai-signoff` once the PDF path is unified. |
| `middleware/platform-auth.ts` (legacy `x-platform-*`) | `apps/dopams-api/src/middleware/platform-auth.ts` (445), `apps/forensic-api/src/middleware/platform-auth.ts` (334), `apps/social-media-api/src/middleware/platform-auth.ts` (336) | Legacy launch-claims middleware; the edge strips the headers (Phase 2). Removal is later work (D-P3-7). |
| OpenTelemetry, outbox relay / Kafka consumer base | — | ADR phase 7 and phase 4 (D-P3-7). |

## 4. ADR change

`docs/adr/006-unified-police-platform-microservices.md`: one status note, status line unchanged (`**Status**: Accepted`).
Row 3 (Chassis) exit-criterion cell gains: "Status: Done (in code; production redeploy pending), 2026-12-10, see
[exit report](../spec/adr006-p3/exit-report.md)". One existing line is replaced (limit 2).

## 5. Residual risks and known drift

1. **Production redeploy not run (R-P3-1, R-P3-4).** Production still runs the Phase 2-or-earlier images. The images
   contain Phase 2 code, so `deploy-runbook.md` §0.1 requires the Phase 2 cutover first or in the same window. Each
   image migrates at revision start; the runbook gates traffic on `[MIGRATE] Done. Processed 0 migration(s).`
   (kavach: `Applied 0` from the operator machine; platform-api: no `migrate-runner: Applied:` line).
2. **kavach-api start command is overridden on Cloud Run** (`node apps/kavach-api/dist/src/index.js`,
   `deploy/kavach-cloudrun/RUNBOOK.md:92`). The path exists in the new image; the old `dist/scripts/migrate.js` does
   not. Runbook §0.4 checks the override before deploying.
3. **Frozen catalogue drift (B-P3-05-1).** `packages/api-integrations/src/platform-catalogue/services.json:55-57`
   (`ai-gateway` origin refs) still lists the deleted `apps/*-api/src/ai-signoff-registry.ts`, so
   `platform-catalogue.services.test.ts:58` fails; G-P3-001 forbids the edit. Needs an operator catalogue amendment
   (refs → `apps/*-api/src/ai-signoff-handlers.ts` / `packages/ai-signoff`). No P3 oracle runs that suite.
4. **Phase 0 inventory test is stale.** `node --test scripts/__tests__/adr006-inventory.test.mjs` re-scans the live
   tree against the committed Phase 0 inventory and was already RED after P3-01/P3-04 deleted the copies it records
   (B-P3-05-1). It needs an inventory refresh in the next plan.
5. **Load flakes in the aggregate.** kavach `events.connector.test.ts` (invariant 7 / TC-009-50 timeout), kavach
   Kafka worker / dashboards tests and social-media `crud.test.ts:55` (500 on GET /api/v1/cases) failed under the
   Docker-heavy aggregates in P3-02, P3-04, P3-05 and passed alone and on re-run (`blockers.md` B-P3-02-1). Retries in
   the P3-06 runs: none (section 2). Not diagnosed; track in CI.
6. **platform-api keeps the `migrate-runner: ` log prefix** for its migration and bootstrap lines
   (`apps/platform-api/src/migration-manifest.ts:26`, `src/seed/admin-bootstrap.ts`), on purpose: log event names stay
   as they are (D-P3-5) and operators already search for it. It is a prefix of the api-core driver's output, not a
   per-app runner (`apps/platform-api/src/migrate-runner.ts` no longer exists). On a fresh database the platform-api
   container log contains `migrate-runner: Applied: <file>` lines by the code path (`packages/api-core/src/migrations/runner.ts:192`
   logs through the manifest prefix, `manifest.ts:177`), yet the P3-06 line `policing-one-url-platform-api-1
   started without a per-app migration runner` was ok. The check pipes `docker logs` into `grep -q` under
   `set -o pipefail`, so an early `grep -q` exit can make the pipeline non-zero; that line is therefore not evidence
   for platform-api. The evidence is the image CMD (`Dockerfile.platform-api:67`, api-core `cli.js` +
   `migration-manifest.js`) and the deleted runner file. Not diagnosed further (no direct `docker` use, G-P3-003).
