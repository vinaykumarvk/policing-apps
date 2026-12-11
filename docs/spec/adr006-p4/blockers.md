# ADR-006 Phase 4 — blockers

## B-P4-06-1 (2026-12-11): the Phase 4 platform-api production image exits at start (P4-04 defect, outside P4-06 files)

**Rule hit:** `docs/spec/pipeline-adr006-p4/prompts/_rules.md` — escalate when "an edit outside your phase's files …
would be needed". P4-06 `files_expected` (`phased-plan.yaml`, phase P4-06) are the one-URL compose/up/down/seed
scripts, the runbook, the exit report and the ADR row; the fix belongs in `Dockerfile.platform-api` (changed by P4-04,
`a2b0487`) and possibly `packages/api-core/package.json` / `package-lock.json`.

**Evidence** — `bash docs/spec/pipeline-adr006-p4/checks/p4-06.sh`, second run, 2026-12-11 (stack part; the up
script's failure tail as printed by the oracle):

```
  RED  one-url-up.sh failed
       ----- not healthy: platform-api (last lines) -----
       platform-api-1  |     '/app/dist/apps/platform-api/src/auth/pg-evidence-store.js',
       platform-api-1  |     '/app/dist/apps/platform-api/src/server.js'
       platform-api-1  |   ]
       platform-api-1  | }
       platform-api-1  | Node.js v22.23.5
       one-url-up: not running healthy: case-fir-api running starting;kavach-worker running starting;one-url-tls created ;platform-api exited ;platform-web created
       one-url-up: ERROR: stack not healthy
```

That tail is the end of a Node `MODULE_NOT_FOUND` error (a `requireStack` ending in `pg-evidence-store.js` →
`server.js`). `apps/platform-api/src/auth/pg-evidence-store.ts:6` is P4-04's new static import
`import { inAuditTransaction, type Queryable } from "@puda/api-core"`, so platform-api cannot start at all, whatever
`EVENT_TRANSPORT` is. The same image is what the runbook would deploy to Cloud Run.

- P4-04's own commit message says: "platform-api now depends on @puda/api-core and @puda/api-integrations (package-lock
  entry added by hand …; Dockerfile.platform-api builds them) — **not yet verified by npm ci / an image build**."
- No P4-01..P4-05 oracle builds or runs the platform-api image (`grep -n img_build docs/spec/pipeline-adr006-p4/checks/p4-0*.sh`
  → only `p4-02.sh:31`, Dockerfile.case-fir-api). P4-06 is the first check that runs it.
- In the same run every other image was healthy: postgres, kafka, cctns-simulator, dopams-api, forensic-api,
  social-media-api, kavach-api and the four UIs. case-fir-api and kavach-worker were still `starting`, not failing.
  case-fir had already polled 1 000 FIRs and published through its relay: `"metric":"kavach_connector_poll" … "published":500,"cursor":"1000"`.

**Which module is missing** (the oracle keeps only the last 30 lines; P4-06 may not run docker outside the oracle,
G-P4-003). Two candidates, both in the production stage of `Dockerfile.platform-api:51-62`:
1. `@puda/api-core` itself does not resolve from `/app/dist/apps/platform-api/src/**` — the workspace link
   `node_modules/@puda/api-core` → `packages/api-core` (with `main: ./dist/index.js`, copied at line 60) is not created by
   `npm ci --workspace=apps/platform-api … --omit=dev`; or
2. api-core's `dist/index.js` requires one of its **peer** dependencies, `fastify` or `pg` (`packages/api-core/package.json`
   `peerDependencies`; api-core imports `fastify` in 24 places, including the app builder re-exported from its index), and
   the platform-api production install, whose own dependencies do not include `fastify`, does not install it.
   (The domain API images include `fastify` through their own dependencies.)

**Suggested fix (operator / P4-04 owner, not applied here):** confirm with
`docker run --rm policing-one-url/platform-api:local node -e 'require("@puda/api-core")'` from `/app`. Then either add the
missing package to the production stage (e.g. `fastify` as a platform-api dependency, or build api-core without the
Fastify app builder in its index), or fix the workspace link. Then re-run `bash docs/spec/pipeline-adr006-p4/checks/p4-06.sh`.
An image-run check for platform-api in an earlier oracle would have caught this; that is an oracle amendment for the
operator.

**State left by P4-06 (uncommitted working tree, ready for the re-run):**
`deploy/docker-compose/one-url.yml` (kafka, cctns-simulator, case-fir-api, kavach-worker; Kafka env on every producer),
`one-url-up.sh` (per-run Kafka port, simulator secrets/clients, `KAFKA_BROKERS=` line, unhealthy-service tail),
`one-url-db-init.sql` (`case_fir`, `cctns_sim`), new `one-url-fir-inject.sh`, `docs/spec/adr006-p4/deploy-runbook.md`,
draft `docs/spec/adr006-p4/exit-report.md` (run sections still placeholders), and the ADR row 4 status note. In the
oracle runs so far the static checks were ok: guards, the URL-env scan, the four compose services and the `case_fir`
database. The document checks were RED only because the first run started before the documents existed; the stack
part of both runs failed on platform-api only. Both oracle runs were stopped after the stack failure, before the
aggregate re-run of p4-01..05.

**Follow-up narrowing (read-only, 2026-12-11):** `Dockerfile.platform-api:18,54` install `packages/api-core` in both the
build and the `--omit=dev` production stage. In `package-lock.json`, `fastify` 5.7.4, `pg` 8.18.0, `kafkajs` 2.2.4 and
`@google-cloud/pubsub` 6.5.0 are top-level entries with no `dev`/`devOptional`/`peer` flag, and `node_modules/@puda/api-core`
is a workspace link (`"link": true`). So `--omit=dev` alone should not drop api-core's runtime closure; the likelier cause
is the filtered `npm ci` not materialising the workspace link (or its peers) in the production stage. The missing
module's name was cut from the captured log; the `docker run ... require("@puda/api-core")` check above names it.

**RESOLVED (operator, 2026-12-11):** the missing module was `fastify` (api-core's peer dependency, required eagerly by
`packages/api-core/dist/app-builder.js`). Fix: `fastify ^5.7.4` added to `apps/platform-api/package.json`
dependencies (lockfile workspace entry only; the resolved version stays 5.7.4). Verified: a rebuilt image runs
`require("@puda/api-core")` and `require("@puda/api-integrations")` from `/app` without error. P4-06 reset for a re-run.
