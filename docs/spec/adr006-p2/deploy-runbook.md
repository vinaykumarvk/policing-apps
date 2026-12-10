# ADR-006 Phase 2 — production cutover runbook (one URL: platform-web becomes the edge)

Status: authored in P2-07; nothing here has been run. A human operator executes it, one step at a time, and records
revisions and results in `docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum.

Order (fixed by `docs/spec/adr006-p2/phased-plan.yaml`, phase P2-07; the reason for each position is in section 0):

1. **platform-web** — new image with the edge routes, `<D>_UI_HOST` / `<D>_API_HOST` and `EDGE_CLIENT_IP_FROM=xff-last`.
2. **The four UI images** — dopams, forensic, social-media (static only, old hosts redirect) and kavach.
3. **platform-api** — host-only, path-scoped cookies; `PLATFORM_COOKIE_DOMAIN` removed; launch targets external only.
4. **Domain APIs and kavach-api** — correlation id adoption (D-P2-7).
5. End-to-end acceptance in a browser, then the follow-ups (section 6), including the `/kavach/api/` alias removal.

Conventions (`.claude/skills/policing-deploy/SKILL.md` §2–§4): project `policing-apps`, region `asia-southeast1`;
pass `--project policing-apps --region asia-southeast1` on every gcloud command and never rely on `gcloud config`;
redeploy existing services with `--image` only; change configuration **only** with `--update-env-vars` and
`--remove-env-vars` (never a flag that replaces the whole env or secret set — the live services carry out-of-band
variables and secrets). New revisions go out with `--no-traffic --tag <t>`, are checked on the tag URL
`https://<t>---<service>-ik2uvb7epq-as.a.run.app`, and only then receive traffic with `update-traffic --to-latest`.

Decisions this runbook implements: `docs/spec/adr006-p2/decisions.md` D-P2-1 (mount table, also
`docs/spec/adr006-p2/edge-routes.json`), D-P2-2 (edge), D-P2-3 (cookies), D-P2-4 (launch), D-P2-5 (UIs), D-P2-7
(request id), D-P2-8 (out of scope).

## 0. Before you start

### 0.1 Why the order matters

- **Phase 2 changes no data** (G-P2-002: no migration added, edited or deleted). No backup step is needed and every
  step below rolls back by moving traffic to the previous revision. A Cloud Run revision keeps the env snapshot it
  was created with, so `update-traffic --to-revisions <previous>=100` also restores the previous env values
  (`API_UPSTREAM`, `PLATFORM_COOKIE_DOMAIN`, the old `PLATFORM_LAUNCH_TARGETS`).
- **Edge first (step 1).** The new UI bundles call `/api/<aud>/v1/...` on the edge origin. Those routes must exist
  before any new UI is live (R-P2-2). The new routes are additive: the existing `/`, `/api/v1/platform/`, `/domains/`,
  `/kavach/`, `/kavach/api/` and `/tiles/` keep working for the current UIs.
- **UIs second (step 2).** The UIs keep working with the Phase 1 platform-api: its `pp_at_<aud>` cookie
  (`Domain=.adssoftek.com; Path=/`) is also sent to `https://police-case-history.adssoftek.com/api/<aud>/`, so the
  edge's token-presence check passes and the API verifies the token as before. Tiles still launch to the old hosts
  until step 3; the old hosts now answer 301 to the mount, so a launch costs one extra redirect and nothing breaks.
- **platform-api third (step 3).** Once the mounts are live, the launch 302 can point at the same-origin mounts and
  the cookie can become host-only and path-scoped (`Path=/api/<aud>/`). Doing it earlier would send officers to
  mounts that are not yet served by the new UIs.
- **APIs last (step 4).** Independent of 1–3: they only adopt the edge's `X-Request-Id`. The edge already returns
  `X-Request-Id` to the client from step 1; step 4 makes the API logs carry the same id.
- **Rollback runs in reverse order.** Step 1 cannot be rolled back while the step 2 UIs are live (the old edge image
  has no `/api/dopams/`, `/api/forensic/`, `/api/social-media/` routes): roll back step 2 first.

### 0.2 Build commit

Build every image from one commit: `main` after this branch (`adr006-p2-run`, P2-01 … P2-07) is merged. Record its
sha (`git rev-parse HEAD`) in the deploy record. Check that main's live-only fixes since the Phase 1 cutover (KAVACH
basemap handling, deploy fixes recorded in the 2026-12-09/10 addendum) are part of that commit.

### 0.3 Record the rollback targets and the current env

```bash
for s in platform-web dopams-ui forensic-ui social-media-ui kavach-ui platform-api dopams-api forensic-api social-media-api kavach-api; do
  gcloud run services describe "$s" --project policing-apps --region asia-southeast1 \
    --format='value(metadata.name,status.traffic[0].revisionName)'
done | tee pre-adr006-p2-revisions.txt
```

Note the env **names** (not the values of secrets) that steps 1–3 touch:

```bash
gcloud run services describe platform-web --project policing-apps --region asia-southeast1 \
  --format='value(spec.template.spec.containers[0].env[].name)'   # expect PLATFORM_API_HOST, KAVACH_UI_HOST, KAVACH_API_HOST
gcloud run services describe platform-api --project policing-apps --region asia-southeast1 \
  --format='value(spec.template.spec.containers[0].env[].name)'   # expect PLATFORM_COOKIE_DOMAIN, PLATFORM_LAUNCH_TARGETS, PLATFORM_APP_ORIGINS
```

### 0.4 Upstream hosts

The edge takes host names without a scheme (`render-edge.sh` refuses anything else and the container exits with
`render-edge: <VAR> must be host or host:port without scheme`). Read them from Cloud Run:

```bash
h() { gcloud run services describe "$1" --project policing-apps --region asia-southeast1 --format='value(status.url)' | sed 's#^https://##'; }
DOPAMS_UI=$(h dopams-ui); DOPAMS_API=$(h dopams-api)
FORENSIC_UI=$(h forensic-ui); FORENSIC_API=$(h forensic-api)
SM_UI=$(h social-media-ui); SM_API=$(h social-media-api)
KAVACH_UI=$(h kavach-ui); KAVACH_API=$(h kavach-api)
echo "$DOPAMS_UI $DOPAMS_API $FORENSIC_UI $FORENSIC_API $SM_UI $SM_API $KAVACH_UI $KAVACH_API"   # all *-ik2uvb7epq-as.a.run.app
EDGE=https://police-case-history.adssoftek.com
```

`KAVACH_UI` and `KAVACH_API` must equal the values platform-web already holds (AM-CLOUDRUN-ROUTES, 2026-12-08).

## 1. platform-web: the edge (env + image)

What changes: `Dockerfile.platform-web` now runs `deploy/edge/render-edge.sh`, which renders `nginx.platform.conf` and
one `deploy/edge/domain-routes.conf.template` block per domain whose `<D>_UI_HOST` **and** `<D>_API_HOST` are set
(D-P2-2). kavach also gets `/tiles/` and the deprecated `/kavach/api/` alias (`deploy/edge/kavach-routes.conf.template`).
`EDGE_CLIENT_IP_FROM=xff-last` keys the 30 r/s (burst 60) per-client rate limit on the right-most `X-Forwarded-For`
entry, which Cloud Run's front end appends; without it every officer shares the front end's address and one limit
(R-P2-1). `EDGE_UPSTREAM_SCHEME` stays at its image default `https` (never set `http` in production).

Build:

```bash
gcloud builds submit --config cloudbuild-frontend.yaml --project policing-apps \
  --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
  --substitutions=_SERVICE_NAME=platform-web,_APP_NAME=platform-web .
# note the pushed digest: gcr.io/policing-apps/platform-web@sha256:...
```

Deploy (new revision, no traffic, env added to the revision):

```bash
gcloud run deploy platform-web --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/platform-web@sha256:<digest> --no-traffic --tag p2edge \
  --update-env-vars "DOPAMS_UI_HOST=$DOPAMS_UI,DOPAMS_API_HOST=$DOPAMS_API,FORENSIC_UI_HOST=$FORENSIC_UI,FORENSIC_API_HOST=$FORENSIC_API,SOCIAL_MEDIA_UI_HOST=$SM_UI,SOCIAL_MEDIA_API_HOST=$SM_API,KAVACH_UI_HOST=$KAVACH_UI,KAVACH_API_HOST=$KAVACH_API,EDGE_CLIENT_IP_FROM=xff-last"
```

Verification on the tag (`T=https://p2edge---platform-web-ik2uvb7epq-as.a.run.app`):

```bash
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="platform-web" AND textPayload:"render-edge:"' \
  --project policing-apps --freshness=15m --limit=5 --format='value(textPayload)'
#   -> render-edge: upstream scheme https; domains routed: dopams forensic social-media kavach
curl -s -o /dev/null -w '%{http_code}\n' "$T/"                                   # 200 (platform-web shell)
curl -si "$T/api/v1/platform/health" | grep -iE '^HTTP|strict-transport|x-content-type|x-request-id'   # 200, HSTS, nosniff, X-Request-Id
for a in dopams forensic social-media kavach; do
  curl -s -w ' %{http_code}\n' "$T/api/$a/v1/auth/me"                              # {"error":{"code":"TOKEN_MISSING"}} 401 (edge)
  curl -s -w ' %{http_code}\n' -H 'Authorization: Bearer x' "$T/api/$a/v1/auth/me" # 401 from the API itself (TOKEN_INVALID): routed
done
curl -s -w ' %{http_code}\n' "$T/api/nope/x"                                       # {"error":{"code":"NOT_FOUND"}} 404, not the SPA
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' "$T/dopams"               # 301 .../dopams/
curl -s -w ' %{http_code}\n' "$T/kavach/api/v1/auth/me"                            # alias still answers: TOKEN_MISSING 401
curl -s -o /dev/null -w '%{http_code}\n' "$T/kavach/"                              # 200 (current kavach-ui)
curl -si -H 'X-Request-Id: client-chosen-id-0001' "$T/api/dopams/v1/auth/me" | grep -i '^x-request-id'   # NOT client-chosen-id-0001 (overwritten)
```

Do not load-test production. To see that the rate-limit key is per client (R-P2-1): from one workstation send about
120 quick requests (`for i in $(seq 120); do curl -s -o /dev/null -w '%{http_code}\n' "$T/api/v1/platform/health"; done | sort | uniq -c`);
some answer 429 `RATE_LIMITED`, while a request from a second network at the same moment answers 200.

Switch and re-check through the custom domain:

```bash
gcloud run services update-traffic platform-web --to-latest --project policing-apps --region asia-southeast1
curl -s -w ' %{http_code}\n' "$EDGE/api/dopams/v1/auth/me"     # TOKEN_MISSING 401
```

The `/dopams/`, `/forensic/` and `/social/` mounts are routed now but still reach the **old** UI images (built for
`/`), so they do not render yet. Do not announce them until step 2 is done. Officers keep working on the old hosts.

Rollback: `gcloud run services update-traffic platform-web --to-revisions <platform-web revision from 0.3>=100 --project policing-apps --region asia-southeast1`.
Only while no step 2 UI revision is serving (otherwise roll back step 2 first). The previous image ignores the new
variables; leave them, or remove them with `--remove-env-vars DOPAMS_UI_HOST,DOPAMS_API_HOST,FORENSIC_UI_HOST,FORENSIC_API_HOST,SOCIAL_MEDIA_UI_HOST,SOCIAL_MEDIA_API_HOST,EDGE_CLIENT_IP_FROM`
(never remove `KAVACH_UI_HOST` / `KAVACH_API_HOST`, the old image needs them for `/kavach/`).

## 2. The four UI images

What changes (D-P2-5): dopams-ui, forensic-ui and social-media-ui are built with vite base `/<mount>/` and API base
`/api/<aud>`, serve only static files under their mount (`nginx.domain-ui.conf`, no `/api` proxy, no `API_UPSTREAM`),
and with `PLATFORM_EDGE_ORIGIN` set they answer every request that does not carry the edge's `X-Platform-Edge: 1`
with 301 `<PLATFORM_EDGE_ORIGIN>/<mount>/`. That turns the old hosts (police-dopams, police-forensic, police-smmt,
whose domain mappings stay) into redirects. kavach-ui's API base becomes `/api/kavach`; it never had its own host, so
it gets no `PLATFORM_EDGE_ORIGIN`. All four show an "All apps" link to `/` (D-P2-6).

| Service | Mount | Edge API prefix | Env change |
|---|---|---|---|
| dopams-ui | `/dopams/` | `/api/dopams/` | `PLATFORM_EDGE_ORIGIN` added, `API_UPSTREAM` removed |
| forensic-ui | `/forensic/` | `/api/forensic/` | `PLATFORM_EDGE_ORIGIN` added, `API_UPSTREAM` removed |
| social-media-ui | `/social/` | `/api/social-media/` | `PLATFORM_EDGE_ORIGIN` added, `API_UPSTREAM` removed |
| kavach-ui | `/kavach/` | `/api/kavach/` | none (image only) |

Build (the `_VITE_API_BASE_URL` substitution stays empty: the code default `/api/<aud>` is what the edge serves; the
`VITE_PLATFORM_*` build args no longer exist):

```bash
for u in dopams-ui forensic-ui social-media-ui kavach-ui; do
  gcloud builds submit --config cloudbuild-frontend.yaml --project policing-apps \
    --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
    --substitutions=_SERVICE_NAME=$u,_APP_NAME=$u .
done
```

kavach-ui needs the basemap `apps/kavach-ui/public/tiles/ap.pmtiles` matching its committed `.sha256` in the build
context, as in the Phase 1 cutover (taken from the live kavach-ui image); without it the map shows boundaries only.

Deploy one UI at a time (dopams-ui shown; forensic-ui and social-media-ui alike):

```bash
gcloud run deploy dopams-ui --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/dopams-ui@sha256:<digest> --no-traffic --tag p2ui \
  --update-env-vars PLATFORM_EDGE_ORIGIN=https://police-case-history.adssoftek.com \
  --remove-env-vars API_UPSTREAM
# kavach-ui: image only
gcloud run deploy kavach-ui --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/kavach-ui@sha256:<digest> --no-traffic --tag p2ui
```

Verification on the tag (`U=https://p2ui---dopams-ui-ik2uvb7epq-as.a.run.app`, mount `M=/dopams/`):

```bash
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' "$U$M"                    # 301 https://police-case-history.adssoftek.com/dopams/
curl -sI -H 'X-Platform-Edge: 1' "$U$M" | grep -iE '^HTTP|content-security'       # 200; CSP connect-src 'self', no sha256 source
curl -s -w ' %{http_code}\n' -H 'X-Platform-Edge: 1' "$U/api/v1/auth/me"          # {"error":{"code":"NOT_FOUND"}} 404 (no proxy any more)
JS=$(curl -s -H 'X-Platform-Edge: 1' "$U$M" | grep -oE '/dopams/assets/[^"]+\.js' | head -1)
curl -s -H 'X-Platform-Edge: 1' "$U$JS" | grep -c '/api/dopams'                    # >= 1
curl -s -H 'X-Platform-Edge: 1' "$U$JS" | grep -cE 'police-dopams\.adssoftek\.com|localhost:8088'   # 0
```

kavach-ui tag: `curl -s -o /dev/null -w '%{http_code}\n' https://p2ui---kavach-ui-ik2uvb7epq-as.a.run.app/kavach/` → 200;
its bundle contains `/api/kavach` and no `/kavach/api`.

Switch, then check through the edge and the old host:

```bash
gcloud run services update-traffic dopams-ui --to-latest --project policing-apps --region asia-southeast1
curl -s -o /dev/null -w '%{http_code}\n' "$EDGE/dopams/"                                  # 200
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://police-dopams.adssoftek.com/   # 301 https://police-case-history.adssoftek.com/dopams/
```

Browser check per domain: signed in at `$EDGE`, open `$EDGE/dopams/` (then `/forensic/`, `/social/`, `/kavach/`): the
app loads without a second sign-in, DevTools → Network shows `/api/<aud>/v1/...` answered 200 on the same host, and
the "All apps" link returns to `/`. An old tab on police-dopams reloads into `$EDGE/dopams/` after one 301 (R-P2-2).

Rollback, per UI: `gcloud run services update-traffic dopams-ui --to-revisions <dopams-ui revision from 0.3>=100 --project policing-apps --region asia-southeast1`.
The previous revision brings back its own `API_UPSTREAM`; the old host serves the old SPA again. kavach-ui likewise
(the old kavach-ui uses the `/kavach/api/` alias, which step 1 keeps).

## 3. platform-api: host-only cookies and same-origin launch

What changes (D-P2-3, D-P2-4): `pp_at_<aud>` is set without a `Domain` attribute and with `Path=/api/<aud>/`
(HttpOnly, SameSite=Strict, Max-Age=300, Secure); logout clears each cookie on the same path;
`PLATFORM_COOKIE_DOMAIN` is no longer read (one startup warning while it is still set). `/domains/<slug>` sends the
four mounted domains to `/dopams/`, `/forensic/`, `/social/`, `/kavach/` (fixed in code); `PLATFORM_LAUNCH_TARGETS`
entries for them are ignored with a warning, so the variable keeps only the external apps (IQW, Knowledge, which stay
on their own hosts until ADR phase 6). `return_to` accepts same-origin paths or an origin in `PLATFORM_APP_ORIGINS`.
No new platform migration (the image's start-up migrator finds nothing to apply).

Build:

```bash
gcloud builds submit --config cloudbuild-api-generic.yaml --project policing-apps \
  --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
  --substitutions=_SERVICE_NAME=platform-api,_DOCKERFILE=Dockerfile.platform-api .
```

Deploy (the JSON value contains commas, so use the `^##^` delimiter; the two URLs equal the code defaults in
`apps/platform-api/src/auth/launch-routes.ts:53-54`, written out so the intent is explicit):

```bash
gcloud run deploy platform-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/platform-api@sha256:<digest> --no-traffic --tag p2api \
  --remove-env-vars PLATFORM_COOKIE_DOMAIN \
  --update-env-vars '^##^PLATFORM_LAUNCH_TARGETS={"iqw":"https://police-complaints.adssoftek.com","knowledge":"https://puda-kbase.adssoftek.com"}'
```

`PLATFORM_APP_ORIGINS` is not changed here: it must keep `https://police-case-history.adssoftek.com` (the token
endpoint's Origin check) and the IQW / Knowledge origins for their absolute `return_to`.

Verification on the tag (start-up log and health), then switch:

```bash
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="platform-api" AND textPayload:"ignored"' \
  --project policing-apps --freshness=15m --limit=5 --format='value(textPayload)'
#   -> nothing: neither "PLATFORM_COOKIE_DOMAIN is set but ignored" nor "PLATFORM_LAUNCH_TARGETS entries ignored"
curl -s -w ' %{http_code}\n' https://p2api---platform-api-ik2uvb7epq-as.a.run.app/api/v1/platform/health   # 200
gcloud run services update-traffic platform-api --to-latest --project policing-apps --region asia-southeast1
```

After the switch, in a browser at `$EDGE`, signed in as an officer entitled to all four domains:
- Click the DOPAMS tile: the same tab goes `/domains/dopams` → 302 `Location: /dopams/` (DevTools → Network) and the app loads.
- DevTools → Application → Cookies: `pp_at_dopams` has Path `/api/dopams/`, no Domain column value other than the host,
  HttpOnly, Secure, SameSite Strict. Repeat for forensic, social-media, kavach.
- Cookies from Phase 1 (`Domain=.adssoftek.com`, `Path=/`) may coexist for up to 300 s and then expire; they are not
  migrated (D-P2-3). If an officer sees one 401 in that window, a reload fixes it.
- Sign out: every mount then sends the browser to the platform login page.

Rollback: `gcloud run services update-traffic platform-api --to-revisions <platform-api revision from 0.3>=100 --project policing-apps --region asia-southeast1`.
The previous revision brings back its own `PLATFORM_COOKIE_DOMAIN` and launch targets (tiles go to the old hosts,
which 301 to the mounts; parent-domain cookies with `Path=/` also reach `/api/<aud>/`). Host-only cookies issued
meanwhile expire within 300 s. Steps 1 and 2 can stay.

## 4. Domain APIs and kavach-api: correlation id

What changes (D-P2-7): dopams-api, forensic-api, social-media-api (`requestIdOptions` + `registerRequestIdEcho` in
`apps/<app>-api/src/app.ts`) and kavach-api (api-core `createApp`, `packages/api-core/src/app-builder.ts`) take
`request.id` from an inbound `X-Request-Id` matching `^[A-Za-z0-9-]{8,64}$`, otherwise generate one, echo it on every
reply and log it as `reqId`. No env change, no migration (the dopams / forensic / social-media start-up migrators find
nothing new; kavach migrations run from the operator machine and Phase 2 has none). Image-only redeploys, which also
keep kavach-api's overridden start command.

```bash
for a in dopams-api forensic-api social-media-api kavach-api; do
  gcloud builds submit --config cloudbuild-api-generic.yaml --project policing-apps \
    --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
    --substitutions=_SERVICE_NAME=$a,_DOCKERFILE=Dockerfile.$a .
done
gcloud run deploy dopams-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/dopams-api@sha256:<digest> --no-traffic --tag p2rid
# then forensic-api, social-media-api, kavach-api the same way, one at a time
```

Verification per API (tag `A=https://p2rid---dopams-api-ik2uvb7epq-as.a.run.app`; kavach: `/ready` as well):

```bash
curl -si -H 'X-Request-Id: p2-cutover-check-0001' "$A/health" | grep -iE '^HTTP|^x-request-id'   # 200, x-request-id: p2-cutover-check-0001
curl -si -H 'X-Request-Id: bad id;' "$A/health" | grep -i '^x-request-id'                         # a generated id, not "bad id;"
curl -s -w ' %{http_code}\n' "$A/api/v1/auth/me"                                                 # TOKEN_MISSING 401 (auth unchanged)
gcloud run services update-traffic dopams-api --to-latest --project policing-apps --region asia-southeast1
```

Through the edge, after the switch: take the `x-request-id` the edge returns for
`curl -si "$EDGE/api/dopams/v1/auth/me" -H 'Authorization: Bearer x'` and find the same value as `reqId` in the API
log: `gcloud logging read 'resource.labels.service_name="dopams-api" AND jsonPayload.reqId="<id>"' --project policing-apps --freshness=10m --limit=1`.

Rollback, per API: `gcloud run services update-traffic <api> --to-revisions <revision from 0.3>=100 --project policing-apps --region asia-southeast1`.
Nothing depends on the API echo: the edge sets and returns the id on its own.

## 5. End-to-end acceptance (ADR phase 2 exit criterion, production)

With an officer account entitled to dopams, forensic, social-media and kavach (the P2-06 journey,
`e2e/tests/one-url/one-url.spec.ts`, does the same on the local stack):

1. Open `https://police-case-history.adssoftek.com/login`; sign in once (password + authenticator / OTP).
2. From the platform home open each of the four tiles in turn, using "All apps" to come back: the address bar stays on
   `police-case-history.adssoftek.com`, the platform login page is never shown again, each app shows its data.
3. Sign out; then open `/dopams/`, `/forensic/`, `/social/`, `/kavach/`: each goes to the login page.
4. Old hosts: `https://police-dopams.adssoftek.com/`, `https://police-forensic.adssoftek.com/`,
   `https://police-smmt.adssoftek.com/` each answer 301 to the matching mount.
5. Check the platform-web 429 count after the first busy hour:
   `gcloud logging read 'resource.labels.service_name="platform-web" AND httpRequest.status=429' --project policing-apps --freshness=1h --limit=20`.
   Isolated 429s for single clients are expected; a burst across many clients means the key is not per client — check
   `EDGE_CLIENT_IP_FROM=xff-last` on the serving revision.

This also confirms the first real officer sign-in after the Phase 1 cutover, which was still open.

## 6. Follow-ups (next release, not part of this cutover)

- **Remove the deprecated `/kavach/api/` alias** (D-P2-1, D-P2-8: one release only). After step 2 nothing should call
  it: check `gcloud logging read 'resource.labels.service_name="platform-web" AND httpRequest.requestUrl:"/kavach/api/"' --project policing-apps --freshness=7d`
  shows no traffic other than probes, then delete the alias block from `deploy/edge/kavach-routes.conf.template`, the
  `aliases` entry from `docs/spec/adr006-p2/edge-routes.json`, and redeploy platform-web image-only. The Phase 2 edge
  oracle (`checks/_edge_probe.mjs`) still expects the alias, so this needs its own plan entry or an operator
  amendment.
- Trim `PLATFORM_APP_ORIGINS` and the domain APIs' `ALLOWED_ORIGINS`: the old hosts police-dopams / -forensic / -smmt
  no longer call any API (they only redirect). Use `--update-env-vars "^##^PLATFORM_APP_ORIGINS=..."` with the edge
  origin plus the IQW and Knowledge origins.
- Retire the old host domain mappings once their 301 traffic has stopped.
- Update `.claude/skills/policing-deploy/SKILL.md` §5/§6: the domain UIs no longer proxy `/api` (no `API_UPSTREAM`),
  the edge does; cookies are host-only with `Path=/api/<aud>/`; `PLATFORM_COOKIE_DOMAIN` is gone.
- Later ADR work, not this phase (D-P2-8): signature verification at the edge, removal of the domains' legacy
  `x-platform-*` middleware (ADR phase 3), IQW and Knowledge behind the edge (ADR phase 6).
