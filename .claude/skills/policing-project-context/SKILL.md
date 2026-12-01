---
name: policing-project-context
description: Repo-scoped project context for policing-apps — which app lives where, the AP KAVACH programme decisions (LLM via APIs only, open-source-only outside software, interfaces as contract-faithful simulators, synthetic data only), and which policing-* override skill applies to which generic ai-dev-pipeline skill. Load it before any feature, review, planning, requirements, deployment or AI/LLM work in this repo; its rules override the generic pipeline skills.
user_invocable: false
---

# policing-apps — project context

This repo runs the ai-dev-pipeline skills (generic, synced from GitHub `vinaykumarvk/ai-dev-pipeline`). Generic skills defer to repo-scoped `policing-*` skills. This skill holds the project-wide facts and rules; the others hold area detail.

## Override map

| Generic skill(s) | Repo override |
|---|---|
| all | `policing-project-context` (this skill) |
| deploy-app, project-config-init | `policing-deploy` + `project.config.yaml` |
| local-deployment | `policing-local-dev` + `project.config.yaml` |
| ui-review, vibe-coding-guardrails, uiux-designer | `policing-ui-conventions` + root `CLAUDE.md` |
| brd-coverage, test-case-generator, full-review, quality-review, sanity-check, security-review, infra-review | `policing-review-context` |

Do not edit the generic skills to add project detail — put it in the override, so upstream syncs stay a plain copy.

## Where the code lives

| Area | Location | Stack |
|---|---|---|
| PUDA workflow apps (separate product, same repo; **never deployed from this repo** — deployed from the PUDA repo) | `apps/api`, `apps/citizen`, `apps/officer`, `packages/workflow-engine`, `service-packs/` | Fastify + React/Vite |
| DOPAMS (narcotics intelligence) | `apps/dopams-api`, `apps/dopams-ui` | Fastify + React/Vite, PostgreSQL |
| Forensic | `apps/forensic-api`, `apps/forensic-ui` | same |
| Social Media monitoring | `apps/social-media-api`, `apps/social-media-ui` | same |
| Platform shell, SSO gateway, launch tokens | `apps/platform-api` (`src/auth/gateway.ts`, `launch-routes.ts`), `apps/platform-web` | same |
| Shared packages | `packages/api-core` (LLM provider `src/llm/llm-provider.ts`, NL→SQL `src/routes/nl-query-routes.ts`), `packages/api-integrations` (connector framework `src/connectors/`), `packages/authz`, `packages/audit-ledger`, `packages/shared` | TypeScript |
| IQW (complaints / investigation quality) | separate repo GitHub `vinaykumarvk/compliant-parser`; only an auth adapter here in `domains/iqw-api` | Python FastAPI |
| Knowledge / Case-history (RAG) | separate repo GitHub `vinaykumarvk/Generic-RAG-app`, deployed as Cloud Run `police-cases-kb` (+`-api`, `-worker`) in GCP project `policing-apps`, served at puda-kbase.adssoftek.com; stub in `domains/knowledge` | Fastify + Python worker |

Requirements: policing BRDs in `docs/policing_apps_brd/`; PUDA BRDs are the `BRD_*.md` files at repo root. Integration plan and specs: `docs/spec/`.

## AP KAVACH programme rules (decided 2026-12-01)

The policing apps are being extended to cover the AP Police "AP KAVACH" RFP. Gap analysis and remediation plan live in the Claude doc "AP KAVACH RFP vs Policing Apps — Capability Comparison" (tabs: Comparison, Remediation plan). Features are built whether or not the bid proceeds.

1. **LLMs via APIs only.** Every AI call goes through the shared gateway (`packages/api-core/src/llm/llm-provider.ts`, extended with named routes per use case). No app imports a provider SDK directly. On-prem models are deferred — never add an on-prem/self-hosted model path without the user asking.
2. **Synthetic and public data only.** RFP 4.5/4.13 forbid real AP data leaving the premises, so cloud LLM calls must only ever see synthetic or public data. Mask personal data before every call (pattern: IQW `privacy.py`). Never wire real police data to a cloud API.
3. **Every AI use case has an evaluation set** (labelled English + Telugu examples) and is logged: prompt version, model, input hash, output, officer correction.
4. **Human sign-off.** Any AI output that could support an adverse action (risk flag, suspect link, charge-sheet draft, legal-section suggestion) needs a recorded officer decision before use — no auto-populated or backdated sign-off (RFP Responsible-AI annex).
5. **Open-source only for outside software.** OSI-approved licences; GPL components (e.g. GeoServer, PostGIS) run as separate services, never linked into our code. The CCTNS simulator uses PostgreSQL with an Oracle-style schema (user decision; Oracle Database Free is not open source). Default choices: PostGIS/GeoServer/MapLibre, Apache Kafka, scikit-learn/statsmodels/Prophet, MLflow/Evidently/Fairlearn, PaddleOCR/Tesseract, IndicTrans2, ALEAPP/iLEAPP. Bhashini and cloud LLM/vision/speech APIs are allowed as APIs.
6. **External interfaces stay simulators.** CCTNS, ICJS, Vahan, Sarathi, NAPIX, APCOPS, Shakti, telecom/bank replies: build each contract-first (OpenAPI or DDL in the repo) behind `packages/api-integrations` with a per-connector `mode: simulator | real`; match real auth, paging, errors and latency; seed deterministic synthetic AP data (Telugu + English); write contract tests that would run unchanged against the real endpoint. No official interface docs or department data will be provided — fidelity comes from public specs (NCRB IIF forms, Parivahan/API Setu, NAPIX docs).
7. **Languages.** Policing UIs ship English + Telugu (`te`) at minimum; PUDA citizen/officer apps are en/hi/pa (see `CLAUDE.md` bilingual rules).

## Platform SSO rules

- A launch token maps to a local user by **exact username only**. Never add a fallback account; an unmatched platform user gets 403. Pilot users are seeded in each app's `scripts/seed.ts`.
- Tokens are single-use: nonce `n` recorded in `sso_launch_nonce`. SPA apps get the token in the URL fragment (`#sso=`), never the query string.

## Personal data

- DOPAMS encrypts Aadhaar, PAN and bank account numbers at field level (`src/services/pii-field.ts`): new code that stores or reads these must use `protectIdentityDoc` / `protectBankAccount` / `encryptIdentifiers` / `encryptBankDetails` and `decryptSubjectRow` / `decryptValue`, and look up by `identityLookupKey`, never by plaintext. Graph labels and extracted entities show only the last four characters.
- Free text (lead details, post content) is not field-encrypted.

## Honesty rules for this repo

Several app docs claim more than the code delivers (real connectors, OCR, "AI" classification that is keyword rules). When reporting status, judge by code, label rule-based logic as rules, stubs as stubs, and synthetic-data metrics as synthetic.
