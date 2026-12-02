# AP KAVACH P08 — LLM gateway route layer, PII masker, embed + vision, NL-query opt-in hooks: phase-executor evidence

*Branch `ap-kavach-p08` (sandbox; not pushed). Base `1f10ff6` (`feat/ap-kavach-p01`). Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*Executor verdict: **implementation complete; check RED on P08-X2 only, which is pre-existing on the base commit — escalated** (`docs/reviews/P08-escalation.md`). P08-X1, P08-X3, P08-X4, build: GREEN.*

## 1. Phase-executor block

```text
objective: Resolve gaps C-01..C-04 (+X-01, X-06) in packages/api-core: llmRoute with typed failures, PII masker (en + te),
  embed and vision gateway methods, prompt_version/input_sha256 logging (shared/011), and opt-in NL-query hooks with
  runNlQuery — PUDA nl-query contract unchanged with hooks off.
changed_files: §2
tests_run: §3
results: api-core 8 files / 117 tests passed (P08-X1 subset 66/66); dopams 391/391, forensic 393/393, social-media 549/549
  with DB_READY on freshly migrated DBs that include shared/011; build:packages exit 0; provider-SDK grep 0;
  apps/api 11 failed / 821 passed — identical to base 1f10ff6 (escalated)
traceability_updates: §5 (docs/spec/traceability.json does not exist; mapping recorded here)
remaining_risks: §6
verification_gaps: §7
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `81d1e62` | AP KAVACH P08: PUDA regression test for createNlQueryRoutes (TC-004-01, X-01) — lands first |
| `5abfd62` | AP KAVACH P08: gateway route layer, PII masker, embed + vision (C-04, X-06) |
| `ee3ce98` | AP KAVACH P08: runNlQuery + opt-in NL-query hooks, sendApiError, readiness option, nl-assistant extensions (C-01..C-03) |
| (this file) | AP KAVACH P08: evidence, escalation, manifest record |

X-01 order: `nl-query-routes.puda.test.ts` was committed in `81d1e62` and passed (9/9) against the **unchanged** `nl-query-routes.ts`; `nl-query-routes.ts` changed only in `ee3ce98`, after which the same file still passes 9/9.

## 2. Changed files

| LLD | Files |
|---|---|
| FR-004 §5.2 | new `packages/api-core/src/llm/errors.ts` (`LlmUnavailableError`, causes NO_PROVIDER / CIRCUIT_OPEN / TIMEOUT / UPSTREAM_STATUS / PARSE_FAILED / BAD_SHAPE / NO_PROMPT) |
| FR-004 §5.3 (SU-PII-MASKER v3) | new `llm/pii-masker.ts` (`createMaskContext`, `maskWithContext` l.247, `maskRows` l.255, `unmaskForCaller` l.289, `maskText`, `isWithinScope`), `llm/pii-patterns.ts` (LLD regexes verbatim, en + te cues), `llm/gazetteer-common.ts` (COMMON_WORDS incl. Telugu query vocabulary) |
| FR-004 §5.4 (SU-GATEWAY-ROUTES v2) | new `llm/route-call.ts` (`llmRouteImpl` l.190: masks every part l.205 before the provider call; `inputSha256`; JSON mode + one repair; typed failures; `logRoutePrediction` l.268 with `prompt_version`, `input_sha256`) |
| FR-004 §5.1 | `llm/llm-provider.ts`: 6 new use cases, `LlmTextPart`/`LlmImagePart`, `LlmMessage.content` union, `getSystemPromptVersioned`, `llmRoute`/`embed`/`vision` on `LlmProvider`, test seams `fetchFn`/`sleep`/`env`. String-content messages pass through unchanged. Circuit-breaker reset bug fixed (§6 R-4) |
| FR-005 §4.1 (SU-GATEWAY-EMBED) | new `llm/embed.ts` (D-5.9 provider selection, 1..64 batch, 1536 dims, `EMBEDDING@0`) |
| FR-006 §4.3 (SU-GATEWAY-VISION) | new `llm/vision.ts` (policy guard first, OpenAI/Claude/Gemini image formats, Ollama → NO_PROVIDER, normalisation, hash incl. image sha256) |
| FR-004 §15, A-7 (X-06) | new `migrations/shared/011_prediction_log_route.sql` (ADD COLUMN IF NOT EXISTS `prompt_version text`, `input_sha256 char(64)`) |
| FR-004 §7, §9.3, §10.1 (SU-NL-QUERY-HOOKS v2) | `routes/nl-query-routes.ts`: `runNlQuery` l.390, pipeline handler l.612; legacy POST l.162 / history l.236 unchanged except the opt-in guards |
| FR-004 §4.5 | `errors.ts` `sendApiError` l.14; `app-builder.ts` `readiness` + `fastifyOptions`; `index.ts` exports |
| FR-004 §12.1 | `packages/nl-assistant/src/{types.ts, index.ts, hooks/useNlQuery.ts, components/NlQueryPanel.tsx, QueryMessage.tsx, QueryResultTable.tsx, nl-assistant.css}` (additive; `onAsk`, `renderMessage`, `inputMode`, `maxLength`, `disabledReason`, `extraControls`, `caption`, `th scope="col"`) |
| tests | new `__tests__/nl-query-routes.puda.test.ts`, `pii-masker.test.ts`, `llm-route-call.test.ts`, `llm-embed-vision.test.ts`, `nl-query-routes.pipeline.test.ts`, helper `llm-test-stubs.ts` |

No new dependency, error code, route, or state-machine change. No provider SDK import (all providers via `fetch`). Codes used: `LLM_UNAVAILABLE`, `QUERY_REJECTED` (+ reasons from `error-taxonomy.yaml` reason_codes), `AUTHENTICATION_REQUIRED`, `FORBIDDEN`/`SCOPE_NOT_RESOLVED` (via `authorize`), `VALIDATION_ERROR`, `RATE_LIMITED`, `RETRIEVAL_UNAVAILABLE`, `INTERNAL_ERROR` — all in the taxonomy. `apps/api` not touched.

## 3. Tests run

Environment: throwaway container `p08-db` (image `kavach-db:dev`, host port 56810, password a per-run test string); DBs `puda`, `dopams`, `forensic`, `social_media` migrated + seeded from repo scripts; `*_tpl` template copies so each suite run starts fresh. Env: `DATABASE_URL`/`DATABASE_URL_TEST`=…/puda, `DOPAMS_DATABASE_URL`, `FORENSIC_DATABASE_URL`, `SM_DATABASE_URL`, `NODE_ENV=test VITEST=true JWT_SECRET=<test> PII_ENCRYPTION_KEY=<test> DATABASE_SSL=false RATE_LIMIT_MAX=10000 ALLOWED_ORIGINS=http://localhost:5173 AADHAR_OTP_DEV_BYPASS=false`. Every LLM call in tests goes to a stub `fetchFn` / stubbed global `fetch` — no live API call; provider keys neutralised with `vi.stubEnv`.

| Command | Result |
|---|---|
| `npm --workspace packages/api-core run test -- nl-query-routes.puda` (before any nl-query-routes change, at `81d1e62`) | 9 passed |
| `npm --workspace packages/api-core run test -- nl-query-routes.puda llm pii-masker` (P08-X1) | 66 passed (4 files) |
| `npm --workspace packages/api-core run test` | 8 files, 117 passed |
| `npx tsc -p packages/api-core/tsconfig.json --noEmit`; `npx tsc -p packages/nl-assistant/tsconfig.json --noEmit` | clean ×2 |
| `npm run build:packages` | exit 0 |
| `cd apps/officer && npx vite build` (consumer of `@puda/nl-assistant`) | exit 0 |
| provider-SDK grep (P08-X3, check's form; also with `@google/genai` and `services/`) | 0 |
| app migrate ×2 on fresh dopams / forensic / social_media | run 1 incl. `[MIGRATE] Applied: shared/011_prediction_log_route.sql`; run 2 `Applied 0 new migration(s)` ×3; columns `prompt_version text`, `input_sha256 character` present next to app column `model_id` ×3 |
| `npm run test:dopams && npm run test:forensic && npm run test:social-media` (P08-X4) | 391/391, 393/393, 549/549; `database ready: DB-backed tests will run` ×3 |
| `npm --workspace apps/api run test` (P08-X2) on P08 HEAD | 11 failed / 821 passed / 151 skipped |
| same, base `1f10ff6` api-core + nl-assistant | 11 failed / 821 passed / 151 skipped — same 11 tests (escalation) |

## 4. Check script — last output

`source <env above> && CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p08.sh` (logs `docs/spec/ap-kavach/pipeline/logs/checks/p08-20261202-142717/`, gitignored). Prerequisite in a fresh worktree: `npm ci && npm --workspace packages/authz run build` (a first run without the authz build failed X4 with `Failed to resolve entry for package "@policing-platform/authz"`, run `p08-20261202-142606`).

```text
== P08 exit-criteria ==
  ok   packages/api-core/src/__tests__/nl-query-routes.puda.test.ts
  ok   packages/api-core/src/llm/route-call.ts
  ok   packages/api-core/src/llm/pii-masker.ts
  ok   packages/api-core/src/llm/embed.ts
  ok   packages/api-core/src/llm/vision.ts
  ok   packages/api-core/src/__tests__/llm-route-call.test.ts
  ok   packages/api-core/src/__tests__/pii-masker.test.ts
  ok   packages/api-core/src/migrations/shared/011_prediction_log_route.sql
  ok   P08-X3 provider SDK imports outside packages/api-core/src/llm (0)
  ok   P08-X1 api-core nl-query-routes.puda + llm + pii-masker
  RED  P08-X2 PUDA apps/api suite unaffected (exit non-zero; log: docs/spec/ap-kavach/pipeline/logs/checks/p08-20261202-142717/P08-X2.log)
  ok   P08-X4 baseline regression (test:dopams, test:forensic, test:social-media)
  ok   P08-X4 DB_READY in all three suites
  ok   P08-V build:packages
  HUMAN reviewer: PUDA {summary,data,citations} byte-compatible with hooks off; masking before every provider call
  HUMAN PPB-001 acknowledged: synthetic data only reaches a cloud LLM
== RED — P08 not complete ==
exit 1
```

### Exit criteria → evidence

| Criterion | Evidence |
|---|---|
| P08-X1 | `P08-X1.log`: `Tests 66 passed (66)` |
| P08-X2 | RED; `P08-X2.log`: `Tests 11 failed \| 821 passed \| 151 skipped (983)` — identical to the base run (§3); root cause `apps/api/src/routes/auth.routes.ts:231-240` login returns no body token vs `apps/api/src/api.test.ts:172-176`; see `docs/reviews/P08-escalation.md` |
| P08-X3 | `ok … (0)` |
| P08-X4 | `P08-X4.log`: `Tests 391 passed (391)`, `393 passed (393)`, `549 passed (549)`; DB_READY ×3; shared/011 applied on all three DBs (§3) |
| P08-V | `ok build:packages` |

## 5. Traceability

| Case | Test (file:line) |
|---|---|
| TC-004-01 (X-01) | `packages/api-core/src/__tests__/nl-query-routes.puda.test.ts:71` (9 tests; exact keys, exact NL_QUERY request, nl_query_log, regex fallback, unsafe/multi-statement block, 401 body, schema, history) |
| TC-004-02 | `pii-masker.test.ts:9` |
| TC-004-03 | `pii-masker.test.ts:45` |
| TC-004-04 | `pii-masker.test.ts:81` |
| TC-004-05 | `pii-masker.test.ts:90` |
| TC-004-06 | `pii-masker.test.ts:105` |
| TC-004-07 | `pii-masker.test.ts:121` |
| TC-004-08 | `pii-masker.test.ts:139` |
| TC-004-09 | `llm-route-call.test.ts:36` (fetch spy: no canary in any payload incl. repair; log row `NL_TO_SQL@1` + 64-hex hash, no raw text) |
| TC-004-10 | `llm-route-call.test.ts:95` (TIMEOUT, UPSTREAM_STATUS, PARSE_FAILED, BAD_SHAPE, NO_PROVIDER, NO_PROMPT, CIRCUIT_OPEN) |
| TC-004-11 | `llm-route-call.test.ts:168` |
| TC-004-40..43 (api-core side; full integration in P13) | `nl-query-routes.pipeline.test.ts:121, 131, 143, 170, 178` |
| TC-005-21 | `llm-embed-vision.test.ts:18` |
| TC-005-22 (extra) | `llm-embed-vision.test.ts:68` |
| TC-006-23 | `llm-embed-vision.test.ts:101` |
| TC-006-24 (extra) | `llm-embed-vision.test.ts:175` |
| TC-006-25 | `llm-embed-vision.test.ts:185` |
| AT-FR004-24 / TC-004-44 | check P08-X3 grep = 0 |
| TS-GW-UNIT-01 | the four api-core files above |

## 6. Remaining risks

- **R-1 PPB-001 (open, acknowledged):** the masker does not catch a Telugu-script (or single-token English) name typed without a cue word for a person outside the caller's scope (`pii-masker.ts` header; LLD D-4.10). Only synthetic data may reach a cloud LLM until closed.
- **R-2 Legacy path logging:** `llmComplete`/`llmCompleteJson` (PUDA NL_QUERY, PAGE_AGENT) keep the old `model_prediction_log` insert without `prompt_version`/`input_sha256` and without masking (PUDA behaviour unchanged by design, X-01). All KAVACH routes use `llmRoute`/`embed`/`vision`. On app DBs (dopams/SM shape: `model_id NOT NULL`) gateway log inserts still fail and are caught (X-06/X-07 table clash; columns added by shared/011 do not change that).
- **R-3 Masker over-masking:** cue rule stops at COMMON_WORDS as well as allowTerms (needed so "నిందితుడు రమేష్ కేసులు" does not swallow "కేసులు"); capitalised n-grams trim leading/trailing common words. Data parts (rows JSON) get name heuristics per LLD §5.4 step 3, so un-allow-listed capitalised place names in rows may be masked; kavach must pass master values as `allowTerms`.
- **R-4 Circuit breaker fix:** `isCircuitOpen` previously reset the failure count before every call (openUntil = 0), so the breaker never opened. Now it resets only after a cooldown. This also applies to the legacy path (intended design; legacy callers now skip a host for 60 s after 5 consecutive failures).
- **R-5 fr001-verify.sh** expects exactly 4 `shared/%` migrations; with 011 it is 5 (escalation §"Second").
- **R-6 Pipeline hook surface** (`dictionary`, `masking.lookupKnownNames`, `promptVars`, `fewShot`) is api-core's reading of LLD §7/A-1; kavach wiring (P13) may need small additive adjustments.

## 7. Verification gaps

- No live-provider call was made (by constraint); provider request bodies are asserted against the LLD shapes only.
- TC-004-12/13 (sync-prompts), the AST validator, scope binder, dictionary and kavach.query_log belong to kavach-api (P09/P13); here they are stubs injected into `runNlQuery`.
- nl-assistant extensions verified by `tsc` and an officer `vite build`; no rendered UI check (no KAVACH screen consumes them yet; PUDA renders without the new props).
- P08-X2 cannot reach exit 0 without fixing pre-existing PUDA auth/test drift (escalated).

## 8. Token accounting

Recorded in `docs/spec/ap-kavach/manifest.json` → `phase_runs.P08` (turn-count fallback estimate).

## 9. After the escalation decision (2026-12-02)

Coordinator decision: P08-X2 becomes "no new PUDA failures versus base 1f10ff6"; `fr001-verify.sh` counts shared migrations from the `shared/` directory (amended on `feat/ap-kavach-p01`).

- `docs/reviews/P08-puda-known-failures.txt` — the 11 base failures from vitest's JSON reporter (production method in its header). Commit `79447a0`.
- `feat/ap-kavach-p01` merged in `e4dac12`; only conflict `docs/spec/ap-kavach/manifest.json` → kept both `phase_runs.P04` and `phase_runs.P08`.
- After the merge (`npm ci`, `build:packages`, authz build; fresh DBs in `p08-db`, port 56810):
  - `CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p08.sh` (run `p08-20261202-143553`): X1 ok, X3 ok (0), X4 ok (391/393/549, DB_READY ×3), build ok; X2 RED as expected — `Tests 11 failed | 821 passed | 151 skipped`; the 11 failing names equal the known-failures file (diffed; only the separator differs: vitest text output `>`, file `›`).
  - `FR001_PORT=56811 bash docs/spec/ap-kavach/pipeline/checks/p01.sh` (run `p01-20261202-144726`): **GREEN** — X1 incl. `PASS 5 shared migrations recorded` ×3, X2 DB_READY ×3, X3 verify.sh 0 failed ×2, X4, X5.
- Flakes seen while another executor ran `data-model/verify.sh` concurrently (same fixed names `kv-verify-*`, ports 55445/55446): connection-refused / password errors in verify.sh — retried after `docker ps` showed no `kv-verify-*` for 60 s → green. Also seen once each and not reproduced in the next runs: forensic `model.test.ts › registers a new model` 500 (`test-model-${Date.now()}` vs `UNIQUE(model_name, version)`), forensic `crud.test.ts › TC-044 replays the second POST …`. Neither touches code changed by P08.
