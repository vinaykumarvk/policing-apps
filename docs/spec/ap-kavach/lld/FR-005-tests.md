# Test Specification: FR-005 — Hybrid answers
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-005.md` | Suites: TS-FR005-INT-01, TS-FR005-ACC-01, TS-FR005-E2E-01, TS-GW-UNIT-01 (embed part) | Date: 2026-12-02*

Black-box oracle: AT-FR005-01..11, AT-FR005-E01..E03. Environment as `FR-004-tests.md` plus MinIO (`docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db minio minio-init`) and the D-DOCS corpus ingested with `npm --workspace apps/kavach-api run ingest-corpus -- --dir docs/tests/fixtures/kavach-docs`. Integration tests use a stub gateway (router, NL_TO_SQL, RATIONALE, DOCS_ANSWER scripted; EMBEDDING returns deterministic 1536-d vectors = sha256-seeded unit vectors, identical text → identical vector).

```bash
npm --workspace packages/api-core run test -- embed
npm --workspace apps/kavach-api run test -- hybrid documents retrieval citations router     # TS-FR005-INT-01
npm --workspace apps/kavach-api run eval -- --set MIXED --record                          # TS-FR005-ACC-01 (real gateway)
npx playwright test --config=e2e/playwright.kavach.config.ts retrieval-trace             # TS-FR005-E2E-01
```

## Test cases
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-005-01 | Forced route honoured (AT-FR005-08) | Integration | `route: "DOCS"` for a data question | router not called; `route: DOCS`, `routeReason: USER_FORCED`; no NL_TO_SQL call, `sql: null`; query_log route DOCS |
| TC-005-02 | No documents → SQL without LLM | Integration | empty `kavach.document`, route AUTO | `route: SQL`, reason `NO_DOCUMENTS`, router not called |
| TC-005-03 | LLM router decision recorded (AT-FR005-01) | Integration | stub router returns SQL / DOCS / BOTH for three questions | response `route` and query_log `route` equal; `route_reason` starts `LLM: ` |
| TC-005-04 | Router payload inputs | Integration | spy | parts: masked question, DATA list = 10 non-master cctns tables with comments, DOCUMENTS list from `kavach.document`; no masters' code rows |
| TC-005-05 | Router failure → 503 | Integration | stub router throws | 503 `LLM_UNAVAILABLE`; query_log route `SQL`, route_reason `NOT_DECIDED: HYBRID_ROUTER unavailable`, outcome `LLM_UNAVAILABLE` |
| TC-005-06 | Router returns an invalid route twice | Unit | `{route:"WEB"}` ×2 | `LlmUnavailableError` cause BAD_SHAPE |
| TC-005-07 | DOCS answer with citations (AT-FR005-02) | Integration | SOP question; stub DOCS_ANSWER `"Step A [1]. Step B [2]."` with chunkIds of excerpts 1, 2 | citations n=1,2 with documentId, title, page, excerpt (= chunk content ≤ 1200); excerpt text occurs on that page of the fixture PDF (pdf-text of the page) |
| TC-005-08 | Citation clean-up (AT-FR005-03) | Unit | answer markers [3] [1] [9]; LLM citations n=1 (wrong chunkId), n=3, n=5 (uncited); K=6 | output answer markers renumbered [1] [2], [9] removed; citations: old 3 → n1, old 1 → n2 (with provided chunk 1); old 5 dropped |
| TC-005-09 | Uncited DOCS answer replaced (D-5.6) | Integration | stub DOCS_ANSWER `{answer:"Section 303 says…", citations:[]}` | answer = `docs.not_found` (en); citations `[]` |
| TC-005-10 | Zero chunks retrieved | Integration | question with no lexical/vector neighbours above (empty corpus model mismatch) | DOCS_ANSWER not called; `docs.not_found` |
| TC-005-11 | BOTH composition (AT-FR005-06 shape) | Integration | stub router BOTH; NL_TO_SQL count SQL; DOCS_ANSWER `"There were 12 cases [1]. The SOP requires … [1]."` | 200: `sql`, `rows`, `rationale` (from RATIONALE), `answer` = DOCS_ANSWER text, citations ≥ 1; DOCS_ANSWER payload contains `DATABASE FACTS` with masked rows |
| TC-005-12 | Trace order and timing (AT-FR005-05) | Integration | BOTH question | trace steps in order MASK, ROUTE, RETRIEVE, NL_TO_SQL, VALIDATE, EXECUTE, RATIONALE, DOCS_ANSWER (DICTIONARY first); each `durationMs ≥ 0`; ~~Σ durations ≤ `latencyMs`~~ (AM-NFR1-PAR: each step inside the request window; VALIDATE after ROUTE and NL_TO_SQL; RATIONALE and DOCS_ANSWER after EXECUTE; critical-path sum ≤ `latencyMs`); `DOCS_ANSWER.detail.cited` = citation chunkIds |
| TC-005-13 | Pure data question cites nothing (AT-FR005-07) | Integration | route SQL | `citations: []`; answer has no `[n]` |
| TC-005-14 | Retrieval down on BOTH (AMB-06) | Integration | stub EMBEDDING throws | 200, `route: BOTH`, `notices: ["RETRIEVAL_UNAVAILABLE"]`, citations `[]`, SQL answer present; RETRIEVE trace detail `error: RETRIEVAL_UNAVAILABLE`; `GET /api/v1/query/{id}` returns the same notice |
| TC-005-15 | Retrieval down on DOCS (AMB-06) | Integration | stub EMBEDDING throws; DB search error (revoke SELECT on document_chunk in a scratch DB) | 503 `RETRIEVAL_UNAVAILABLE` with `Retry-After: 10`; query_log outcome `ERROR`, reject_reason `RETRIEVAL_UNAVAILABLE` |
| TC-005-16 | DOCS_ANSWER failure on BOTH → whole question 503 | Integration | stub DOCS_ANSWER throws | 503 `LLM_UNAVAILABLE`; no rows/answer in body |
| TC-005-17 | SQL rejected on BOTH | Integration | stub NL_TO_SQL returns `DROP TABLE …` | 422 `QUERY_REJECTED` `NOT_SELECT`; DOCS_ANSWER not called |
| TC-005-18 | PII masked in hybrid payloads (AT-FR005-11) | Integration | D-PII-CANARY persons; BOTH question listing canary accused | router, RATIONALE, DOCS_ANSWER and EMBEDDING payloads contain no canary value |
| TC-005-19 | RRF fusion | Unit | vector ranks [a,b,c], lexical ranks [c,d] | order c, a, b, d (scores 1/61+1/63, 1/61, 1/62, 1/62 → tie b/d by chunkId) |
| TC-005-20 | Stale embedding model | Integration | chunks with `embedding_model='old'`, current `text-embedding-3-small` | vector list empty → lexical only; warning `EMBEDDING_MODEL_STALE` |
| TC-005-21 | Embed contract | Unit | OpenAI and Gemini adapters (recorded fixtures); 65 texts; vector length 768 | correct request bodies (Gemini `outputDimensionality: 1536`); 65 texts → throws (caller must batch ≤ 64); length 768 → BAD_SHAPE |
| TC-005-22 | Provider selection | Unit | default provider claude + `OPEN_AI_API_KEY` set; only claude | OpenAI used; `NO_PROVIDER` |
| TC-005-23 | Start-up dimension probe | Integration | stub embed returns 1024-d | process exits 1 with `FATAL: embedding dimension 1024 ≠ 1536` |
| TC-005-24 | Ingest happy path | Integration | admin, fixture SOP PDF (3 pages) | 201 `Document` with `chunkCount` > 0, `pageCount: 3`; object `documents/<sha>.pdf` exists; every chunk ≤ 1000 chars, `page_no` 1..3, `chunk_no` contiguous from 1; audit `document.ingest` ALLOWED |
| TC-005-25 | Duplicate | Integration | same PDF twice; two concurrent uploads of a new PDF | second → 409 `DOCUMENT_DUPLICATE`; concurrent: one 201, one 409; one document row; object exists |
| TC-005-26 | Ingest validation | Integration | non-PDF bytes named .pdf; 26 MiB; scanned PDF without text; missing licence; unknown docType; extra field | 400 `VALIDATION_ERROR` each; nothing stored (no row, no new object) |
| TC-005-27 | Ingest embedding outage | Integration | stub embed throws | 503 `LLM_UNAVAILABLE`; no row, no object |
| TC-005-28 | Ingest DB failure cleans the new object | Integration | force error on chunk insert (trigger in scratch DB) | 500 `INTERNAL_ERROR`; object removed; no document row |
| TC-005-29 | Ingest auth | Integration | SP, analyst, no session | 403 `FORBIDDEN`, 403 `FORBIDDEN`, 401 |
| TC-005-30 | Corrupted corpus file (AT-FR005-04) | Integration | `ingest-corpus.ts` over D-DOCS incl. the truncated PDF | that file `FAILED VALIDATION_ERROR`, others `OK`; exit 1; no chunk references the failed file |
| TC-005-31 | List documents | Integration | 3 docs, `docType=SOP`, `limit=1` | filtered; keyset pages; `chunkCount` correct; PA and officers allowed |
| TC-005-32 | Excerpt | Integration | valid ids; chunk of another document; random uuid; bad uuid | 200 DocumentExcerpt; 404; 404; 400 |
| TC-005-33 | MIXED 10/10 + route accuracy (AT-FR005-06, AMB-05) | Accuracy | `eval -- --set MIXED --record` (real gateway, D-SIM-1K, D-DOCS) | 10/10 pass; route accuracy ≥ 0.90 over SEALED+MIXED+REHEARSAL(DOCS); `evaluation_run` for `HYBRID_ROUTER@<n>` COMPLETED with `MIXED_BOTH_CITED = 1.0`; exit 0 |
| TC-005-34 | Expected-route derivation | Unit | (expects_docs, expected_sql) = (t, sql), (t, null), (f, sql) | BOTH, DOCS, SQL |
| TC-005-35 | NFR-1 hybrid share of the perf run | Perf | TS-NFR-PERF-01 mix (25 % DOCS/BOTH) on the bundle | p95 of `latency_ms` for DOCS/BOTH ≤ 25 000 |

## UI test scenarios (TS-FR005-E2E-01)
| TC | Page | Action | Expected |
|---|---|---|---|
| TC-UI-005-01 | Citation opens drawer at source (AT-FR005-E01, AC-UX-008) | answer with 2 citations; focus [2], Enter | `role=dialog aria-modal=true`; focus on `#src-2` heading showing title, page, excerpt; Esc closes, focus returns to [2]; URL had `trace=…&source=2`, Back closes |
| TC-UI-005-02 | Bottom sheet on phone (AT-FR005-E02) | 360×640, "View sources and steps" | anchored to bottom, height ≤ 90 dvh, scrollable; route, `<ol>` steps with durations as text, sources; Close ≥ 44 px; footer padding includes safe-area inset |
| TC-UI-005-03 | Rejected trace (AT-FR005-E03) | stub DROP statement | steps end at VALIDATE with "Stopped: Only read-only questions are allowed."; no EXECUTE |
| TC-UI-005-04 | Retrieval notice | API returns notices | info Alert with `query.notice.RETRIEVAL_UNAVAILABLE` above the answer |
| TC-UI-005-05 | Long excerpt | excerpt cut | "Read full excerpt" fetches; skeleton while loading; failure shows `trace.excerpt_error` + Retry; offline disables it |
| TC-UI-005-06 | Telugu | te locale | all drawer strings in Telugu; no overflow at 320 px |

## SQL invariant queries (expected 0)
```sql
SELECT count(*) FROM kavach.document_chunk WHERE length(content) > 1000;
SELECT count(*) FROM kavach.document_chunk c WHERE c.page_no IS NOT NULL AND c.page_no > (SELECT d.page_count FROM kavach.document d WHERE d.document_id = c.document_id);
SELECT count(*) FROM (SELECT document_id, max(chunk_no) m, count(*) n FROM kavach.document_chunk GROUP BY 1) s WHERE m <> n;   -- contiguous chunk_no
SELECT count(*) FROM kavach.document WHERE NOT EXISTS (SELECT 1 FROM kavach.document_chunk c WHERE c.document_id = document.document_id);
-- every stored citation points at an existing chunk
SELECT count(*) FROM kavach.query_log q, jsonb_array_elements(q.citations) c
 WHERE NOT EXISTS (SELECT 1 FROM kavach.document_chunk k WHERE k.chunk_id = (c->>'chunkId')::uuid);
-- citations only on DOCS/BOTH
SELECT count(*) FROM kavach.query_log WHERE route = 'SQL' AND jsonb_array_length(citations) > 0;
```

## Coverage checklist
- [x] Route rule all three branches (forced, no documents, LLM) — 01..03
- [x] Every code: RETRIEVAL_UNAVAILABLE (15), LLM_UNAVAILABLE (05, 16, 27), QUERY_REJECTED (17), DOCUMENT_DUPLICATE (25), VALIDATION_ERROR (26, 32), FORBIDDEN (29), NOT_FOUND (32), INTERNAL_ERROR (28), 401 (29)
- [x] AMB-06 both branches — 14, 15
- [x] Masking — 18
- [x] Accuracy thresholds — 33
- [x] Concurrency (duplicate ingest) — 25

## Amendment AM-NFR1-PAR test cases (unit, `packages/api-core/src/__tests__/nl-query-parallel.test.ts`; fake provider = real gateway over a per-use-case delayed, abort-aware fetch stub)

| ID | Title | Expected |
|---|---|---|
| TC-005-PAR-01 | AUTO → BOTH speculation | NL_TO_SQL and RETRIEVE start before HYBRID_ROUTER ends; both used; logical trace order; `speculative.discarded = []`; latency ≈ critical path |
| TC-005-PAR-02 | AUTO → SQL | speculative NL_TO_SQL used; retrieval discarded (`running`/`completed`), no RETRIEVE step, no EMBEDDING in `promptVersion`; no wait for the retrieval |
| TC-005-PAR-03 | AUTO → DOCS | in-flight NL_TO_SQL aborted (`aborted`), never validated / executed; `sql_text` null; prediction row `{aborted:true}`, `fallback_used` false |
| TC-005-PAR-04/05 | Router failure (before / after the speculative SQL returned) | 503; query_log has no SQL, rows, answer, citations, NL_TO_SQL / RETRIEVE steps; `promptVersion = HYBRID_ROUTER@1`; discarded states recorded |
| TC-005-PAR-06 | Invalid speculative SQL on route SQL | VALIDATE runs after ROUTE, 422, EXECUTE not called |
| TC-005-PAR-07 | Speculative NL_TO_SQL failure | ignored on DOCS (`failed` discarded); 503 `NL_TO_SQL` on SQL |
| TC-005-PAR-08..11 | Start only what is needed | forced DOCS: no NL_TO_SQL, no cue; forced SQL: no retrieval; forced BOTH: both start together, no speculation; NO_DOCUMENTS: no retrieval |
| TC-005-PAR-12..15 | Concurrent finish | DOCS_ANSWER starts with RATIONALE (masked facts); RATIONALE failure aborts DOCS_ANSWER (discarded) → 503 ANSWER_RATIONALE; DOCS_ANSWER failure → 503 DOCS_ANSWER; retrieval down → notice, no DOCS_ANSWER |
| TC-005-PAR-16 | Masking | on SQL / DOCS / BOTH every provider payload (the aborted speculative NL_TO_SQL included) has no question or excerpt canary; retrieval receives the masked question |
| TC-005-PAR-17 | parallelHybrid false | strictly serial calls, no `speculative` field |
| TC-005-PAR-18..20 | Gateway abort | `LlmCallAbortedError` (not LLM_UNAVAILABLE), no retry, masked request, prediction row `{aborted}`; pre-aborted → no call, no row; 8 aborts do not open the circuit |
