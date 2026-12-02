# P05 escalation — security review finding MEDIUM 2 (session token in JSON + localStorage)

*2026-12-02 · branch `ap-kavach-p05` · raised by the P05 executor while applying the fresh-context security review.
All other review findings (HIGH 1, MEDIUM 3, MEDIUM 4, LOW 5-8) are fixed; `checks/p05.sh` is GREEN (evidence §11).*

## Finding
`packages/api-core/src/auth/platform-sso.ts` returns the app session JWT in the JSON body; the three domain UIs
(`apps/{dopams,forensic,social-media}-ui/src/useAuth.ts`) store it in `localStorage` and send it as
`Authorization: Bearer` on every API call (`authHeaders()`, 386 call sites). Requested fix: return only `user`, rely on
the HttpOnly cookie, stop storing/sending the bearer token, keep CSRF safety (SameSite=Strict or an existing CSRF
mechanism); escalate if that needs a design change beyond FR-015.

## Why this needs a design decision (not an implementation-only repair)
1. **The UIs and APIs are on different sites in the deployed topology.** `project.config.yaml` / policing-deploy §5:
   dopams-ui, forensic-ui and social-media-ui are built with `VITE_API_BASE_URL=<api *.run.app URL>` and served from
   `police-*.adssoftek.com` / their own `*.run.app` hosts (`run.app` is on the public-suffix list, so every service is
   its own site). A `SameSite=Strict` (or `Lax`) cookie is never sent on those cross-site `fetch` calls, so cookie-only
   auth would log every user out immediately.
2. **Cross-site cookie auth needs `SameSite=None`,** which is exactly the CSRF-exposed configuration the review rules
   out, and the domain APIs have **no CSRF mechanism** today (`rg -i csrf apps/*-api/src packages/api-core/src` → only
   the OIDC `state` parameter). Adding one (double-submit token or custom-header check on every mutating route, plus
   the UI side) is new cross-cutting design not in FR-015 (no LLD section, contract or error code covers it).
3. The FR-015 LLD itself specifies the current response: §2.3 step 7 "200 `{user:{...user, roles}, token}`", and
   `contracts/api.openapi.yaml:633-637` (platform-sso 200: "httpOnly cookie set; token also returned for API clients", `SessionResponse`) documents the token in the body. Removing it changes the contract.

## Options for the operator / spec owner
- **A (recommended): same-origin proxy for the domain UIs** — serve `/api/` from the UI origin (the platform-web
  `nginx.platform.conf` pattern), switch the session cookie to `SameSite=Strict; Secure; HttpOnly`, drop `token` from
  the exchange/login responses and stop storing it (UI `authHeaders()` → `credentials: "same-origin"`). Needs: nginx
  config per domain UI, Cloud Run/compose wiring, LLD FR-015 §2.3 + api.openapi amendment. Fits a later release (R2/R3).
- **B: CSRF token + cross-site cookie** — keep separate origins, `SameSite=None`, add a double-submit CSRF header
  checked by api-core on every non-GET route. New error code (e.g. `CSRF_TOKEN_INVALID`) → error-taxonomy amendment.
- **C: accept for R1** — keep the bearer token (≤ 15 min lifetime since this phase, iss/aud bound to the app, revocable
  via `auth_token_denylist`), record the XSS-exfiltration residual risk, and schedule A.

## State left
No change made for MEDIUM 2 (a partial change — e.g. dropping `token` from the response — would break all three UIs).
Attempts: 1 (analysis only). Hypothesis confirmed by `apps/dopams-ui/src/types.ts:539` (`apiBaseUrl` =
`VITE_API_BASE_URL`), `packages/api-core/src/middleware/auth-middleware.ts` `setAuthCookie` (`sameSite: "none"` in
production) and `.claude/skills/policing-deploy/SKILL.md` §5 ("Direct API" UIs).
