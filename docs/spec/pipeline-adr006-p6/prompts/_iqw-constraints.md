# IQW constraints shared by P6-03, P6-04 and P6-05 (binding)

- Repo `$IQW_REPO` (~/compliant-parser), branch adr006-p6-iqw. Python 3.12, FastAPI, SQLAlchemy async; modules live at the
  repo root (the Dockerfile copies `*.py`; add `COPY data /app/data` when you add data/). Tests: `tests/` (unittest style,
  run with pytest) and `services/knowledge-intelligence-service/tests`; run them with checks/iqwtest.sh (515 + 10 pass at
  base). Add test-only dependencies to a new `requirements-dev.txt`.
- Token verification (CF-TOKEN, kit-contract §4) in a new root module `platform_token.py`, used as a FastAPI dependency on
  every /api route:
  - token from the `pp_at_iqw` cookie or `Authorization: Bearer`; missing → 401;
  - PyJWT[crypto] `PyJWKClient(PLATFORM_TOKEN_JWKS_URL)` with caching; header alg must be EdDSA (`algorithms=["EdDSA"]`),
    `kid` required, header `typ` exactly `at+jwt`; `iss` = PLATFORM_TOKEN_ISSUER (default platform-api); `aud` must be the
    string `iqw` (reject an array even if it contains iqw); exp/nbf with 30 s leeway, iat not older than 330 s;
  - a plain-http JWKS URL is accepted only when APP_ENV/ENVIRONMENT is development or test and the host is single-label
    (mirror authz isAllowedJwksUrl); production requires https;
  - every failure → 401 with `{"error":{"code":"TOKEN_INVALID"|"TOKEN_EXPIRED"|"TOKEN_AUDIENCE"|"TOKEN_TYPE"}}`.
- The kit manifest is `platform-conformance.yaml` at the repo root (kit-contract §2): `kit_host: kit`; `setup` starts a
  postgres:16-alpine container on `${KIT_DB_PORT}`; `start.command` is one `docker run -d --rm --add-host=kit:host-gateway
  ... ${SERVICE_IMAGE}` passing every injected variable through `-e NAME`; the service runs in test mode; `teardown`
  removes the containers; `seed.command` loads the scope fixture (cases/records at the station, district, state and other
  nodes) through the service's own code path (a CLI module run inside the container, e.g. `docker exec ... python -m
  seed_conformance`). static_scan scans the whole repo. The oracle checks the manifest with checks/_manifest_check.py.
- Users become profiles (OD-1, D-P6-3): the first verified request upserts the `users` row whose `platform_username`
  equals the token's `preferred_username`; roles come from the token, never from local columns.
