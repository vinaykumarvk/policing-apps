# P14 escalation — operator inputs missing; items for the conductor

*Phase P14 (FR-005 hybrid answers with citations + FR-006 image analysis), branch `ap-kavach-p14` (base `b721f11`), 2026-12-03. Executor: phase-executor (Claude Opus 5.5). Evidence: `docs/reviews/ap-kavach-P14-evidence.md`.*

The implementation is complete; every criterion that needs no operator input is GREEN when run (evidence §4). The
session ends here per `escalate_when` because all four `before_exit` operator inputs are absent. No real LLM,
embedding or vision API call was made in this phase (stub providers only); the executor did NOT create the MIXED set,
the D-DOCS corpus, the 10 review images or any reviewer entry.

## E-1 LLM API key (embeddings + chat + vision) — blocks P14-X2, the NFR-1 cases of P14-V perf, the IMAGES10 export

- `OPEN_AI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` are unset in the executor environment.
- Embeddings need OpenAI or Gemini (D-5.9: Anthropic has no embedding API); vision needs openai / claude / gemini as the
  default provider (D-6.10: Ollama is not a vision provider). A single `OPEN_AI_API_KEY` (or `GEMINI_API_KEY`) covers
  all three routes; with `ANTHROPIC_API_KEY` alone retrieval stays unavailable (AMB-06 notices) and MIXED cannot pass.
- **Operator action:** export the key in the driver shell only (never a file). Optional: `LLM_EMBEDDING_MODEL`,
  `LLM_VISION_MODEL`.

## E-2 Licensed public document corpus (D-DOCS) + MIXED set (10) — blocks P14-X2 and the file gate `eval/sets/mixed.v1.json`

- `docs/tests/fixtures/kavach-docs/` and `apps/kavach-api/eval/sets/mixed.v1.json` do not exist.
- D-DOCS: PDFs with a text layer + `manifest.json` = `[{file, title, docType: SOP|POLICE_MANUAL|ACT|JUDGMENT|CIRCULAR|OTHER,
  language: en|te, sourceUrl?, licence}]` — public documents only, `licence` ≥ 3 characters (BR-G1). Ingest with
  `KAVACH_DATABASE_URL=… MINIO_ENDPOINT=… npm --workspace apps/kavach-api run ingest-corpus -- --dir docs/tests/fixtures/kavach-docs`.
- MIXED (LLD FR-005 §9.1): exactly 10 items `{id, language, question, expected_sql, expected_result: {columns, rows,
  orderSensitive, documents: [<sha256 of the expected D-DOCS PDF>]}, expects_docs: true, scope_paths}`, ≥ 3 Telugu,
  built against D-SIM-1K + D-DOCS.
- Route accuracy (AMB-05) also needs the SEALED set (P13 operator input E-2); the runner fails without it. The
  REHEARSAL(DOCS) items join the population when `eval/sets/rehearsal.v1.json` exists (FR-007, later phase); until then
  the run prints that the REHEARSAL set was not in the population — **conductor decision requested** on whether
  P14-X2 may pass on SEALED + MIXED only.
- **Operator action:** `npm --workspace apps/kavach-api run eval -- --set MIXED` (exit 0 ⇔ 10/10, route accuracy ≥ 0.90,
  retrieval-down check holds).

## E-3 Ten test images + image-check reviewer — blocks P14-X3 and the file gate `docs/tests/fixtures/images/manifest.json`

- Images: synthetic / test images only (UD-001: they go UNMASKED to the cloud vision API), JPEG/PNG/WebP
  ≤ 10,485,760 bytes, in `docs/tests/fixtures/images/` with `manifest.json` = `[{file, question, language}]` × 10.
- Run `IMAGE_POLICY=testing PII_ENCRYPTION_KEY=… KAVACH_DATABASE_URL=… MINIO_ENDPOINT=… MINIO_ACCESS_KEY=… MINIO_SECRET_KEY=…
  npm --workspace apps/kavach-api run eval -- --set IMAGES10 --export docs/reviews/` → `docs/reviews/kavach-image-review-<date>.md`
  with empty reviewer cells. The human reviewer fills the per-image error counts, `Reviewer:`, `Date:` and
  `Total factual errors:` (pass = 0, THR-FR006-REVIEW) and commits the file.

## E-4 Items for conductor acceptance (no oracle edited)

1. **Trace step name.** P13 named the rationale step `ANSWER_RATIONALE`; the contract `TraceStep` enum, AT-FR004
   (trace order) and lld/FR-005-tests TC-005-12 say `RATIONALE`. P14 emits `RATIONALE` and updated two P13 assertions
   (`packages/api-core/src/__tests__/nl-query-routes.pipeline.test.ts`, `apps/kavach-api/test/query.test.ts`) to the
   contract name — the same strictness, the contract value.
2. **TG-LICENCE tool entry.** `pdfjs-dist` (DEP-NPM-PDFJS) has the optional dependency `@napi-rs/canvas` (MIT) whose 10
   per-platform binaries npm does not install on macOS, so `license-checker` reported them as unknown. Added them to
   the existing `VERIFIED_LICENCE` map in `scripts/check-licences.mjs` (the same mechanism as the conductor's png-js
   entry), each verified MIT via `npm view @napi-rs/canvas-<platform>@0.1.100 license` and package-lock. Please accept
   or replace with a checker rule.
3. **(RESOLVED by AM-006-1..3, commit 0292e24)** **Security review residuals that the spec fixes** (S-1, S-2, S-6 in the evidence): EXIF/GPS metadata travels with
   the unmasked image (stripping it would change the sha256 that AT-FR006-07/TC-006-10 require to equal the upload);
   the encrypted `storage_key` is derivable from the plain `sha256` + `created_at` columns (D-6.9 fixes the key
   format); `field-encryption.ts` copies the dopams HKDF salt and uses no AAD ("same key decoding and stored format",
   FR-015 WP-9). Amendments requested if these should change; revisit with UD-001 before production.
