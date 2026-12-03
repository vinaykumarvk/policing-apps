# AP KAVACH P14 — Hybrid answers with citations (FR-005) + image analysis (FR-006): phase-executor evidence

*Branch `ap-kavach-p14` (sandbox; not pushed), base `b721f11` (`feat/ap-kavach-p01`). Date 2026-12-03. Executor: phase-executor (Claude Opus 5.5).*
*Executor verdict: **implementation complete; every criterion that needs no operator input is GREEN; escalated for the four missing operator inputs** (`docs/reviews/P14-escalation.md`).*

## 1. Phase-executor block

```text
objective: FR-005 hybrid answers (router, retrieval, citations, ingest, trace) + FR-006 image analysis (sniffing, policy,
  encrypted storage key, vision via the gateway) + kavach-ui SCR-003/SCR-004 + IMAGES10 review export.
changed_files: §2
tests_run: §3
results: §4
traceability_updates: §6 (docs/spec/traceability.json does not exist; mapping recorded here)
remaining_risks: §8
verification_gaps: §9
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `804a3ba` | api-core hybrid hook in runNlQuery, field-encryption (FR-015 WP-9), schema enums, RATIONALE trace step |
| `d790d5c` | kavach-api hybrid answers (FR-005) and image analysis (FR-006) |
| `4f2c334` | eval MIXED and IMAGES10 review export |
| `17d713c` | kavach-ui retrieval trace drawer, citations + notices, image analysis screen, e2e specs |
| `29a3551` | security review fixes, rate-limit 429 in route scopes, NFR-1 hybrid + image perf cases |
| (this file) | evidence, escalation, manifest phase record |

## 2. Changed files (LLD section → file)

| LLD | Files |
|---|---|
| FR-005 §5 pipeline branches | `packages/api-core/src/routes/nl-query-routes.ts` (`NlHybridHooks`, ROUTE / RETRIEVE / DOCS_ANSWER, AMB-06 notices, citations in the log entry, trace step `RATIONALE`) |
| FR-005 §4.2 router (D-5.1) | `apps/kavach-api/src/query/router.ts`, `prompts/HYBRID_ROUTER.v1.txt`; `packages/api-core/src/llm/route-call.ts` (`JsonSchemaLite.enums`) |
| FR-005 §4.3–4.5 | `src/query/{hybrid,retrieval,citations,server-messages}.ts`, `prompts/DOCS_ANSWER.v1.txt` |
| FR-005 §4.6 | `src/storage/object-store.ts` (S3/MinIO adapter, SSE AES256, presign ≤ 300 s, key allow-list, no public-endpoint fallback, in-memory store for tests); `/ready` `object_store` (critical) in `src/app.ts` |
| FR-005 §6 | `src/documents/{pdf-text,chunker,ingest,embed-probe}.ts`, `src/routes/{documents.routes,multipart}.ts`, `scripts/{ingest-corpus,reembed-corpus}.ts`; `packages/api-core/src/llm/{embed,errors}.ts` (observed dimension in `LlmUnavailableError.detail`) |
| FR-005 §9 / FR-006 §8 | `scripts/eval.ts` (`--set MIXED`, `--set IMAGES10 --export`), `src/evaluation/{mixed,images10}.ts` |
| FR-006 §4 | `src/images/{policy,sniff,storage-key,analyse,read}.ts`, `prompts/VISION_ANALYSIS.v1.txt`, `src/config.ts` (`parseImagePolicy`) |
| FR-006 §5 | `src/routes/{images,config}.routes.ts`, `src/audit.ts` (`request.auditOutcome` for 422 → DENIED) |
| FR-015 WP-9 | `packages/api-core/src/security/field-encryption.ts`; `src/index.ts` exits without `PII_ENCRYPTION_KEY`, embedding dimension probe |
| FR-006 §10 | `apps/kavach-api/migrations/006_image_fr006.sql` (idempotent; schema 001 already carries the columns) |
| UI (§8 / §7) | `apps/kavach-ui/src/components/RetrievalTrace.tsx`, `components/query/{CitationButton,NoticeBanner}.tsx`, `components/image/{ExternalApiNotice,ImagePicker,ImageResults}.tsx`, `views/ImageAnalysis.{tsx,css}`, `api/{documents,images}.ts`, `analytics.ts`; changed `KavachAnswerCard.tsx`, `QueryConsole.{tsx,css}`, `App.tsx`, `routes.tsx`, `api/query.ts`, `locales/{en,te}.ts` (+76 keys) |
| Tests | `apps/kavach-api/test/{hybrid,documents,retrieval,citations,router,images,image-sniff,vision-gateway}.test.ts`, `test/helpers/{fixtures,image-env}.ts`, `src/__tests__/perf/query-latency.test.ts` (+2 cases); `e2e/tests/kavach/{retrieval-trace,image-analysis}.spec.ts`, `kavach-fixtures.ts` |
| Gates | `scripts/check-licences.mjs` `VERIFIED_LICENCE` (+10 `@napi-rs/canvas-*` platform binaries, MIT verified — escalation E-4.2) |

Dependencies (all registered): `pdfjs-dist ^4.10.38` (DEP-NPM-PDFJS), `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner ~3.1000.0` (DEP-NPM-S3-PRESIGNER, aligned with client-s3 3.1000.0), `@fastify/multipart ^9.4.0` (existing). No new error code, env var or state transition. New routes are all in auth-matrix (AUTH-KAV-DOC-001..003, AUTH-KAV-IMG-001..002, AUTH-KAV-CFG-001); `document.ingest` and `image.analyse` audited.

Requirement-driven changes to existing tests (none weakened, skipped or deleted): `migrate.test.ts` (+006 in the applied list, count 11), `authz-matrix.test.ts` (6 operations join the implemented set; data-needing cells assert "authorised"), `signoff-audit.test.ts` (catalogue + document.ingest / image.analyse), `skeleton.test.ts` (`/ready` gains critical `object_store`), `startup-guard.test.ts` (+ PII key required case; dev start passes a random key), `events.worker.test.ts` TC-009-46 (api mode needs the key), `query.test.ts` (5 prompts synced; TC-004-44 now also asserts the hybrid hook files call only HYBRID_ROUTER / DOCS_ANSWER and never NL_TO_SQL), `nl-query-routes.pipeline.test.ts` + `query.test.ts` (step name `RATIONALE`, contract TraceStep enum — escalation E-4.1).

## 3. Tests run (throwaway containers only; no provider key; stub providers; no real LLM / embedding / vision call)

| Command | Result |
|---|---|
| `npm --workspace apps/kavach-api run test -- hybrid documents retrieval citations router` | 5 files, 46/46 (19 + 12 + 5 + 6 + 4, full-suite run) |
| `npm --workspace apps/kavach-api run test -- images image-sniff vision-gateway` | 3 files, 58/58 (25 + 27 + 6) |
| `npm --workspace apps/kavach-api run test` (full, after all fixes) | 29 files, 662/663 — the one failure is TC-004-58 (P13, operator-blocked SEALED set) |
| `npm --workspace packages/api-core run test` | 10 files, 131/131 |
| `npx playwright test --config=e2e/playwright.kavach.config.ts retrieval-trace image-analysis` (port 57401) | 48/48 (3 projects) |
| full kavach Playwright suite (UI sub-agent run, port 57401) | 192/192 |
| `npm run test:dopams && test:forensic && test:social-media` (test-env on 57410/57411, removed) | 426/426, 440/440, 578/578, `database ready: DB-backed tests will run` ×3 |
| `npm --workspace apps/kavach-api run test:perf -- query-latency` | hybrid+image no-model case ✓ (hybrid p95 3273 ms, image p95 150 ms); both NFR-1 real-gateway cases ✗ `operator input missing`; P13 SQL no-model case 5059 ms vs < 5000 ms under load average 16, re-run alone ✓ 3486 ms |
| `eval -- --set MIXED` / `eval -- --set IMAGES10 --export docs/reviews/` | exit 1 `operator input missing` (set / images absent) |
| `validate.py && check-error-codes apps/kavach-api && check:licences && check-locales && check-i18n-usage` | PASS / 95 literals ok / TG-LICENCE ok / 0 errors / 0 findings |

## 4. Check script — `CHECK_FULL=1 KAVACH_UI_PREVIEW_PORT=57401 bash docs/spec/ap-kavach/pipeline/checks/p14.sh` (run `p14-20261203-163215`)

```text
  ok   apps/kavach-api/src/query/hybrid.ts | retrieval.ts | images/analyse.ts | migrations/006_image_fr006.sql
  ok   packages/api-core/src/security/field-encryption.ts | e2e retrieval-trace.spec.ts | image-analysis.spec.ts
  RED  missing/too-small: apps/kavach-api/eval/sets/mixed.v1.json
  RED  missing/too-small: docs/tests/fixtures/images/manifest.json
  ok   P14-X1 kavach-api hybrid + images
  RED  P14-X2 eval MIXED — [EVAL] operator input missing: the MIXED question set (eval/sets/mixed.v1.json …) is not present
  RED  P14-X3 no docs/reviews/kavach-image-review-*.md
  ok   P14-X4 playwright retrieval-trace + image-analysis
  RED  P14-V perf query-latency
  ok   P14-V contracts + error codes + licences + locales
  ok   P14-UI no px media-query breakpoints (0) / no 100vh (0) / citizen <Field label={t()}> (0)
== RED — P14 not complete ==   exit 1
```

| Criterion | Status | Evidence |
|---|---|---|
| file gate `mixed.v1.json` | RED — operator-blocked (E-2) | never created by the executor |
| file gate `images/manifest.json` | RED — operator-blocked (E-3) | never created by the executor |
| P14-X1 | GREEN | check log `P14-X1.log` |
| P14-X2 | RED — operator-blocked (E-1 key, E-2 corpus + MIXED; SEALED for AMB-05) | runner logic GREEN on synthetic in-memory items (`test/hybrid.test.ts:335-365`) |
| P14-X3 | RED — operator-blocked (E-1, E-3 images + reviewer) | export format GREEN (`test/images.test.ts:400`) |
| P14-X4 | GREEN | 48/48, check log `P14-X4.log` |
| P14-V perf | RED — operator-blocked (NFR-1 real-gateway cases); the P13 SQL no-model case is load-sensitive (5.06 s vs 5 s at load 16; 3.5 s alone) | §3 |
| P14-V contracts/errors/licences/locales | GREEN | §3 |
| P14-UI | GREEN | 0 / 0 / 0 |

## 5. Security review (fresh-context subagent, read-only, diff `b721f11..`; no Critical/High)

| ID | Sev | Finding | Fix / disposition | Verified by |
|---|---|---|---|---|
| (executor, pre-review) | High | Image-borne text could forge the review-export footer (`Total factual errors: 0`) that P14-X3 greps | `mdText` escapes markdown metacharacters and `:`; one line | `test/images.test.ts:400` |
| (executor, pre-review) | Medium | `@fastify/rate-limit` error rethrown by the route-scope error handler → **200** instead of 429 | scopes answer 429 `RATE_LIMITED` (`images.routes.ts`, `documents.routes.ts`) | `test/images.test.ts:292` |
| S-1 | Low | EXIF/GPS metadata travels with the unmasked image | not fixed: stripping changes the sha256 that AT-FR006-07 / TC-006-10 require; residual under UD-001 → escalation E-4.3 | — |
| S-2 | Low | encrypted `storage_key` derivable from plain sha256 + month | not fixed: D-6.9 fixes the key format; → E-4.3 | — |
| S-3 | Low | dedupe race: a failed insert could delete an object a concurrent committed row uses | object removed only when no committed row maps to the key (images, documents) | `test/images.test.ts:236`, TC-006-22, TC-005-28 |
| S-4 | Low | restricted policy drained an unbounded body | drain capped at 10 MiB + 64 KiB, `Connection: close` | TC-006-12/13 (`images.test.ts:336`) |
| S-5 | Low | PDF extraction unbounded on the API thread | caps: 10 M characters, 120 s (+ existing 2000 pages, 25 MiB, eval off) | `documents.test.ts:86` (validation) |
| S-6 | Low | field encryption shares the dopams HKDF salt, no AAD | not fixed: WP-9 mandates the dopams key decoding/format; → E-4.3 | — |
| S-7 | Info | CLI: symlink escape, credentials in sourceUrl | realpath inside the corpus dir; credentials refused | `documents.test.ts:186` |
| S-8 | Info | aborted multipart part → 500 | → 400 `VALIDATION_ERROR` | code (`multipart.ts:54`) |
| S-9 | Info | empty scope path would match every row (`<@ ''`) | empty paths dropped before the read query | `images.test.ts:273` |

Checked and found sound by the reviewer: citations only from server-provided chunks (model chunk ids ignored), router output constrained to the three literals, no `dangerouslySetInnerHTML` / URL sinks in the UI, strict multipart, magic-byte + trailer sniffing, object-key allow-list, presign ≤ 300 s, SSE on every put, SR-IMAGE-READ with bound parameters and one 404 for unknown/forbidden, masking before router / embedding / docs-answer / vision, note never sent, stored answers masked, logs/audit carry ids and codes only, fail-closed object store / policy / key.

## 6. Traceability (test id → file:line)

| Case | Test |
|---|---|
| TC-005-01..05 | `apps/kavach-api/test/hybrid.test.ts:78, 91, 106, 120, 135` |
| TC-005-06 | `test/router.test.ts:24` |
| TC-005-07, -09, -10, -13 | `test/hybrid.test.ts:147, 169, 179, 193` |
| TC-005-08 | `test/citations.test.ts:13` |
| TC-005-11, -12, -14..-17 | `test/hybrid.test.ts:204, 228, 245, 263, 284, 294` |
| TC-005-18 | `test/hybrid.test.ts:306` |
| TC-005-19, -20 | `test/retrieval.test.ts:33, 71` |
| TC-005-21, -22 | P08 (`packages/api-core` embed suite) |
| TC-005-23..-32 | `test/documents.test.ts:239, 58, 74, 86, 108, 121, 137, 186, 148, 172` |
| TC-005-33 | `scripts/eval.ts --set MIXED` (operator-blocked); runner logic `test/hybrid.test.ts:335, 347, 360` |
| TC-005-34 | `test/router.test.ts:58` |
| TC-005-35, TC-006-31 | `src/__tests__/perf/query-latency.test.ts:151` (no-model), `:187` (NFR-1, operator-blocked) |
| TC-006-01..08 | `test/images.test.ts:50, 69, 138, 151, 159, 174, 77, 84` |
| TC-006-09..11, -25, -29 | `test/vision-gateway.test.ts:33, 49, 58, 82, 73` (TC-006-23/-25 adapter level ran in P08) |
| TC-006-12, -13 | `test/images.test.ts:336, 360` |
| TC-006-14..-22 | `test/images.test.ts:98, 202, 264, 273, 182, 292, 302, 106, 217` |
| TC-006-26, -28 | `test/images.test.ts:379, 321` |
| TC-006-27 | `test/image-sniff.test.ts:17` |
| TC-006-30 | `scripts/eval.ts --set IMAGES10` (operator-blocked); format `test/images.test.ts:400` |
| TC-087 / AT-FR015-18 (image part) | `test/images.test.ts:119`, `test/image-sniff.test.ts:57`, `src/__tests__/startup-guard.test.ts` (key required) |
| TC-UI-005-01..06 | `e2e/tests/kavach/retrieval-trace.spec.ts:114, 153, 197, 225, 239, 274` |
| TC-UI-006-01..09 | `e2e/tests/kavach/image-analysis.spec.ts:124, 144, 186, 212, 232, 289, 314, 327, 347` |
| AT-FR005-01..11 | via TC-005-03, -07, -08, -30, -12, -33 (op.), -13, -01, -09, -14/-15, -18 |
| AT-FR005-E01..E03 | TC-UI-005-01..03 |
| AT-FR006-01..18, E01..E05 | via the TC ids in their titles above; AT-FR006-13 = TC-006-30 (human gate, operator-blocked) |

## 7. Operator before_exit inputs

| Input | Available | Effect |
|---|---|---|
| LLM API key (embeddings + chat + vision) | **no** | P14-X2, NFR-1 perf cases, IMAGES10 export |
| Licensed public document corpus (D-DOCS) + MIXED set | **no** | file gate, P14-X2 |
| 10 test images | **no** | file gate, P14-X3 |
| Image-check reviewer | **no** | P14-X3 |

## 8. Remaining risks

- UD-001: images (incl. EXIF/GPS metadata) go unmasked to the cloud vision API under `IMAGE_POLICY=testing`; revisit before production (operator release item). PPB-001 stays open.
- Prompt injection through documents can still steer the router and the wording of a DOCS answer (never its citations, scope or SQL); answers are rendered as text only.
- The REHEARSAL(DOCS) part of the AMB-05 route-accuracy population arrives with FR-007 (E-2).
- The P13 no-model SQL perf assertion is load-sensitive on a shared machine.

## 9. Verification gaps

- No real-provider call (by constraint): MIXED accuracy, route accuracy, IMAGES10 quality and NFR-1 hybrid/image p95 unmeasured.
- Object store exercised through the in-memory adapter and S3 command/presign unit tests; no MinIO container in the suites.
- PDF text extraction verified on generated synthetic PDFs (English, Helvetica); Telugu PDFs await the D-DOCS corpus.
- Telugu copy of 6 UI keys added beyond the handoff (`trace.detail_rows`, `trace.detail_sources`, `image.copy_sha`, `image.sha_copied`, `image.size_kb`, `image.size_mb`) is a draft pending native review; kavach-ui builds its own Drawer/Alert (it does not depend on `@puda/shared`).

## 10. Token accounting

Recorded in `docs/spec/ap-kavach/manifest.json` → `phase_runs.P14` (turn-count fallback estimate).

## 11. Round 2 — conductor decisions AM-006-1..4 and the P15 merge (2026-12-03)

Merge `0b4d3b3` (feat/ap-kavach-p01 incl. P15; conflicts kept both: migrate list/count 006 + 010 → 12, manifest P14 + P15). Commit `0292e24` (AM-006-1..3); AM-006-4 accepted without change.

| Amendment | Implementation | Test |
|---|---|---|
| AM-006-1 metadata-free vision copy | `src/images/strip-metadata.ts` (JPEG APP1/APP13/COM, PNG eXIf/tEXt/iTXt/zTXt/tIME, WebP EXIF/XMP + VP8X flags; no dependency); `analyse.ts` sends the stripped copy, stores the original (sha256 = upload); unwalkable → 422 CONTENT_MISMATCH, never sent | `test/vision-gateway.test.ts` "AM-006-1 …" (JPEG/PNG/WebP with GPS/XMP/IPTC/serial: no marker in the gateway payload; stored object sha = upload) + stripper identity/refusal |
| AM-006-2 random storage key | `src/images/storage-key.ts` (UUID v4, object `images/<uuid>`), `analyse.ts` (one object per upload; failed insert removes it), `object-store.ts` key allow-list | `test/images.test.ts` TC-087 (+ TC-006-21 amended: two rows → two keys), `image-sniff.test.ts` |
| AM-006-3 kavach HKDF + AAD | `packages/api-core/src/security/field-encryption.ts` (salt/info `kavach-field-v1`, AAD `<table>:<column>:<row id>` = `image_upload:storage_key:<image_id>`, id chosen before insert) | `image-sniff.test.ts` (moved row / other column / dopams-style ciphertext / tamper all throw), `images.test.ts` TC-087 (ciphertext moved to another row → not resolved) |

Re-run on a fresh env (`PATH="$PATH:$PWD/.venv-analytics/bin" CHECK_FULL=1 KAVACH_UI_PREVIEW_PORT=57401 bash …/p14.sh`, run `p14-20261203-165443`; analytics venv per P15 evidence §2.10, project package not installed so pip-licenses sees only dependencies): X1 ok, X4 ok, contracts/errors/licences/locales ok, UI ok; RED only file gates mixed.v1.json + images/manifest.json, X2, X3, and perf (only the two NFR-1 real-gateway cases: `operator input missing`; no-model SQL 2.8 s ✓, hybrid 1.96 s ✓, image 20 ms ✓). Full kavach-api suite 680/681 (TC-004-58 operator-blocked); api-core 131/131. Security residuals S-1/S-2/S-6 are now closed by AM-006-1..3.
