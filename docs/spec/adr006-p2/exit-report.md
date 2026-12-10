# ADR-006 Phase 2 (one URL) — exit report

Phase: P2-07 of `docs/spec/adr006-p2/phased-plan.yaml`. Date: 2026-12-10. Branch `adr006-p2-run`.
Verdict: **Done for the in-repo domains** (dopams, forensic, social-media, kavach) in code and on the local stack.
IQW and Knowledge live in external repositories and keep their own hosts until ADR phase 6 (D-P2-8). The production
rollout is the human-run cutover runbook (`deploy-runbook.md`), which has **not** been run.

ADR exit criterion (`docs/adr/006-unified-police-platform-microservices.md:125`):
"An officer reaches every domain without a second sign-in or a second host".

## 1. Exit criteria, the command that proves each, observed result

All commands run from the repository root; `checks/` = `docs/spec/pipeline-adr006-p2/checks/`. "GREEN in the
aggregate" means `ok aggregate: p2-0N still GREEN` in the P2-07 run of section 2 (each earlier oracle re-run in full,
exit 0). Observed 2026-12-10 in this session.

| # | Criterion | Command | Observed result (2026-12-10) |
|---|-----------|---------|------------------------------|
| E1 | One host and the mount table pinned (D-P2-1..D-P2-8 recorded; `edge-routes.json` matches the oracle's table field by field) | `bash checks/p2-01.sh` | GREEN in the aggregate |
| E2 | platform-web is the edge (D-P2-2): every mount and `/api/<aud>/` prefix rewritten to the domain's `/api/`, upstream Host, `X-Platform-Edge: 1` on UI mounts, `X-Request-Id` overwritten and echoed, client `X-Platform-*` headers stripped, 401 `TOKEN_MISSING` without the audience's own cookie or a Bearer (incl. wrong-audience and look-alike cookie names), 404 JSON for unknown prefixes, 301 for bare mounts, HSTS + nosniff, 413 over 26m, **429 `RATE_LIMITED` rate limit**; an image with no domain variables starts and 404s `/api/dopams/`; local TLS edge at parity without synthetic claims | `bash checks/p2-02.sh` (builds the image, runs it against `checks/_stub.mjs`, probes with `checks/_edge_probe.mjs`) | GREEN in the aggregate |
| E3 | Host-only, path-scoped `pp_at_<aud>` (`Path=/api/<aud>/`, no Domain), `PLATFORM_COOKIE_DOMAIN` ignored with a warning, same-origin launch for the four mounted domains, hostile `return_to` falls back to `/`, request id adopted by api-core / kavach-api and the three domain APIs (D-P2-3, D-P2-4, D-P2-7) | `bash checks/p2-03.sh` (authz, api-core, platform-api, platform-web suites; dopams, forensic, social-media suites on a throwaway migrated + seeded Postgres; kavach suite) | GREEN in the aggregate |
| E4 | Domain UIs mounted under the edge (D-P2-5): assets under `/<mount>/assets/`, 301 to the edge origin without `X-Platform-Edge`, no `/api` proxy, starts without `API_UPSTREAM`, CSP hashes match inline scripts; bundles contain `/api/<aud>` and no `localhost:8088`, `police-*.adssoftek.com` or `/kavach/api` | `bash checks/p2-04.sh` (four UI suites, four images, `checks/_ui_probe.mjs`) | GREEN in the aggregate |
| E5 | Shell navigation (D-P2-6): tiles open in the same tab; "All apps" link to `/` in every locale of the four UIs, tested | `bash checks/p2-05.sh` | GREEN in the aggregate |
| E6 | **ADR exit criterion: one sign-in, one host.** On the running local stack an officer signs in once at the edge, opens all four domains from their tiles without a second sign-in and without the origin changing; each mount's API answers with the audience cookie (200), 401 without it and 401 with another audience's token; `/domains/<slug>` 302s to the mount; logout clears all four cookie paths and every mount then goes to the login page | `bash checks/p2-06.sh` (`deploy/docker-compose/one-url-up.sh`, `checks/_journey_probe.mjs`, Playwright `e2e/playwright.one-url.config.ts`, then `one-url-down.sh` with nothing left behind) | GREEN in the aggregate |
| E7 | Cutover runbook complete and in order (edge → UIs → platform-api → APIs), only `--update-env-vars` / `--remove-env-vars`, rollback per step, `/kavach/api/` alias follow-up | `bash checks/p2-07.sh` (runbook checks) | ok on every runbook line, `ok runbook order: edge, UIs, platform-api` |
| E8 | ADR row 2 links this report, status stays Accepted, every ADR link resolves, ADR edit limited to the note | `bash checks/p2-07.sh` (ADR checks) | ok; `ADR edit limited to the status note (1 lines removed)` |
| E9 | Oracle untouched; frozen catalogues untouched (G-P2-001); no migration added, edited or deleted (G-P2-002); no key / password / OTP literal (G-P2-005) | `oracle_guard`, `frozen_guard`, `secret_guard` inside `checks/p2-07.sh` | ok (section 2) |

## 2. Aggregate oracle run

`bash docs/spec/pipeline-adr006-p2/checks/p2-07.sh` checks the runbook, this report and the ADR, then re-runs
`p2-01.sh` … `p2-06.sh` in full (image builds, Docker probes, typecheck + full vitest suites, DB-backed suites on
throwaway Postgres, the one-URL stack with the Playwright journey).

Verification runs, 2026-12-10 (re-verification session after commit 35cdaf8):

| Run | Command | Result |
|-----|---------|--------|
| 1 | `bash checks/p2-07.sh` | exit 1: every runbook / report / ADR line ok; aggregate `RED aggregate: p2-03 RED` on the single line `RED apps/social-media-api vitest (full suite)`; p2-01, p2-02, p2-04, p2-05, p2-06 GREEN |
| — | `bash checks/testdb.sh social-media` | `Test Files 69 passed (69)`, `Tests 672 passed (672)` |
| — | `bash checks/p2-03.sh` | `ok apps/social-media-api vitest (full suite)`, `== GREEN — P2-03 exit-criteria met ==` |
| 2 | `bash checks/p2-07.sh` | exit 0, output below, 0 RED lines |

No code or test was changed between runs 1 and 2 (G-P2-004); the run-1 failure is recorded as residual risk 8.
Output of run 2, exit code 0 (ADR link lines abridged to the Phase 2 one; all 16 resolved):

```
== P2-07 exit-criteria ==
  ok   oracle files match oracle.sha256
  ok   pipeline dir clean vs HEAD
  ok   oracle.sha256 changed only by operator amendments
  ok   platform catalogues untouched (G-P2-001)
  ok   catalogue freeze check
  ok   no migration added, edited or deleted (G-P2-002)
  ok   no private key literals added (G-P2-005)
  ok   no one-URL password/OTP literal committed (G-P2-005)
  ok   docs/spec/adr006-p2/deploy-runbook.md
  ok   docs/spec/adr006-p2/exit-report.md
  ok   runbook uses no --set-env-vars/--set-secrets
  ok   runbook covers DOPAMS_UI_HOST
  ok   runbook covers SOCIAL_MEDIA_API_HOST
  ok   runbook covers KAVACH_API_HOST
  ok   runbook covers EDGE_CLIENT_IP_FROM=xff-last
  ok   runbook covers PLATFORM_EDGE_ORIGIN
  ok   runbook covers --remove-env-vars API_UPSTREAM
  ok   runbook covers PLATFORM_COOKIE_DOMAIN
  ok   runbook covers PLATFORM_LAUNCH_TARGETS
  ok   runbook covers /kavach/api/
  ok   runbook covers rollback\|Rollback
  ok   runbook covers --project policing-apps
  ok   runbook covers asia-southeast1
  ok   runbook order: edge, UIs, platform-api
  ok   exit report covers: second sign-in\|sign in once\|one sign-in
  ok   exit report covers: IQW
  ok   exit report covers: Knowledge
  ok   exit report covers: rate
  ok   ADR phase 2 row links the exit report
  ok   ADR still Accepted
  ok   ADR link resolves: ../spec/adr006-p2/exit-report.md
  ok   ADR edit limited to the status note (1 lines removed)
  ok   aggregate: p2-01 still GREEN
  ok   aggregate: p2-02 still GREEN
  ok   aggregate: p2-03 still GREEN
  ok   aggregate: p2-04 still GREEN
  ok   aggregate: p2-05 still GREEN
  ok   aggregate: p2-06 still GREEN
== GREEN — P2-07 exit-criteria met ==
```

## 3. ADR change

`docs/adr/006-unified-police-platform-microservices.md`: one status note, status line unchanged (`**Status**: Accepted`).
Row 2 (One URL) exit-criterion cell gains: "Status: Done (in-repo domains), 2026-12-10, see
[exit report](../spec/adr006-p2/exit-report.md)". One existing line is replaced (limit 2).

## 4. Residual risks

1. **The edge checks token presence only (R-P2-4, D-P2-2).** On `/api/<aud>/` the edge answers 401 `TOKEN_MISSING`
   when neither a `pp_at_<aud>` cookie nor a Bearer header is present; it holds no key and does not verify signatures.
   A forged or foreign cookie therefore reaches the API, which rejects it (EdDSA, `aud`, `typ=at+jwt`; CF-TOKEN is
   enforced in CI, and the P2-06 probe shows another audience's token under this audience's cookie name gets 401 from
   the API). Signature verification at the edge (`auth_request`) is later work (D-P2-8).
2. **Rate-limit key (R-P2-1).** The per-client limit (30 r/s, burst 60, 429 `RATE_LIMITED`) is keyed on the right-most
   `X-Forwarded-For` entry only when `EDGE_CLIENT_IP_FROM=xff-last` is set (runbook step 1). Without it, every
   officer behind Cloud Run's front end shares one key and one limit. The key also relies on Cloud Run appending the
   client address as the last entry; officers behind one station NAT share a key. The runbook (step 1 and step 5)
   checks the 429 rate after the switch. The oracle proves the limit and the 429 body on a local container only.
3. **IQW and Knowledge are still on their own hosts** (police-complaints.adssoftek.com, puda-kbase.adssoftek.com)
   until ADR phase 6 (D-P2-8). An officer opening them leaves the one URL and, until they adopt the access-token
   contract, signs in by their own flow. Hence "in-repo domains" in the ADR row 2 note.
4. **Cutover not yet run.** Production still serves four hosts, parent-domain cookies (`Domain=.adssoftek.com`,
   `Path=/`, R-P1-1) and the per-UI `/api` proxies until the operator runs `deploy-runbook.md` steps 1–4. After step 3,
   Phase 1 cookies already in browsers expire within 300 s; they are not migrated (D-P2-3). The first real officer
   sign-in after the Phase 1 cutover is also still to be observed (runbook step 5 covers it).
5. **Deprecated `/kavach/api/` alias** stays for one release (D-P2-1) and is removed in the next one (runbook §6);
   the edge oracle still expects it, so the removal needs its own plan entry or an operator amendment.
6. **Legacy `x-platform-*` middleware** is still present in the domain APIs (`apps/dopams-api/src/middleware/platform-auth.ts`);
   the edge strips the inbound `X-Platform-Claims*`, `X-Platform-Launch*`, `X-Platform-Route` and `X-Platform-Edge`
   headers on every `/api/` request, so a client cannot inject them. Removal is ADR phase 3 (chassis).
7. **Correlation only, not tracing.** The edge sets `X-Request-Id` and the APIs adopt and log it (D-P2-7); W3C trace
   propagation across services and events is ADR phase 7 (CF-TRACE).
8. **Intermittent social-media-api suite failure under the full aggregate.** In verification run 1 (section 2) the
   social-media-api full vitest suite went RED inside the P2-07 aggregate, then passed in isolation (672/672), in a
   standalone `p2-03.sh` and in aggregate run 2 with no change in between. The aggregate's output cut off the failing
   test name. It is most likely load- or timing-sensitive while the other suites and image builds run on the same
   machine. Not diagnosed; watch for it in CI.
