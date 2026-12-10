# ADR-006 Phase 3 — chassis redeploy runbook (image-only, five APIs)

Status: authored in P3-06; nothing here has been run. A human operator executes it, one service at a time, and records
revisions and results in `docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum.

What changes in production: **nothing visible.** Phase 3 moves duplicated plumbing (logger / redact shims, platform
token auth and step-up, health and readiness, the migration driver, the AI sign-off client) into `@puda/api-core` and
`@puda/ai-signoff` (D-P3-1..D-P3-6). Routes, status codes, response bodies, log event names and database contents
stay as they are (D-P3-5). The one operational difference is the **image start command**: the migration step now runs
the api-core entry point with a per-service manifest instead of a per-app runner:

| Service | Image CMD before (Phase 2) | Image CMD after (Phase 3) |
|---|---|---|
| dopams-api | `node apps/dopams-api/dist/migrate-runner.js && exec node apps/dopams-api/dist/index.js` | `node packages/api-core/dist/migrations/cli.js apps/dopams-api/dist/migration-manifest.js && exec node apps/dopams-api/dist/index.js` (`Dockerfile.dopams-api:120`) |
| forensic-api | `… dist/migrate-runner.js && node apps/forensic-api/dist/index.js` | `node packages/api-core/dist/migrations/cli.js apps/forensic-api/dist/migration-manifest.js && …` (`Dockerfile.forensic-api:120`) |
| social-media-api | `… dist/migrate-runner.js && node apps/social-media-api/dist/index.js` | `node packages/api-core/dist/migrations/cli.js apps/social-media-api/dist/migration-manifest.js && …` (`Dockerfile.social-media-api:125`) |
| kavach-api | `node apps/kavach-api/dist/scripts/migrate.js && exec node apps/kavach-api/dist/src/index.js` | `node packages/api-core/dist/migrations/cli.js apps/kavach-api/dist/src/migration-manifest.js && exec …` (`Dockerfile.kavach-api:98`); **the Cloud Run service overrides the command** (below) |
| platform-api | `node dist/apps/platform-api/src/migrate-runner.js && exec node dist/apps/platform-api/src/server.js` | `node dist/packages/api-core/src/migrations/cli.js dist/apps/platform-api/src/migration-manifest.js && exec …` (`Dockerfile.platform-api:67`) |

The driver keeps every ledger (`schema_migrations` in the domain databases, `platform.schema_migrations` for
platform-api, kavach's `_migrations`) and every ledger key. The P3-04 oracle proved that each database comes out
byte-identical in schema (with privileges), ledger keys and row counts to the pre-Phase-3 runners and that a second run
changes nothing (`docs/spec/pipeline-adr006-p3/checks/schema.sh verify` and `image`, see the exit report). A deployed
database therefore applies **nothing**: the startup log must say so before a revision receives traffic (R-P3-1).

Conventions (`.claude/skills/policing-deploy/SKILL.md` §2–§4): project `policing-apps`, region `asia-southeast1`;
pass `--project policing-apps --region asia-southeast1` on every gcloud command and never rely on `gcloud config`.
Every step here is an **image-only redeploy** (`--image` plus `--no-traffic --tag`). No environment variable or secret
changes in this phase, so no `--update-env-vars`, `--update-secrets` or `--remove-env-vars` appears below; if one is
ever needed, use only those flags — never a flag that replaces the whole env or secret set (the live services carry
out-of-band variables and secrets, policing-deploy §4).

Traffic: since the Phase 1 cutover the domain APIs serve from **named revisions** (traffic pinned by revision name),
so a new revision never receives traffic by itself. Every step moves traffic explicitly with
`gcloud run services update-traffic <svc> --to-revisions <new revision>=100` after the checks, and rolls back the same
way to the previous revision.

## 0. Before you start

### 0.1 Prerequisite: the Phase 2 cutover is done first (or in the same window)

The Phase 3 images are built from `main`, which contains the Phase 2 (one URL) API changes: correlation-id adoption
(D-P2-7) in all four domain APIs and host-only, path-scoped `pp_at_<aud>` cookies plus same-origin launch in
platform-api (D-P2-3, D-P2-4) — R-P3-4. Deploying a Phase 3 platform-api image while production still runs the
Phase 1 topology would switch the cookies to `Path=/api/<aud>/` before the edge serves those paths.

- **Preferred:** run `docs/spec/adr006-p2/deploy-runbook.md` steps 1–5 completely, then this runbook.
- **Same window:** run Phase 2 steps 1–3 (edge, UIs, platform-api) first, then use this runbook's images for Phase 2
  step 4 (dopams-api, forensic-api, social-media-api, kavach-api) and for the platform-api step here. Do not deploy a
  Phase 3 platform-api before Phase 2 steps 1 and 2 are serving.

Check before starting (Phase 2 done means the edge answers the domain prefixes):

```bash
EDGE=https://police-case-history.adssoftek.com
curl -s -w ' %{http_code}\n' "$EDGE/api/dopams/v1/auth/me"      # {"error":{"code":"TOKEN_MISSING"...}} 401 from the edge
curl -s -o /dev/null -w '%{http_code}\n' "$EDGE/dopams/"         # 200
```

If either fails, stop and run the Phase 2 runbook first.

### 0.2 Build commit

Build all five images from one commit: `main` after `adr006-p3-run` (P3-01 … P3-06) is merged. Record its sha
(`git rev-parse HEAD`) in the deploy record and check that it contains the Phase 2 merge and the actor-UUID hotfix
`3617062` (`git merge-base --is-ancestor 3617062 HEAD`).

### 0.3 Record the rollback targets

```bash
for s in dopams-api forensic-api social-media-api kavach-api platform-api; do
  gcloud run services describe "$s" --project policing-apps --region asia-southeast1 \
    --format='value(metadata.name,status.traffic[0].revisionName,status.traffic[0].percent)'
done | tee pre-adr006-p3-revisions.txt
```

These revisions are the rollback targets (each must be a Phase 2 or Phase 1-cutover revision: anything older needs
the Phase 1 drop backup restored first, see the 2026-12-09/10 addendum).

### 0.4 kavach-api start command

The Cloud Run service kavach-api overrides the image command with `node apps/kavach-api/dist/src/index.js`
(`deploy/kavach-cloudrun/RUNBOOK.md:92`: runtime logins are DML-only, migrations run as the owner from the operator
machine). That path is unchanged in the Phase 3 image. Confirm the override before deploying:

```bash
gcloud run services describe kavach-api --project policing-apps --region asia-southeast1 \
  --format='value(spec.template.spec.containers[0].command,spec.template.spec.containers[0].args)'
#   -> must not mention dist/scripts/migrate.js or migrate-runner (both are gone from the image)
```

If it does reference one of them, stop: the new revision would not start. Raise it with the deploy owner; do not
improvise a command change in the window.

### 0.5 Order and why

1. **dopams-api**, 2. **forensic-api**, 3. **social-media-api** — independent of each other; one at a time so a
   failed start is isolated.
4. **kavach-api** — migrations from the operator machine first (the service start command skips them), then the image.
5. **platform-api** last — it issues every token; the domain APIs verify tokens the same way before and after.

Rollback of any step is independent of the others (no step depends on another's new code).

## 1. Build (all five)

```bash
for a in dopams-api forensic-api social-media-api kavach-api platform-api; do
  gcloud builds submit --config cloudbuild-api-generic.yaml --project policing-apps \
    --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
    --substitutions=_SERVICE_NAME=$a,_DOCKERFILE=Dockerfile.$a .
done
# note each pushed digest: gcr.io/policing-apps/<svc>@sha256:...
```

`npm run build:packages` does not build `packages/authz` (policing-deploy §7); the Dockerfiles build every workspace
they need, including `packages/ai-signoff` and `packages/api-core` (the five images were built by the P3-04 and P3-06
oracles from this commit).

## 2. Per service: deploy, check the startup log, probe, switch, rollback

The same five sub-steps for each of dopams-api, forensic-api and social-media-api (dopams-api shown; tag `p3chassis`).

### 2.1 Deploy a no-traffic revision

```bash
S=dopams-api
gcloud run deploy $S --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/$S@sha256:<digest> --no-traffic --tag p3chassis
NEW=$(gcloud run services describe $S --project policing-apps --region asia-southeast1 --format='value(status.latestCreatedRevisionName)')
echo "$NEW"
```

Creating the revision starts the container, so the migration step runs against the production database now, before
any traffic moves. If the migration fails, the container exits before the server listens, the revision never turns
ready and traffic stays where it is.

### 2.2 Startup log: the migration step applied nothing

```bash
gcloud logging read "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$S\" AND resource.labels.revision_name=\"$NEW\" AND textPayload:\"[MIGRATE]\"" \
  --project policing-apps --freshness=15m --limit=20 --format='value(textPayload)'
```

Expected for dopams-api, forensic-api and social-media-api (`packages/api-core/src/migrations/manifest.ts:181-183`,
`summary: "processed"` in each `apps/<svc>/src/migration-manifest.ts`):

```
[MIGRATE] Starting DOPAMS API migrations...
[MIGRATE] Done. Processed 0 migration(s).
```

(forensic: `Starting Forensic API migrations...`; social-media: `Starting Social Media API migrations...`; the final
line is identical.)
**Only `Done. Processed 0 migration(s).` lets you continue.** Any `[MIGRATE] Applied: <file>`, `Skipped (existing DB)`
or a number other than 0 means the new driver saw a ledger key it does not recognise: do not move traffic, delete the
tag, record the log and escalate (R-P3-1). `[MIGRATE] FAILED …` means the revision did not start (traffic untouched).

### 2.3 Health and 401 probes on the tag

```bash
A=https://p3chassis---$S-ik2uvb7epq-as.a.run.app
curl -s -w ' %{http_code}\n' "$A/health"                                     # {"status":"ok"} 200
curl -s -w ' %{http_code}\n' "$A/ready"                                      # {"status":"ok"} 200 (DB reachable)
curl -s -w ' %{http_code}\n' "$A/api/v1/auth/me"                             # {"error":{"code":"TOKEN_MISSING"...}} 401
curl -s -w ' %{http_code}\n' -H 'Authorization: Bearer x' "$A/api/v1/auth/me" # TOKEN_INVALID 401
curl -si -H 'X-Request-Id: p3-chassis-check-0001' "$A/health" | grep -i '^x-request-id'   # x-request-id: p3-chassis-check-0001
```

The bodies and codes are the same as on the current revision (D-P3-5); compare by running the same lines against
`https://$S-ik2uvb7epq-as.a.run.app` if in doubt. forensic-api only: the step-up contract is unchanged (privileged
routes answer 403 `STEP_UP_REQUIRED` without a fresh step-up); an officer's own check in the browser after the switch
covers it.

### 2.4 Switch traffic to the named revision

```bash
gcloud run services update-traffic $S --to-revisions $NEW=100 --project policing-apps --region asia-southeast1
curl -s -w ' %{http_code}\n' "https://police-case-history.adssoftek.com/api/dopams/v1/auth/me"   # TOKEN_MISSING 401 (edge)
curl -s -w ' %{http_code}\n' -H 'Authorization: Bearer x' "https://police-case-history.adssoftek.com/api/dopams/v1/auth/me"   # TOKEN_INVALID 401 (API)
```

Mount prefixes: dopams-api → `/api/dopams/`, forensic-api → `/api/forensic/`, social-media-api → `/api/social-media/`.

### 2.5 Rollback

```bash
gcloud run services update-traffic $S --to-revisions <revision from 0.3>=100 --project policing-apps --region asia-southeast1
```

Safe at any time: the previous revision's own runner finds every ledger key recorded and applies nothing (the
databases are byte-identical either way, D-P3-4), and a revision keeps the env snapshot it was created with. Then
remove the tag: `gcloud run services update-traffic $S --remove-tags p3chassis --project policing-apps --region asia-southeast1`.

Repeat 2.1–2.5 for **forensic-api**, then **social-media-api**.

## 3. kavach-api

Migrations first, from the operator machine as the owner login (`kavach_migrator`), because the Cloud Run start
command (0.4) skips them. With the Cloud SQL proxy running (`cloud-sql-proxy "policing-apps:asia-southeast1:policing-db-v2" --port 15435 --gcloud-auth`)
and `KAVACH_MIGRATOR_DATABASE_URL` read from its secret at run time (never written down), from this commit:

```bash
DATABASE_SSL=false npm --workspace apps/kavach-api run migrate
```

The script is now the api-core entry point (`apps/kavach-api/package.json` → `packages/api-core/src/migrations/cli.ts
src/migration-manifest.ts`). Expected (`summary: "applied"`, the service's equivalent of "Processed 0"): the
allow-list skip lines for the shared files kavach never applies, then

```
[MIGRATE] Done. Applied 0 new migration(s).
```

`migrations-grants/grants.sql` re-runs on every run (idempotent, not recorded) as before. Anything other than
`Applied 0` means stop and escalate; do not deploy the image.

Then the image, as in section 2 (`S=kavach-api`): deploy with `--no-traffic --tag p3chassis`; there is no in-container
migration log to check (the overridden command starts the server directly; `textPayload:"[MIGRATE]"` returns nothing
for the new revision, which is expected). Probes on the tag: `/health` 200, `/ready` 200, `/api/v1/auth/me` 401
`TOKEN_MISSING`, Bearer `x` → 401 `TOKEN_INVALID`. Switch with
`gcloud run services update-traffic kavach-api --to-revisions $NEW=100 --project policing-apps --region asia-southeast1`
and check `https://police-case-history.adssoftek.com/api/kavach/v1/auth/me` → 401. Rollback:
`gcloud run services update-traffic kavach-api --to-revisions <revision from 0.3>=100 --project policing-apps --region asia-southeast1`.

## 4. platform-api

Deploy (image only; `S=platform-api`), as in 2.1:

```bash
gcloud run deploy platform-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/platform-api@sha256:<digest> --no-traffic --tag p3chassis
NEW=$(gcloud run services describe platform-api --project policing-apps --region asia-southeast1 --format='value(status.latestCreatedRevisionName)')
```

Startup log — the service's equivalent of "Processed 0". platform-api keeps its own ledger
`platform.schema_migrations` and its log prefix `migrate-runner: ` (`apps/platform-api/src/migration-manifest.ts:26-27`,
`summary: "none"`, so there is no "Done." line). On a deployed database expect **no** `migrate-runner: Applied:` line,
and the two post-migrate seeds:

```bash
gcloud logging read "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"platform-api\" AND resource.labels.revision_name=\"$NEW\" AND (textPayload:\"migrate-runner\" OR textPayload:\"[SEED]\")" \
  --project policing-apps --freshness=15m --limit=20 --format='value(textPayload)'
#   -> [SEED] hierarchy: <n> nodes upserted, 0 deactivated
#   -> [SEED] app_registry: <n> entries synchronised
#   -> no "migrate-runner: Applied:" and no "migrate-runner: FAILED"
```

The hierarchy count equals the previous start's (1374 nodes at the 2026-12-08 window); the app registry count equals
the previous start's (7 then). An `Applied:` line or a `FAILED` line means stop: no traffic, record, escalate.

Probes on the tag (`P=https://p3chassis---platform-api-ik2uvb7epq-as.a.run.app`):

```bash
curl -s -w ' %{http_code}\n' "$P/api/v1/platform/health"                     # 200
curl -s -o /dev/null -w '%{http_code}\n' "$P/api/v1/platform/apps"           # 401 (no session)
curl -s "$P/api/v1/platform/.well-known/jwks.json" | grep -c '"d"'           # 0 (public keys only)
```

Switch: `gcloud run services update-traffic platform-api --to-revisions $NEW=100 --project policing-apps --region asia-southeast1`.
Rollback: `gcloud run services update-traffic platform-api --to-revisions <revision from 0.3>=100 --project policing-apps --region asia-southeast1`
(the previous runner sees every key in `platform.schema_migrations` and applies nothing; tokens issued by either
revision use the same signing key).

## 5. End-to-end acceptance (unchanged behaviour)

As the Phase 2 runbook step 5, with an officer entitled to dopams, forensic, social-media and kavach:

1. Sign in once at `https://police-case-history.adssoftek.com/login`.
2. Open each tile (`/dopams/`, `/forensic/`, `/social/`, `/kavach/`): no second sign-in, data loads, the address bar
   stays on the one host. In forensic, open a privileged action that needs step-up (evidence delete / report sign):
   the step-up prompt appears exactly as before.
3. Sign out: every mount goes to the login page.
4. `gcloud logging read 'resource.labels.service_name=~"(dopams|forensic|social-media|kavach)-api" AND severity>=ERROR' --project policing-apps --freshness=30m --limit=20`
   shows no new error class after the switch.

Record the five new revisions, the five startup-log lines from 2.2 / 3 / 4 and the probe results in the deploy record.

## 6. Rollback summary

| Service | Rollback command | Data impact |
|---|---|---|
| dopams-api / forensic-api / social-media-api | `gcloud run services update-traffic <svc> --to-revisions <rev from 0.3>=100 --project policing-apps --region asia-southeast1` | none (ledger keys identical; the old runner applies nothing) |
| kavach-api | same | none (`Applied 0`; grants idempotent) |
| platform-api | same | none (`platform.schema_migrations` unchanged; seeds idempotent) |

No step changes env, secrets, migrations or the schema, so every rollback is a traffic move only.
