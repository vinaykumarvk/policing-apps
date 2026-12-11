# ADR-006 Phase 5 — blockers and operator follow-ups

## B-P5-04-1 (2026-12-11, P5-04): catalogue origin ref names a file the plan deletes — operator catalogue amendment needed

Not blocking the P5-04 oracle (it does not run the api-integrations suite); needs an operator catalogue change, which a
phase session may not make (G-P5-001).

- Plan: `docs/spec/adr006-p5/phased-plan.yaml:45` (amendment 1.4.0) gives `read-models` the origin
  `repo-path apps/read-side-api, with refs apps/platform-api/src/services/case-projection.ts`, and
  `phased-plan.yaml:275` (D-P5-4) removes `services/case-projection.ts`. The P5-04 oracle requires the file to be gone
  (`checks/p5-04.sh`: `[ ! -e apps/platform-api/src/services/case-projection.ts ]`).
- Catalogue: `packages/api-integrations/src/platform-catalogue/services.json:206` still carries
  `"refs": ["apps/platform-api/src/services/case-projection.ts"]`.
- Effect: `packages/api-integrations/src/__tests__/platform-catalogue.services.test.ts:58` ("repo-path origins exist on
  disk") fails after P5-04:
  `AssertionError: read-models apps/platform-api/src/services/case-projection.ts: expected false to be true`
  (`npm --workspace packages/api-integrations run test` → 1 failed | 63 passed). `scripts/check-platform-catalogue.mjs`
  and the conformance checker are unaffected (refs are coverage hints there; the file is not a backend directory).
- Fix (operator, catalogue amendment 1.4.1): drop the `refs` entry from the `read-models` origin in `services.json`
  (origin stays `repo-path apps/read-side-api`), then `node scripts/check-platform-catalogue.mjs --write-lock 1.4.1`
  and an oracle amendment for `catalogue.lock.json` if the oracles pin it.
