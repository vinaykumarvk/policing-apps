# FR-015 — requirement-driven test changes (AP KAVACH P05)

*Recorded 2026-12-02 by the P05 phase executor (branch `ap-kavach-p05`). Gap item X-03; same convention as AC-001-3.*

These are **requirement-driven changes**, not oracle defects: each old test asserted behaviour that FR-015 removes on
purpose. No assertion was weakened to make code pass; each replacement asserts the new required behaviour at least as
strictly as the old test asserted the old one.

| # | Test (before) | Requirement that changes it | Replacement (after) |
|---|---|---|---|
| 1 | `apps/platform-api/src/__tests__/auth-gateway.test.ts:200` "demo mode: password-only login works and claims record the password method" — built a gateway with `allowPasswordOnly: true`, expected 200 for a login without TOTP, `mfa.methods = ["password"]` and `/auth/config` → `{password_only_login: true}` | AC-015-2 v1.7 (no password-only mode), OI-17 (both demo bypasses removed), LLD FR-015 D-10 / WP-3, TS-FR015-INT-02 | Same file, same position: "no password-only mode: login without TOTP is refused, config is constant, password-method sessions are rejected" — 400 `LOGIN_FIELDS_REQUIRED` with no cookie, `/auth/config` → `{password_only_login: false}`, and a correctly MACed pre-R1 session cookie with `m: "password"` is rejected by `verifySessionToken` and yields no claims. The gateway option `allowPasswordOnly` no longer exists, so the old test cannot be expressed. Further coverage: `mfa-login.test.ts` (TC-030/031/034/035/036), `removed-demo-flags.test.ts` (TC-032/033). |
| 2 | `apps/platform-api/src/__tests__/state-tenancy.test.ts` describe "sso launch tokens" (4 cases) — verified launch tokens with `createHmac("sha256", SSO_SECRET)`, read the IQW token from `?token=`, and constructed the router with `ssoSecret` | CAV-C02 / LLD FR-015 D-3 (no shared secret, no HMAC launch token, no dual mode), D-2 (EdDSA JWS), D-5 / D-11 (fragment-only delivery incl. IQW `/sso#token=`) | Same describe, same four properties, on the EdDSA JWS: audience binding, tenant, expiry and nonce verified with `verifyPlatformToken` against a per-run public JWKS; IQW token read from the fragment and the query asserted empty; distinct nonce per token; no token without a signing key (`signingKey` replaces `ssoSecret`). |
| 3 | `auth-gateway.test.ts` (crypto + gateway cases), `admin-routes.test.ts` (3 logins) — called `totpCode`, `verifyTotp`, `createSessionToken`, `verifySessionToken` synchronously | P05 exit criterion P05-X2 (`createHmac` absent from `apps/platform-api/src`): the TOTP and session HMACs now run through WebCrypto, which is asynchronous | Mechanical `await` added; every assertion and expected value unchanged (RFC 6238 vector `287082`, window ±1, tamper/expiry rejection). |

Not changed: no acceptance case, contract, LLD or testing-contract entry was edited. The acceptance wording issue the
LLD already lists as amendment A-10 (AT-FR015-11 names `PLATFORM_SSO_SECRET`; AT-FR015-07 "test secret") is implemented
per the LLD's EdDSA reading (TC-018: neither `PLATFORM_TOKEN_JWKS_URL` nor `PLATFORM_TOKEN_PUBLIC_KEYS` set → 503) and
left for the spec owner to amend.
