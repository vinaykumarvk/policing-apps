# P19 escalation — demo bundle, rehearsal and security release R3

Phase executor, branch `ap-kavach-p19` (from `feat/ap-kavach-p01` b1bc5b7). Date 2026-12-04. Nothing in
`docs/spec/ap-kavach/**` (contracts, LLDs, plan, pipeline, acceptance) was edited. Each item names the failing or
blocked criterion, what was tried, and the decision requested.

Note on wording: this file and the evidence file deliberately avoid the literal token that P19-X3's second grep looks
for (the upper-case set name of the alternate-schema question set, and its hyphenated file-name form), so that grep is
not satisfied by documentation. See E-5.

## E-1 — `TRUST_PROXY` is not in env-contract.yaml (AM-P12-TRUSTPROXY vs TG-CONTRACTS / TG-ENV-CLOSURE)

- AM-P12-TRUSTPROXY requires Fastify `trustProxy` "from configuration" in dopams-, forensic-, social-media- and
  kavach-api (P19-AM-P12-TRUSTPROXY greps `trustProxy` in each `src`). No existing contract variable carries a proxy
  address, so the implementation reads a new variable `TRUST_PROXY` (comma-separated proxy IPs/CIDRs; unset = trust
  nothing; `true`, `*`, `/0` and the unspecified address refused at start-up with the name only).
- `contracts/validate.py` §7b then fails: `env-contract: TRUST_PROXY is read/set in ['apps/dopams-api/src',
  'apps/forensic-api/src', 'apps/social-media-api/src'] but not listed` → P19-X6 "TG-CONTRACTS/ENV-CLOSURE" is RED.
  (kavach-api reads it as `env.TRUST_PROXY` from an injected env object, which the scanner's regex does not match — same
  variable, same amendment.)
- Not evaded: the read was not disguised to slip past the scanner.
- **Requested amendment** (env-contract.yaml, new entry, kind config):
  ```yaml
  - id: ENV-TRUST_PROXY
    name: TRUST_PROXY
    kind: config
    required: false
    services: [dopams-api, forensic-api, social-media-api, kavach-api]
    default: "" # trust no proxy hop: request.ip is the socket peer, X-Forwarded-For ignored
    format: "comma-separated IPv4/IPv6 addresses or CIDR ranges of the reverse proxy; never true, *, /0 or the unspecified address"
    source_requirement: [AM-P12-TRUSTPROXY, "P11 L-4", "P12 S-03"]
  ```
  With it, validate.py passes (no other closure problem). compose-lint carries `TRUST_PROXY` on an explicit PENDING list
  until then (`deploy/kavach-demo/tests/compose-lint.sh`).

## E-2 — MinIO images pinned by LLD FR-007 §3.2 are no longer pullable

- `minio/minio:RELEASE.2025-04-22T22-12-26Z` and `minio/mc:RELEASE.2025-04-16T18-13-26Z`: `docker pull` →
  "pull access denied … repository does not exist"; `quay.io/minio/*` → 401 (checked 2026-12-04). install.sh step 2
  (and the test compose's `minio` service) cannot start on a fresh VM with the LLD tags.
- Provided (not a decision): `deploy/kavach-demo/minio/Dockerfile` builds server + mc **from source at the same release
  tags** (AGPL-3.0, separate containers, open-source build), opt-in via `docker-compose.minio-source.yml`. Built and
  smoke-tested locally: `mc ready local` OK; `minio/init.sh` created both buckets with SSE-S3, the `kavach-rw` user can
  put objects (stored `Encryption: SSE-S3`) and cannot create buckets.
- **Decision requested:** accept the from-source build (and amend dependency-register / LLD §3.2 to that image), or
  name another pinned source.

## E-3 — Plain-HTTP redirect body (TC-083 "empty body" vs WP-7's exact port-80 block)

- LLD FR-015 WP-7 fixes the port-80 server to `location / { return 308 https://$host$request_uri; }` only, and
  `check-published-ports.mjs` enforces "no other directive". nginx then sends its 164-byte default redirect page.
  TC-083 expects "308 with `Location: https://…`; empty body". No application content is served either way.
- **Decision requested:** accept the default redirect page (amend TC-083 to "no application content"), or amend WP-7 to
  allow a body-suppressing directive in that block.

## E-4 — TG-ERROR-CLOSURE RED on the integration branch (P18 code, not P19)

- `node scripts/check-error-codes.mjs apps/kavach-api apps/cctns-simulator packages/ai-signoff services/analytics`
  → 25 literals, all from P18/FR-014: the recommendation **reason objects** `{code: "RECENT_FIRS" | "TOP_CRIME_HEADS" |
  "SHIFT_SHARE" | "IN_HOTSPOT" | "STATION_STRENGTH" | "NO_STRENGTH_DATA"}` mandated by LLD FR-014 §(reasons list) in
  `services/analytics/kavach_analytics/recommend.py`, its tests and `apps/kavach-api/src/__tests__/fixtures/fr014.ts`;
  crime-head codes inside them (`PRP_THF`, `BOD_HRT`, `PRP_BUR`); `SHIFT_PAST` (a `plannable()` reason compared in
  `recommendations/create.ts`) and the log field `code: "ANALYTICS_DEFECT"`. None is an API error code; the checker's
  `code: "X"` heuristic cannot tell. p18.sh does not run this gate, so P18 was GREEN.
- P19 adds no flagged literal (verified: the list is identical with and without the P19 commit's files).
- Not changed here (P18-owned contract fields; weakening the checker is not mine to do).
- **Decision requested:** list the FR-014 reason codes in error-taxonomy `reason_codes` (or teach the checker to accept
  codes declared by an LLD response schema), and rename the log field in `create.ts` (`event:` instead of `code:`).

## E-5 — P19-X3 oracle can be satisfied by documentation

- X3's second assertion greps `docs/reviews/` (case-insensitive) for the alternate-schema set token; the first counts
  file names containing `rehearsal`. Any evidence or escalation file that names the set or its file would turn the
  second one GREEN without a run record. P19 keeps the token out of `docs/reviews/` (this file, the evidence file) and
  writes no `*rehearsal*` file there, so both X3 lines stay RED until real records exist.
- **Suggested oracle amendment:** look for `docs/reviews/kavach-rehearsal-*.md` reports (written by `rehearsal report`)
  whose run header names the alternate-schema set and two REHEARSAL runs, plus the presentation CSVs.

## E-6 — Plan vs LLD file placement of the run records

- Plan `files_expected.new` lists `deploy/kavach-demo/{host-profile.json,image-digests.json,bundle.json}`; LLD FR-007 §3.1
  puts them in the git-ignored `deploy/kavach-demo/run/` (written per install). Both are done: committed reference files
  at the bundle root (AMB-10 profile, third-party image digests resolved 2026-12-04, bundle manifest) and the per-install
  records in `run/`, which the rehearsal run header stores. Confirm this reading.

## E-7 — LLD FR-007 gaps resolved in implementation (confirm)

1. **Step order:** `bundle-init --phase logins` (LLD step 5) applies `bootstrap-roles.sql`, whose grants name kavach
   tables, so it runs after the kavach migrations (install step 7b), not before the generator.
2. **Platform seed profile `kavach-demo`** (LLD §12: "FR-008 amendment needed") does not exist; the rehearsal analyst +
   TOTP is created by the operator in the platform admin UI (README §9) and written to `run/rehearsal-credentials.json`.
3. **Tools containers run as the invoking user** (`docker compose run --user "$(id -u):$(id -g)"`): the images' `appuser`
   (uid 1001) cannot write `run/` or `docs/reviews/` on the host. The plan's verification command without `--user`
   fails to write the presentation CSV.
4. **Database TLS:** api-core refuses `DATABASE_SSL=false` in production, so kavach-db serves TLS 1.3 with a bundle-local
   CA (gen-env.sh) and every client verifies it; not in LLD §3.2.
5. **Tiles route:** `/kavach/tiles/ → martin` (LLD §3.3) is replaced by `/tiles/ → kavach-ui`, whose nginx lets only
   `area_boundary/{z}/{x}/{y}` reach Martin (P16 security review S2); the UI requests `/tiles/…` at the origin root.
6. **Sign-in before the run row:** the CLI signs in before inserting `rehearsal_run`, so a sign-in failure (exit 3)
   leaves no unfinished run row.
8. **Service URLs in production mode** (found by the local bundle smoke): kavach-api refuses non-https
   `PLATFORM_API_URL` / `DOPAMS_/FORENSIC_/SOCIAL_MEDIA_API_URL` outside development/test (P11 review S5), and a
   non-https `PLATFORM_TOKEN_JWKS_URL` (review M-3). LLD §3.2 sets `http://platform-api:8080…` and `http://*.invalid`.
   The bundle therefore leaves the delegation URLs + `KAVACH_SERVICE_CLIENT_*` unset (the domain apps are absent anyway,
   D-7.13) and gives kavach-api the static public JWKS `PLATFORM_TOKEN_PUBLIC_KEYS` (derived by gen-env.sh from the
   signing key; the variable is in env-contract). Confirm, or amend LLD §3.2.
9. **`/ready` has no schema list**: LLD step 12 waits for `dictionary.schemas = ["fixture_cctns_alt"]`; `/ready` reports
   only `checks.dictionary`. install.sh waits for `"dictionary":"up"`; schema-only discovery is asserted by TC-007-09.
10. **Smoke fixes** (local bring-up of the bundle, analytics excluded): certificates signed with SHA-256 and named-curve
    EC parameters (LibreSSL defaults broke PostgreSQL "ca md too weak" and Node "explicit ECC parameters"); the
    network's dynamic range is `172.30.19.128/25` so the proxy's fixed `172.30.19.10` cannot be taken; health checks
    use `127.0.0.1` (busybox resolves `localhost` to `::1`); Martin takes the CA via `--ca-root-file`.
7. **REHEARSAL set file format** `{version, items[]}` (LLD §8.1) was read by `scripts/eval.ts` (P14 route-accuracy
   population) as a bare array; eval.ts now maps the LLD format (same rows as `rehearsal load-set`).

## E-8 — Operator inputs not available (P19-X3, X4, X5 RED by design)

| Input | Needed for | Available |
|---|---|---|
| AMB-10 VM (host profile) | P19-X4, X5, X3; TC-007-10/11/13/23/25/26/28 | no |
| TLS certificate for the demo host | P19-X4 | no (gen-env.sh writes a 30-day self-signed pair) |
| LUKS2 data disk | P19-X5 (AT-FR015-19) | no |
| LLM API key on the bundle | P19-X3 | no (never read; shell/.env only) |
| REHEARSAL question set frozen (person-written / reviewed) | P19-X3 | **draft** committed (50 items, shape-tested); expected rows need D-SIM-100K on the bundle; DOCS/MIXED need the corpus sha256s (RB-P14); IMAGE needs six licensed images (RB-P14); Telugu review |
| Alternate-schema fixture (CAV-B06) + set | P19-X3 | fixture generated (deterministic, 640 cases, 4 districts) and the 10 expected results computed and tested against it; status draft pending review of the two Telugu questions |
| Presentation reviewers | P19-X3 (AMB-12) | no |
| Telugu native review | release | no |

No rehearsal record, TLS probe result or disk-encryption result was fabricated.

## E-10 — P19-X6 re-runs share one test environment (oracle)

- p19.sh runs the full regression (three domain suites) and then p01..p18 with `CHECK_FULL=1` in the SAME exported
  `test-env.sh` databases. `test-env.sh` itself states the domain suites "are not re-runnable on a used database": in the
  official run the re-runs of P01-X2 fail on duplicate data (`content-monitoring.test.ts:53` ingested 0 of 2,
  `evidence-coc.test.ts` ×2) — not on code. Every phase check that runs `contracts/validate.py` is additionally RED on
  E-1 alone.
- The per-phase table in the evidence therefore separates (a) the official p19.sh results and (b) a re-run of each
  phase check with a FRESH `test-env.sh up` per phase, classifying every RED line.
- **Suggested oracle amendment:** p19.sh (or the driver) rebuilds the test environment before each phase re-run.

## E-9 — Finding outside P19 scope (recorded, not fixed)

- kavach-api `POST /api/v1/auth/platform-sso` returns the `RATE_LIMITED` body with HTTP **200** when the sign-in limiter
  trips (the request is still refused; domain apps return 429). Found while testing trustProxy. Listed as F-1 in
  `deploy/kavach-demo/RELEASE-CHECKLIST.md`.
