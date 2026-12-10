# ADR-006 Phase 2 (One URL): decision log

Phase P2-01. Source of truth for the decisions: `docs/spec/adr006-p2/phased-plan.yaml` (`decisions:` block, lines
47-127). Each decision below is copied verbatim from the plan, followed by a short "Why" and, where it replaces an
earlier rule, "Supersedes". Later phases and their oracles rely on these texts; change the plan first, then this file.
The mount table of D-P2-1 is also checked in as machine-readable `docs/spec/adr006-p2/edge-routes.json`.

Why this phase exists: ADR-006 D1 makes `platform-web` "the only entry point: one URL, one sign-in" with domain UIs
mounted under `/dopams`, `/kavach`, `/social`, `/forensic` (`docs/adr/006-unified-police-platform-microservices.md:43-47`),
and D2 says "All traffic enters through `/api/{domain}/*` on a single host" with a gateway that checks the token,
rate-limits and issues a correlation id (`docs/adr/006-unified-police-platform-microservices.md:49-53`). Migration phase 2
("One URL", `docs/adr/006-unified-police-platform-microservices.md:125`) exits when "an officer reaches every domain without a
second sign-in or a second host". Today there are four officer-facing hosts (plan baseline, `phased-plan.yaml:32`):

- `nginx.platform.conf:9-27` proxies only `/api/v1/platform/` and `/domains/` to platform-api; `nginx.platform-kavach.conf`
  adds `/kavach/`, `/kavach/api/` and `/tiles/` only when `KAVACH_UI_HOST`/`KAVACH_API_HOST` are set
  (`Dockerfile.platform-web` CMD). This is the one domain already same-origin (AM-CLOUDRUN-ROUTES) and the pattern
  Phase 2 generalises.
- dopams-ui, forensic-ui and social-media-ui each run their own nginx with a same-origin `/api/` proxy (`nginx.conf:15`)
  on their own hosts.
- platform-api sets `pp_at_<aud>` with `Domain=PLATFORM_COOKIE_DOMAIN` (`apps/platform-api/src/auth/token-routes.ts:8,71-84,111`)
  and launches to absolute hosts (`apps/platform-api/src/auth/launch-routes.ts:39-43`).

## D-P2-1 One host and the mount table

> The platform-web host (police-case-history.adssoftek.com in production, https://localhost:8443 locally) is the
> only officer-facing host for the in-repo domains. Mounts: dopams UI /dopams/ API /api/dopams/; forensic UI
> /forensic/ API /api/forensic/; social-media UI /social/ API /api/social-media/; kavach UI /kavach/ API
> /api/kavach/. The API prefix uses the service id (= token audience); the UI mount uses the ADR D1 name. A request
> to /api/<aud>/<rest> reaches the domain API as /api/<rest> (query string preserved); a request to /<mount>/<rest>
> reaches the domain UI service with the full path. Unchanged: /api/v1/platform/ and /domains/ to platform-api,
> /tiles/ to kavach-ui. Kept as a deprecated alias for one release: /kavach/api/ to kavach-api /api/ (same edge
> rules as /api/kavach/). The table is checked in as docs/spec/adr006-p2/edge-routes.json.

| audience (service id) | UI mount | API prefix | upstream API path | UI host env | API host env | launch slug |
|---|---|---|---|---|---|---|
| dopams | `/dopams/` | `/api/dopams/` | `/api/` | `DOPAMS_UI_HOST` | `DOPAMS_API_HOST` | `dopams` |
| forensic | `/forensic/` | `/api/forensic/` | `/api/` | `FORENSIC_UI_HOST` | `FORENSIC_API_HOST` | `forensic` |
| social-media | `/social/` | `/api/social-media/` | `/api/` | `SOCIAL_MEDIA_UI_HOST` | `SOCIAL_MEDIA_API_HOST` | `social-media` |
| kavach | `/kavach/` | `/api/kavach/` | `/api/` | `KAVACH_UI_HOST` | `KAVACH_API_HOST` | `kavach` |

Platform routes (unchanged): `/api/v1/platform/` and `/domains/` to `PLATFORM_API_HOST`; `/tiles/` to `KAVACH_UI_HOST`.
Deprecated alias: `/kavach/api/` (audience kavach) until the first release after the cutover (D-P2-8).

**Why.** The API prefix is the token audience so the edge's cookie-presence check (D-P2-2) and the cookie Path
(D-P2-3) are a direct string mapping, `/api/<aud>/` ↔ `pp_at_<aud>`, with no lookup table that could drift. The UI
mount keeps the ADR D1 name (`/social`, not `/social-media`) because it is what officers see in the address bar.
Stripping `/<aud>` before the upstream means no domain API changes a single route: each still serves `/api/v1/...`.
UI mounts are forwarded with the full path because each UI is built with vite base `/<mount>/` (D-P2-5).

**Supersedes.** The four-host topology (police-dopams, police-forensic, police-smmt as officer entry points; they only
redirect after D-P2-5). `/kavach/api/` as the primary kavach API path (AM-CLOUDRUN-ROUTES) becomes a deprecated alias.

## D-P2-2 The edge is platform-web's nginx

> No new deployable (ADR variant 4a spirit): the platform-web image is the gateway. Its config is rendered at
> container start from env: PORT, PLATFORM_API_HOST, and per domain <D>_UI_HOST and <D>_API_HOST with D in DOPAMS,
> FORENSIC, SOCIAL_MEDIA, KAVACH (host or host:port, no scheme). A domain's routes are rendered only when both of its
> variables are set; with none set the image still starts and serves platform-web. EDGE_UPSTREAM_SCHEME (default
> https; http only for local tests) selects the upstream scheme; upstream requests send Host = the upstream host
> with SNI on. On every /api/ request (platform and domains): X-Request-Id is always set to nginx $request_id
> (client values are overwritten), also sent as X-Correlation-ID, and returned to the client as the response header
> X-Request-Id; the client headers X-Platform-Claims, X-Platform-Claims-Verified, X-Platform-Launch,
> X-Platform-Launched, X-Platform-Route and X-Platform-Edge are removed; a per-client limit of 30 requests/s with
> burst 60 applies, excess answered 429 application/json {"error":{"code":"RATE_LIMITED"}}; the client key is
> $binary_remote_addr unless EDGE_CLIENT_IP_FROM=xff-last (then the right-most X-Forwarded-For entry, which Cloud
> Run's front end appends); client_max_body_size 26m. On /api/<aud>/ only: a request carrying neither a
> pp_at_<aud> cookie (exact cookie name) nor an "Authorization: Bearer" header is answered by the edge with 401
> application/json {"error":{"code":"TOKEN_MISSING"}} and never reaches the API. The edge holds no key and does not
> verify signatures: cryptographic verification stays in each service (CF-TOKEN). UI mounts: the edge adds
> X-Platform-Edge: 1 and /<mount> answers 301 /<mount>/. Unknown /api/<x>/ prefixes answer 404 application/json
> {"error":{"code":"NOT_FOUND"}}, never the SPA index. Every response carries Strict-Transport-Security and
> X-Content-Type-Options: nosniff.

**Why.** platform-web already fronts platform-api and kavach (`nginx.platform.conf`, `nginx.platform-kavach.conf`),
so extending its render-at-start pattern (`Dockerfile.platform-web` CMD) adds no service, no new IAM and no new
domain mapping. Rendering per domain only when both hosts are set keeps the image bootable before every domain is
wired. Overwriting `X-Request-Id` gives ADR D2's correlation id a single origin the client cannot spoof; stripping the
`X-Platform-*` headers closes the path by which a client could feed the domains' legacy claims middleware
(`apps/dopams-api/src/middleware/platform-auth.ts:197`; platform-api already strips them, `apps/platform-api/src/server.ts:97`).
The 401 `TOKEN_MISSING` at the edge is a cheap presence check that keeps anonymous traffic off the APIs; it is not a
security boundary, since every API still verifies EdDSA/aud/typ itself (R-P2-4). `xff-last` exists because behind
Cloud Run `$binary_remote_addr` is the Google front end, which would put every officer in one rate-limit bucket (R-P2-1).
`X-Platform-Edge: 1` is what lets a UI image tell a request that came through the edge from one that hit its old host
directly (D-P2-5).

**Supersedes.** The kavach-only include (`nginx.platform-kavach.conf`, rendered from `KAVACH_UI_HOST`/`KAVACH_API_HOST`)
is folded into the generic per-domain rendering (P2-02). The local TLS edge's synthetic `X-Platform-Claims` /
`X-Platform-Claims-Verified` injection for `/api/v1/platform/` (`deploy/nginx/policing-platform.local.conf`, plan
baseline `phased-plan.yaml:41`) is removed; the local edge strips those headers like the cloud edge.

## D-P2-3 Host-only, path-scoped access cookies

> platform-api sets pp_at_<aud> without a Domain attribute and with Path=/api/<aud>/ (HttpOnly, SameSite=Strict,
> Max-Age=300, Secure in production), so each domain's token reaches only its own API through the edge. Logout
> clears each pp_at_<aud> with the same Path. PLATFORM_COOKIE_DOMAIN is no longer read; when it is set platform-api
> logs one startup warning that it is ignored. Cookies already in browsers from Phase 1 (Domain=.adssoftek.com,
> Path=/) expire within 300 s and are not migrated. Bearer tokens for non-browser clients are unchanged. This closes
> R-P1-1 (parent-domain cookies).

**Why.** With one host, a host-only cookie reaches every mount, so the Domain attribute has no remaining purpose and
only widens exposure. `Path=/api/<aud>/` means the browser sends each audience's token only to that audience's API
prefix: the dopams token never travels with a forensic call, a UI asset request or a platform-api request. Phase 1
cookies live 300 s, so leaving them to expire is cheaper and safer than a migration step. A cookie must be cleared
with the same Path it was set with, hence the logout rule.

**Supersedes.**
- **D-P1-2** (`docs/spec/adr006-p1/decisions.md:67-75`), the parent-domain cookie part: "Path=/, Max-Age=300, Domain
  from PLATFORM_COOKIE_DOMAIN". D-P1-2 itself said "Phase 2 replaces the parent-domain cookie with a host-only cookie
  at the gateway". Kept from D-P1-2: cookie name `pp_at_<audience>`, HttpOnly, SameSite=Strict, Max-Age=300, Secure in
  production, `POST /api/v1/platform/auth/token {audience}` with a body that never contains the token, and Bearer for
  non-browser clients.
- **R-P1-1** (`docs/spec/adr006-p1/phased-plan.yaml:428-430`, "Parent-domain cookies (D-P1-2) reach every
  *.adssoftek.com host, including unrelated apps"; mitigation "Removed in ADR phase 2 (gateway, host-only cookie)"):
  closed by this decision.
- `PLATFORM_COOKIE_DOMAIN` (read by `apps/platform-api/src/auth/token-routes.ts:71-84`) is retired; production removes
  it with `--remove-env-vars` in the P2-07 runbook.

## D-P2-4 Same-origin launch and return_to

> /domains/<slug> keeps the entitlement check and evidence, and its 302 target for the four mounted domains is the
> same-origin mount (/dopams/, /forensic/, /social/, /kavach/), fixed in code; PLATFORM_LAUNCH_TARGETS can set only
> the external apps (iqw, knowledge). return_to is accepted when it is a same-origin path ("/" followed by a non-"/"
> character, or "/" alone) or an absolute URL whose origin is in PLATFORM_APP_ORIGINS (kept for IQW and Knowledge);
> anything else falls back to "/". The registry's launch_url values stay /domains/<slug>.

**Why.** A mounted domain's location is part of the edge contract (D-P2-1), not deployment configuration, so it is
fixed in code; an env var that could point a mounted domain at another host would reopen the second-host problem.
The same-origin path rule rejects protocol-relative `//evil` (two slashes) while allowing `/` and `/dopams/...`;
absolute URLs stay allowlisted only for the external apps that keep their own hosts (D-P2-8).

**Supersedes.** The absolute launch defaults in `apps/platform-api/src/auth/launch-routes.ts:39-43`
(`https://police-dopams.adssoftek.com`, `https://police-forensic.adssoftek.com`, `https://police-smmt.adssoftek.com`) and
kavach's launch target from `PLATFORM_LAUNCH_TARGETS`. The iqw and knowledge targets are unchanged.

## D-P2-5 Domain UIs mounted under the edge

> dopams-ui, forensic-ui and social-media-ui build with vite base /<mount>/ and apiBaseUrl /api/<aud> (VITE_API_BASE_URL
> can still override for tests); every request is built as `${apiBaseUrl}/v1/...` (the /api segment moves into
> apiBaseUrl). platformWebUrl and platformApiUrl are "" (same origin); the VITE_PLATFORM_WEB_URL / VITE_PLATFORM_API_URL
> build args leave the Dockerfiles and cloudbuild-frontend.yaml. isAppApi() matches same-origin paths under
> /api/<aud>/. Hash routing is unchanged. kavach-ui's API base becomes /api/kavach. The domain UI images serve only
> static files under /<mount>/ (no /api/ proxy, no API_UPSTREAM); when PLATFORM_EDGE_ORIGIN is set, a request
> without "X-Platform-Edge: 1" is answered 301 <PLATFORM_EDGE_ORIGIN>/<mount>/ (the old hosts police-dopams,
> police-forensic, police-smmt keep their domain mappings and only redirect); without PLATFORM_EDGE_ORIGIN they serve
> normally (local stack). CSP: connect-src 'self'; no sha256 source unless the built index.html carries that exact
> inline script.

**Why.** Moving `/api` into `apiBaseUrl` turns the ~400 call sites into one mechanical rewrite and leaves a single
place that names the audience. Same-origin platform URLs remove the build-time host coupling added on 2026-12-10
(`e8ff773`). Hash routing means the UI needs no server-side path fallback beyond its mount. Keeping the old host
mappings as pure redirects preserves officers' bookmarks without leaving a second working entry point (R-P2-2). The
stale CSP hash belongs to an inline script P1-07 deleted (plan baseline `phased-plan.yaml:34`).

**Supersedes.**
- **AM-P05-M2** per-UI `/api` proxy (`docs/spec/ap-kavach/phased-plan.yaml:891-893`: "P12 adds a same-origin proxy for
  each domain UI's /api (nginx + dev server)"; today `nginx.conf:15` `location /api/` to `API_UPSTREAM`). The proxy moves
  to the edge (D-P2-2); the UI images stop proxying and drop `API_UPSTREAM`. The security property AM-P05-M2 bought
  (cookie-only sessions, no token in browser JS or localStorage, D-P1-2) is kept: the edge is same-origin with every UI.
  The dev-server proxy stays for `npm run dev`, now rewriting `/api/<aud>` to `/api`.
- `VITE_PLATFORM_WEB_URL` / `VITE_PLATFORM_API_URL` build args and their `https://police-case-history.adssoftek.com`
  defaults in `cloudbuild-frontend.yaml` (P1-07 sign-in hand-off, `e8ff773`).
- kavach-ui's API base `${import.meta.env.BASE_URL}api` (= `/kavach/api`).

## D-P2-6 Shell navigation

> platform-web opens a domain tile in the same tab (/domains/<slug>, then the mount). Each domain UI shows an
> "All apps" link to "/" in its header (the app's own i18n mechanism; touch target >= 2.75rem; :active state).
> Shared navigation chrome, one search box and the notification tray (ADR D1) are later work, not Phase 2.

**Why.** With one host, a new tab per domain is what still makes the platform feel like several applications; the
same tab plus a link back to `/` gives one navigation history. The link is the smallest step towards ADR D1's shared
chrome that needs no cross-UI component contract.

**Supersedes.** Opening mounted domains in a new tab/window from the platform-web launcher.

## D-P2-7 Correlation id adoption

> The api-core chassis (createApp or its Fastify options) and kavach-api take request.id from an inbound X-Request-Id
> that matches ^[A-Za-z0-9-]{8,64}$, otherwise generate one; every reply carries X-Request-Id = request.id; request
> logs carry it as reqId. Full W3C trace propagation (CF-TRACE) stays in ADR phase 7.

**Why.** ADR D2 requires the gateway's correlation id to be "propagated to every service". Behind the edge the inbound
id is always nginx's `$request_id` (32 hex chars, matches the pattern); the pattern check still protects direct calls
(tests, the local stack, service-to-service) from log injection. Echoing it lets an officer's error report be joined
to edge and service logs with one value.

**Supersedes.** Nothing; services previously generated their own ids and ignored the inbound header.

## D-P2-8 Out of scope, recorded

> IQW and Knowledge (external repositories) keep their own hosts until ADR phase 6. Not in Phase 2: Module
> Federation, shared chrome, signature verification at the edge (auth_request), removal of the domains' legacy
> x-platform-* middleware (ADR phase 3 chassis), removal of the /kavach/api/ alias (first release after the cutover).

**Why.** IQW (compliant-parser) and Knowledge (Generic-RAG-app) are not in this repository, so this pipeline cannot
rebuild them for a mount; they stay reachable through `/domains/iqw` and `/domains/knowledge` with absolute targets and
`PLATFORM_APP_ORIGINS`. Phase 2's exit criterion is therefore narrowed to the four in-repo domains (recorded by P2-07).
Edge signature verification would put keys and JWKS fetches in nginx for no gain over the per-service verification
already enforced (CF-TOKEN, R-P2-4).

## Superseded items (summary)

| Superseded | Where it was | Replaced by | Phase that changes code |
|---|---|---|---|
| D-P1-2 parent-domain cookie (`Domain=PLATFORM_COOKIE_DOMAIN`, `Path=/`) | `docs/spec/adr006-p1/decisions.md:67-75`; `apps/platform-api/src/auth/token-routes.ts:8,71-84,111` | D-P2-3: host-only, `Path=/api/<aud>/` | P2-03 |
| R-P1-1 parent-domain cookies reach every *.adssoftek.com host | `docs/spec/adr006-p1/phased-plan.yaml:428-430` | Closed by D-P2-3 | P2-03 |
| Absolute launch defaults for dopams/forensic/social-media (and kavach via `PLATFORM_LAUNCH_TARGETS`) | `apps/platform-api/src/auth/launch-routes.ts:39-43` | D-P2-4: same-origin mounts fixed in code | P2-03 |
| AM-P05-M2 per-UI `/api` proxy (`API_UPSTREAM`) | `docs/spec/ap-kavach/phased-plan.yaml:891-893`; `nginx.conf:15` | D-P2-2 edge routes `/api/<aud>/`; D-P2-5 static-only UI images | P2-02, P2-04 |
| kavach-only edge include, `/kavach/api/` as primary path | `nginx.platform-kavach.conf`; `Dockerfile.platform-web` CMD | D-P2-1/D-P2-2 generic rendering; alias deprecated | P2-02 |
| `VITE_PLATFORM_WEB_URL` / `VITE_PLATFORM_API_URL` absolute build args | `cloudbuild-frontend.yaml`, domain UI Dockerfiles | D-P2-5: same origin (`""`) | P2-04 |
| Local edge synthetic `X-Platform-Claims` injection | `deploy/nginx/policing-platform.local.conf` | D-P2-2 header stripping | P2-02 |

Tests that assert superseded behaviour (parent-domain cookie, absolute launch targets, the UI images' `/api` proxy) are
deleted only in the phase that removes the behaviour, and each deletion is listed in that phase's commit message
(G-P2-004).
