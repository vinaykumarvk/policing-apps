# AP KAVACH evaluation environment: escalations

Date: 2026-12-05. Branch: `ap-kavach-evalenv`, based on `feat/ap-kavach-p01` @ 6542920.
Context: building `docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh`, the throwaway environment for the real-gateway
evaluations (P13, P14 and P17). No production code, prompt or eval set was changed. The SEALED and MIXED evaluations were
not run.

## E-1 (blocking for P14-X2 / P17 MIXED): the D-DOCS ingest fails on 3 of the 11 PDFs (U+0000 in the extracted text)

**Observed.** I ran `ingest-corpus.ts --dir docs/tests/fixtures/kavach-docs` (runtime login `kavach_api`, MinIO, real
`gemini-embedding-001` embeddings). The result was `[INGEST] ok 8, duplicate 0, failed 3`:

```
FAILED INTERNAL_ERROR error (wp-dowry-system-in-india.pdf)
FAILED INTERNAL_ERROR error (te-wp-varakatnam.pdf)
FAILED INTERNAL_ERROR error (te-wp-gruha-himsa.pdf)
```

The embedding calls succeeded. The failure comes after them, at the database insert.

**Cause.** These are reproducible checks, using only the repo's code and a throwaway DB:
- `extractPdfText()` (`apps/kavach-api/src/documents/pdf-text.ts`) returns U+0000 characters for these files:
  - wp-dowry-system-in-india.pdf: 1
  - te-wp-varakatnam.pdf: 231
  - te-wp-gruha-himsa.pdf: 407
  - wp-pocso-act-2012.pdf (control): 0

  This is the Telugu-glyph mapping defect the evalsets author recorded as N-7. The English dowry article has one
  Telugu/Indic fragment.
- PostgreSQL rejects any `text` value that contains U+0000. Binding `"వరకట\u0000ం"` as `$1::text` fails with
  `22021 invalid byte sequence for encoding "UTF8": 0x00`. The `kavach.document_chunk.content` INSERT in
  `src/documents/ingest.ts` therefore fails, and the CLI reports it as `INTERNAL_ERROR`. The message is only `error`,
  because `ingest-corpus.ts` prints `err.name`, and node-pg names its errors "error".

**Impact.**
- The corpus has 8 of 11 documents, not 11.
- MIXED **M-08** names two expected documents, `e27f097f962f…` (te-wp-gruha-himsa) and `35374c864a3c…`
  (wp-dowry-system-in-india). Neither can be ingested.
- MIXED **M-09** names only `35374c864a3c…` (wp-dowry), which cannot be ingested.
- So THR-FR005-MIXED (10/10) cannot be met until the defect is fixed. A recorded MIXED run (P17) would record the
  depressed value.
- N-7 said "no MIXED item depends only on a Telugu PDF". That still holds, but the English fallback for M-08 has the same
  defect.

**Not done (by rule).** I made no product fix. I did not sanitise or rebuild the fixture PDFs, and I added no workaround
in the environment. `eval-env.sh up` reports the product's own ingest outcome as a loud WARNING and continues, because
SEALED does not need the corpus. It still stops on environment faults: embedding service unavailable, a CLI crash, or an
empty corpus.

**Suggested fix (code owner).**
1. Remove U+0000 from the extracted page text before chunking, in `pdf-text.ts` or the chunker. Replacing it with
   U+FFFD would keep the character offsets.
2. Have `ingest-corpus.ts` print the error code, not `err.name`.
3. Longer term (N-7): Telugu-safe extraction, such as an OCR fallback or a PDF producer with ToUnicode maps.

After the fix, `eval-env.sh up` should report `corpus: 11/11 documents`.

## E-2 (non-blocking, informational): LLD vs CLI surface for the loader / runner

- LLD FR-004 §13.2 lists `load-eval-sets.ts --set <SEALED|MIXED|SCOPE_ESCAPE|REHEARSAL|ALT_SCHEMA>` and says it then
  "runs FR-013 register-eval-sets logic for SEALED/MIXED". The script accepts SEALED, SCOPE_ESCAPE and MIXED only, and it
  does not register. REHEARSAL and ALT_SCHEMA load through `rehearsal.ts load-set`.
  - eval-env does what `deploy/kavach-demo/install.sh` step 7g does: it loads SEALED and MIXED, then runs
    `register-eval-sets.ts`.
  - The registered hashes equal the evalsets evidence: `llm-sealed` v1 `6385a783…0fc81` and `llm-mixed` v1
    `78bb904b…486f4`.
  - The loader round-trip (N-1) reported "loaded and verified" for both sets.
- `scripts/eval.ts` has no `--set REHEARSAL` or `--set ALT_SCHEMA`. They are rehearsal-CLI sets, which need the running
  bundle and SSO. In addition, `rehearsal.v1.json` is still `status: draft` with `expected: null`. The environment smoke
  therefore ran REHEARSAL items through the runner's own `runSealed()`, using in-memory expected results from
  `computeExpected()`. No file was written.

## E-3 (non-blocking, handled in the environment): `martin_rt` is not pre-created by `deploy/db-roles/bootstrap.sql`

`apps/kavach-api/scripts/bootstrap-roles.sql`, applied as the NOCREATEROLE migrator, runs `CREATE ROLE martin_rt` and
fails with "permission denied to create role" when the role does not already exist. In the demo bundle,
`bundle-init --phase databases` pre-creates every KAVACH_GROUPS role and grants it to the migrator WITH ADMIN OPTION.
eval-env does the same for `martin_rt` as the superuser. A DBA-path deployment (bootstrap.sql only) would hit the same
error if it applied scripts/bootstrap-roles.sql.
