# ADR-006 Phase 1 (single sign-on) — exit report

Phase: P1-10 of `docs/spec/adr006-p1/phased-plan.yaml`. Date: 2026-12-09. Branch `adr006-p1-run`.
Verdict: **Done for the in-repo domains** (dopams, forensic, social-media, kavach). IQW and Knowledge live in external
repositories and adopt the same access-token contract (`at+jwt`, D-P1-1) in ADR phase 6. The code and migrations are
complete; the production rollout is the human-run deploy runbook (`deploy-runbook.md`), which has **not** been run.

ADR exit criterion (`docs/adr/006-unified-police-platform-microservices.md:124`):
"No `/login` route outside `platform-api`; per-app session tables dropped".

## 1. Exit criteria, the command that proves each, observed result

| # | Criterion | Command | Observed result (2026-12-09) |
|---|-----------|---------|------------------------------|
| E1 | No credential route (`login`, `logout`, `ldap`, `otp`, `mfa`, `password`, `refresh`, `platform-sso`) registered under `apps/*-api` or `domains/*` except `apps/platform-api` (plan P1-10 req. 1) | `node docs/spec/pipeline-adr006-p1/checks/_assert.mjs routes` | exit 0: `ok no credential route outside apps/platform-api (690 files scanned)`, `ok route pattern self-test` |
| E2 | Every in-repo domain accepts only platform tokens and has no local login (CF-TOKEN, CF-NO-LOCAL-LOGIN enforced, plan P1-10 req. 2) | `node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach` | exit 0: `ok <svc> CF-TOKEN: pass` and `ok <svc> CF-NO-LOCAL-LOGIN: pass` for all four services, `ENFORCE OK` |
| E3 | Conformance baseline reflects the post-drop state (plan P1-10 req. 5) | `node scripts/check-platform-conformance.mjs --baseline --check` | exit 0. Regenerating with `--baseline` yields bytes identical to the committed `docs/spec/adr006-p0/conformance-baseline.json` (last written by P1-09, 65aa45c): CF-TOKEN pass 5 / fail 0, CF-NO-LOCAL-LOGIN pass 4 / n/a 1 (identity-postings, the issuer) / fail 0; kavach CF-NO-LOCAL-LOGIN = pass. No file change was needed. |
| E4 | Per-app session tables and local credential columns dropped (D-P1-6) | `bash docs/spec/pipeline-adr006-p1/checks/p1-09.sh` (migrates each domain on a throwaway Postgres, then inspects the schema) | GREEN in the P1-10 aggregate run (section 2): `auth_token_denylist`, `auth_session_activity`, `sso_launch_nonce` absent in dopams/forensic/social-media; the nine `user_account` credential columns absent; `forensic.stepup_session` and `kavach.session_revocation` absent; `user_account`, `role`, `user_role`, `kavach.rate_limit_counter` kept; migrations re-run idempotently |
| E5 | Access-token contract pinned and verified (D-P1-1) | `bash docs/spec/pipeline-adr006-p1/checks/p1-01.sh` (includes oracle-owned hostile vectors) | GREEN in the aggregate run |
| E6 | Roles and the token endpoint held by platform-api (D-P1-3, D-P1-4) | `bash .../checks/p1-02.sh`, `p1-03.sh` | GREEN in the aggregate run |
| E7 | Domain APIs verify `at+jwt` only; step-up from `stepup_at` (D-P1-5) | `bash .../checks/p1-04.sh`, `p1-05.sh`, `p1-06.sh` | GREEN in the aggregate run |
| E8 | UIs sign in only through platform-web; launch exchange retired | `bash .../checks/p1-07.sh` | GREEN in the aggregate run |
| E9 | Cross-service SSO contract test (incl. logout) and CI enforce step | `bash .../checks/p1-08.sh` | GREEN in the aggregate run |
| E10 | ADR records Phase 1 as done (in-repo domains) and the Phase 6 contract note; status stays Accepted; ADR links resolve | `bash docs/spec/pipeline-adr006-p1/checks/p1-10.sh` | GREEN (section 2) |
| E11 | Frozen catalogues untouched except the operator amendment; no migration edited; no secret literal added | `oracle_guard`, `frozen_guard`, `secret_guard` inside `p1-10.sh` | ok (section 2) |

## 2. Aggregate oracle run

`bash docs/spec/pipeline-adr006-p1/checks/p1-10.sh` re-runs E1, E2, the ADR checks and then `p1-01.sh` … `p1-09.sh`
in full (typecheck + full vitest suites, DB-backed suites on throwaway Postgres containers). Observed output of the
driver's P1-10 run on 2026-12-09 (run.sh --execute, outside the agent):

```
== P1-10 exit-criteria ==
  ok   oracle files match oracle.sha256
  ok   pipeline dir clean vs HEAD
  ok   oracle.sha256 changed only by operator amendments
  ok   platform catalogues untouched except the operator conformance amendment (G-P1-001)
  ok   catalogue changed only by operator amendments
  ok   catalogue_version bumped for the amendment
  ok   catalogue freeze check
  ok   no existing migration edited/deleted (G-P1-002)
  ok   no private key literals added (G-P1-005)
  ok   docs/spec/adr006-p1/exit-report.md
  ok   no credential route outside apps/platform-api (690 files scanned)
  ok   route pattern self-test
  ok   conformance enforce CF-TOKEN,CF-NO-LOCAL-LOGIN on the four domains
  ok   ADR phase 1 row links the exit report
  ok   ADR phase 6 row notes IQW/Knowledge adopt the access-token contract
  ok   ADR still Accepted
  ok   exit report covers: 300
  ok   exit report covers: PLATFORM_COOKIE_DOMAIN\|parent-domain\|parent domain
  ok   exit report covers: TOKEN_EXPIRED\|logout
  ok   ADR link resolves: ../spec/adr006-p0/decision-record.md
  ok   ADR link resolves: ../spec/adr006-p1/exit-report.md
  ok   ADR link resolves: ../spec/adr006-p0/decision-record.md
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/services.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/schemas/services.schema.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/events.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/schemas/events.schema.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/schemas/platform.event-envelope.v1.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/conformance.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/schemas/conformance.schema.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/http-allowlist.json
  ok   ADR link resolves: ../../packages/api-integrations/src/platform-catalogue/catalogue.lock.json
  ok   ADR link resolves: ../spec/adr006-p0/inventory.json
  ok   ADR link resolves: ../spec/adr006-p0/conformance-baseline.json
  ok   ADR link resolves: ../spec/adr006-p0/manifest.json
  ok   ADR edit limited to status notes (2 lines removed)
  ok   aggregate: p1-01 still GREEN
  ok   aggregate: p1-02 still GREEN
  ok   aggregate: p1-03 still GREEN
  ok   aggregate: p1-04 still GREEN
  ok   aggregate: p1-05 still GREEN
  ok   aggregate: p1-06 still GREEN
  ok   aggregate: p1-07 still GREEN
  ok   aggregate: p1-08 still GREEN
  ok   aggregate: p1-09 still GREEN
== GREEN — P1-10 exit-criteria met ==
```

## 3. ADR change

`docs/adr/006-unified-police-platform-microservices.md`: status notes only, status line unchanged (`Accepted`).
- Row 1 (Single sign-on) exit-criterion cell gains: "Done (in-repo domains), 2026-12-09, see
  [exit report](../spec/adr006-p1/exit-report.md)".
- Row 6 (IQW and Knowledge join) exit-criterion cell gains: IQW and Knowledge adopt the platform access-token contract
  (`at+jwt`, D-P1-1, audiences `iqw` / `knowledge`) in this phase.
Two existing lines are replaced (limit 4).

## 4. Residual risks

1. **Parent-domain cookie until the phase 2 gateway (D-P1-2, R-P1-1).** The `pp_at_<audience>` cookie is scoped by
   `PLATFORM_COOKIE_DOMAIN` (`.adssoftek.com` in the runbook, `deploy-runbook.md:47`), so the browser sends it to every
   `*.adssoftek.com` host, including apps outside this platform. Mitigation: HttpOnly, Secure, SameSite=Strict,
   audience-bound (a dopams token is `TOKEN_AUDIENCE` at forensic) and at most 300 s old. Removed in ADR phase 2, where
   the gateway issues a host-only cookie.
2. **300 s token window after logout (D-P1-3).** Logout revokes the platform session (`platform_session.revoked_at`)
   and clears every `pp_at_*` cookie, but domains keep no deny-list: a token copied out of the browser before logout
   is accepted until it is older than 300 s (+30 s clock tolerance), after which domains answer 401 `TOKEN_EXPIRED`.
   Accepted in D-P1-3; it supersedes the PPB-002 deny-lists.
3. **Pending human-run deploy steps.** Nothing in `deploy-runbook.md` has been run (`deploy-runbook.md:3`). Open, in
   order: (1) platform-api at the cutover revision with `PLATFORM_APP_ORIGINS` and `PLATFORM_COOKIE_DOMAIN`;
   (2) role import dry run with the zero-unmatched-users review gate (R-P1-2), then `--apply`; (3) the four domain
   APIs and (4) the five UIs at the cutover revision, then a soak; (5) `pg_dump` backup of everything dropped;
   (6) the irreversible drop migrations (dopams 071, forensic 052, social-media 074, kavach 016) under human approval
   (R-P1-4). Until step 6 runs, production still holds the session tables and credential columns; the ADR row 1 note
   therefore says "in-repo", and production completion is recorded when the operator closes the runbook.
4. **External repositories.** IQW (compliant-parser) and Knowledge (Generic-RAG-app) are `unknown` in the baseline
   and are not covered by E2. The in-repo reference adapter `domains/iqw-api/src/middleware/platform_auth.py` still
   reads the earlier claims-header contract (`platform.claims.v1`, line 9); moving it and both external services to
   `at+jwt` is ADR phase 6 work, noted in ADR row 6.
5. **Break-glass.** With `password_hash` dropped, platform-api's own admin sign-in is the only break-glass path
   (R-P1-4).
