# Knowledge constraints shared by P6-06, P6-07 and P6-08 (binding)

- Repo `$KB_REPO` (~/Generic-RAG-app), branch adr006-p6-kb. npm workspaces: apps/api (TS Fastify on the repo's own
  packages/api-core), apps/web (React + Vite), apps/worker (Python FastAPI + DB poller; ingestion_job table, FOR UPDATE
  SKIP LOCKED). Migrations: apps/api/src/migrations/NNN_*.sql (001..035 at base; add 036+ only). Production API image:
  Dockerfile.api (repo root). Run suites with checks/kbtest.sh <api|worker|web|typecheck|all>; run `npm ci` in $KB_REPO
  once before the first npm command (node_modules is absent at base).
- Token verification (CF-TOKEN, kit-contract §4) in packages/api-core/src/middleware/auth-middleware.ts with jose
  `createRemoteJWKSet(PLATFORM_TOKEN_JWKS_URL)` and `jwtVerify` pinned to `algorithms: ["EdDSA"]`, `typ: "at+jwt"`,
  issuer PLATFORM_TOKEN_ISSUER (default platform-api), audience `knowledge` as a string (reject arrays), 30 s clock
  tolerance, maxTokenAge 330 s; token from the `pp_at_knowledge` cookie or Bearer; http JWKS only in development/test on
  a single-label host (mirror authz isAllowedJwksUrl). Failures → 401 `{"error":{"code":...}}` as in IQW.
- The kit manifest is `platform-conformance.yaml` at the repo root (kit-contract §2): `kit_host: kit`; `setup` starts a
  pgvector/pgvector:pg16 container on `${KIT_DB_PORT}`; `start.command` is one `docker run -d --rm
  --add-host=kit:host-gateway ... ${SERVICE_IMAGE}` (the Dockerfile.api image) with every injected variable passed
  through; `seed.command` creates reference documents (no node) and case documents at the station, district, state and
  other nodes through the API's own code (e.g. a seed script run inside the container); static_scan scans the whole repo.
- Users become profiles (OD-1): the first verified request upserts user_account by platform_username =
  preferred_username; roles come from the token (role keys admin, editor, viewer), never from local rows.
