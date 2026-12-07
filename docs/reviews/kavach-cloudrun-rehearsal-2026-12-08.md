# Cloud Run deploy — rehearsal on a production clone (2026-12-08)

Runbook: `deploy/kavach-cloudrun/RUNBOOK.md` §2. The clone `policing-db-v2-rehearsal` was made from `policing-db-v2` and deleted afterwards. Migrations were run from `main` (`1acb19a`). Credentials came from Secret Manager into env vars only; a leak scan of all logs was clean.

| App | Migrations applied | Row counts before → after | Notes |
|---|---|---|---|
| platform | 005_platform_totp_last_step, 006_hierarchy_parent_level | — | seed: 1374 hierarchy nodes upserted, 7 app_registry entries synchronised |
| dopams | 15 (064–069 + ai-signoff 001–004 + grants) | identity_document 10, bank_account 34, organization_unit 3, alert 45, audit_event 808: unchanged | hierarchy backfill: units DIST-1, DIST-2, HQ unmapped |
| forensic | 12 | organization_unit 0, audit_event 46: unchanged | — |
| social-media | 15 (067–072 + ai-signoff) | sm_alert 61, organization_unit 12: unchanged; llm_system_prompt 7 → 9 (seeded prompts) | hierarchy backfill: all 12 units unmapped |

DOPAMS PII backfill (skill §6b), run for real on the clone: 7 identity_document, 34 bank_account and 20 subject_profile rows were encrypted, with no conflicts. A dry run afterwards showed 0 pending.

**Finding for the live window:** the hierarchy backfill could not map 3 DOPAMS units and all 12 social-media units to the platform hierarchy. Until those units have a `hierarchy_path`, an AI output in them can only be signed by a state-level signer (FR-012-legacy §6 step 3; kit-6 item 4). Map these units, or name state-level signers, before AI sign-off is used in those apps.

Images built from `main` + `.gcloudignore` (`ca91b1a`):
- kavach-api `sha256:aed608739f2f…`
- kavach-ui `sha256:815eae4fa00f…` (with the pinned basemap)
- kavach-analytics `sha256:7e36b5a5ea05…`
- cctns-simulator `sha256:3c8a2480356b…`
