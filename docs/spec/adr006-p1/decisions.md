# ADR-006 Phase 1 (single sign-on): decision log

Phase P1-01. Source of truth for the decisions: `docs/spec/adr006-p1/phased-plan.yaml` (`decisions:` block). Each
decision below is copied verbatim from the plan, followed by the notes P1-01 adds while pinning the contract in
`packages/authz`. Later phases and their oracles rely on these texts; change the plan first, then this file.

Why this phase exists: the Phase 0 conformance baseline (`docs/spec/adr006-p0/conformance-baseline.json`) records
CF-TOKEN = fail for dopams, forensic, social-media and kavach because each "mints or verifies its own tokens (local
JWT secret, SignJWT or the api-core local auth factory) alongside platform tokens" (e.g. dopams evidence
`apps/dopams-api/src/app.ts:60`, `apps/dopams-api/src/middleware/auth.ts:12`). Only platform-api passes, as the sole
EdDSA signer (`packages/authz/src/delegation.ts:14`). Phase 1 gives every domain one platform-issued token to accept
instead of its own session.

## D-P1-1 Platform access token

> platform-api mints a per-audience access token: JWS header {alg: EdDSA, kid, typ: "at+jwt"}; claims iss
> "platform-api", aud = exactly one service id from services.json (dopams | forensic | social-media | kavach |
> iqw | knowledge), sub = platform user id, preferred_username, roles[] (the audience's domain roles only),
> scope {tenant, nodes[]}, postings[], sid (platform session id), auth_time, stepup_at (optional), iat, exp,
> jti. Lifetime 300 s, verifier max token age 300 s, clock tolerance 30 s. Verification is pinned to EdDSA,
> issuer, audience and typ; launch+jwt and dlg+jwt are rejected as access tokens.

Implementation (P1-01):

- `packages/authz/src/access-token.ts` exports `ACCESS_TOKEN_TYP = "at+jwt"`, `ACCESS_TOKEN_TTL_SECONDS = 300`,
  `ACCESS_TOKEN_MAX_AGE_SECONDS = 300`, `ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS = 30`, `ACCESS_TOKEN_AUDIENCES` (the six
  ids), `accessTokenCookieName(aud)`, `mintAccessToken(signingKey, claims, now)` and
  `verifyAccessToken(token, {audience, jwks, now?})`; re-exported from `packages/authz/src/index.ts`. The launch and
  delegation exports are unchanged (removed only in P1-07).
- Claims schema: `packages/authz/src/schemas/platform-access-token.v1.json` (JSON Schema 2020-12, compiles under Ajv
  2020 strict with ajv-formats). `mintAccessToken` validates the complete payload against it before signing and throws
  `AccessTokenClaimsError` (problem paths only, never values); `iss`, `iat`, `exp = iat + 300` and `jti` (random uuid)
  are set by the minter and may not be supplied by the caller.
- `verifyAccessToken` never throws. It resolves `{ok: true, claims}` or `{ok: false, code}` with:

  | code | when |
  |------|------|
  | `TOKEN_TYPE` | correctly signed platform token whose `typ` is not exactly `at+jwt` (launch+jwt, dlg+jwt, JWT, missing) |
  | `TOKEN_AUDIENCE` | `aud` is a different service id, or an array (two audiences, or even one in an array) |
  | `TOKEN_EXPIRED` | `exp + 30 <= now`, or `now - iat > 300 + 30` (older than the max age) |
  | `TOKEN_INVALID` | everything else: not a compact JWS, alg other than EdDSA (none, HS256 with the public key bytes), missing or unknown kid, embedded `jwk`/`jku`/`x5*` header, bad signature, tampered header or payload, wrong `iss`, `iat` or `auth_time`/`stepup_at` more than 30 s in the future, lifetime above 300 s, claims outside the schema, JWKS missing or unobtainable |

- Order of checks: header shape, then signature (EdDSA only, key from the JWKS by kid), then typ, iss, aud, time,
  schema. Because the signature comes first, a forged token can only ever earn `TOKEN_INVALID`; the more specific
  codes are reserved for tokens platform-api really signed.
- JWKS unobtainable maps to `TOKEN_INVALID` (the four-code contract has no "key source" code). Domains therefore fail
  closed with 401; P1-04 may log the key-source failure separately but must not invent a fifth token code.
- `typ` must be exactly `at+jwt`; the RFC 9068 long form `application/at+jwt` is refused because platform-api is the
  only issuer and never writes it (one spelling, one comparison).

Schema policy (freedom granted to P1-01): **closed objects** (`additionalProperties: false` on the payload, on
`scope` and on each posting). Reasons: (1) the payload is authorisation input; an open schema would let a future
issuer bug or a mis-scoped claim (`userId`, `admin`, `unitId`) flow into domain code that reads it by name, while a
closed one refuses it at the verifier; (2) the schema is versioned in its file name (`.v1.json`), so adding a claim is
a deliberate v2 change in which verifiers are updated before the issuer starts writing it; (3) jose adds no claims of
its own when signing with `CompactSign`, so issuer and schema stay in lock-step. Other choices: `sid` is a uuid
(platform_session.sid is a uuid primary key per D-P1-3); `sub` is any non-empty string up to 255 (platform
`user_id` is TEXT, `apps/platform-api/src/migrations/004_platform_identity.sql:2`); `scope.nodes` and posting paths
are bounded strings, not `NODE_PATH_RE`, because the issuer's node format is pinned by P1-03 and the schema must not
pre-empt it; arrays are capped at 64 entries (same cap as the delegation token); `roles` has `uniqueItems` and may be
empty (P1-03 refuses to mint for a user with no role for the audience, so the empty case never reaches a domain in
practice). Validation is done by a small interpreter of the keywords the schema file uses, inside access-token.ts,
which refuses to load if the file ever uses a keyword it does not implement; the unit test cross-checks it against Ajv
2020-12 strict. This keeps `packages/authz` at its single runtime dependency (jose) and avoids a package.json and
lockfile change outside this phase's file list.

## D-P1-2 Transport before the gateway exists (ADR phase 2)

> The access token travels only in an HttpOnly cookie named pp_at_<audience> (hyphen kept, e.g.
> pp_at_social-media), Secure in production, SameSite=Strict, Path=/, Max-Age=300, Domain from
> PLATFORM_COOKIE_DOMAIN (unset in dev: host-only cookies on localhost reach every port). platform-api sets it
> from POST /api/v1/platform/auth/token {audience} using the platform session cookie; the body is
> {audience, expires_at} and never contains the token (keeps AM-P05-M2: no session token in browser JS).
> Domains also accept "Authorization: Bearer <at+jwt>" for non-browser clients. Phase 2 replaces the
> parent-domain cookie with a host-only cookie at the gateway.

P1-01 pins the name only: `accessTokenCookieName("social-media") === "pp_at_social-media"`
(`ACCESS_TOKEN_COOKIE_PREFIX = "pp_at_"`). Setting the cookie is P1-03; reading it is P1-04.

## D-P1-3 Session, refresh and logout

> platform-api keeps the only session: a new platform_session table (sid, user_id, created_at, last_seen_at,
> reverified_at, revoked_at). The token endpoint refuses a revoked or missing sid. Logout revokes the sid and
> clears the platform cookie and every pp_at_* cookie. A domain answers an expired token with 401
> {error.code: TOKEN_EXPIRED}; the UI calls the token endpoint once and retries once. Accepted residual risk:
> a token copied out of the browser stays valid for at most 300 s after logout; domains keep no deny-list.
> This supersedes the per-app deny-lists (PPB-002 kavach.session_revocation, auth_token_denylist).

The 300 s residual is bounded by the verifier, not by the issuer alone: even a token with a far-future `exp` is
refused once `iat` is older than 300 + 30 s (`TOKEN_EXPIRED`), and a lifetime above 300 s is `TOKEN_INVALID`.

## D-P1-4 Roles and actor directory

> Domain roles move to platform-api: platform_app_role(user_id, audience, role_key) is the source of the
> roles[] claim. Each domain's user_account stays as an actor directory for foreign keys: the domain
> upserts (user_id from sub, username, full_name, unit) on first sight of a token; user_role is no longer
> read for authorisation. role and user_role tables are kept (not dropped) until ADR phase 3.

## D-P1-5 Step-up

> Step-up is a platform claim: POST /api/v1/platform/auth/reverify (TOTP) sets reverified_at on the session,
> and tokens minted within 15 minutes of it carry stepup_at. forensic-api requires stepup_at within 15 minutes
> for MFA_REQUIRED_PATTERNS instead of reading stepup_session; a missing or stale claim returns 403
> {error.code: STEP_UP_REQUIRED}.

P1-01: `stepup_at` is optional in the schema (integer epoch seconds); the verifier refuses one more than 30 s in the
future. Freshness (15 minutes) is the consumer's check (P1-05), not the verifier's.

## D-P1-6 What is dropped (P1-09, human gate)

> Tables: dopams/forensic/social-media auth_token_denylist, auth_session_activity, sso_launch_nonce;
> forensic stepup_session; kavach.session_revocation. Columns of user_account in dopams, forensic and social-media:
> password_hash, tokens_revoked_before, mfa_enabled, mfa_secret_enc, mfa_backup_codes_enc, mfa_enrolled_at, failed_login_attempts, locked_until, last_failed_login (local password, lockout and MFA state; migrations 020/021 account_lockout and 023/024 mfa). Kept: user_account, role, user_role, kavach.rate_limit_counter.

## Superseded requirements

| Requirement | Was | Superseded by | Removed in |
|-------------|-----|---------------|------------|
| PPB-002 (closed as AM-PPB002) deny-list | kavach logout deny-list `kavach.session_revocation` (kavach migration 015, `deploy/kavach-demo/RELEASE-CHECKLIST.md:51`) and the domain `auth_token_denylist` tables | D-P1-3: one platform session (`platform_session.revoked_at`); domains keep no deny-list; residual risk of at most 300 s accepted | P1-05/P1-06 stop reading, P1-09 drops |
| AM-PPB003 cookie-only local session | domain browser sessions made cookie-only with a locally minted HS256 session (`deploy/kavach-demo/RELEASE-CHECKLIST.md:52`) | D-P1-2: the only browser credential a domain sees is the platform `pp_at_<audience>` HttpOnly cookie; no local session is minted. The cookie-only property is kept, the local session is not | P1-05/P1-06 |
| FR-015 launch exchange (D-1) | `verifyPlatformToken()` + `registerPlatformSsoRoute()` exchange a 60 s launch+jwt for a local session (`docs/spec/ap-kavach/lld/FR-015.md:41`, D-1) | D-P1-1/D-P1-2: domains verify the at+jwt on every request; launch+jwt is refused as an access token (`TOKEN_TYPE`) | P1-05/P1-06 stop using it, P1-07 removes the exports |
| forensic stepup_session | forensic-api step-up state in the `stepup_session` table, checked by `apps/forensic-api/src/middleware/auth.ts` for MFA_REQUIRED_PATTERNS | D-P1-5: `stepup_at` claim set from platform `reverified_at`; 403 STEP_UP_REQUIRED when missing or older than 15 minutes | P1-05 stops reading, P1-09 drops |

Tests that assert the superseded behaviour (PPB-002, AM-PPB003, FR-015 launch) are deleted only in the phase that
removes the behaviour, and each deletion is listed in that phase's commit message (G-P1-004).

## Evidence (P1-01)

- `npm --workspace packages/authz run typecheck` exit 0; `npm --workspace packages/authz run test` green (previous
  83 tests unchanged plus `src/__tests__/access-token.test.ts`).
- `bash docs/spec/pipeline-adr006-p1/checks/p1-01.sh` GREEN (oracle-owned vectors in `checks/_tokens.ts verifier`).
