# Test Specification: FR-006 — Image analysis
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-006.md` | Suites: TS-FR006-INT-01, TS-FR006-HUMAN-01, TS-FR006-E2E-01, TS-GW-UNIT-01 (vision part) | Date: 2026-12-02*

Black-box oracle: AT-FR006-01..17, AT-FR006-E01..E05. Environment: `docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db minio minio-init`; kavach migrations incl. `006`; `IMAGE_POLICY=testing` unless stated. Integration tests use a stub gateway whose `vision()` records the outbound provider payload (adapter level, so image bytes and text parts are captured) and returns scripted JSON or throws. Fixtures: D-IMG (`docs/tests/fixtures/images/`), generated edge files under `apps/kavach-api/test/fixtures/images/` (exactly 10,000,000-byte JPEG, exactly 10,485,760-byte PNG, 10,485,761-byte JPEG, 0-byte file, GIF, PDF renamed `.jpg`, JPEG truncated by 100 bytes, WebP with a wrong RIFF size).

```bash
npm --workspace packages/api-core run test -- vision
npm --workspace apps/kavach-api run test -- images image-sniff vision-gateway         # TS-FR006-INT-01
npm --workspace apps/kavach-api run eval -- --set IMAGES10 --export docs/reviews/     # TS-FR006-HUMAN-01 (real vision model)
npx playwright test --config=e2e/playwright.kavach.config.ts image-analysis          # TS-FR006-E2E-01
```

## Test cases
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-006-01 | JPEG with question (AT-FR006-01) | Integration | P-AN-GNT, plate image, "What vehicles are visible?"; stub returns objects incl. VEHICLE and plate | 201 `ImageAnalysis`: `result.description`, `objects[].category` ∈ enum, `text`, `plates` non-empty, `answer`; `visionRoute: VISION_ANALYSIS`, `externalApiNotice: true`, `imagePolicy: testing`, `imageUrl` presigned (expires ≤ 300 s) |
| TC-006-02 | PNG and WebP (AT-FR006-02) | Integration | one of each | 201 each; `mimeType` = detected type |
| TC-006-03 | Size boundaries (AT-FR006-03, AMB-07) | Integration | 10,000,000 B; 10,485,760 B; 10,485,761 B; 10.1 MB | first two 201; last two 422 `IMAGE_REJECTED` reason `TOO_LARGE`; for rejects: no row, no new object, 0 vision calls |
| TC-006-04 | GIF (AT-FR006-04) | Integration | `.gif`, `image/gif` | 422 reason `UNSUPPORTED_TYPE`; nothing stored; 0 vision calls |
| TC-006-05 | Content mismatch (AT-FR006-05) | Integration | PDF renamed `.jpg` with `image/jpeg`; truncated JPEG; WebP bad RIFF size | 422 reason `CONTENT_MISMATCH` each; never 500; nothing stored |
| TC-006-06 | Empty file (AT-FR006-06) | Integration | 0 bytes | 422 reason `EMPTY_FILE` |
| TC-006-07 | Declared type differs but bytes valid | Integration | PNG bytes sent as `image/jpeg` | 201, stored `mime_type = image/png` |
| TC-006-08 | Record fields (AT-FR006-07) | Integration | upload with note "synthetic test scene"; second without note; compute sha256 locally | row: `sha256` = local hash, `user_id` = uploader, `vision_route = 'VISION_ANALYSIS@1'`, `vision_model` set, `provenance_note` stored / NULL, `image_policy = 'testing'`, `uploader_scope_paths` = session scope; GET returns the same `sha256` |
| TC-006-09 | Only the vision API, via the gateway (AT-FR006-08) | Integration | EGRESS-LOG stand-in: HTTP interceptor on the process | exactly one outbound provider request per upload, matching a `model_prediction_log` row with `use_case = 'VISION_ANALYSIS'` and prompt version |
| TC-006-10 | Image sent unmasked (AT-FR006-09, UD-001) | Integration | capture adapter payload; decode base64 | sha256 of decoded bytes = upload sha256 |
| TC-006-11 | Text masked, note never sent (AT-FR006-10) | Integration | question with canary phone + Aadhaar-like; note with canary name | captured text parts contain `[PHONE_1]`, `[AADHAAR_1]`, no canary value; note text absent from the payload; HTTP `answer` restores the phone for the uploader |
| TC-006-12 | Policy switch (AT-FR006-11, AMB-08) | Integration | restart with `IMAGE_POLICY=restricted`; then `IMAGE_POLICY=open` | restricted: valid JPEG → 403 `IMAGE_POLICY_RESTRICTED`, 0 vision calls, no row/object, audit DENIED; `GET /api/v1/kavach/config` `uploadsAllowed:false`; `open` → process exits 1 with `FATAL: IMAGE_POLICY must be testing or restricted` |
| TC-006-13 | Policy checked before the body | Integration | restricted + 11 MB GIF | 403 `IMAGE_POLICY_RESTRICTED` (not 422) |
| TC-006-14 | Any subject accepted under testing (AT-FR006-12) | Integration | D-IMG images incl. faces, weapon, drug packet | all 201; no content-based refusal |
| TC-006-15 | Vision failure (AT-FR006-14, Q-016) | Integration | stub vision throws (timeout, 5xx, unparseable ×2) | 503 `LLM_UNAVAILABLE` with `Retry-After: 5`; no row, no object; retry after removing the fault → 201 |
| TC-006-16 | Auth (AT-FR006-15) | Integration | POST/GET without session; POST as P-ADMIN | 401, 401, 403 `FORBIDDEN` |
| TC-006-17 | Read rule (AMB-09) | Integration | P-AN-GNT uploads (scope Guntur); readers: uploader; P-SP-GNT; P-IG-R1; P-DGP; P-SP-KRS; P-SHO-PS1 (below the uploader's node); uploader moved to Krishna after upload (new session) | 200, 200, 200, 200, 404, 404; the moved uploader still reads own (user_id match) and P-SP-GNT still reads it (paths stored at upload time) |
| TC-006-18 | Multipart validation | Integration | no file; two files; field `foo`; question 1001 chars; language `hi` | 400 `VALIDATION_ERROR` each; nothing stored |
| TC-006-19 | Rate limit | Integration | 21 uploads / 60 s | 21st → 429 `RATE_LIMITED` |
| TC-006-20 | Audit (AT-FR006-16) | Integration | one accepted, one rejected | `audit_event` action `image.analyse`: ALLOWED with `{imageId, sha256}`; DENIED with `{reason, sha256}`; `scope_paths` = uploader scope; no bytes/question/note in detail |
| TC-006-21 | Same bytes twice | Integration | identical JPEG by two users | two rows, one object (same key); both readable by their uploaders |
| TC-006-22 | DB insert fails after put | Integration | revoke INSERT on image_upload in a scratch DB | 500 `INTERNAL_ERROR`; new object removed; pre-existing object (same bytes uploaded earlier) kept |
| TC-006-23 | Vision adapter formats | Unit | OpenAI / Claude / Gemini adapters with a 1×1 PNG | bodies match §4.3 exactly (data URL / base64 source / inline_data); Ollama → `NO_PROVIDER` |
| TC-006-24 | Result normalisation | Unit | `category: "GUN"`, `confidence: 1.4`, `box: [0,0,2,1]`, plates `" ap 00  ab 1234 "`, text `[1, "STOP"]` | category OTHER; confidence omitted; box omitted; plate `AP 00 AB 1234`; text `["STOP"]` |
| TC-006-25 | Policy guard in the gateway | Unit | `vision({imagePolicy: "restricted"})` | throws `VISION_POLICY_BLOCKED` (no adapter call) |
| TC-006-26 | Config endpoint | Integration | testing + `LLM_VISION_MODEL=gpt-4o` | 200 `{imagePolicy:"testing", visionModel:"gpt-4o", visionRoute:"VISION_ANALYSIS", maxImageBytes:10485760, acceptedMimeTypes:[3], uploadsAllowed:true}`, `Cache-Control: private, max-age=300`; P-ADMIN allowed; no session → 401 |
| TC-006-27 | Sniffer table | Unit | each D-6.3 case incl. trailing bytes after `FF D9` | as D-6.3 (trailing `00` padding after the JPEG EOI accepted; any other trailing bytes → `CONTENT_MISMATCH`) |
| TC-006-28 | Stored answer masked | Integration | question with canary phone, stub answer echoes `[PHONE_1]` | HTTP answer shows the phone; `image_upload.result->>'answer'` contains `[PHONE_1]`; GET returns the masked form |
| TC-006-29 | Telugu | Integration | `language: te` | prompt rendered with Telugu `language_name`; answer returned as given |
| TC-006-30 | Human gate (AT-FR006-13, THR-FR006-REVIEW) | Human | `eval -- --set IMAGES10 --export docs/reviews/` | review file with 10 sections; reviewer records 0 factual errors, name and date; committed |
| TC-006-31 | NFR-1 image share | Perf | TS-NFR-PERF-01 15 % image mix | p95 `totalMs` ≤ 25 000 |

## UI test scenarios (TS-FR006-E2E-01)
| TC | Page | Action | Expected |
|---|---|---|---|
| TC-UI-006-01 | Notice first (AT-FR006-E01, AC-UX-009) | open `#/images` | notice visible before any file is chosen, names the model from config, precedes upload buttons in DOM order, `role=note`, no close control |
| TC-UI-006-02 | Phone capture + preview (AT-FR006-E02) | 360×640; tall image | `input[accept="image/jpeg,image/png,image/webp"][capture]` behind a ≥ 44 px "Take photo" button; preview height ≤ 0.70 × viewport; Analyse in sticky bar, 48 px high, full width, safe-area padding |
| TC-UI-006-03 | Client-side size check (AT-FR006-E03, AC-UX-010) | choose 11 MB file | `image.reason.TOO_LARGE` under the control; 0 requests to `/api/v1/images` |
| TC-UI-006-04 | Server mismatch | renamed PDF; Analyse | alert with `image.reason.CONTENT_MISMATCH` and "Nothing was stored." |
| TC-UI-006-05 | Results (AT-FR006-E04, AC-UX-011) | Analyse | description, answer, objects grouped with confidence word + %, text, plates monospace, SHA-256 prefix, model; focus on Results heading |
| TC-UI-006-06 | Failure keeps form (AT-FR006-E05) | stub 503 then 201 | alert; preview, question and note still filled; Try again → results |
| TC-UI-006-07 | Restricted | config `uploadsAllowed:false` | `image.restricted_disabled` notice; Take photo, Choose file, Analyse disabled |
| TC-UI-006-08 | Offline | `setOffline(true)` | upload and Analyse disabled with offline text; previous results readable |
| TC-UI-006-09 | Telugu, 320 px | te locale | no horizontal scroll; all labels Telugu |

## SQL invariant queries (expected 0)
```sql
SELECT count(*) FROM kavach.image_upload WHERE sha256 !~ '^[0-9a-f]{64}$';
SELECT count(*) FROM kavach.image_upload WHERE image_policy <> 'testing';            -- restricted never stores
SELECT count(*) FROM kavach.image_upload WHERE result IS NULL OR vision_route IS NULL OR vision_model IS NULL;
SELECT count(*) FROM kavach.image_upload WHERE vision_route !~ '^VISION_ANALYSIS@[0-9]+$';
SELECT count(*) FROM kavach.image_upload WHERE NOT (result ? 'description' AND result ? 'objects' AND result ? 'text' AND result ? 'plates');
```
Object-store invariant (test helper): every `storage_key` of a row exists in the images bucket; no object exists without a row after a test that only produced rejections.

## Coverage checklist
- [x] All IMAGE_REJECTED reasons — 03..06
- [x] IMAGE_POLICY_RESTRICTED + start-up validation — 12, 13
- [x] LLM_UNAVAILABLE, VALIDATION_ERROR, FORBIDDEN, NOT_FOUND, RATE_LIMITED, INTERNAL_ERROR, 401 — 15..19, 22
- [x] Masking + unmasked image exception — 10, 11, 28
- [x] AMB-09 read rule incl. posting change — 17
- [x] Human gate — 30
