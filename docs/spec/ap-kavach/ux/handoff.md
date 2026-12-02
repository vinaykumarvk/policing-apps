# AP KAVACH Phase 0 + 1 — UX/UI design handoff

Version 1.0 · 2026-12-02 · feature-life-cycle UX/UI track, full path, Level 3 (visual + developer handoff).
Machine-readable twin: `developer_handoff.json` (schema `.claude/skills/uiux-designer/templates/developer_handoff.schema.json`, validated with `scripts/validate_handoff.py`).
Inputs: `requirements.md` v1.6, `architecture.md` v1.0, `data-model/DATA_MODEL.md` v1.2, `contracts/{api.openapi,error-taxonomy,auth-matrix,state-machines}.yaml`, existing UI in `apps/dopams-ui`, `apps/platform-web`, `apps/forensic-ui`, `packages/shared`, `packages/nl-assistant`. Repo rules: root `CLAUDE.md` (mobile-first §1-15) and `.claude/skills/policing-ui-conventions`.

## 1. Executive summary

- **One product family, not a new look.** kavach-ui reuses the dopams-ui design system (Manrope, blue brand, state colours, 15 themes) and shell (sidebar ≥ 48rem, bottom nav + drawer below), `@puda/shared` components and `@puda/nl-assistant` query components. Officers already use DOPAMS, Forensic and Social Media; KAVACH should feel like the same system. The only token proposal is a Telugu fallback font (Q-010).
- **Role-shaped navigation.** Each role sees only what the auth matrix allows. Analysts get Ask / Images / Evaluation; administrators get Evaluation; officers get a dashboard-first app whose home is their own node.
- **Trust is visible.** Every answer shows the SQL that ran, the rows used, a rationale written after execution, and a trace drawer with sources. Every derived metric carries a *Synthetic data* label. When analytics is down, maps and charts say so and show when they were last computed.
- **Sign-off is deliberate and defensible.** No decision is preselected. The basis is required, and live guidance helps the officer meet the rule. The button label states the consequence. Officers who cannot sign (they requested it, their rank is too low, or it is outside their jurisdiction) are told why before they type anything. Write failures never lose the officer's text.
- **Mobile first.** Bottom sheets replace modals, sticky safe-area action bars keep the primary action visible, tables become cards below 48rem, the image preview is capped at 70dvh, and every map has a list view.

## 2. Scope, assumptions, open questions

Screens in scope (17): SCR-001 KAVACH shell and SSO entry, SCR-002 Query console, SCR-003 Retrieval trace drawer, SCR-004 Image analysis, SCR-005 Crime map, SCR-006 Alert rules, SCR-007 Alerts, SCR-008 Role dashboard (State / Range / District / Sub-division / Circle / Station), SCR-009 Sign-off queue (cross-app), SCR-010 Sign-off detail and decision, SCR-011 Patrol and resource recommendations, SCR-012 Model evaluation, SCR-013 Posting editor (platform-web), SCR-014 Language switcher (platform-web and kavach-ui headers), SCR-015 Forensic case detail — legal-mapping approve/reject, SCR-016 Domain-app Login -> platform sign-in redirect (DOPAMS, Forensic, Social Media), SCR-017 Existing approval screens retrofit (DOPAMS EscalationQueue, Social Media AlertDetail) — inferred.

### Assumptions
| ID | Assumption | Impact if wrong |
|---|---|---|
| A-001 | kavach-ui copies apps/dopams-ui/src/design-system.css (most complete copy, already serving te) and the dopams-ui shell pattern; no new token system. | If another copy is chosen, drift fixes are needed first (policing-ui-conventions §4). |
| A-002 | kavach-ui locales are en + te only (BR-G5: hi/pa only where an app already ships them); domain-app changes add keys to en, hi, pa, te. | Adding hi/pa to kavach-ui later is additive. |
| A-003 | The Bilingual stacked-label contract is citizen-only; kavach-ui and platform-web use t() labels (policing-ui-conventions §3.1). | None for officers; a Bilingual mode could be added later. |
| A-004 | Session (GET /auth/me) exposes roles, rankLevel and scopePaths, so the UI can hide nav items and pre-check sign-off eligibility; the server stays authoritative. | Without rankLevel the UI cannot pre-empt AI_SIGNOFF_RANK and will show it after submit. |
| A-005 | Analytics events are written to the existing structured logs / audit trail, never to a third-party analytics service, and never carry question text, basis text, image data or PII. | Telemetry design is a Stage 6 concern. |
| A-006 | Pendency, arrests and the KPI facts in section 7 become available per DATA_MODEL §8 F-014 (LLD FR-011). | Until then those tiles show 'Not available yet' rather than zero. |
| A-007 | Telugu strings in this handoff are drafts written for layout and flow review; they need native-speaker review before release. | Copy changes do not alter layout rules. |

### Open questions, gaps and contradictions

These are isolated here. None blocks building the screens; each names the owner who must close it.

| ID | Question / gap | Impact | Owner |
|---|---|---|---|
| Q-001 | Query console access: requirements §1 gives it to the Analyst only; auth-matrix (OI-16) allows all officer roles. This handoff follows the auth-matrix. Confirm. | Nav for 6 officer roles. | Product owner |
| Q-002 | FR-012 says DOPAMS EscalationQueue and Social Media AlertDetail 'stay' as they are, but every sign-off needs a decision and a required basis, which those one-click buttons cannot supply. SCR-017 adds the decision sheet; confirm this is in scope. | Gate writes from those screens fail without a basis. | Product owner / LLD FR-012 |
| Q-003 | The DB basis CHECK uses [[:alpha:]]{3,}.*[[:alpha:]]{3,}. Telugu vowel signs and viramas are combining marks, not [[:alpha:]] (and under a C collation no Telugu character is), so many valid Telugu bases will fail with AI_SIGNOFF_BASIS_INVALID. The CHECK also passes a single 6-letter word. Proposed rule: >=2 whitespace-separated words, each with >=3 \p{L}\p{M}* grapheme letters, mirrored in the UI. | Telugu-speaking officers cannot sign off in Telugu. | Data model owner (schema-ai-signoff.sql) |
| Q-004 | Where does the UI get imagePolicy and the vision model name for the notice before upload? No config endpoint exists; ImageAnalysis only returns them after upload. | Notice cannot name the model; restricted-policy rule cannot be pre-checked. | API contract owner |
| Q-005 | Should language preference be carried from platform-web to kavach-ui and domain apps (SessionUser.language exists in kavach but there is no platform field or launch parameter)? | Users re-select language per app. | Platform owner |
| Q-006 | analytics.mv_weekly_counts aggregates by district only and forecasts exist only per district (OI-15). Sub-division/circle/station trend charts need a lower-level aggregate. | Trend card below district has no source. | LLD FR-011 |
| Q-007 | How does a domain UI know AUTH_DIRECT_LOGIN is false before showing its form? Proposed: a public GET /api/v1/auth/config {directLogin: boolean, platformLoginUrl} in each domain API. | Otherwise the form flashes and fails with DIRECT_LOGIN_DISABLED. | API contract owner |
| Q-008 | No endpoint lists crime heads (code master) for the alert-rule form and dashboard filters. | Rule form cannot offer crime heads. | API contract owner |
| Q-009 | MODIFY requires modifiedPayload but no requirement defines what an officer may change per output type. Proposed: PATROL_RECOMMENDATION (officers/vehicles per area), LEGAL_SECTION_SUGGESTION (sections); others offer Concur/Reject only. | Modify option behaviour. | LLD FR-012 |
| Q-010 | Manrope has no Telugu glyphs; text falls back to whatever the device has. Add 'Noto Sans Telugu' to --font-sans in every design-system.css copy (and platform-web styles.css)? | Inconsistent Telugu rendering on low-end Android. | Design system owner |
| Q-011 | Who may close an alert (OI-09)? **Resolved:** any officer at or above the alert's node may acknowledge or close; the worker auto-closes after 7 days without activity (actor 'system'). | Close button shown to every officer whose node covers the alert. | Resolved (contracts OI-09) |
| Q-012 | Can patrol plans be generated for future dates/shifts, or only the current/next shift? Expiry equals end of shift. | Date picker range. | LLD FR-014 |
| Q-013 | A PATROL_RECOMMENDATION needs rank >= 4 and the signer must differ from the requesting SP/CP, so in practice a Range IG/DIG or above must sign within the shift. Is that the intended operating model? | Plans may routinely expire unsigned. | Product owner |
| Q-014 | platform-web ShellHeader brands 'Kerala Police · Government of Kerala'. KAVACH targets AP Police. Which branding/emblem applies? | Header copy and emblem. | Product owner |
| Q-015 | FR-014 names separate 'Send for sign-off' and 'Issue to station' actions, but the data model has no draft state (creating a recommendation requires a pending output). This handoff merges generate + send; 'Issue' applies to all stations of the plan at once (one recommendation_issue row). | Button set on SCR-011. | LLD FR-014 |
| Q-016 | If a vision call fails (LLM_UNAVAILABLE), is the uploaded image kept (and re-used on retry) or discarded? | Retry behaviour and storage notice. | LLD FR-006 |
| Q-017 | An evaluation run that crashes stays RUNNING forever (OI-07). The UI shows a 30-minute warning; a server-side timeout state is needed. | Admins cannot rerun until resolved. | LLD FR-013 |

## 3. Roles and navigation

| Role | Level / rank | Goals | Permissions in UI |
|---|---|---|---|
| ROLE-001 State officer (DGP, Addl. DGP) | STATE / 7 / 6 | See state-wide crime picture and exceptions; Sign off adverse AI outputs at any node; Configure state-wide alert rules | dashboard: STATE and any level below; map; alerts: acknowledge/close; alert rules: configure; sign-off: any output type; recommendations: create/issue; query console (auth-matrix; see Q-001); model evaluation: view |
| ROLE-002 Range IG/DIG | RANGE / 5 | Compare districts in the range; Sign off patrol recommendations raised by SPs/CPs | dashboard: RANGE and below; map; alerts: acknowledge/close; alert rules; sign-off up to rank 5; recommendations: create/issue; query console; model evaluation: view |
| ROLE-003 District officer (CP, SP) | DISTRICT / 4 | Run the district: hotspots, pendency, alerts; Request and issue patrol recommendations | dashboard: DISTRICT and below; map; hotspot recompute; alerts: acknowledge/close; alert rules; sign-off up to rank 4 (not own requests); recommendations: create/issue; query console; model evaluation: view |
| ROLE-004 Sub-division officer (SDPO, ACP) | SUB_DIVISION / 3 | Watch stations in the sub-division; Configure alert rules; Sign off risk flags, escalations, legal suggestions | dashboard: SUB_DIVISION and below; map; hotspot recompute; alerts: acknowledge/close; alert rules; sign-off up to rank 3; query console; model evaluation: view |
| ROLE-005 Circle Inspector (CI) | CIRCLE / 2 | Track stations in the circle; Acknowledge alerts; Sign off legal-section suggestions and drafted documents | dashboard: CIRCLE and below; map; alerts: acknowledge; sign-off up to rank 2; recommendations: view; query console; model evaluation: view |
| ROLE-006 Station House Officer (SHO) | POLICE_STATION / 1 | Know today's patrol plan for the station; Act on station alerts | dashboard: POLICE_STATION; map; alerts: acknowledge; issued recommendations for own station (read); sign-off queue: read-only (no seeded adverse type has min rank 1); query console; model evaluation: view |
| ROLE-007 Analyst | assigned node / none | Ask questions of CCTNS data and documents; Analyse images | query console (scoped); image analysis (own uploads); model evaluation: view; no map, dashboard, alerts or sign-off |
| ROLE-008 Platform administrator | platform-wide, no data scope / none | Manage users and postings; Run model evaluations | platform-web: users, postings, MFA enrolment; kavach-ui: model evaluation incl. Run evaluation; no CCTNS data access |
| ROLE-009 Domain-app officer (DOPAMS / Forensic / Social Media user) | posting node / 1-7 | Sign in through the platform; Approve or reject AI outputs where they already work | domain app per its own RBAC; sign-off in domain app subject to rank and jurisdiction |

Navigation matrix (kavach-ui):

| Item | State/Range/District | Sub-division | Circle | Station (SHO) | Analyst | Platform admin |
|---|---|---|---|---|---|---|
| Dashboard (home) | ✓ | ✓ | ✓ | ✓ (home) | — | — |
| Crime map | ✓ | ✓ | ✓ | ✓ | — | — |
| Alerts | ✓ ack + close | ✓ ack + close | ✓ ack | ✓ ack | — | — |
| Alert rules | ✓ | ✓ | — | — | — | — |
| Sign-off | ✓ | ✓ | ✓ | view only | — | — |
| Patrol plans | ✓ create/issue | — | issued plan on dashboard | issued plan on dashboard | — | — |
| Ask CCTNS / Image analysis | ✓ (Q-001) | ✓ (Q-001) | ✓ (Q-001) | ✓ (Q-001) | ✓ (home) | — |
| Model evaluation | view | view | view | view | view | view + Run (home) |

## 4. Requirement traceability

| REQ | Summary | Source | Priority | Screens |
|---|---|---|---|---|
| REQ-001 | Natural-language query: answer, executed SQL, rows (<=200), post-execution rationale; English or Telugu | FR-004 AC-004-1, AC-004-2 | must | SCR-002 |
| REQ-002 | Query failure handling: LLM_UNAVAILABLE keeps the question and allows retry; QUERY_REJECTED shows a reason and no data | §5 rows 1-2, FR-004 | must | SCR-002 |
| REQ-003 | Hybrid answers: route recorded, [n] citations resolve to document/page/excerpt, retrieval trace viewable | FR-005 AC-005-1..3 | must | SCR-002, SCR-003 |
| REQ-004 | Image analysis: JPEG/PNG/WebP <=10 MB with a question; description, objects, text, plates | FR-006 AC-006-1 | must | SCR-004 |
| REQ-005 | Testing image policy: notice that the image goes to an external vision API; optional provenance note; hash and model recorded | FR-006 AC-006-2, AC-006-4, BR-G2 | must | SCR-004 |
| REQ-006 | Image rejection handling: IMAGE_REJECTED with reason, nothing stored | §5 row 3 | must | SCR-004 |
| REQ-007 | Hierarchy scope: user sees only data at or below their node | FR-008 AC-008-3, NFR-5 | must | SCR-001, SCR-002, SCR-005, SCR-006, SCR-007, SCR-008, SCR-009, SCR-011, SCR-013 |
| REQ-008 | Posting editor: node picker, effective dates, additional charge, history; scope change <=15 min | FR-008 AC-008-4 | must | SCR-013 |
| REQ-009 | KAVACH launched from the platform launcher via SSO | FR-008 AC-008-5, FR-015 | must | SCR-001, SCR-016 |
| REQ-010 | Crime map: live incidents, heatmap, hotspots by state/district/sub-division; layer toggles, area picker, window, legend | FR-011 AC-011-1 | must | SCR-005 |
| REQ-011 | Map when analytics is down: last computed layers with their timestamp (ANALYTICS_UNAVAILABLE) | §5 row 7 | must | SCR-005 |
| REQ-012 | Basemap offline (bundled PMTiles), OSM ODbL attribution, Survey of India boundaries | FR-011 AC-011-5 | must | SCR-005 |
| REQ-013 | FIRs without coordinates excluded from layers and counted on a data-quality panel | §5 row 5 | must | SCR-005 |
| REQ-014 | Alert rules: sub-division and above configure threshold, area within node, crime heads, window, enable | FR-011 AC-011-2 | must | SCR-006 |
| REQ-015 | Alerts list with filters and acknowledge, for users at or above the rule's node | FR-011 AC-011-2 | must | SCR-007 |
| REQ-016 | Role dashboards State/Range/District/Sub-division/Circle/Station with KPI tiles, trend, forecast | FR-011 AC-011-3, CAV-002 | must | SCR-008 |
| REQ-017 | Mobile-first per CLAUDE.md and WCAG 2.1 AA; all strings en + te | FR-011 AC-011-4, NFR-6, BR-G5 | must | SCR-001, SCR-002, SCR-004, SCR-005, SCR-006, SCR-007, SCR-008, SCR-009, SCR-010, SCR-011, SCR-012, SCR-014, SCR-015, SCR-016 |
| REQ-018 | Every derived metric labelled synthetic wherever reported | BR-G1, §0.6 | must | SCR-002, SCR-005, SCR-008, SCR-010, SCR-011, SCR-012 |
| REQ-019 | Sign-off records officer identity, rank, designation, decision concur/modify/reject, required independent basis, server timestamp | FR-012 AC-012-2, AC-012-3 | must | SCR-010, SCR-015, SCR-017 |
| REQ-020 | Signer differs from requester, holds jurisdiction, meets min rank; patrol recommendations expire at end of shift | FR-012 AC-012-5 | must | SCR-009, SCR-010, SCR-011, SCR-015 |
| REQ-021 | Cross-app sign-off queue (KAVACH, DOPAMS, Forensic, Social Media) filtered by node; detail shows output, explanation, sources; sticky action bar | FR-012 AC-012-6, architecture §4 flow 8 | must | SCR-009, SCR-010 |
| REQ-022 | Sign-off write failure leaves output PENDING_REVIEW with no downstream action | §5 row 9 | must | SCR-010, SCR-015, SCR-017 |
| REQ-023 | Existing approval screens record through the gate with the same required basis (Forensic CaseDetail approve/reject on legal mappings) | FR-012 Components, AC-012-6 | must | SCR-015, SCR-017 |
| REQ-024 | Patrol recommendations: district + shift, priority areas map, officers/vehicles per area bounded by strength, reasons; send for sign-off; issue after sign-off | FR-014 AC-014-1..3 | must | SCR-008, SCR-011 |
| REQ-025 | Model evaluation: versions and metrics with synthetic label and naive baseline; admin-only Run evaluation; UAT report link; REJECTED below threshold | FR-013 AC-013-2, AC-013-3, AC-013-5 | must | SCR-012 |
| REQ-026 | Telugu everywhere: platform-web and kavach-ui language switchers; locale parity | FR-016 AC-016-1, AC-016-2 | must | SCR-001, SCR-013, SCR-014 |
| REQ-027 | Domain apps: direct login disabled outside local dev; Login becomes a redirect to platform sign-in (MFA) | FR-015 AC-015-2, AC-015-5 | must | SCR-001, SCR-016 |
| REQ-028 | Query console latency budget p95 <=15 s (SQL), <=25 s (hybrid/image) shown honestly while waiting | NFR-1 | should | SCR-002, SCR-004 |
| REQ-029 | Event-to-map <=60 s; dashboards p95 <=2 s | NFR-2, NFR-3 | should | SCR-005, SCR-008 |

Non-UI requirements (FR-001, FR-002, FR-003, FR-007, FR-009, FR-010 internals, FR-015 AC-015-1/3/4) have no screens. Their user-visible effects are the data, latency and failure states covered above.

## 5. Flows

```mermaid
flowchart TD
  PL[Platform launcher] -->|SSO| S1[SCR-001 Shell]
  S1 -->|officer| S8[SCR-008 Dashboard]
  S1 -->|analyst| S2[SCR-002 Query console]
  S1 -->|admin| S12[SCR-012 Model evaluation]
  S2 --> S3[SCR-003 Trace drawer]
  S1 --> S4[SCR-004 Image analysis]
  S8 --> S5[SCR-005 Crime map]
  S8 --> S7[SCR-007 Alerts]
  S7 --> S6[SCR-006 Alert rules]
  S5 --> S7
  S8 --> S9[SCR-009 Sign-off queue]
  S9 --> S10[SCR-010 Sign-off detail]
  S8 --> S11[SCR-011 Patrol plans]
  S11 -->|pending| S10
  S10 -->|signed| S11
  S11 -->|issued| S8
  PA[platform-web Users] --> S13[SCR-013 Posting editor]
  S14[SCR-014 Language switcher] -.-> S1
  DA[Domain app URL] --> S16[SCR-016 Platform redirect] --> PL
  FC[Forensic case] --> S15[SCR-015 Legal mapping review]
  DQ[DOPAMS / SM approvals] --> S17[SCR-017 Decision sheet]
```

### FLOW-001 Ask a question and check the answer
Actor ROLE-007 · Trigger: Analyst needs a figure or fact from CCTNS data or documents · Exit: User has an answer with visible SQL/rows/rationale and sources, or a clear reason why not.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-001 | Launch KAVACH from platform; open 'Ask CCTNS' | SSO exchange; shell with analyst nav | SCR-002 | REQ-009 |
| 2 | SCR-002 | Type question in English or Telugu; Ask | Shows progress steps; returns answer, SQL, rows, rationale, citations | SCR-002 | REQ-001, REQ-003, REQ-028 |
| 3 | SCR-002 | Open 'View sources and steps' or a [n] citation | Drawer with route, steps, sources | SCR-003 | REQ-003 |
| 4 | SCR-003 | Read excerpt; close | Focus returns to the answer | end (stays on SCR-003) | REQ-003 |

Alternates: Example question → Example fills the input; user edits and asks.; Force source → 'Answer from' set to Data/Documents/Both.  
Exceptions: LLM_UNAVAILABLE → Question kept, Try again; no partial answer.; QUERY_REJECTED → Reason shown, no data; Rephrase.; No posting → SCOPE_NOT_RESOLVED notice.

### FLOW-002 Analyse an image
Actor ROLE-007 · Trigger: Analyst has a photo to examine · Exit: Structured result shown with hash and model, or a clear rejection reason.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-001 | Open 'Image analysis' | Screen with testing-policy notice first | SCR-004 | REQ-005 |
| 2 | SCR-004 | Take photo or choose file; add question and optional provenance note; Analyse | Client pre-checks type/size; uploads; vision route returns structured result | SCR-004 | REQ-004, REQ-005, REQ-006 |
| 3 | SCR-004 | Read results; Analyse another image | Form resets | end (stays on SCR-004) | REQ-004 |

Alternates: Restricted policy → Provenance note required before Analyse.  
Exceptions: IMAGE_REJECTED → Reason shown; nothing stored.; LLM_UNAVAILABLE → Form kept; Try again.

### FLOW-003 Monitor area and configure an alert rule
Actor ROLE-004 · Trigger: SDPO starts the day / sees a rising crime head · Exit: Rule saved and enabled; alerts acknowledged.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-008 | Scan KPI tiles; tap 'Active hotspots' | Opens map with hotspot layer, same area and window | SCR-005 | REQ-016, REQ-010 |
| 2 | SCR-005 | Toggle layers, change window, inspect a hotspot | Layers update; legend shows computed time | SCR-005 | REQ-010, REQ-011, REQ-013 |
| 3 | SCR-005 | Go to Alert rules (nav) | Rules list | SCR-006 | REQ-014 |
| 4 | SCR-006 | New rule: area, crime heads, window, threshold; Save | Validated; saved; toast | SCR-007 | REQ-014 |
| 5 | SCR-007 | Later: see raised alert; Acknowledge | Alert moves to Acknowledged for the node | end (stays on SCR-007) | REQ-015 |

Alternates: List view → Same features as a table.  
Exceptions: Analytics down → Last computed layers with timestamp (ANALYTICS_UNAVAILABLE).; Area outside node → ALERT_RULE_AREA_OUTSIDE_NODE on Area field.

### FLOW-004 Station officer starts a shift
Actor ROLE-006 · Trigger: SHO opens KAVACH at shift start · Exit: SHO knows the plan and has acknowledged alerts.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-008 | Read 'Today's patrol plan' and station KPIs | Issued areas, officers, vehicles, expiry | SCR-007 | REQ-016, REQ-024 |
| 2 | SCR-007 | Acknowledge station alerts | Status updated | SCR-005 | REQ-015 |
| 3 | SCR-005 | View incidents of the last 24 h | Map with station area | end (stays on SCR-005) | REQ-010 |

Alternates: No plan issued → dashboard.no_plan shown.  
Exceptions: Offline → Cached dashboard with timestamp; acknowledge disabled.

### FLOW-005 Request and issue a patrol plan
Actor ROLE-003 · Trigger: SP plans the next shift · Exit: Signed plan issued to stations before the shift ends.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-011 | Choose district, date, shift; Generate and send for sign-off (confirm) | Analytics computes areas; PENDING_SIGNOFF; appears in signers' queues | SCR-011 | REQ-024, REQ-020 |
| 2 | SCR-011 | Wait; status becomes Signed after FLOW-006 | Sign-off block shows signer, decision, basis, changes | SCR-011 | REQ-024 |
| 3 | SCR-011 | Issue to stations (confirm) | ISSUED; stations see plan on SCR-008 | SCR-008 | REQ-024 |

Alternates: Rejected → Basis shown; Generate again.  
Exceptions: Expired unsigned → EXPIRED; Generate again for a later shift.; Issue without sign-off → RECOMMENDATION_NOT_SIGNED; status refreshed.; Analytics down → ANALYTICS_UNAVAILABLE; Generate disabled.

### FLOW-006 Sign off an AI output
Actor ROLE-002 · Trigger: Item appears in the sign-off queue · Exit: Decision recorded immutably, or the officer knows why they cannot sign.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-009 | Open the most urgent signable item | Detail with output, explanation, sources | SCR-010 | REQ-021 |
| 2 | SCR-010 | Choose Concur / Concur with changes / Reject; write basis | Live basis guidance; submit enabled when valid | SCR-010 | REQ-019 |
| 3 | SCR-010 | Record sign-off (confirm) | Server records identity, rank, designation, server time; status updates | SCR-009 | REQ-019, REQ-020, REQ-022 |

Alternates: Next item → Moves to next queue item.  
Exceptions: Write failure → AI_SIGNOFF_WRITE_FAILED / SIGNOFF_APP_UNAVAILABLE: stays pending, form kept.; Signed by someone else → AI_SIGNOFF_NOT_PENDING: read-only record; unsent note preserved.; Not allowed → AI_SIGNOFF_SELF / RANK / OUT_OF_SCOPE / SIGNER_POSTING_REQUIRED reason panel.; App down → Per-app unavailable banner.

### FLOW-007 Run a model evaluation
Actor ROLE-008 · Trigger: New model version registered or periodic check · Exit: Run finished with metrics labelled synthetic beside baselines.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-001 | Launch KAVACH (admin home) | Model evaluation screen | SCR-012 | REQ-025 |
| 2 | SCR-012 | Run evaluation on a version (confirm) | RUNNING; polls | SCR-012 | REQ-025 |
| 3 | SCR-012 | Read metrics vs baselines; open UAT report | PASSED or FAILED (REJECTED version) | end (stays on SCR-012) | REQ-025, REQ-018 |

Alternates: —  
Exceptions: Already running → EVALUATION_RUN_IN_PROGRESS; jumps to running row.; Analytics down → ANALYTICS_UNAVAILABLE.

### FLOW-008 Change an officer's posting
Actor ROLE-008 · Trigger: Transfer order / additional charge · Exit: Posting saved; scope updates within 15 minutes.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-013 | From the users table open 'Postings' for a user | Current postings, add form, history | SCR-013 | REQ-008 |
| 2 | SCR-013 | End current posting (date) and add new posting (unit, role, dates) | Overlap and role-level checks inline | SCR-013 | REQ-008 |
| 3 | SCR-013 | Save | Saved; 'access changes within 15 minutes' | end (stays on SCR-013) | REQ-008, REQ-007 |

Alternates: Additional charge → Switch on; overlap allowed.  
Exceptions: Overlap → POSTING_OVERLAP with quick fix.; Role/level mismatch → POSTING_ROLE_LEVEL_MISMATCH on Role.

### FLOW-009 Switch to Telugu
Actor ROLE-005 · Trigger: Officer prefers Telugu · Exit: Interface in the chosen language.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-014 | Open Language menu; choose తెలుగు | UI re-renders in Telugu; html lang=te; choice remembered | SCR-001 | REQ-026 |
| 2 | SCR-001 | Continue working | All screens Telugu | end (stays on SCR-001) | REQ-026, REQ-017 |

Alternates: —  
Exceptions: Storage blocked → Applies for this session only.

### FLOW-010 Approve or reject a forensic legal mapping
Actor ROLE-009 · Trigger: AI suggested legal sections on a case · Exit: Mapping decided with a recorded basis.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-015 | Review an AI-suggested mapping | Modal with explanation and decision form | SCR-015 | REQ-023 |
| 2 | SCR-015 | Approve or Reject with basis; confirm | Recorded via ai-signoff; mapping Confirmed/Rejected | end (stays on SCR-015) | REQ-019, REQ-023 |

Alternates: —  
Exceptions: Write failure → Stays pending; form kept.

### FLOW-011 Open a domain app without a session
Actor ROLE-009 · Trigger: Officer opens DOPAMS/Forensic/Social Media URL · Exit: Officer is in the app with an MFA-backed session.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-016 | Open app URL | Redirect card; auto-redirect to platform sign-in | end (stays on SCR-016) | REQ-027 |
| 2 | SCR-016 | Return from platform with launch token | SsoGate exchange; app home | end (stays on SCR-016) | REQ-027, REQ-009 |

Alternates: Local dev → Direct form + dev banner.  
Exceptions: SSO failure → Code-specific message + Return to the platform.

### FLOW-012 Approve an escalation in DOPAMS with basis
Actor ROLE-009 · Trigger: Escalation pending in DOPAMS · Exit: Escalation decided with a recorded basis.

| # | Screen | User action | System response | Next | REQ |
|---|---|---|---|---|---|
| 1 | SCR-017 | Tap Approve/Reject | Decision sheet opens with basis | SCR-017 | REQ-023 |
| 2 | SCR-017 | Write basis; sign | Recorded through the gate | end (stays on SCR-017) | REQ-019, REQ-022 |

Alternates: —  
Exceptions: Write failure → Stays pending.

## 6. Visual design direction and tokens

**Direction:** Dense/professional operations console - the existing policing-app look (Manrope, blue brand, soft surfaces, state colours). Reused, not reinvented: officers move between DOPAMS, Forensic, Social Media and KAVACH, so KAVACH must feel like the same product family. Visual emphasis is reserved for exceptions (alerts, expiring sign-offs, stale data).

**Source:** apps/dopams-ui/src/design-system.css copied to apps/kavach-ui/src/design-system.css (dopams-ui is the most complete copy and already ships te). platform-web keeps apps/platform-web/src/styles.css (same space/radius/shadow values). No new token system; see handoff.md section 6 for the only proposed additions.

| Role | Token | Light | Dark |
|---|---|---|---|
| bg | --color-bg | #f4f7fb | #0f1726 |
| bg_elevated | --color-bg-elevated | #eef3fb | #161f32 |
| surface | --color-surface | #ffffff | #1a2538 |
| surface_muted | --color-surface-muted | #f8fbff | #202d43 |
| border | --color-border | #d7e0ee | #2d3a51 |
| border_strong | --color-border-strong | #b8c6da | #42516b |
| text | --color-text | #0f1f33 | #f2f6fd |
| text_muted | --color-text-muted | #526179 | #bdc8dc |
| text_subtle | --color-text-subtle | #4a5e78 | #a8b9d3 |
| primary | --color-brand | #0b5fff | #73a2ff |
| primary_hover | --color-brand-hover | #004de0 | #90b5ff |
| primary_tint | --color-brand-soft | #e8f0ff | rgba(115,162,255,0.18) |
| on_primary | --color-text-on-brand | #fff | #fff |
| success | --color-success | #157347 | #53c286 |
| success_bg | --color-success-soft | #e6f7ee | rgba(83,194,134,0.16) |
| warning | --color-warning | #946200 | #f3be4f |
| warning_bg | --color-warning-soft | #fff8e7 | rgba(243,190,79,0.15) |
| danger | --color-danger | #b42318 | #ff8e86 |
| danger_bg | --color-danger-soft | #fee9e7 | rgba(255,142,134,0.16) |
| info | --color-info | #2563eb | #60a5fa |
| focus_ring | --color-focus | #1e66ff | #8fb3ff |
| state_open | --color-state-open | var(--color-brand) | var(--color-brand) |
| state_active | --color-state-active | var(--color-success) | var(--color-success) |
| state_pending | --color-state-pending | var(--color-warning) | var(--color-warning) |
| state_closed | --color-state-closed | var(--color-text-muted) | var(--color-text-muted) |
| state_critical | --color-state-critical | var(--color-danger) | var(--color-danger) |

Other themes (`rolex`, `nord`, … `sunset`) come from the copied design-system.css with no changes.

Map colours (no new tokens; values read from CSS variables at runtime so every theme works):

| Feature | Treatment |
|---|---|
| incident_occurrence | --color-brand filled circle |
| incident_station_precision | --color-warning hollow ring (shape differs, not only colour) |
| heatmap_ramp | transparent -> --color-brand-soft -> --color-warning -> --color-danger |
| hotspot_polygon | --color-state-critical outline 2px + 20% fill + cluster number label |
| recommendation_cell | --color-brand outline + rank number label; fill opacity by predicted risk |
| boundary | --color-border-strong 1px |

Typography: sans: var(--font-sans): Manrope, Avenir Next, Segoe UI, sans-serif; mono: var(--font-mono): IBM Plex Mono (SQL, hashes, FIR numbers, plates); telugu_fallback: PROPOSED (Q-010): append 'Noto Sans Telugu' to --font-sans in every design-system.css copy; Manrope has no Telugu glyphs.

| Step | Value |
|---|---|
| page_title | clamp(1.25rem, 2.5vw + 0.75rem, 1.75rem) |
| section_heading | clamp(1.05rem, 1.5vw + 0.6rem, 1.25rem) |
| body | 1rem (html 16px) |
| small | 0.875rem |
| caption | 0.8rem (non-interactive only) |
| kpi_value | clamp(1.5rem, 3vw + 0.75rem, 2rem) |

Line heights: body 1.5, headings 1.2, Telugu body 1.6 (via `:lang(te)`). Reading measure: 65ch for answers, rationales, bases and excerpts.

Spacing `--space-1…8` (0.25–2.5rem); radius `--radius-sm/md/lg/xl`; elevation `--shadow-xs` (cards, tiles), `--shadow-sm` (floating map controls, hover/active), `--shadow-md` (dialogs, sheets, drawers). Motion uses the existing durations (120–140 ms state changes, 200 ms enter, 1.5 s skeleton pulse) and the existing reduced-motion rules. No new animation is introduced.

Breakpoints: 22.5rem (small phones: KPI grid goes from 1 to 2 columns), **48rem** (mobile/desktop boundary), 80rem (wide: compact tables, 6-column KPI grid). No other breakpoints.

**Proposed token change (only one):** append `"Noto Sans Telugu"` to `--font-sans` in every `design-system.css` copy and `platform-web/src/styles.css` (Q-010). Under policing-ui-conventions §4/§6, a token change goes into all copies at once.

## 7. Role dashboard KPI sets (input to CAV-002)

Each tile shows the value, a delta sentence against the previous equal period (text plus an arrow glyph, never colour alone), and the *Synthetic data* label. Tiles marked with a drill target are buttons.

| KPI | Label (en / te) | Definition | Data source (data model) | Drill to |
|---|---|---|---|---|
| FIR_COUNT | FIRs registered / నమోదైన FIRలు | count of current FIR versions registered in the window at or below the node; delta vs the previous equal window | analytics.fir_current (registered_at_utc, node_path) | SCR-005 (map, same area + window) |
| CRIME_HEAD_MIX | Top crime heads / ప్రధాన నేర విభాగాలు | top 5 crime heads by count in the window, with share % | analytics.mv_weekly_counts (district and above); analytics.fir_current grouped by crime_head_cd below district (see Q-006) | inline bar chart + table |
| PENDENCY_60 | Pending over 60 days / 60 రోజులు దాటి పెండింగ్ | FIRs older than 60 days with no final report | analytics.fir_event + final-report fact (additive per DATA_MODEL §8 F-014, LLD FR-011; not in DDL yet) | SCR-002 with a prefilled question (enhancement; no list endpoint in contracts) |
| PENDENCY_90 | Pending over 90 days / 90 రోజులు దాటి పెండింగ్ | FIRs older than 90 days with no final report | same as PENDENCY_60 (F-014 fact) | SCR-002 with a prefilled question (enhancement) |
| ARRESTS | Arrests / అరెస్టులు | arrest/surrender events in the window | arrest fact added to analytics.fir_event (F-014; source cctns.t_arrest) | none (static tile) |
| OPEN_ALERTS | Open alerts / తెరిచి ఉన్న హెచ్చరికలు | alerts with status OPEN at or below the node | kavach.alert (status, node_path) | SCR-007 (status=OPEN, area) |
| ANOMALIES | Unusual station-weeks / అసాధారణ స్టేషన్-వారాలు | station x crime head x week flagged is_anomaly in the last 4 weeks (APPROVED model only) | analytics.anomaly_result (is_anomaly, ps_cd, week_start) joined to kavach.model_version.status | SCR-007 (source=ANOMALY) |
| HOTSPOTS_ACTIVE | Active hotspots / క్రియాశీల హాట్‌స్పాట్‌లు | DBSCAN clusters in the latest computation for the area and last 30 days | analytics.hotspot_result (method=DBSCAN, area_path, computed_at) | SCR-005 (hotspot layer on) |
| FORECAST_4W | Next 4 weeks forecast / రాబోయే 4 వారాల అంచనా | predicted FIRs for the top crime head, next 4 weeks, with 80% interval | analytics.forecast_result (district_path, crime_head_cd, week_start, predicted, interval) - district level only (OI-15) | trend chart on the same screen |
| PENDING_SIGNOFFS | Awaiting your sign-off / మీ ఆమోదం కోసం వేచి ఉన్నవి | PENDING_REVIEW outputs the user may sign (rank and scope), across apps; expiring-soon count as secondary | ai_output (status, min_rank_level, node_path) via GET /api/v1/signoff/queue (federated) | SCR-009 |
| RECO_STATUS | Patrol plans this shift / ఈ షిఫ్ట్ గస్తీ ప్రణాళికలు | recommendations for the current shift by status (pending, signed, issued, expired) | kavach.recommendation + ai_output.status + kavach.recommendation_issue | SCR-011 |
| ISSUED_PLAN | Today's patrol plan / నేటి గస్తీ ప్రణాళిక | issued recommendation areas at this station for the current shift: areas, officers, vehicles | kavach.recommendation_issue + kavach.recommendation_area (ps_cd) (SR-RECO-SHO) | panel on the same screen (area list + mini map) |
| GEO_UNRESOLVED | FIRs without location / స్థానం లేని FIRలు | FIRs in the window with geo_precision NONE (excluded from the map) | analytics.fir_event (geo_precision) / GET /api/v1/map/data-quality | SCR-005 data-quality panel |

| Dashboard | KPI set (tile order) |
|---|---|
| STATE (DGP, Addl. DGP) | FIR_COUNT, CRIME_HEAD_MIX, PENDENCY_90, ARRESTS, OPEN_ALERTS, ANOMALIES, FORECAST_4W, PENDING_SIGNOFFS, GEO_UNRESOLVED |
| RANGE (IG/DIG) | FIR_COUNT, CRIME_HEAD_MIX, PENDENCY_90, ARRESTS, OPEN_ALERTS, ANOMALIES, FORECAST_4W, PENDING_SIGNOFFS, RECO_STATUS |
| DISTRICT (CP, SP) | FIR_COUNT, CRIME_HEAD_MIX, PENDENCY_60, PENDENCY_90, ARRESTS, OPEN_ALERTS, HOTSPOTS_ACTIVE, ANOMALIES, FORECAST_4W, RECO_STATUS, PENDING_SIGNOFFS, GEO_UNRESOLVED |
| SUB_DIVISION (SDPO, ACP) | FIR_COUNT, CRIME_HEAD_MIX, PENDENCY_60, PENDENCY_90, ARRESTS, OPEN_ALERTS, HOTSPOTS_ACTIVE, ANOMALIES, PENDING_SIGNOFFS |
| CIRCLE (CI) | FIR_COUNT, CRIME_HEAD_MIX, PENDENCY_60, PENDENCY_90, ARRESTS, OPEN_ALERTS, HOTSPOTS_ACTIVE, ANOMALIES, ISSUED_PLAN, PENDING_SIGNOFFS |
| POLICE_STATION (SHO) | ISSUED_PLAN, FIR_COUNT, CRIME_HEAD_MIX, PENDENCY_60, PENDENCY_90, ARRESTS, OPEN_ALERTS, ANOMALIES, GEO_UNRESOLVED |

Data gaps for the KPI set: pendency and arrests need the F-014 facts in `analytics.fir_event`. Weekly trends below district need a lower-level aggregate (Q-006). Forecasts exist per district only (OI-15).

## 8. Screen specifications

Conventions: copy is given as i18n keys with en and te values. Telugu values are drafts that need native-speaker review (A-007). Shared keys (`common.*`, `nav.*`, `errors.*`) are listed once in section 10. Every screen also has the session-expired state (errors.session_inactive / token_revoked / invalid_token / authentication_required lead to a 'Return to the platform' notice) unless stated otherwise.

### SCR-001 KAVACH shell and SSO entry

- **App / file:** kavach-ui · `apps/kavach-ui/src/App.tsx, src/SsoGate.tsx (copy of dopams-ui), src/components/LanguageSwitcher.tsx` · route `#/ (redirects to role home)`
- **Purpose:** Exchange the platform launch token for a KAVACH session, then present role-filtered navigation, language switcher and offline state around every KAVACH screen.
- **User goal:** Get from the platform launcher to my work in one tap, in my language.
- **Trace:** FR-008 AC-008-5; FR-015 AC-015-2 (MFA via platform); FR-016; NFR-6 → REQ-009, REQ-007, REQ-017, REQ-026, REQ-027
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006, ROLE-007, ROLE-008
- **Entry:** Platform launcher tile 'KAVACH' (platform-web App.tsx AppLauncher) with #sso=<launch token>; Bookmark / reload with an existing session · **Exit:** SCR-008, SCR-002, SCR-012, SCR-005, SCR-007, SCR-009, SCR-004, SCR-011, SCR-006, SCR-014
- **Primary action:** Navigate to role home (`nav.*`) → SCR-008 (officers), SCR-002 (analyst), SCR-012 (platform administrator)
- **Secondary:** Change language (`common.language`); Return to platform / sign out (`common.return_to_platform`)

**Layout — mobile (< 48rem):** Sticky top app bar (padding-top: env(safe-area-inset-top)): brand, LanguageSwitcher (compact), avatar menu. Content area. Fixed bottom nav (max 5 tabs, padding-bottom safe-area): officers >= circle: Dashboard, Map, Alerts, Sign-off, More; SHO: Dashboard, Map, Alerts, Ask, More; analyst: Ask, Images, Evaluation; admin: Evaluation only (no bottom nav, single page). 'More' opens Drawer with remaining items (Ask, Images, Alert rules, Patrol plans, Evaluation). Open-alert count badge on Alerts tab (text + number).

**Layout — desktop (≥ 48rem):** >=48rem: header with full LanguageSwitcher and session chip; left sidebar (16rem) with all permitted items grouped 'Monitor' (Dashboard, Map, Alerts, Alert rules), 'Decide' (Sign-off, Patrol plans), 'Analyse' (Ask CCTNS, Images, Model evaluation); page container width min(100%, 82rem).

**Navigation by role:** Dashboard/Map/Alerts: ROLE-001..006. Alert rules: ROLE-001..004. Sign-off: ROLE-001..006 (SHO read-only). Patrol plans: ROLE-001..003 create/issue, ROLE-005..006 see issued plan on dashboard. Ask/Images: ROLE-001..007 (Q-001). Model evaluation: all; Run evaluation ROLE-008 only.

**Components:** CMP-001 AppShell (header, sidebar >=48rem, bottom nav + Drawer <48rem); CMP-002 LanguageSwitcher; CMP-003 OfflineBanner; CMP-038 SsoGate / PlatformRedirect; CMP-041 PermissionNotice

**Data:** SSO exchange: `POST /api/v1/auth/platform-sso (kavachPlatformSso)`; session: `GET /api/v1/auth/me -> SessionUser {roles, rankLevel, scopePaths, language}`; open alerts badge: `GET /api/v1/alerts?status=OPEN&limit=1 (count)`

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Role home rendered inside the shell. | — |
| loading | SsoGate 'exchanging' card (role=status) while POST platform-sso runs; no app chrome yet. | — |
| error | SsoGate 'failed' card: error-specific message + 'Return to the platform' button. No local credential form (FR-015). | PLATFORM_SSO_TOKEN_INVALID, PLATFORM_SSO_TOKEN_REPLAYED, PLATFORM_SSO_NO_LOCAL_USER, PLATFORM_SSO_NOT_CONFIGURED, MFA_REQUIRED, INTERNAL_ERROR |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| permission_denied | Direct navigation to a route the role lacks: PermissionNotice (common.no_access_*) with 'Go to my home screen'. Nav never shows items the role lacks. | FORBIDDEN |
| no_posting | Officer/analyst with no active posting: PermissionNotice common.no_posting_* on every data screen; evaluation still viewable. | SCOPE_NOT_RESOLVED |
| offline | OfflineBanner under the header on every screen; nav still works on cached screens. | — |

| Key | en | te |
|---|---|---|
| sso.exchanging_title | Signing you in… | మిమ్మల్ని సైన్ ఇన్ చేస్తున్నాం… |
| sso.exchanging_body | Completing sign-in from the AP Police platform. | ఏపీ పోలీస్ ప్లాట్‌ఫామ్ నుండి సైన్-ఇన్ పూర్తి చేస్తున్నాం. |
| sso.failed_title | Sign-in didn't complete | సైన్-ఇన్ పూర్తి కాలేదు |
| app.brand | AP KAVACH | ఏపీ కవచ్ |
| app.skip_to_main | Skip to main content | ప్రధాన విషయానికి వెళ్లండి |
| nav.dashboard | Dashboard | డాష్‌బోర్డ్ |
| nav.map | Crime map | నేర మ్యాప్ |
| nav.alerts | Alerts | హెచ్చరికలు |
| nav.alert_rules | Alert rules | హెచ్చరిక నియమాలు |
| nav.signoff | Sign-off | ఆమోద సంతకం |
| nav.query | Ask CCTNS | CCTNSను అడగండి |
| nav.images | Image analysis | చిత్ర విశ్లేషణ |
| nav.recommendations | Patrol plans | గస్తీ ప్రణాళికలు |
| nav.evaluation | Model evaluation | మోడల్ మూల్యాంకనం |
| nav.more | More | మరిన్ని |
| nav.menu_open | Open menu | మెనూ తెరవండి |
| nav.menu_close | Close menu | మెనూ మూసివేయండి |
| common.offline_banner | You are offline. Showing saved data from {{time}}. Changes are disabled until you reconnect. | మీరు ఆఫ్‌లైన్‌లో ఉన్నారు. {{time}} నాటి సేవ్ చేసిన డేటా చూపిస్తున్నాం. తిరిగి కనెక్ట్ అయ్యే వరకు మార్పులు నిలిపివేయబడ్డాయి. |
| common.offline_action_disabled | Needs a connection | కనెక్షన్ అవసరం |
| common.no_access_title | You don't have access to this page | ఈ పేజీకి మీకు ప్రాప్యత లేదు |
| common.no_access_body | Your role or posting does not include this. If this is wrong, contact your platform administrator. | మీ పాత్ర లేదా పోస్టింగ్‌లో ఇది లేదు. ఇది తప్పు అయితే, మీ ప్లాట్‌ఫామ్ నిర్వాహకుడిని సంప్రదించండి. |
| common.no_posting_title | No active posting | క్రియాశీల పోస్టింగ్ లేదు |
| common.no_posting_body | Your account has no active posting, so no data can be shown. Ask your platform administrator to add one. | మీ ఖాతాకు క్రియాశీల పోస్టింగ్ లేదు, కాబట్టి డేటా చూపలేము. ఒకటి జోడించమని మీ ప్లాట్‌ఫామ్ నిర్వాహకుడిని అడగండి. |
| common.go_home | Go to my home screen | నా హోమ్ స్క్రీన్‌కు వెళ్లండి |
| common.session_expired_title | Your session has ended | మీ సెషన్ ముగిసింది |
| common.session_expired_body | Open KAVACH again from the platform to continue. | కొనసాగించడానికి ప్లాట్‌ఫామ్ నుండి KAVACHను మళ్లీ తెరవండి. |
| common.return_to_platform | Return to the platform | ప్లాట్‌ఫామ్‌కు తిరిగి వెళ్లండి |

**Accessibility.** Focus order: Skip link, brand, primary nav (sidebar or bottom nav), LanguageSwitcher, avatar menu, main. SsoGate status changes are announced (aria-live=polite). Route change moves focus to the page <h1> and updates document.title ('<page> · AP KAVACH'). Bottom-nav labels in Telugu are longer: label font 0.65rem existing; apply single-line ellipsis with full text in aria-label. <html lang> follows the language.

**Visual.** 1) page title, 2) page content, 3) chrome. Chrome stays quiet (surface, muted text). Tokens: --color-surface header, --color-brand for active nav item, --color-danger badge for open alerts count. Density: comfortable. **Motion.** Drawer slide 200ms (existing). Loading: SsoGate spinner (existing) only during token exchange. Reduced motion: Spinner replaced by static icon; drawer appears without slide.

**Events:** EVT-019 · **Acceptance:** AC-UX-001, AC-UX-002, AC-UX-003

### SCR-002 Query console

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/QueryConsole.tsx` · route `#/query`
- **Purpose:** Ask a natural-language question (English or Telugu) about CCTNS data and documents and see the answer with the SQL executed, the rows used, the rationale written after execution, and citations.
- **User goal:** Get a trustworthy, checkable answer without writing SQL.
- **Trace:** FR-004 AC-004-1, AC-004-2; FR-005 AC-005-1..3; §5 rows 1-2; NFR-1 → REQ-001, REQ-002, REQ-003, REQ-007, REQ-017, REQ-018, REQ-028
- **Roles:** ROLE-007, ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-001 nav 'Ask CCTNS'; SCR-008 pendency tile 'Ask about this' (prefilled question) · **Exit:** SCR-003
- **Primary action:** Ask (`query.ask`) → same screen (answer card)
- **Secondary:** View sources and steps (`query.view_trace`); Show SQL (`query.show_sql`); Copy SQL (`query.copy_sql`); Recent questions (`query.history`)

**Layout — mobile (< 48rem):** Single column. Page title + SyntheticDataBadge. Conversation stream (newest at bottom). Each answer card: route badge (Data / Documents / Data + documents), answer text (65ch), rationale ('How this was worked out'), 'Show SQL' disclosure (mono, overflow-x:auto, word-break on long identifiers), rows via QueryResultTable as cards with data-label, '[n]' citation buttons, footer meta (time taken, model, prompt version) in caption text, 'View sources and steps' button. Input bar sticky at bottom above bottom nav (padding-bottom safe-area): labelled textarea (1rem, auto-grow to 5 lines), char counter, 'Ask' primary 3rem; 'Answer from' segmented control (Auto/Data/Documents/Both) inside a 'More options' disclosure. Recent questions behind a 'Recent' button (Drawer bottom sheet).

**Layout — desktop (≥ 48rem):** >=48rem: two columns - left 18rem 'Recent questions' list (GET /query/history), right conversation column max 65ch for prose with the rows table allowed to span full column width; input bar sticky at bottom of the right column.

**Components:** CMP-004 NlQueryPanel (extended); CMP-005 QueryMessage / KavachAnswerCard (extended); CMP-006 QueryResultTable; CMP-007 CitationLink; CMP-010 SyntheticDataBadge; CMP-021 Form controls: Field, Input, Select, Textarea; CMP-031 SkeletonBlock; CMP-032 EmptyState; CMP-041 PermissionNotice; CMP-043 SegmentedControl (shift / route); CMP-003 OfflineBanner

**Data:** ask: `POST /api/v1/query {question 3..1000, language?, route AUTO|SQL|DOCS|BOTH} -> QueryResponse`; history: `GET /api/v1/query/history (cached via readCached/writeCached)`; reopen: `GET /api/v1/query/{queryId}`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-001 | question | 3 <= trimmed length <= 1000 | query.validation_length | on submit; counter turns warning at 900 |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | First visit: EmptyState (icon=search) with query.empty_title/body and 3 example question buttons (2 English, 1 Telugu) that fill the input. | — |
| default | Conversation with answer cards; route, synthetic badge, rationale, SQL disclosure collapsed. | — |
| loading | Question bubble shown immediately; skeleton answer card with step text cycling from the expected pipeline (query.step_route -> step_sql -> step_run -> step_explain). After 8 s: query.still_working ('can take up to 25 seconds'). Ask button disabled; input keeps the next draft. | — |
| success | Answer card complete. If rowCount=0: query.no_rows ('No matching records in your jurisdiction') with the SQL still visible. If truncated: query.rows_truncated ('Showing the first 200 of {{count}} rows'). | — |
| error | LLM_UNAVAILABLE: error Alert inside the card with errors.llm_unavailable, the original question kept and a 'Try again' button that resubmits it; no SQL, rows or partial answer rendered. INTERNAL_ERROR: errors.internal_error with requestId. Network failure: common.network_error (distinct from server errors). | LLM_UNAVAILABLE, INTERNAL_ERROR |
| rejected | QUERY_REJECTED: warning Alert errors.query_rejected + reason line query.reject_reason.<REASON>; no rows; 'Rephrase' button puts the question back in the input and focuses it. Trace still available (steps up to VALIDATE). | QUERY_REJECTED (reasons PARSE_ERROR, NOT_SELECT, MULTI_STATEMENT, DISALLOWED_SCHEMA, DISALLOWED_TABLE, DISALLOWED_FUNCTION, STATEMENT_TIMEOUT, PERMISSION_DENIED, OUT_OF_SCOPE) |
| validation_error | Inline Field error under the textarea (query.validation_length); focus stays in the textarea. | VALIDATION_ERROR |
| rate_limited | errors.rate_limited with the Retry-After seconds; Ask disabled until then (20 questions/min/user). | RATE_LIMITED |
| permission_denied | Platform administrator (deny) never sees the nav item; direct route shows PermissionNotice. No posting: common.no_posting_*. | FORBIDDEN, SCOPE_NOT_RESOLVED |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Ask disabled (common.offline_action_disabled); history and previously opened answers from cache with their timestamp. | — |

| Key | en | te |
|---|---|---|
| query.title | Ask CCTNS | CCTNSను అడగండి |
| query.subtitle | Ask in English or Telugu. Answers cover only your jurisdiction. | ఇంగ్లీష్ లేదా తెలుగులో అడగండి. సమాధానాలు మీ అధికార పరిధికి మాత్రమే. |
| query.input_label | Your question | మీ ప్రశ్న |
| query.placeholder | e.g. How many theft FIRs were registered in Guntur last month? | ఉదా: గత నెల గుంటూరులో ఎన్ని దొంగతనం FIRలు నమోదయ్యాయి? |
| query.ask | Ask | అడగండి |
| query.char_count | {{count}} / 1000 | {{count}} / 1000 |
| query.validation_length | Enter between 3 and 1000 characters. | 3 నుండి 1000 అక్షరాల మధ్య నమోదు చేయండి. |
| query.more_options | More options | మరిన్ని ఎంపికలు |
| query.answer_from | Answer from | సమాధానం దేని నుండి |
| query.route_auto | Auto | ఆటో |
| query.route_sql | Data | డేటా |
| query.route_docs | Documents | పత్రాలు |
| query.route_both | Data + documents | డేటా + పత్రాలు |
| query.empty_title | Ask your first question | మీ మొదటి ప్రశ్న అడగండి |
| query.empty_body | Try one of these: | వీటిలో ఒకటి ప్రయత్నించండి: |
| query.example_1 | Theft FIRs in my district in the last 30 days | గత 30 రోజుల్లో నా జిల్లాలో దొంగతనం FIRలు |
| query.example_2 | Which stations have the most pending cases over 90 days? | 90 రోజులకు పైగా పెండింగ్ కేసులు ఎక్కువగా ఉన్న స్టేషన్లు ఏవి? |
| query.example_3 | ఈ నెల అరెస్టుల సంఖ్య ఎంత? | ఈ నెల అరెస్టుల సంఖ్య ఎంత? |
| query.step_route | Understanding your question… | మీ ప్రశ్నను అర్థం చేసుకుంటున్నాం… |
| query.step_sql | Writing the database query… | డేటాబేస్ క్వెరీ రాస్తున్నాం… |
| query.step_docs | Searching documents… | పత్రాలను వెతుకుతున్నాం… |
| query.step_run | Running the query… | క్వెరీ నడుపుతున్నాం… |
| query.step_explain | Explaining the result… | ఫలితాన్ని వివరిస్తున్నాం… |
| query.still_working | Still working — some questions take up to 25 seconds. | ఇంకా పని జరుగుతోంది — కొన్ని ప్రశ్నలకు 25 సెకన్ల వరకు పట్టవచ్చు. |
| query.answer_heading | Answer | సమాధానం |
| query.rationale | How this was worked out | ఇది ఎలా లెక్కించబడింది |
| query.show_sql | Show SQL | SQL చూపించు |
| query.hide_sql | Hide SQL | SQL దాచు |
| query.copy_sql | Copy SQL | SQL కాపీ చేయండి |
| query.sql_copied | SQL copied | SQL కాపీ అయింది |
| query.rows_heading | Records used ({{count}}) | ఉపయోగించిన రికార్డులు ({{count}}) |
| query.rows_truncated | Showing the first 200 of {{count}} rows. | {{count}} వరుసలలో మొదటి 200 చూపిస్తున్నాం. |
| query.no_rows | No matching records in your jurisdiction. | మీ అధికార పరిధిలో సరిపోలే రికార్డులు లేవు. |
| query.view_trace | View sources and steps | మూలాలు, దశలు చూడండి |
| query.meta | {{seconds}} s · {{model}} · prompt {{version}} | {{seconds}} సె · {{model}} · ప్రాంప్ట్ {{version}} |
| query.rephrase | Rephrase | మళ్లీ రాయండి |
| query.history | Recent questions | ఇటీవలి ప్రశ్నలు |
| query.history_empty | No questions yet. | ఇంకా ప్రశ్నలు లేవు. |
| query.citation_aria | Source {{n}}: {{title}}, page {{page}} | మూలం {{n}}: {{title}}, పేజీ {{page}} |
| query.reject_reason.PARSE_ERROR | The generated query could not be read. | రూపొందించిన క్వెరీని చదవలేకపోయాం. |
| query.reject_reason.NOT_SELECT | Only read-only questions are allowed. | చదవడానికి మాత్రమే ఉన్న ప్రశ్నలు అనుమతించబడతాయి. |
| query.reject_reason.MULTI_STATEMENT | The question produced more than one query. | ప్రశ్న ఒకటి కంటే ఎక్కువ క్వెరీలను సృష్టించింది. |
| query.reject_reason.DISALLOWED_SCHEMA | The question needs data KAVACH cannot read. | KAVACH చదవలేని డేటా ఈ ప్రశ్నకు అవసరం. |
| query.reject_reason.DISALLOWED_TABLE | The question needs a table that is not available. | అందుబాటులో లేని పట్టిక ఈ ప్రశ్నకు అవసరం. |
| query.reject_reason.DISALLOWED_FUNCTION | The query used a function that is not allowed. | అనుమతి లేని ఫంక్షన్‌ను క్వెరీ ఉపయోగించింది. |
| query.reject_reason.STATEMENT_TIMEOUT | The query took too long. Narrow the area or time period. | క్వెరీకి చాలా సమయం పట్టింది. ప్రాంతం లేదా కాలాన్ని తగ్గించండి. |
| query.reject_reason.PERMISSION_DENIED | The query tried to read data you cannot access. | మీకు ప్రాప్యత లేని డేటాను క్వెరీ చదవడానికి ప్రయత్నించింది. |
| query.reject_reason.OUT_OF_SCOPE | The question asks about an area outside your jurisdiction. | ప్రశ్న మీ అధికార పరిధి వెలుపలి ప్రాంతం గురించి అడుగుతోంది. |

**Accessibility.** Focus order: Page title, Recent (mobile) / history list (desktop), conversation (each card: answer heading, rationale, Show SQL, rows table, citations, View sources), More options, question textarea, Ask. Loading step text in an aria-live=polite region, throttled to one change per 3 s. On answer: focus stays in the input; a polite announcement 'Answer ready' plus the first sentence is read; Shift+Tab reaches the card. Errors in the card use role=alert. Textarea font 1rem (no iOS zoom). Answer and rationale text get lang attribute from QueryResponse.language. SQL <pre> is keyboard-scrollable (tabindex=0, aria-label 'SQL query'). Citation [n] buttons have full accessible names (query.citation_aria).

**Visual.** 1) answer text, 2) rationale + rows, 3) SQL / meta (collapsed or caption). Tokens: Answer card --color-surface + --shadow-xs; route badge neutral; SQL block --color-surface-muted with --font-mono; warning/rejected cards use --color-warning-soft. Density: comfortable; rows table compact >=80rem. **Motion.** New card fades in 200ms (existing toast timing). Loading: Skeleton answer card + step text (not a bare spinner). Reduced motion: No fade; skeleton static.

**Events:** EVT-001, EVT-002, EVT-019 · **Acceptance:** AC-UX-004, AC-UX-005, AC-UX-006, AC-UX-007

### SCR-003 Retrieval trace drawer

- **App / file:** kavach-ui · `apps/kavach-ui/src/components/RetrievalTrace.tsx (inside Drawer)` · route `#/query?trace=<queryId>&source=<n> (drawer state in URL so Back closes it)`
- **Purpose:** Show how an answer was produced: route decision and reason, ordered steps with timings, and every cited source with document, page and excerpt.
- **User goal:** Check where an answer came from before relying on it.
- **Trace:** FR-005 AC-005-2, AC-005-3 → REQ-003
- **Roles:** ROLE-007, ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-002 'View sources and steps'; SCR-002 citation [n] (opens scrolled to source n) · **Exit:** SCR-002
- **Primary action:** Close (`common.close`) → SCR-002
- **Secondary:** Read excerpt (`trace.open_excerpt`)

**Layout — mobile (< 48rem):** Bottom sheet (max-height 90dvh, overflow-y auto, drag handle decorative), header with title + Close (2.75rem). Sections: 'Route' (badge + routeReason), 'Steps' ordered list (step name, duration, short detail), 'Sources' list ([n] title, page, excerpt up to 1200 chars, licence/doc type). Footer: total time; safe-area bottom padding.

**Layout — desktop (≥ 48rem):** >=48rem: right Drawer width min(100%, 28rem), full height; same sections.

**Components:** CMP-008 Drawer; CMP-009 RetrievalTrace; CMP-007 CitationLink; CMP-031 SkeletonBlock

**Data:** trace + citations: `QueryResponse.trace[] / citations[] (already loaded)`; excerpt: `GET /api/v1/documents/{documentId}/excerpts/{chunkId} (only when the excerpt is longer than shown)`

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Route, steps and sources shown. | — |
| empty | No documents used (route SQL): Sources section says trace.no_sources. No trace returned: trace.no_steps. | — |
| loading | Skeleton lines inside the source item while an excerpt is fetched. | — |
| error | Excerpt fetch failed: inline trace.excerpt_error with Retry; rest of drawer usable. NOT_FOUND: common.not_found_or_no_access. | NOT_FOUND, INTERNAL_ERROR |
| rejected | For a QUERY_REJECTED answer: steps up to VALIDATE, last step marked 'Stopped: <reason>' in text. | QUERY_REJECTED |
| offline | Trace from cached QueryResponse; excerpt fetch disabled with common.offline_action_disabled. | — |

| Key | en | te |
|---|---|---|
| trace.title | Sources and steps | మూలాలు మరియు దశలు |
| trace.route | How the question was routed | ప్రశ్నను ఎలా మళ్లించారు |
| trace.steps | Steps | దశలు |
| trace.sources | Sources | మూలాలు |
| trace.total_time | Total time: {{seconds}} s | మొత్తం సమయం: {{seconds}} సె |
| trace.step_duration | {{seconds}} s | {{seconds}} సె |
| trace.step.ROUTE | Choose data, documents or both | డేటా, పత్రాలు లేదా రెండూ ఎంచుకోవడం |
| trace.step.DICTIONARY | Load data dictionary | డేటా నిఘంటువు లోడ్ |
| trace.step.NL_TO_SQL | Write the query | క్వెరీ రాయడం |
| trace.step.VALIDATE | Check the query is safe | క్వెరీ సురక్షితమో తనిఖీ |
| trace.step.EXECUTE | Run the query | క్వెరీ నడపడం |
| trace.step.RATIONALE | Explain the result | ఫలితాన్ని వివరించడం |
| trace.step.RETRIEVE | Search documents | పత్రాల శోధన |
| trace.step.DOCS_ANSWER | Answer from documents | పత్రాల నుండి సమాధానం |
| trace.step.MASK | Hide personal details before sending to AI | AIకి పంపే ముందు వ్యక్తిగత వివరాలు దాచడం |
| trace.stopped | Stopped: {{reason}} | ఆగిపోయింది: {{reason}} |
| trace.page | Page {{page}} | పేజీ {{page}} |
| trace.open_excerpt | Read full excerpt | పూర్తి భాగం చదవండి |
| trace.no_sources | No documents were used for this answer. | ఈ సమాధానానికి పత్రాలు ఉపయోగించలేదు. |
| trace.no_steps | No steps were recorded for this answer. | ఈ సమాధానానికి దశలు నమోదు కాలేదు. |
| trace.excerpt_error | Could not load this excerpt. | ఈ భాగాన్ని లోడ్ చేయలేకపోయాం. |

**Accessibility.** Focus order: Drawer title, Close, Route, Steps list, Sources list (each: title, Read full excerpt). Opening moves focus to the drawer title; when opened from citation n, focus moves to source n's heading. role=dialog aria-modal; Esc and Back close; focus returns to the opener. Durations given in text, not only bar widths.

**Visual.** 1) sources, 2) steps, 3) route. Tokens: --shadow-md drawer; source number chip --color-brand-soft. Density: comfortable. **Motion.** Drawer/sheet enter 200ms ease-out (existing). Loading: Skeleton lines for excerpt. Reduced motion: Appears without slide.

**Events:** EVT-003, EVT-004 · **Acceptance:** AC-UX-008

### SCR-004 Image analysis

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/ImageAnalysis.tsx` · route `#/images`
- **Purpose:** Upload or capture an image, ask a question, and get a description, detected objects, readable text and number plates from the configured vision API — with the testing-policy notice that the image leaves the system unmasked.
- **User goal:** Get a quick, structured reading of a photo while knowing where the photo goes.
- **Trace:** FR-006 AC-006-1, AC-006-2, AC-006-4; BR-G2 image exception; §5 row 3 → REQ-004, REQ-005, REQ-006, REQ-017, REQ-028
- **Roles:** ROLE-007, ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-001 nav 'Image analysis' · **Exit:** SCR-004 (new analysis)
- **Primary action:** Analyse image (`image.analyse`) → same screen (results)
- **Secondary:** Take photo (`image.take_photo`); Choose file (`image.choose_file`); Analyse another image (`image.new`)

**Layout — mobile (< 48rem):** Single column: (1) ExternalApiNotice (warning, always visible, before the upload control); (2) upload area: 'Take photo' (primary-styled secondary, 3rem) and 'Choose file' buttons, DropZone hint on larger screens; (3) preview: <img> max-width 100%, max-height 70dvh, object-fit contain, with file name, type, size and 'Remove'; (4) Question textarea (optional); (5) 'Where is this image from?' provenance note (optional under testing, required under restricted); (6) StickyActionBar with 'Analyse image' full width. Results below: Description, Answer to your question, Objects grouped by category (Person, Weapon, Vehicle, Drug packet, Other) each with label + confidence in words and %, Text found, Number plates (mono, word-break: break-all), and a 'Record' block: SHA-256 (first 12 chars + copy), model, time.

**Layout — desktop (≥ 48rem):** >=48rem: two columns - left (image + form, sticky), right (results). Notice spans both columns at the top.

**Components:** CMP-013 ExternalApiNotice; CMP-011 DropZone + camera capture; CMP-012 UploadConfirm; CMP-021 Form controls: Field, Input, Select, Textarea; CMP-030 StickyActionBar; CMP-031 SkeletonBlock; CMP-032 EmptyState; CMP-041 PermissionNotice; CMP-003 OfflineBanner

**Data:** analyse: `POST /api/v1/images multipart {file, question<=1000, provenanceNote<=1000} -> ImageAnalysis`; reopen: `GET /api/v1/images/{imageId} (imageUrl signed <=5 min)`; policy + model name: `session/config: imagePolicy testing|restricted, visionModel (Q-004)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-002 | file | MIME and extension in JPEG/PNG/WebP (client pre-check; server checks magic bytes) | image.reason.UNSUPPORTED_TYPE | on select |
| VAL-003 | file | 0 < size <= 10 MB | image.reason.TOO_LARGE / image.reason.EMPTY_FILE | on select |
| VAL-004 | provenanceNote | required when imagePolicy=restricted; <=1000 chars | image.provenance_required | on submit |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | No image yet: notice + upload buttons + EmptyState hint image.empty_body. | — |
| default | Image selected, preview shown, Analyse enabled. | — |
| loading | Uploading: UploadConfirm progress bar. Analysing: skeleton result sections + image.analysing ('up to 25 seconds'); form locked. | — |
| success | Results rendered; focus moves to the 'Results' heading; 'Analyse another image' resets. | — |
| rejected | IMAGE_REJECTED: error Alert errors.image_rejected + image.reason.<REASON>; preview cleared if the file itself is bad; 'Nothing was stored' stated. | IMAGE_REJECTED (reasons UNSUPPORTED_TYPE, TOO_LARGE, EMPTY_FILE, CONTENT_MISMATCH, POLICY_RESTRICTED) |
| validation_error | Client-side file/type/size errors under the upload control before any upload; provenance required error under the field. | VALIDATION_ERROR |
| error | LLM_UNAVAILABLE: errors.llm_unavailable; image, question and note stay in the form; 'Try again' resubmits. INTERNAL_ERROR with requestId. | LLM_UNAVAILABLE, INTERNAL_ERROR |
| rate_limited | errors.rate_limited; Analyse disabled for Retry-After seconds. | RATE_LIMITED |
| permission_denied | Platform administrator: nav hidden, direct route PermissionNotice. | FORBIDDEN |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Upload and Analyse disabled with common.offline_action_disabled; previous results (cached) still readable. | — |

| Key | en | te |
|---|---|---|
| image.title | Image analysis | చిత్ర విశ్లేషణ |
| image.notice_title | Testing policy: this image leaves KAVACH | పరీక్షా విధానం: ఈ చిత్రం KAVACH నుండి బయటకు వెళ్తుంది |
| image.notice_body | Images you upload are sent, without masking, to an external vision service ({{model}}). Faces and number plates are not hidden. The upload, its fingerprint (SHA-256) and your name are recorded. | మీరు అప్‌లోడ్ చేసే చిత్రాలు మాస్క్ చేయకుండా బాహ్య విజన్ సేవ ({{model}})కు పంపబడతాయి. ముఖాలు, నంబర్ ప్లేట్లు దాచబడవు. అప్‌లోడ్, దాని వేలిముద్ర (SHA-256) మరియు మీ పేరు నమోదు చేయబడతాయి. |
| image.notice_restricted | Restricted policy: add where the image came from before analysing. | పరిమిత విధానం: విశ్లేషించే ముందు చిత్రం ఎక్కడి నుండి వచ్చిందో జోడించండి. |
| image.take_photo | Take photo | ఫోటో తీయండి |
| image.choose_file | Choose file | ఫైల్ ఎంచుకోండి |
| image.drop_hint | or drop an image here (JPEG, PNG or WebP, up to 10 MB) | లేదా చిత్రాన్ని ఇక్కడ వదలండి (JPEG, PNG లేదా WebP, 10 MB వరకు) |
| image.empty_body | Add a photo to see what's in it — people, weapons, vehicles, drug packets, text and number plates. | ఫోటోలో ఏముందో చూడటానికి జోడించండి — వ్యక్తులు, ఆయుధాలు, వాహనాలు, మాదకద్రవ్యాల ప్యాకెట్లు, వచనం, నంబర్ ప్లేట్లు. |
| image.remove | Remove image | చిత్రాన్ని తొలగించండి |
| image.preview_alt | Selected image: {{name}} | ఎంచుకున్న చిత్రం: {{name}} |
| image.question_label | Question about this image (optional) | ఈ చిత్రం గురించి ప్రశ్న (ఐచ్ఛికం) |
| image.question_placeholder | e.g. Is any weapon visible? | ఉదా: ఏదైనా ఆయుధం కనిపిస్తోందా? |
| image.provenance_label | Where is this image from? | ఈ చిత్రం ఎక్కడి నుండి? |
| image.provenance_hint_testing | Optional during testing. Example: 'test photo taken at training centre'. | పరీక్ష సమయంలో ఐచ్ఛికం. ఉదా: 'శిక్షణ కేంద్రంలో తీసిన పరీక్ష ఫోటో'. |
| image.provenance_required | Say where this image came from. | ఈ చిత్రం ఎక్కడి నుండి వచ్చిందో చెప్పండి. |
| image.analyse | Analyse image | చిత్రాన్ని విశ్లేషించండి |
| image.uploading | Uploading… {{percent}}% | అప్‌లోడ్ అవుతోంది… {{percent}}% |
| image.analysing | Analysing — this can take up to 25 seconds. | విశ్లేషిస్తున్నాం — 25 సెకన్ల వరకు పట్టవచ్చు. |
| image.results | Results | ఫలితాలు |
| image.description | What the image shows | చిత్రంలో ఏముంది |
| image.answer | Answer to your question | మీ ప్రశ్నకు సమాధానం |
| image.objects | Objects found | కనుగొన్న వస్తువులు |
| image.category.PERSON | People | వ్యక్తులు |
| image.category.WEAPON | Weapons | ఆయుధాలు |
| image.category.VEHICLE | Vehicles | వాహనాలు |
| image.category.DRUG_PACKET | Possible drug packets | మాదకద్రవ్యాల ప్యాకెట్లు కావచ్చు |
| image.category.OTHER | Other | ఇతరాలు |
| image.confidence | {{level}} confidence ({{percent}}%) | {{level}} విశ్వాసం ({{percent}}%) |
| image.text_found | Text found | కనుగొన్న వచనం |
| image.plates | Number plates | నంబర్ ప్లేట్లు |
| image.none_found | None found | ఏవీ కనుగొనలేదు |
| image.record | Record | రికార్డు |
| image.sha256 | Fingerprint (SHA-256) | వేలిముద్ర (SHA-256) |
| image.model | Analysed by {{model}} at {{time}} | {{time}}కి {{model}} విశ్లేషించింది |
| image.ai_caution | AI reading — verify before acting on it. | AI అంచనా — దీనిపై చర్య తీసుకునే ముందు నిర్ధారించుకోండి. |
| image.new | Analyse another image | మరో చిత్రాన్ని విశ్లేషించండి |
| image.nothing_stored | Nothing was stored. | ఏదీ నిల్వ చేయలేదు. |
| image.reason.UNSUPPORTED_TYPE | Use a JPEG, PNG or WebP image. | JPEG, PNG లేదా WebP చిత్రాన్ని ఉపయోగించండి. |
| image.reason.TOO_LARGE | The image is larger than 10 MB. | చిత్రం 10 MB కంటే పెద్దది. |
| image.reason.EMPTY_FILE | The file is empty. | ఫైల్ ఖాళీగా ఉంది. |
| image.reason.CONTENT_MISMATCH | The file is not really the image type its name says. | ఫైల్ దాని పేరులో చెప్పిన చిత్ర రకం కాదు. |
| image.reason.POLICY_RESTRICTED | The current image policy does not allow this upload. | ప్రస్తుత చిత్ర విధానం ఈ అప్‌లోడ్‌ను అనుమతించదు. |

**Accessibility.** Focus order: Title, notice, Take photo, Choose file, preview + Remove, question, provenance note, Analyse, results (Description, Answer, Objects, Text, Plates, Record). Upload progress via role=progressbar; 'Analysing' announced once (polite). On result, focus moves to the 'Results' heading; on rejection the error alert (role=alert) is announced and focus moves to the upload control. Preview <img> alt from image.preview_alt (file name; we do not use AI text as alt). Confidence given in words + % (not colour bars only). Detected-object boxes over the image are an enhancement and must be aria-hidden with the list as the source of truth.

**Visual.** 1) notice, 2) image + Analyse, 3) results. Tokens: Notice --color-warning-soft with --color-warning border; plates in --font-mono. Density: comfortable. **Motion.** None beyond existing button states. Loading: Progress bar for upload, skeleton sections for analysis. Reduced motion: Skeleton static.

**Events:** EVT-005, EVT-019 · **Acceptance:** AC-UX-009, AC-UX-010, AC-UX-011

### SCR-005 Crime map

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/CrimeMap.tsx` · route `#/map?area=<path>&window=<7d|30d|90d|365d>&layers=<csv>`
- **Purpose:** Show live incidents (last 24 h), heatmap and hotspots for an area in the user's jurisdiction and a time window, with a legend, data-quality count and — when analytics is down — the last computed layers and their timestamp.
- **User goal:** See where crime is concentrating in my area right now and over recent weeks.
- **Trace:** FR-011 AC-011-1, AC-011-5; FR-010 AC-010-1 (hotspots); §5 rows 5, 7; NFR-2 → REQ-010, REQ-011, REQ-012, REQ-013, REQ-007, REQ-017, REQ-018, REQ-029
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-001 nav 'Crime map'; SCR-008 FIR count / hotspots / FIRs-without-location tiles; SCR-007 'View on map' · **Exit:** SCR-007, SCR-008
- **Primary action:** Layers (`map.layers`) → layer sheet / panel
- **Secondary:** Change area (`map.area`); Time window (`map.window`); List view (`common.view_list`); Recompute hotspots (sub-division and above) (`map.recompute`); FIRs without location (`map.data_quality`)

**Layout — mobile (< 48rem):** Map fills the content area: height calc(100dvh - app bar - bottom nav - safe areas). Floating control row at top (horizontal, wraps; no horizontal scroll): Area chip (node name), Window chip, 'Layers' button. StaleDataNotice (when stale) below the control row. Bottom-left: collapsible Legend card; bottom-right: zoom +/- (2.75rem each, 0.5rem gap) and attribution ('© OpenStreetMap contributors' + boundary note) always visible above the bottom nav. 'Layers' opens a bottom sheet: LayerToggleGroup (Live incidents 24 h, Heatmap, Hotspots - DBSCAN, Hotspots - K-means, Boundaries), DataQuality chip, 'Recompute hotspots' (if permitted), 'List view'. Tapping a feature opens a small bottom sheet (incident: crime head, station, registered time, precision; hotspot: cluster no, FIR count, method, window, computed time).

**Layout — desktop (≥ 48rem):** >=48rem: left control panel 20rem (Area picker, Window select, layer toggles, Legend expanded, DataQualityPanel, Recompute) + map filling the rest; feature details in a popover anchored to the feature with a Close button (not hover-only).

**Components:** CMP-014 MapCanvas; CMP-015 LayerToggleGroup; CMP-016 HierarchyNodePicker (AreaPicker); CMP-017 TimeWindowSelect; CMP-018 MapLegend; CMP-019 StaleDataNotice; CMP-020 DataQualityPanel; CMP-024 EntityTable (table to cards); CMP-010 SyntheticDataBadge; CMP-031 SkeletonBlock; CMP-041 PermissionNotice; CMP-003 OfflineBanner

**Data:** basemap: `static PMTiles file for AP (bundled; works offline)`; live incidents: `GET /api/v1/map/incidents (last 24 h, occurrence/station precision, NONE excluded), poll 30 s`; heatmap: `GET /api/v1/map/heatmap?area&window`; hotspots: `GET /api/v1/map/hotspots?area&window&method -> MapLayer + provenance {computedAt, stale, modelVersionId}`; recompute: `POST /api/v1/map/hotspots/compute (sdpo and above)`; data quality: `GET /api/v1/map/data-quality -> counts {OCCURRENCE, STATION, NONE}`; boundaries: `Martin vector tiles from analytics.area_boundary`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-005 | area | path at or below a scope path (picker never offers others; URL-tampered value resets to home node) | errors.out_of_scope | on load |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Basemap + enabled layers; defaults: area = user's node, window = 30 days, layers = incidents + hotspots (DBSCAN). | — |
| loading | Basemap renders first (local); each layer toggle shows 'Loading' text until its data arrives; skeleton in the side panel/legend. | — |
| empty | No incidents in 24 h / no hotspots in window: overlay chip map.no_incidents / map.no_hotspots (map stays interactive). | — |
| stale | provenance.stale=true: StaleDataNotice map.stale ('Analytics is unavailable. Showing hotspots computed at {{time}}.') pinned under controls; legend entries for stale layers carry the timestamp; Recompute disabled with reason. | ANALYTICS_UNAVAILABLE (on recompute / stale flag on reads) |
| error | Layer fetch failed: that toggle shows map.layer_error + Retry; other layers unaffected. Tile server unreachable: boundaries toggle error. Recompute failure: toast errors.analytics_unavailable. | ANALYTICS_UNAVAILABLE, INTERNAL_ERROR, VALIDATION_ERROR |
| out_of_scope | Area outside scope (tampered URL): reset to home node + toast errors.out_of_scope. | OUT_OF_SCOPE |
| permission_denied | Analyst / platform administrator: no nav item; direct route PermissionNotice. No posting: common.no_posting_*. | FORBIDDEN, SCOPE_NOT_RESOLVED |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Basemap still works (bundled PMTiles). Layers from cache with StaleDataNotice (offline variant, cache time). Live polling paused: map.live_paused. Recompute disabled. | — |

| Key | en | te |
|---|---|---|
| map.title | Crime map | నేర మ్యాప్ |
| map.area | Area | ప్రాంతం |
| map.window | Time window | కాల వ్యవధి |
| map.window_7d | Last 7 days | గత 7 రోజులు |
| map.window_30d | Last 30 days | గత 30 రోజులు |
| map.window_90d | Last 90 days | గత 90 రోజులు |
| map.window_365d | Last 12 months | గత 12 నెలలు |
| map.layers | Layers | లేయర్లు |
| map.layer_incidents | Live incidents (24 h) | ప్రత్యక్ష సంఘటనలు (24 గం) |
| map.layer_heatmap | Heatmap | హీట్‌మ్యాప్ |
| map.layer_hotspots_dbscan | Hotspots (density clusters) | హాట్‌స్పాట్‌లు (సాంద్రత సమూహాలు) |
| map.layer_hotspots_kmeans | Hotspots (K-means) | హాట్‌స్పాట్‌లు (K-means) |
| map.layer_boundaries | Boundaries | సరిహద్దులు |
| map.layer_loading | Loading | లోడ్ అవుతోంది |
| map.layer_error | Could not load this layer. | ఈ లేయర్‌ను లోడ్ చేయలేకపోయాం. |
| map.legend | Legend | సూచిక |
| map.legend_incident_exact | Incident at reported location | నివేదించిన స్థలంలో సంఘటన |
| map.legend_incident_station | Incident placed at police station (approximate) | పోలీస్ స్టేషన్ వద్ద చూపిన సంఘటన (సుమారు) |
| map.legend_heat | Fewer → more FIRs | తక్కువ → ఎక్కువ FIRలు |
| map.legend_hotspot | Hotspot (numbered cluster) | హాట్‌స్పాట్ (సంఖ్య గల సమూహం) |
| map.legend_computed | Computed {{time}} | {{time}}న లెక్కించబడింది |
| map.stale | Analytics is unavailable. Showing layers computed at {{time}}. | విశ్లేషణ అందుబాటులో లేదు. {{time}}న లెక్కించిన లేయర్లు చూపిస్తున్నాం. |
| map.live_paused | Live updates paused while offline. | ఆఫ్‌లైన్‌లో ఉన్నప్పుడు ప్రత్యక్ష నవీకరణలు ఆగిపోయాయి. |
| map.new_incidents | {{count}} new incidents | {{count}} కొత్త సంఘటనలు |
| map.no_incidents | No FIRs registered in the last 24 hours in this area. | ఈ ప్రాంతంలో గత 24 గంటల్లో FIRలు నమోదు కాలేదు. |
| map.no_hotspots | No hotspots found for this area and period. | ఈ ప్రాంతం, కాలానికి హాట్‌స్పాట్‌లు లేవు. |
| map.recompute | Recompute hotspots | హాట్‌స్పాట్‌లను మళ్లీ లెక్కించండి |
| map.recompute_started | Recomputing hotspots… | హాట్‌స్పాట్‌లను మళ్లీ లెక్కిస్తున్నాం… |
| map.data_quality | FIRs without location | స్థానం లేని FIRలు |
| map.data_quality_body | {{none}} FIRs have no location and are not shown. {{station}} are shown at their police station. | {{none}} FIRలకు స్థానం లేదు, చూపబడవు. {{station}} వాటి పోలీస్ స్టేషన్ వద్ద చూపబడ్డాయి. |
| map.feature_incident | {{crimeHead}} · {{station}} · {{time}} | {{crimeHead}} · {{station}} · {{time}} |
| map.feature_hotspot | Hotspot {{n}}: {{count}} FIRs ({{method}}) | హాట్‌స్పాట్ {{n}}: {{count}} FIRలు ({{method}}) |
| map.attribution | © OpenStreetMap contributors (ODbL). Boundaries as per Survey of India. | © OpenStreetMap సహకారులు (ODbL). సరిహద్దులు సర్వే ఆఫ్ ఇండియా ప్రకారం. |
| map.region_label | Crime map of {{area}} | {{area}} నేర మ్యాప్ |
| map.zoom_in | Zoom in | జూమ్ ఇన్ |
| map.zoom_out | Zoom out | జూమ్ అవుట్ |
| map.list_heading | Incidents and hotspots in {{area}} | {{area}}లో సంఘటనలు, హాట్‌స్పాట్‌లు |

**Accessibility.** Focus order: Title, Area, Window, Layers (and toggles), Legend, Data quality, List view, map region (keyboard pan/zoom), zoom buttons, attribution. New live incidents: polite 'N new incidents' at most once per minute. Stale state announced once (role=status). Map is not the only way in: 'List view' renders incidents and hotspots as an EntityTable (data-label cells) for screen-reader and keyboard users. Approximate (station) incidents use a hollow ring - shape, not colour, differs. Hotspots carry a number label. Feature details open on tap/click/Enter, never on hover only.

**Visual.** 1) hotspots/heat, 2) live incidents, 3) controls and legend. Tokens: See design_system.map_colour_mapping; controls on --color-surface with --shadow-sm. Density: map-first; controls compact. **Motion.** flyTo on area change 600ms. Loading: Per-layer 'Loading' text + legend skeleton. Reduced motion: flyTo duration 0 (jump); heatmap fade disabled.

**Events:** EVT-006, EVT-007, EVT-019 · **Acceptance:** AC-UX-012, AC-UX-013, AC-UX-014, AC-UX-015

### SCR-006 Alert rules

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/AlertRules.tsx` · route `#/alert-rules`
- **Purpose:** List, create, edit and enable/disable alert rules (threshold, area within the officer's node, crime heads, window).
- **User goal:** Be told automatically when a crime type spikes in my area.
- **Trace:** FR-011 AC-011-2; auth-matrix SR-RULE-CONFIG → REQ-014, REQ-007, REQ-017
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004
- **Entry:** SCR-001 nav 'Alert rules'; SCR-007 'Manage rules' · **Exit:** SCR-007
- **Primary action:** New rule (`rules.new`) → rule form (Modal / bottom sheet)
- **Secondary:** Edit (`rules.edit`); Enable/disable switch (`rules.enabled`)

**Layout — mobile (< 48rem):** Title + 'New rule' primary (full width). Rule cards (EntityTable cards): name, area, crime heads (first 3 + '+N'), condition sentence ('5 or more in 24 hours'), owner, enabled Switch, Edit button. Form opens as bottom sheet (max-height 90dvh): Name; Area (HierarchyNodePicker limited to own node and below, default own node); Crime heads (searchable checkbox list, min 1); Window (number + unit select: minutes/hours/days); Threshold (number, inputMode=numeric); Enabled switch; live preview sentence 'Alert when 5 or more Theft, Burglary FIRs are registered in Guntur within 24 hours'; sticky footer Save / Cancel with safe-area.

**Layout — desktop (≥ 48rem):** >=48rem: table (Name, Area, Crime heads, Condition, Owner, Enabled, Actions); form in centred Modal width min(100%, 36rem); two-column field rows for Window + Threshold.

**Components:** CMP-024 EntityTable (table to cards); CMP-022 Modal (bottom sheet <48rem); CMP-021 Form controls: Field, Input, Select, Textarea; CMP-016 HierarchyNodePicker (AreaPicker); CMP-040 Switch; CMP-033 Toast; CMP-031 SkeletonBlock; CMP-032 EmptyState; CMP-041 PermissionNotice; CMP-003 OfflineBanner

**Data:** list: `GET /api/v1/alert-rules`; create: `POST /api/v1/alert-rules AlertRuleCreate`; update/enable: `PATCH /api/v1/alert-rules/{ruleId}`; crime heads: `code master (cctns m_crime_head via kavach-api; Q-008)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-006 | name | 3..200 chars | rules.validation_name | on blur + submit |
| VAL-007 | crimeHeads | at least one | rules.validation_crime_heads | on submit |
| VAL-008 | window | 15 <= minutes <= 43200 after unit conversion | rules.validation_window | on blur + submit |
| VAL-009 | threshold | integer >= 1 | rules.validation_threshold | on blur + submit |
| VAL-010 | areaPath | within the rule node (server CHECK alert_rule_area_within_node) | errors.alert_rule_area_outside_node | server response mapped to field |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | EmptyState rules.empty_title/body with 'New rule' button. | — |
| default | List of rules at or below the user's node; rules outside the user's edit scope are read-only (no Edit, switch disabled with rules.read_only). | — |
| loading | Skeleton cards/rows. | — |
| validation_error | Inline field errors; error summary at top of the sheet listing links to fields; focus to summary. | VALIDATION_ERROR, ALERT_RULE_AREA_OUTSIDE_NODE |
| error | List load failure: Alert + Retry. Save failure: Alert in sheet, form kept. Switch toggle failure: switch reverts + toast. | INTERNAL_ERROR, CONFLICT |
| success | Toast rules.saved; sheet closes; focus returns to the edited row / New rule button. | — |
| out_of_scope | Editing a rule that is no longer in scope or deleted: toast common.not_found_or_no_access, list refreshes. | NOT_FOUND, OUT_OF_SCOPE |
| permission_denied | CI, SHO, analyst, admin: no nav item; direct route PermissionNotice rules.no_access ('Alert rules are set by sub-division officers and above'). | FORBIDDEN, SCOPE_NOT_RESOLVED |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | List from cache with timestamp; New rule, Edit save and switches disabled. | — |

| Key | en | te |
|---|---|---|
| rules.title | Alert rules | హెచ్చరిక నియమాలు |
| rules.new | New rule | కొత్త నియమం |
| rules.edit | Edit | సవరించండి |
| rules.form_title_new | New alert rule | కొత్త హెచ్చరిక నియమం |
| rules.form_title_edit | Edit alert rule | హెచ్చరిక నియమాన్ని సవరించండి |
| rules.name | Rule name | నియమం పేరు |
| rules.area | Area | ప్రాంతం |
| rules.area_hint | Only your jurisdiction and units under it. | మీ అధికార పరిధి, దాని కింది యూనిట్లు మాత్రమే. |
| rules.crime_heads | Crime heads | నేర విభాగాలు |
| rules.crime_heads_search | Search crime heads | నేర విభాగాలను వెతకండి |
| rules.window | Within | లోపల |
| rules.unit_minutes | minutes | నిమిషాలు |
| rules.unit_hours | hours | గంటలు |
| rules.unit_days | days | రోజులు |
| rules.threshold | Alert when at least | కనీసం ఇన్ని అయితే హెచ్చరించు |
| rules.enabled | Rule is on | నియమం అమలులో ఉంది |
| rules.preview | Alert when {{threshold}} or more {{crimeHeads}} FIRs are registered in {{area}} within {{window}}. | {{window}} లోపల {{area}}లో {{threshold}} లేదా అంతకంటే ఎక్కువ {{crimeHeads}} FIRలు నమోదైతే హెచ్చరించు. |
| rules.condition | {{threshold}}+ in {{window}} | {{window}}లో {{threshold}}+ |
| rules.owner | Created by | సృష్టించినవారు |
| rules.read_only | Set by a senior office — view only | పై కార్యాలయం నిర్ణయించింది — చూడటానికి మాత్రమే |
| rules.saved | Alert rule saved | హెచ్చరిక నియమం సేవ్ అయింది |
| rules.turned_on | Rule turned on | నియమం ఆన్ చేయబడింది |
| rules.turned_off | Rule turned off | నియమం ఆఫ్ చేయబడింది |
| rules.empty_title | No alert rules yet | ఇంకా హెచ్చరిక నియమాలు లేవు |
| rules.empty_body | Create a rule to be alerted when crimes cluster in your area. | మీ ప్రాంతంలో నేరాలు గుమిగూడినప్పుడు హెచ్చరిక పొందడానికి నియమం సృష్టించండి. |
| rules.no_access | Alert rules are set by sub-division officers and above. | హెచ్చరిక నియమాలను సబ్-డివిజన్ అధికారులు, ఆ పై వారు నిర్ణయిస్తారు. |
| rules.error_summary | Fix {{count}} problems to save this rule | ఈ నియమాన్ని సేవ్ చేయడానికి {{count}} సమస్యలు సరిచేయండి |
| rules.validation_name | Enter a name of 3 to 200 characters. | 3 నుండి 200 అక్షరాల పేరు నమోదు చేయండి. |
| rules.validation_crime_heads | Choose at least one crime head. | కనీసం ఒక నేర విభాగం ఎంచుకోండి. |
| rules.validation_window | Choose between 15 minutes and 30 days. | 15 నిమిషాల నుండి 30 రోజుల మధ్య ఎంచుకోండి. |
| rules.validation_threshold | Enter a whole number of 1 or more. | 1 లేదా అంతకంటే ఎక్కువ పూర్ణ సంఖ్య నమోదు చేయండి. |

**Accessibility.** Focus order: Title, New rule, rule list (name, switch, Edit) ; sheet: title, error summary (if any), Name, Area, Crime heads search + checkboxes, Within (number, unit), Threshold, Rule is on, preview, Save, Cancel. Preview sentence is aria-live=polite (debounced 500 ms). Switch changes announce rules.turned_on/off via toast (role=status). Crime-head list is a fieldset of checkboxes with a search filter (not a multi-select listbox) so it works with screen readers and touch. Threshold input type=number inputMode=numeric 1rem.

**Visual.** 1) rule condition sentence, 2) enabled state, 3) metadata. Tokens: Disabled rules use --color-text-muted text + 'Off' label. Density: comfortable. **Motion.** Sheet enter 200ms (existing). Loading: Skeleton rows. Reduced motion: No slide.

**Events:** EVT-008, EVT-019 · **Acceptance:** AC-UX-016, AC-UX-017

### SCR-007 Alerts

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/Alerts.tsx` · route `#/alerts?status=OPEN&source=&crimeHead=&area=`
- **Purpose:** List rule and anomaly alerts at or below the user's node with filters, and let officers acknowledge (and senior officers close) them.
- **User goal:** Know what needs attention and record that I've seen it.
- **Trace:** FR-011 AC-011-2; FR-010 AC-010-3 (anomaly alerts); state machine SM-ALERT → REQ-015, REQ-007, REQ-017
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-001 nav 'Alerts' (badge = open count); SCR-008 Open alerts / Unusual station-weeks tiles · **Exit:** SCR-005, SCR-006
- **Primary action:** Acknowledge (`alerts.acknowledge`) → same list (row updates)
- **Secondary:** Close alert (sub-division and above; OI-09) (`alerts.close`); View on map (`alerts.view_on_map`); Manage rules (`alerts.manage_rules`)

**Layout — mobile (< 48rem):** Title. FilterChips row (Status: Open / Acknowledged / Closed with counts; Source: Rule / Unusual pattern) wrapping, plus 'More filters' button (crime head, area, window) opening a bottom sheet. 'N new alerts' pill at top when polling finds new ones (tap to insert; list does not jump). Alert cards: title (rule name or anomaly sentence), StatusBadge, sentence 'Observed 7 (rule: 5) in 24 h', area, crime head, raised time (relative + absolute), acknowledged by/at; actions row: Acknowledge (primary small, 2.75rem), View on map, Close (if permitted). Pagination at bottom.

**Layout — desktop (≥ 48rem):** >=48rem: filters in a toolbar; EntityTable (Alert, Area, Crime head, Observed/threshold, Raised, Status, Actions).

**Components:** CMP-025 FilterChips; CMP-024 EntityTable (table to cards); CMP-026 StatusBadge; CMP-016 HierarchyNodePicker (AreaPicker); CMP-017 TimeWindowSelect; CMP-023 ConfirmDialog; CMP-033 Toast; CMP-034 Pagination; CMP-031 SkeletonBlock; CMP-032 EmptyState; CMP-003 OfflineBanner

**Data:** list: `GET /api/v1/alerts?status&source&crimeHead&area&limit&offset (poll 30 s)`; acknowledge: `POST /api/v1/alerts/{alertId}/acknowledge`; close: `POST /api/v1/alerts/{alertId}/close (proposed, OI-09)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-024 | area filter | picker offers only nodes within scope; tampered URL value resets to home node | errors.out_of_scope | on load |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | No alerts for the filters: EmptyState alerts.empty_title ('No open alerts in your area') + 'Clear filters' when filters are active. | — |
| default | Default filter Status=Open, sorted newest first. | — |
| loading | Skeleton cards; filters stay usable. | — |
| success | Acknowledge: row updates in place to Acknowledged with 'by you, just now'; toast alerts.acknowledged; focus stays on the row (moves to next row's Acknowledge if the row leaves the filtered list). | — |
| error | ALERT_STATUS_INVALID (already acknowledged/closed by someone else): toast errors.alert_status_invalid; row refreshed with the other officer's name. Load failure: Alert + Retry. | ALERT_STATUS_INVALID, NOT_FOUND, INTERNAL_ERROR, VALIDATION_ERROR |
| permission_denied | Analyst/admin: no nav, PermissionNotice. Close hidden for CI/SHO. | FORBIDDEN, SCOPE_NOT_RESOLVED, OUT_OF_SCOPE |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Cached list with timestamp; Acknowledge/Close disabled; polling paused. | — |

| Key | en | te |
|---|---|---|
| alerts.title | Alerts | హెచ్చరికలు |
| alerts.status_open | Open | తెరిచి ఉన్నవి |
| alerts.status_acknowledged | Acknowledged | స్వీకరించినవి |
| alerts.status_closed | Closed | మూసివేసినవి |
| alerts.source_rule | Rule | నియమం |
| alerts.source_anomaly | Unusual pattern | అసాధారణ ధోరణి |
| alerts.more_filters | More filters | మరిన్ని ఫిల్టర్లు |
| alerts.clear_filters | Clear filters | ఫిల్టర్లు తొలగించండి |
| alerts.anomaly_title | Unusual {{crimeHead}} count at {{station}} | {{station}}లో అసాధారణ {{crimeHead}} సంఖ్య |
| alerts.observed | Observed {{observed}} (rule: {{threshold}}) in {{window}} | {{window}}లో {{observed}} గమనించారు (నియమం: {{threshold}}) |
| alerts.raised | Raised {{relative}} ({{time}}) | {{relative}} వచ్చింది ({{time}}) |
| alerts.acknowledged_by | Acknowledged by {{name}}, {{relative}} | {{name}} స్వీకరించారు, {{relative}} |
| alerts.acknowledge | Acknowledge | స్వీకరించండి |
| alerts.acknowledged | Alert acknowledged | హెచ్చరిక స్వీకరించబడింది |
| alerts.close | Close alert | హెచ్చరికను మూసివేయండి |
| alerts.close_confirm_title | Close this alert? | ఈ హెచ్చరికను మూసివేయాలా? |
| alerts.close_confirm_body | It will move to Closed for everyone in {{area}}. | ఇది {{area}}లో అందరికీ 'మూసివేసినవి'కి వెళ్తుంది. |
| alerts.view_on_map | View on map | మ్యాప్‌లో చూడండి |
| alerts.manage_rules | Manage rules | నియమాలను నిర్వహించండి |
| alerts.new_alerts | {{count}} new alerts — show | {{count}} కొత్త హెచ్చరికలు — చూపించు |
| alerts.empty_title | No alerts match | సరిపోలే హెచ్చరికలు లేవు |
| alerts.empty_body | No open alerts in your area right now. | ప్రస్తుతం మీ ప్రాంతంలో తెరిచి ఉన్న హెచ్చరికలు లేవు. |

**Accessibility.** Focus order: Title, filter chips, More filters, new-alerts pill, alert list (title, actions), pagination. New alerts pill is role=status (polite), not auto-inserted. Acknowledge result toast role=status. Chips aria-pressed with count in text. Status badge text + colour. Card titles are headings (h3) for quick navigation.

**Visual.** 1) open alerts with observed vs threshold, 2) actions, 3) metadata. Tokens: Open --color-state-open badge; anomaly source uses --color-warning badge; acknowledged rows --color-surface-muted. Density: comfortable. **Motion.** Row status change: background flash 140ms (existing transition). Loading: Skeleton cards. Reduced motion: No flash.

**Events:** EVT-009, EVT-019 · **Acceptance:** AC-UX-018, AC-UX-019

### SCR-008 Role dashboard (State / Range / District / Sub-division / Circle / Station)

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/RoleDashboard.tsx` · route `#/dashboard?level=<LEVEL>&node=<path>&from=&to=`
- **Purpose:** Give each officer a KPI view of their node (and drill-down to any node below) with trend and 4-week forecast; station variant leads with the issued patrol plan for the current shift.
- **User goal:** Know in one glance how my area is doing and what needs my action.
- **Trace:** FR-011 AC-011-3; FR-010 AC-010-2 (trend/forecast); CAV-002 (KPI set proposed in this handoff); NFR-3 → REQ-016, REQ-007, REQ-017, REQ-018, REQ-029, REQ-024
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-001 (officer home); Drill-down from a higher-level dashboard · **Exit:** SCR-005, SCR-007, SCR-009, SCR-011, SCR-002
- **Primary action:** Open the KPI that needs action (tile) (`dashboard.kpi.*`) → per KPI drill (handoff.md section 7)
- **Secondary:** View a unit below (`dashboard.change_node`); Period (`dashboard.period`); Show chart as table (`common.show_table`)

**Layout — mobile (< 48rem):** Header: node name (active language; other language as secondary line), level label, SyntheticDataBadge, period chip (default last 30 days), 'View a unit below' button. Station variant: 'Today's patrol plan' card first (areas list with officers/vehicles, expiry, issued by; mini map thumbnail; empty: dashboard.no_plan). KPI grid: 1 column <22.5rem, 2 columns >=22.5rem; tiles = value, label, delta vs previous period ('▲ 12% vs previous 30 days'), 'synthetic' in tile footer; clickable tiles are buttons with a chevron. Then: Trend card (weekly FIRs, 4-week forecast dashed + 80% band; crime-head select; 'Show as table'), Crime-head mix bar + table, Unusual station-weeks (top 5 list). Below district the forecast card shows dashboard.forecast_district_only with the parent district's forecast.

**Layout — desktop (≥ 48rem):** >=48rem: KPI grid 4 columns (6 at >=80rem); Trend card 2/3 width + crime-head mix 1/3; station plan card spans full width at top.

**Components:** CMP-027 StatCard (KPI tile); CMP-028 TrendLineChart with forecast band; CMP-010 SyntheticDataBadge; CMP-016 HierarchyNodePicker (AreaPicker); CMP-019 StaleDataNotice; CMP-024 EntityTable (table to cards); CMP-042 Tabs; CMP-014 MapCanvas; CMP-031 SkeletonBlock; CMP-041 PermissionNotice; CMP-003 OfflineBanner

**Data:** tiles: `GET /api/v1/dashboards/{level}?nodePath&from&to -> Dashboard {tiles[kpi,value,baseline,labelKey], provenance}`; trend + forecast: `GET /api/v1/analytics/trends?districtPath&crimeHead&weeks -> TrendResponse (stale + computedAt when analytics down)`; anomalies: `GET /api/v1/analytics/anomalies?area`; pending sign-offs: `GET /api/v1/signoff/queue (count only)`; issued plan (station/circle): `GET /api/v1/recommendations?status=ISSUED&shiftDate=today (SR-RECO-SHO)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-011 | period | from <= to and span <= 365 days | dashboard.validation_period | on change |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Tiles + charts for the user's own node and last 30 days. | — |
| loading | Tile skeletons (fixed height to avoid layout shift), chart skeleton. | — |
| empty | No FIRs in period: tiles show 0 and the trend card shows dashboard.no_data; station with no issued plan: dashboard.no_plan. | — |
| stale | Trend/forecast provenance.stale: StaleDataNotice on the trend card with computedAt; tiles unaffected. | ANALYTICS_UNAVAILABLE |
| error | Tiles call failed: Alert + Retry above the grid (charts may still render). Trend failed: card-level error + Retry. | INTERNAL_ERROR, VALIDATION_ERROR |
| out_of_scope | Node above the user's level or outside scope (tampered URL): reset to own node + toast errors.out_of_scope. | OUT_OF_SCOPE, FORBIDDEN |
| permission_denied | Analyst/admin: no Dashboard nav; direct route PermissionNotice. No posting: common.no_posting_*. | FORBIDDEN, SCOPE_NOT_RESOLVED |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Cached dashboard with DataFreshness timestamp; node/period changes limited to cached combinations. | — |

| Key | en | te |
|---|---|---|
| dashboard.title | Dashboard | డాష్‌బోర్డ్ |
| dashboard.level.STATE | State | రాష్ట్రం |
| dashboard.level.RANGE | Range | రేంజ్ |
| dashboard.level.DISTRICT | District | జిల్లా |
| dashboard.level.SUB_DIVISION | Sub-division | సబ్-డివిజన్ |
| dashboard.level.CIRCLE | Circle | సర్కిల్ |
| dashboard.level.POLICE_STATION | Police station | పోలీస్ స్టేషన్ |
| dashboard.change_node | View a unit below | కింది యూనిట్‌ను చూడండి |
| dashboard.back_to_own | Back to {{node}} | {{node}}కు తిరిగి |
| dashboard.period | Period | కాలం |
| dashboard.validation_period | Choose a start date before the end date, within 12 months. | 12 నెలల్లోపు, ముగింపు తేదీ కంటే ముందు ప్రారంభ తేదీ ఎంచుకోండి. |
| dashboard.delta_up | ▲ {{percent}}% vs previous {{days}} days | ▲ గత {{days}} రోజులతో పోలిస్తే {{percent}}% |
| dashboard.delta_down | ▼ {{percent}}% vs previous {{days}} days | ▼ గత {{days}} రోజులతో పోలిస్తే {{percent}}% |
| dashboard.delta_same | No change vs previous {{days}} days | గత {{days}} రోజులతో పోలిస్తే మార్పు లేదు |
| dashboard.trend | Weekly FIRs and 4-week forecast | వారపు FIRలు, 4 వారాల అంచనా |
| dashboard.forecast_label | Forecast (80% range) | అంచనా (80% పరిధి) |
| dashboard.forecast_district_only | Forecasts are made per district. Showing {{district}}. | అంచనాలు జిల్లా వారీగా చేస్తారు. {{district}} చూపిస్తున్నాం. |
| dashboard.crime_head | Crime head | నేర విభాగం |
| dashboard.crime_mix | Crime-head mix | నేర విభాగాల మిశ్రమం |
| dashboard.anomalies | Unusual station-weeks | అసాధారణ స్టేషన్-వారాలు |
| dashboard.no_data | No FIRs registered in this period. | ఈ కాలంలో FIRలు నమోదు కాలేదు. |
| dashboard.plan_title | Today's patrol plan ({{shift}}) | నేటి గస్తీ ప్రణాళిక ({{shift}}) |
| dashboard.plan_area | Area {{rank}}: {{officers}} officers, {{vehicles}} vehicles | ప్రాంతం {{rank}}: {{officers}} అధికారులు, {{vehicles}} వాహనాలు |
| dashboard.plan_issued_by | Issued by {{name}} at {{time}} · valid until {{expires}} | {{time}}కి {{name}} జారీ చేశారు · {{expires}} వరకు చెల్లుతుంది |
| dashboard.no_plan | No patrol plan has been issued to your station for this shift. | ఈ షిఫ్ట్‌కు మీ స్టేషన్‌కు గస్తీ ప్రణాళిక జారీ కాలేదు. |
| dashboard.ask_about | Ask about this | దీని గురించి అడగండి |
| dashboard.kpi.fir_count | FIRs registered | నమోదైన FIRలు |
| dashboard.kpi.crime_head_mix | Top crime heads | ప్రధాన నేర విభాగాలు |
| dashboard.kpi.pendency_60 | Pending over 60 days | 60 రోజులు దాటి పెండింగ్ |
| dashboard.kpi.pendency_90 | Pending over 90 days | 90 రోజులు దాటి పెండింగ్ |
| dashboard.kpi.arrests | Arrests | అరెస్టులు |
| dashboard.kpi.open_alerts | Open alerts | తెరిచి ఉన్న హెచ్చరికలు |
| dashboard.kpi.anomalies | Unusual station-weeks | అసాధారణ స్టేషన్-వారాలు |
| dashboard.kpi.hotspots | Active hotspots | క్రియాశీల హాట్‌స్పాట్‌లు |
| dashboard.kpi.forecast | Next 4 weeks forecast | రాబోయే 4 వారాల అంచనా |
| dashboard.kpi.pending_signoffs | Awaiting your sign-off | మీ ఆమోదం కోసం వేచి ఉన్నవి |
| dashboard.kpi.reco_status | Patrol plans this shift | ఈ షిఫ్ట్ గస్తీ ప్రణాళికలు |
| dashboard.kpi.issued_plan | Today's patrol plan | నేటి గస్తీ ప్రణాళిక |
| dashboard.kpi.geo_unresolved | FIRs without location | స్థానం లేని FIRలు |

**Accessibility.** Focus order: Title + node, View a unit below, Period, (station) patrol plan card, KPI tiles in reading order, trend card (crime head select, Show as table), crime mix, anomalies. Changing node or period announces 'Dashboard updated for <node>, <period>' (polite). Tile accessible name: '<label>: <value>, <delta sentence>'. Chart has a text summary ('Highest week: …; forecast next 4 weeks: …') and a data table toggle. KPI value font uses clamp(); Telugu labels wrap to 2 lines (no truncation of numbers).

**Visual.** 1) station plan (SHO) or exception tiles (open alerts, pending sign-offs, pendency 90), 2) volume tiles, 3) charts. Tokens: Tiles --color-surface/--shadow-xs; exception tiles with non-zero values get a left border in --color-state-critical (with text count); forecast dashed --color-brand, band --color-brand-soft. Density: comfortable mobile, compact >=80rem. **Motion.** Tile :active scale(0.98) (existing .stat-card--clickable). Loading: Fixed-height skeleton tiles + chart skeleton. Reduced motion: No scale; chart animation off.

**Events:** EVT-010, EVT-011, EVT-019 · **Acceptance:** AC-UX-020, AC-UX-021, AC-UX-022

### SCR-009 Sign-off queue (cross-app)

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/SignOffQueue.tsx` · route `#/signoff?app=&type=&area=`
- **Purpose:** One queue of AI outputs awaiting officer sign-off from KAVACH, DOPAMS, Forensic and Social Media, filtered to the officer's node, with per-app availability.
- **User goal:** See everything that needs my sign-off, most urgent first.
- **Trace:** FR-012 AC-012-1, AC-012-5, AC-012-6; architecture §4 flow 8 → REQ-021, REQ-020, REQ-007, REQ-017
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-001 nav 'Sign-off' (badge = items the user can sign); SCR-008 'Awaiting your sign-off' tile; SCR-011 'Open in sign-off queue' · **Exit:** SCR-010
- **Primary action:** Review (open item) (`queue.review`) → SCR-010
- **Secondary:** Filter by app / type / area (`queue.filter_app`); Retry unavailable app (`common.retry`)

**Layout — mobile (< 48rem):** Title + count. App FilterChips (All, KAVACH, DOPAMS, Forensic, Social Media; each with count; unavailable apps show 'unavailable' text). Per-app unavailable banners (warning Alert with Retry) above the list. List cards sorted by expiry soonest, then oldest: type badge, app badge, one-line summary from payload, area (node name), requested by + time, SlaCountdown for items with expiresAt, and a status line when the user cannot sign: 'You requested this — another officer must sign' or 'Needs rank SP/CP or above — view only'. Whole card is a link to SCR-010 (2.75rem+).

**Layout — desktop (≥ 48rem):** >=48rem: master-detail - list column 24rem on the left, SCR-010 detail in the right pane (URL keeps the selected item); >=80rem list 28rem.

**Components:** CMP-025 FilterChips; CMP-024 EntityTable (table to cards); CMP-026 StatusBadge; CMP-036 SlaCountdown (expiry); CMP-016 HierarchyNodePicker (AreaPicker); CMP-034 Pagination; CMP-031 SkeletonBlock; CMP-032 EmptyState; CMP-041 PermissionNotice; CMP-003 OfflineBanner

**Data:** queue: `GET /api/v1/signoff/queue?app&outputType&nodePath&limit -> SignoffQueue {items[AiOutput], sources[{app, available, error, count}]}`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-025 | filters | app must be one of kavach, dopams, forensic, social-media; area within scope (else reset + toast) | errors.out_of_scope | on load |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | EmptyState queue.empty_title 'Nothing waiting for your sign-off' (inbox icon). If some apps were unavailable, the banner remains so empty is not mistaken for 'all clear'. | — |
| default | Merged list; signable items first within the same expiry bucket. | — |
| loading | Skeleton cards; chips show counts as they arrive. | — |
| partial | sources[].available=false: per-app warning banner queue.app_unavailable ('{{app}} is not responding. Its items are not shown.') + Retry; others listed. | SIGNOFF_APP_UNAVAILABLE, DELEGATION_TOKEN_INVALID / DELEGATION_TOKEN_EXPIRED / DELEGATION_TOKEN_AUDIENCE (non-user-visible; reported per app) |
| error | Whole queue failed: Alert + Retry. | INTERNAL_ERROR, VALIDATION_ERROR |
| permission_denied | Analyst/admin: no nav item; PermissionNotice. No posting: common.no_posting_*. SHO: list visible, every item 'view only' (no seeded adverse type has min rank 1). | FORBIDDEN, SCOPE_NOT_RESOLVED |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Cached queue with timestamp and banner; opening an item works from cache; signing disabled. | — |

| Key | en | te |
|---|---|---|
| queue.title | Awaiting sign-off | ఆమోదం కోసం వేచి ఉన్నవి |
| queue.count | {{count}} items | {{count}} అంశాలు |
| queue.filter_all | All | అన్నీ |
| queue.app.kavach | KAVACH | KAVACH |
| queue.app.dopams | DOPAMS | DOPAMS |
| queue.app.forensic | Forensic | ఫోరెన్సిక్ |
| queue.app.social-media | Social Media | సోషల్ మీడియా |
| queue.filter_type | Output type | అవుట్‌పుట్ రకం |
| queue.app_unavailable | {{app}} is not responding. Its items are not shown. | {{app}} స్పందించడం లేదు. దాని అంశాలు చూపబడలేదు. |
| queue.requested_by | Requested by {{name}}, {{relative}} | {{name}} అభ్యర్థించారు, {{relative}} |
| queue.expires_in | Expires in {{time}} | {{time}}లో గడువు ముగుస్తుంది |
| queue.own_request | You requested this — another officer must sign | మీరు అభ్యర్థించారు — వేరొక అధికారి ఆమోదించాలి |
| queue.rank_view_only | Needs {{rank}} or above — view only | {{rank}} లేదా పై ర్యాంక్ అవసరం — చూడటానికి మాత్రమే |
| queue.review | Review | సమీక్షించండి |
| queue.empty_title | Nothing waiting for your sign-off | మీ ఆమోదం కోసం ఏదీ వేచి లేదు |
| queue.empty_body | New AI outputs that need an officer's decision will appear here. | అధికారి నిర్ణయం అవసరమైన కొత్త AI అవుట్‌పుట్‌లు ఇక్కడ కనిపిస్తాయి. |
| output_type.RISK_FLAG | Risk flag | ప్రమాద సూచన |
| output_type.SUSPECT_LINK | Suspect link | అనుమానిత సంబంధం |
| output_type.PATROL_RECOMMENDATION | Patrol plan | గస్తీ ప్రణాళిక |
| output_type.LEGAL_SECTION_SUGGESTION | Legal section suggestion | చట్ట సెక్షన్ సూచన |
| output_type.DRAFTED_DOCUMENT | AI-drafted document | AI రూపొందించిన పత్రం |
| output_type.ESCALATION | Escalation | ఎస్కలేషన్ |
| rank.1 | SHO | SHO |
| rank.2 | CI | CI |
| rank.3 | SDPO / ACP | SDPO / ACP |
| rank.4 | SP / CP | SP / CP |
| rank.5 | Range IG / DIG | రేంజ్ IG / DIG |
| rank.6 | Addl. DGP | అదనపు DGP |
| rank.7 | DGP | DGP |

**Accessibility.** Focus order: Title, app chips, more filters, unavailable banners (Retry), list items. Count of items after load/filter (polite). Unavailable banners role=status. Each card is one <a> with an accessible name combining type, area, and expiry; 'view only' reason in text. Countdown text updates once a minute, not announced except <15 min.

**Visual.** 1) expiring and signable items, 2) others, 3) view-only items (muted). Tokens: Expiring <1 h: --color-warning countdown text + clock icon; view-only cards --color-text-muted. Density: comfortable. **Motion.** None beyond existing. Loading: Skeleton cards. Reduced motion: n/a

**Events:** EVT-019 · **Acceptance:** AC-UX-023, AC-UX-024

### SCR-010 Sign-off detail and decision

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/SignOffQueue.tsx (detail pane / route) + components/SignoffDecisionForm.tsx` · route `#/signoff/<app>/<outputId>`
- **Purpose:** Show one AI output with its explanation and sources, and record the officer's decision (concur / concur with changes / reject) with a required independent basis; server records identity, rank, designation and time.
- **User goal:** Decide quickly but defensibly whether this AI output may be used.
- **Trace:** FR-012 AC-012-2, AC-012-3, AC-012-5; §5 row 9; BR-G6 → REQ-019, REQ-020, REQ-021, REQ-022, REQ-018, REQ-017
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006
- **Entry:** SCR-009 item; Deep link from SCR-011 'Open in sign-off queue' · **Exit:** SCR-009, SCR-011
- **Primary action:** Concur and sign / Sign with changes / Reject and sign (`signoff.submit_*`) → ConfirmDialog -> POST sign-off -> recorded state
- **Secondary:** Back to queue (`detail.back`); Next item (`detail.next`)

**Layout — mobile (< 48rem):** Full page. Header: output type + app badge, StatusBadge, area, requested by + time, model ref, SlaCountdown (if expiresAt), SyntheticDataBadge for KAVACH analytics outputs. Section 'AI output': type-specific renderer - PATROL_RECOMMENDATION: map thumbnail of numbered cells + allocation table (rank, station, risk, officers, vehicles); LEGAL_SECTION_SUGGESTION: act + section list with titles; RISK_FLAG: score + subject reference; SUSPECT_LINK: the two subjects + link type; ESCALATION: reason; DRAFTED_DOCUMENT: scrollable text preview (65ch). Section 'Why the AI suggested this': ExplanationList (feature contributions / reasons). Section 'Sources': list of source references (record ids, documents) with links into the owning app where available. Section 'Your decision': SignoffDecisionForm - radio cards Concur / Concur with changes / Reject with hints; when Concur with changes: type-specific edit fields (patrol: officers/vehicles per area, bounded by station strength; legal: add/remove sections); basis textarea with live counter; permanent-note text. StickyActionBar (bottom, safe-area): primary button whose label follows the decision; disabled until valid; Back.

**Layout — desktop (≥ 48rem):** >=48rem: right pane of SCR-009 master-detail; decision form in a right-hand column (min 22rem) beside the output on >=80rem; action bar sticky to the pane bottom.

**Components:** CMP-029 SignoffDecisionForm; CMP-030 StickyActionBar; CMP-023 ConfirmDialog; CMP-026 StatusBadge; CMP-035 ExplanationList (feature contributions); CMP-036 SlaCountdown (expiry); CMP-014 MapCanvas; CMP-024 EntityTable (table to cards); CMP-010 SyntheticDataBadge; CMP-021 Form controls: Field, Input, Select, Textarea; CMP-033 Toast; CMP-031 SkeletonBlock; CMP-003 OfflineBanner

**Data:** item: `GET /api/v1/signoff/queue/{app}/{outputId} -> AiOutput {payload, explanation, sources, modelRef, requestedBy, minRankLevel, expiresAt, status, signoff}`; sign: `POST /api/v1/signoff/queue/{app}/{outputId}/signoff {decision CONCUR|MODIFY|REJECT, basis 20..4000, modifiedPayload?} -> SignoffResult (never sends signedAt, signerRank, signerNodePath)`; session: `SessionUser.rankLevel, userId (client-side pre-checks only; server is authoritative)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-012 | decision | one of CONCUR, MODIFY, REJECT | signoff.select_decision | on submit |
| VAL-013 | basis | trim length >= 20 and <= 4000; at least two words each with >= 3 letters, counting a letter plus its combining marks as one letter (Unicode \p{L}\p{M}*) so Telugu works | errors.ai_signoff_basis_invalid | live hint; error on blur and submit; server AI_SIGNOFF_BASIS_INVALID mapped to the field |
| VAL-014 | modifiedPayload | MODIFY requires at least one changed value; patrol counts integers >= 0 and total per station <= station strength | errors.ai_signoff_modify_payload_required | on submit |
| VAL-015 | form | client pre-checks: requestedBy != me (AI_SIGNOFF_SELF), rankLevel >= minRankLevel (AI_SIGNOFF_RANK), not expired (AI_SIGNOFF_EXPIRED) -> form replaced by read-only reason | queue.own_request / queue.rank_view_only / errors.ai_signoff_expired | on load |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Pristine form: no decision preselected (avoids nudging toward concur), submit disabled. | — |
| loading | Skeleton header and sections; form hidden until the item loads. | — |
| validation_error | Inline errors on decision/basis/modify fields; focus moves to the first invalid field; server field errors mapped the same way. | AI_SIGNOFF_BASIS_INVALID, AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED, VALIDATION_ERROR |
| submitting | After ConfirmDialog: primary shows progress text, form read-only; double submit prevented. | — |
| success | Form replaced by 'Sign-off recorded' panel with decision, name, rank, designation and server time from SignoffResult; StatusBadge updates; focus to that heading; 'Next item' button; toast signoff.recorded. | — |
| error | AI_SIGNOFF_WRITE_FAILED / SIGNOFF_APP_UNAVAILABLE: error Alert in the decision section with the exact message, form content kept, output still shown as Pending; 'Try again'. RATE_LIMITED: wait message. INTERNAL_ERROR with requestId. | AI_SIGNOFF_WRITE_FAILED, SIGNOFF_APP_UNAVAILABLE, RATE_LIMITED, INTERNAL_ERROR |
| already_decided | AI_SIGNOFF_NOT_PENDING (someone signed first): reload item and show the recorded sign-off read-only with errors.ai_signoff_not_pending; basis text the user typed is shown once in a collapsible 'Your unsent note' so it isn't silently lost. | AI_SIGNOFF_NOT_PENDING, AI_SIGNOFF_IMMUTABLE, AI_OUTPUT_STATUS_FINAL |
| expired | AI_SIGNOFF_EXPIRED or expiresAt passed: read-only, errors.ai_signoff_expired; for patrol plans a link to SCR-011 to generate a new one. | AI_SIGNOFF_EXPIRED |
| permission_denied | Form replaced by reason panel: own request (AI_SIGNOFF_SELF), rank too low (AI_SIGNOFF_RANK with rank name), out of jurisdiction (AI_SIGNOFF_OUT_OF_SCOPE), no ranked posting (SIGNER_POSTING_REQUIRED). Output remains viewable. | AI_SIGNOFF_SELF, AI_SIGNOFF_RANK, AI_SIGNOFF_OUT_OF_SCOPE, SIGNER_POSTING_REQUIRED, FORBIDDEN |
| not_found | common.not_found_or_no_access + Back to queue. | NOT_FOUND |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Item from cache readable; decision form disabled with common.offline_action_disabled; typed basis kept in component state only (not persisted to storage). | — |

| Key | en | te |
|---|---|---|
| detail.back | Back to queue | క్యూకు తిరిగి |
| detail.next | Next item | తదుపరి అంశం |
| detail.ai_output | AI output | AI అవుట్‌పుట్ |
| detail.why | Why the AI suggested this | AI ఇది ఎందుకు సూచించింది |
| detail.sources | Sources | మూలాలు |
| detail.model | Model: {{model}} | మోడల్: {{model}} |
| detail.requested | Requested by {{name}} on {{time}} | {{time}}న {{name}} అభ్యర్థించారు |
| detail.raises | raises the score | స్కోరును పెంచుతుంది |
| detail.lowers | lowers the score | స్కోరును తగ్గిస్తుంది |
| detail.no_explanation | No explanation was provided with this output. | ఈ అవుట్‌పుట్‌తో వివరణ ఇవ్వలేదు. |
| detail.unsent_note | Your unsent note | పంపని మీ గమనిక |
| detail.status.PENDING_REVIEW | Pending review | సమీక్షలో ఉంది |
| detail.status.SIGNED_CONCUR | Signed — concurred | ఆమోదించారు — ఏకీభవించారు |
| detail.status.SIGNED_MODIFIED | Signed — with changes | ఆమోదించారు — మార్పులతో |
| detail.status.REJECTED | Rejected | తిరస్కరించారు |
| detail.status.EXPIRED | Expired unsigned | ఆమోదం లేకుండా గడువు ముగిసింది |
| detail.status.INFORMATIONAL | Informational | సమాచారం మాత్రమే |
| signoff.decision | Your decision | మీ నిర్ణయం |
| signoff.concur | Concur | ఏకీభవిస్తున్నాను |
| signoff.concur_hint | The AI output is right and can be used as it is. | AI అవుట్‌పుట్ సరైనది, అలాగే ఉపయోగించవచ్చు. |
| signoff.modify | Concur with changes | మార్పులతో ఏకీభవిస్తున్నాను |
| signoff.modify_hint | Use it after the changes you make below. | మీరు కింద చేసే మార్పుల తర్వాత ఉపయోగించండి. |
| signoff.modify_unavailable | Changes are not available for this type of output. | ఈ రకం అవుట్‌పుట్‌కు మార్పులు అందుబాటులో లేవు. |
| signoff.reject | Reject | తిరస్కరించండి |
| signoff.reject_hint | It must not be used. | దీన్ని ఉపయోగించకూడదు. |
| signoff.basis | Your independent basis | మీ స్వతంత్ర ఆధారం |
| signoff.basis_hint | In your own words, why you decided this — what you checked beyond the AI. At least 20 characters and 2 words. | మీ మాటల్లో, ఈ నిర్ణయం ఎందుకు — AIకి మించి మీరు ఏమి తనిఖీ చేశారు. కనీసం 20 అక్షరాలు, 2 పదాలు. |
| signoff.basis_counter | {{chars}} characters · {{words}} words | {{chars}} అక్షరాలు · {{words}} పదాలు |
| signoff.permanent_note | A sign-off is permanent. Your name, rank, designation and the server time are recorded. | ఆమోదం శాశ్వతం. మీ పేరు, ర్యాంక్, హోదా మరియు సర్వర్ సమయం నమోదు చేయబడతాయి. |
| signoff.submit_concur | Concur and sign | ఏకీభవించి సంతకం చేయండి |
| signoff.submit_modify | Sign with changes | మార్పులతో సంతకం చేయండి |
| signoff.submit_reject | Reject and sign | తిరస్కరించి సంతకం చేయండి |
| signoff.confirm_title | Record this sign-off? | ఈ ఆమోదాన్ని నమోదు చేయాలా? |
| signoff.confirm_body | You are recording '{{decision}}' for {{output}}. This cannot be changed afterwards. | {{output}}కు '{{decision}}' నమోదు చేస్తున్నారు. తర్వాత దీన్ని మార్చలేరు. |
| signoff.confirm_yes | Record sign-off | ఆమోదాన్ని నమోదు చేయండి |
| signoff.recorded | Sign-off recorded | ఆమోదం నమోదైంది |
| signoff.recorded_detail | {{decision}} by {{name}} ({{rank}}, {{designation}}) at {{time}} | {{time}}కి {{name}} ({{rank}}, {{designation}}) {{decision}} |
| signoff.select_decision | Choose a decision. | ఒక నిర్ణయం ఎంచుకోండి. |

**Accessibility.** Focus order: Back, heading (type + area), status/expiry, AI output, Why, Sources, Your decision (radios), change fields (if Modify), basis, primary action, Back/Next. Basis counter is aria-live=polite, updated on pause (500 ms), and states when the minimum is met. Submit result: success panel heading receives focus; errors role=alert. Decision is a <fieldset><legend>; radio cards are native radios with labels covering the card (2.75rem+). No decision preselected. Primary button label reflects the decision so the consequence is explicit. ConfirmDialog focuses Cancel first (irreversible). Basis textarea 1rem font, min 5 rows, lang attribute follows UI language.

**Visual.** 1) the AI output, 2) why + sources, 3) decision + basis, 4) action bar. Tokens: Reject radio card uses --color-danger border when selected (with text); action bar --color-surface + --shadow-md top; recorded panel --color-success-soft. Density: comfortable. **Motion.** Modify fields expand (height) 200ms. Loading: Skeleton sections. Reduced motion: Instant expand.

**Events:** EVT-012, EVT-019 · **Acceptance:** AC-UX-025, AC-UX-026, AC-UX-027, AC-UX-028

### SCR-011 Patrol and resource recommendations

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/Recommendations.tsx` · route `#/recommendations?district=<path>&date=<yyyy-mm-dd>&shift=<MORNING|EVENING|NIGHT>&id=<recommendationId>`
- **Purpose:** For a district and shift, generate priority patrol areas with officer/vehicle allocation and reasons, route them to sign-off, and issue the signed plan to the stations.
- **User goal:** Put the right number of officers and vehicles where risk is highest this shift — with a senior officer's sign-off.
- **Trace:** FR-014 AC-014-1..3; FR-012 AC-012-1, AC-012-5 (expiry at end of shift); state machine SM-RECOMMENDATION → REQ-024, REQ-020, REQ-018, REQ-007, REQ-017
- **Roles:** ROLE-001, ROLE-002, ROLE-003
- **Entry:** SCR-001 nav 'Patrol plans'; SCR-008 'Patrol plans this shift' tile; SCR-010 after sign-off (patrol plan) · **Exit:** SCR-010, SCR-008
- **Primary action:** Generate and send for sign-off (no plan) / Issue to stations (signed plan) (`reco.generate / reco.issue`) → POST create -> pending; POST issue -> ISSUED
- **Secondary:** Open in sign-off queue (`reco.open_signoff`); List view of areas (`common.view_list`)

**Layout — mobile (< 48rem):** Pickers stacked: District (HierarchyNodePicker, district nodes in scope; default own district), Date (default today), Shift (SegmentedControl Morning/Evening/Night; default current). Plans for that district+date list (cards with StatusBadge: Pending sign-off / Signed / Rejected / Expired / Issued). Selected plan: SyntheticDataBadge, expiry SlaCountdown ('valid until end of shift'), map of numbered priority cells (height 50dvh, list-view toggle), allocation cards per area (rank, station, predicted risk in words + value, officers, vehicles, 'Reasons' expandable), totals per station vs available strength ('6 of 8 officers'). Sign-off block: who signed, decision, basis, modified values highlighted ('changed from 3 to 4'). StickyActionBar: primary action by status.

**Layout — desktop (≥ 48rem):** >=48rem: pickers in a toolbar; left 2/3 map, right 1/3 plan list + status + sign-off block; allocation EntityTable full width below.

**Components:** CMP-016 HierarchyNodePicker (AreaPicker); CMP-043 SegmentedControl (shift / route); CMP-014 MapCanvas; CMP-018 MapLegend; CMP-024 EntityTable (table to cards); CMP-026 StatusBadge; CMP-035 ExplanationList (feature contributions); CMP-036 SlaCountdown (expiry); CMP-010 SyntheticDataBadge; CMP-023 ConfirmDialog; CMP-030 StickyActionBar; CMP-019 StaleDataNotice; CMP-033 Toast; CMP-042 Tabs; CMP-031 SkeletonBlock; CMP-032 EmptyState; CMP-041 PermissionNotice; CMP-003 OfflineBanner

**Data:** create: `POST /api/v1/recommendations {districtPath, shiftDate, shift, topN?} -> Recommendation (status PENDING_SIGNOFF; ai_output PENDING_REVIEW; requester cannot sign)`; list: `GET /api/v1/recommendations?districtPath&shiftDate`; detail: `GET /api/v1/recommendations/{id} -> areas[], signoff, issue, provenance`; issue: `POST /api/v1/recommendations/{id}/issue`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-016 | district/date/shift | all required; a shift that has already ended cannot be generated | reco.validation_shift_past | on change |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | No plan for this district/date/shift: EmptyState reco.empty_title + primary 'Generate and send for sign-off'. | — |
| default | Selected plan rendered with status-specific primary action: PENDING_SIGNOFF -> 'Open in sign-off queue' (secondary) and note reco.pending_note ('Waiting for an SP/CP or higher with jurisdiction — you cannot sign your own request'); SIGNED (concur/modified) -> 'Issue to stations' primary; ISSUED -> read-only issued by/at; REJECTED -> basis shown, 'Generate again'; EXPIRED -> reco.expired_note + 'Generate again'. | — |
| loading | Generating: progress text reco.generating (analytics compute) with skeleton map + table; list/detail: skeletons. | — |
| success | Generated: toast reco.sent_for_signoff; plan shows Pending. Issued: toast reco.issued; status Issued; stations listed. | — |
| stale | provenance.stale on detail: StaleDataNotice; Generate disabled when analytics is down. | ANALYTICS_UNAVAILABLE |
| error | Generate failed: ANALYTICS_UNAVAILABLE Alert + Retry. Issue failed: RECOMMENDATION_NOT_SIGNED / AI_GATE_SIGNOFF_REQUIRED / AI_OUTPUT_NO_SIGNOFF -> 'not signed off' message and status refresh; RECOMMENDATION_ALREADY_ISSUED -> refresh to Issued; RECOMMENDATION_IMMUTABLE -> message. | ANALYTICS_UNAVAILABLE, RECOMMENDATION_NOT_SIGNED, RECOMMENDATION_ALREADY_ISSUED, RECOMMENDATION_IMMUTABLE, AI_GATE_SIGNOFF_REQUIRED, AI_OUTPUT_NO_SIGNOFF, VALIDATION_ERROR, INTERNAL_ERROR |
| out_of_scope | District outside scope (tampered URL): reset + toast; NOT_FOUND for an id outside scope. | OUT_OF_SCOPE, NOT_FOUND |
| permission_denied | Below district (SDPO/ACP, CI, SHO), analyst, admin: no nav item; PermissionNotice reco.no_access. SHO/CI see the issued plan on SCR-008. | FORBIDDEN, SCOPE_NOT_RESOLVED |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Cached plan readable; Generate and Issue disabled. | — |

| Key | en | te |
|---|---|---|
| reco.title | Patrol plans | గస్తీ ప్రణాళికలు |
| reco.district | District | జిల్లా |
| reco.date | Date | తేదీ |
| reco.shift | Shift | షిఫ్ట్ |
| reco.shift.MORNING | Morning | ఉదయం |
| reco.shift.EVENING | Evening | సాయంత్రం |
| reco.shift.NIGHT | Night | రాత్రి |
| reco.generate | Generate and send for sign-off | రూపొందించి ఆమోదానికి పంపండి |
| reco.generate_confirm_body | The plan goes to officers of rank SP/CP or above with jurisdiction over {{district}}. You cannot sign your own request. It expires at the end of the shift if unsigned. | ప్రణాళిక {{district}}పై అధికార పరిధి ఉన్న SP/CP లేదా పై ర్యాంక్ అధికారులకు వెళ్తుంది. మీ అభ్యర్థనను మీరే ఆమోదించలేరు. ఆమోదం లేకపోతే షిఫ్ట్ ముగిసేసరికి గడువు ముగుస్తుంది. |
| reco.generating | Working out priority areas… | ప్రాధాన్య ప్రాంతాలను లెక్కిస్తున్నాం… |
| reco.sent_for_signoff | Plan sent for sign-off | ప్రణాళిక ఆమోదానికి పంపబడింది |
| reco.pending_note | Waiting for sign-off by an SP/CP or higher with jurisdiction. You cannot sign your own request. | అధికార పరిధి ఉన్న SP/CP లేదా పై అధికారి ఆమోదం కోసం వేచి ఉంది. మీ అభ్యర్థనను మీరే ఆమోదించలేరు. |
| reco.open_signoff | Open in sign-off queue | ఆమోద క్యూలో తెరవండి |
| reco.issue | Issue to stations | స్టేషన్లకు జారీ చేయండి |
| reco.issue_confirm_title | Issue this plan to {{count}} stations? | ఈ ప్రణాళికను {{count}} స్టేషన్లకు జారీ చేయాలా? |
| reco.issue_confirm_body | Stations: {{stations}}. Issued plans cannot be changed. | స్టేషన్లు: {{stations}}. జారీ చేసిన ప్రణాళికలను మార్చలేరు. |
| reco.issued | Plan issued to stations | ప్రణాళిక స్టేషన్లకు జారీ అయింది |
| reco.issued_by | Issued by {{name}} at {{time}} | {{time}}కి {{name}} జారీ చేశారు |
| reco.valid_until | Valid until end of shift ({{time}}) | షిఫ్ట్ ముగిసే వరకు చెల్లుతుంది ({{time}}) |
| reco.expired_note | This plan expired unsigned at the end of the shift. | ఆమోదం లేకుండానే షిఫ్ట్ ముగియడంతో ఈ ప్రణాళిక గడువు ముగిసింది. |
| reco.generate_again | Generate again | మళ్లీ రూపొందించండి |
| reco.area_rank | Priority area {{rank}} | ప్రాధాన్య ప్రాంతం {{rank}} |
| reco.station | Station | స్టేషన్ |
| reco.risk | Predicted risk | అంచనా ప్రమాదం |
| reco.risk_level | {{level}} ({{value}}) | {{level}} ({{value}}) |
| reco.officers | Beat officers | బీట్ అధికారులు |
| reco.vehicles | Vehicles | వాహనాలు |
| reco.reasons | Reasons | కారణాలు |
| reco.strength_used | {{used}} of {{available}} available | అందుబాటులో ఉన్న {{available}}లో {{used}} |
| reco.changed_from | changed from {{old}} | {{old}} నుండి మార్చబడింది |
| reco.signed_by | Signed by {{name}} ({{rank}}) — {{decision}} | {{name}} ({{rank}}) ఆమోదించారు — {{decision}} |
| reco.empty_title | No plan for this shift yet | ఈ షిఫ్ట్‌కు ఇంకా ప్రణాళిక లేదు |
| reco.no_access | Patrol plans are prepared by district officers (SP/CP) and above. | గస్తీ ప్రణాళికలను జిల్లా అధికారులు (SP/CP), ఆ పై వారు రూపొందిస్తారు. |
| reco.validation_shift_past | This shift has already ended. Choose a current or later shift. | ఈ షిఫ్ట్ ఇప్పటికే ముగిసింది. ప్రస్తుత లేదా తర్వాతి షిఫ్ట్ ఎంచుకోండి. |
| reco.status.PENDING_SIGNOFF | Pending sign-off | ఆమోదం పెండింగ్ |
| reco.status.SIGNED | Signed | ఆమోదించబడింది |
| reco.status.REJECTED | Rejected | తిరస్కరించబడింది |
| reco.status.EXPIRED | Expired | గడువు ముగిసింది |
| reco.status.ISSUED | Issued | జారీ అయింది |

**Accessibility.** Focus order: Title, District, Date, Shift, plan list, selected plan (status, expiry, map/list toggle, allocation table, reasons), sign-off block, primary action. Generating progress (polite); status changes announced via toast (role=status). Map cells carry rank numbers; list view gives the same data. Risk given as words (High/Medium/Low per LLD cut-offs) + value. Shift segmented control is native radios.

**Visual.** 1) status + primary action, 2) map + allocation, 3) reasons and sign-off record. Tokens: Cells --color-brand outline, opacity by risk; issued status --color-success badge; expiry <1 h --color-warning. Density: comfortable. **Motion.** Map fitBounds 600ms. Loading: Skeleton map + table during generate. Reduced motion: Instant fitBounds.

**Events:** EVT-013, EVT-014, EVT-019 · **Acceptance:** AC-UX-029, AC-UX-030, AC-UX-031

### SCR-012 Model evaluation

- **App / file:** kavach-ui · `apps/kavach-ui/src/views/ModelEvaluation.tsx` · route `#/evaluation?model=<modelVersionId>`
- **Purpose:** Show model versions with their metrics beside naive baselines and thresholds, every metric labelled synthetic; let platform administrators start an evaluation run and open the UAT report.
- **User goal:** Know whether a model is good enough to trust (and, for admins, re-check it).
- **Trace:** FR-013 AC-013-1..5; BR-G1; BR-G7 (fairness report); state machines SM-MODEL-VERSION, SM-EVALUATION-RUN → REQ-025, REQ-018, REQ-017
- **Roles:** ROLE-008, ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006, ROLE-007
- **Entry:** SCR-001 nav 'Model evaluation' (admin home) · **Exit:** UAT report (opens in new tab)
- **Primary action:** Run evaluation (platform administrator only) (`eval.run`) → ConfirmDialog -> POST run -> RUNNING row
- **Secondary:** View metrics (`eval.view_metrics`); Open UAT report (`eval.uat_report`)

**Layout — mobile (< 48rem):** Persistent banner eval.synthetic_banner ('All metrics are computed on synthetic data, not real cases'). Tabs: All / Approved / Candidate / Rejected. Model cards: model name, version, type, StatusBadge, latest run status + date; 'View metrics' expands: metrics list (each row: metric name, value, baseline, threshold, Pass/Fail icon+word, 'synthetic' label), eval set version + short hash, split rule, fairness table (district, gender) for person-level models, UAT report link; 'Run evaluation' button on each card for admins.

**Layout — desktop (≥ 48rem):** >=48rem: EntityTable of versions (Model, Version, Type, Status, Latest run, Actions) with a detail pane/expanded row for metrics; metrics as a table (Metric, Value, Baseline, Threshold, Result, Data).

**Components:** CMP-024 EntityTable (table to cards); CMP-037 MetricRow with baseline; CMP-026 StatusBadge; CMP-010 SyntheticDataBadge; CMP-042 Tabs; CMP-023 ConfirmDialog; CMP-033 Toast; CMP-034 Pagination; CMP-031 SkeletonBlock; CMP-032 EmptyState; CMP-041 PermissionNotice; CMP-003 OfflineBanner

**Data:** versions: `GET /api/v1/evaluation/models -> ModelVersion[] with latestRun`; runs: `GET /api/v1/evaluation/runs?modelVersionId`; start: `POST /api/v1/evaluation/runs {modelVersionId, evalSetId?} (admin)`; run detail (poll 10 s while RUNNING): `GET /api/v1/evaluation/runs/{evalRunId}`; report: `GET /api/v1/evaluation/runs/{evalRunId}/report`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-017 | run | no RUNNING run for the same version + set (button disabled while running) | errors.evaluation_run_in_progress | on load and on submit |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | No model versions registered: EmptyState eval.empty_title. | — |
| default | Version list; Approved first. | — |
| loading | Skeleton rows/cards. | — |
| running | Row shows 'Running since {{time}}' (StatusBadge running); poll 10 s; after 30 min without finishing shows eval.run_stuck warning (OI-07). | — |
| success | Run finished: polite announcement eval.finished_passed / eval.finished_failed; failed version shows evaluation.model_below_threshold with the approved version still serving. | — |
| error | Start failed: EVALUATION_RUN_IN_PROGRESS -> message + jump to the running row; ANALYTICS_UNAVAILABLE -> Alert + Retry; report not yet available -> NOT_FOUND message eval.report_not_ready. | EVALUATION_RUN_IN_PROGRESS, ANALYTICS_UNAVAILABLE, NOT_FOUND, VALIDATION_ERROR, INTERNAL_ERROR |
| permission_denied | Non-admins: no Run evaluation button; a caption eval.admin_only explains who can run. Direct POST -> FORBIDDEN toast. | FORBIDDEN |
| session_expired | Full-page notice common.session_expired_title/body with 'Return to the platform' link; no local login form. | AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE |
| offline | Cached list with timestamp; Run disabled. | — |

| Key | en | te |
|---|---|---|
| eval.title | Model evaluation | మోడల్ మూల్యాంకనం |
| eval.synthetic_banner | All metrics are computed on synthetic data, not real cases. | అన్ని కొలమానాలు కృత్రిమ డేటాపై లెక్కించబడ్డాయి, నిజమైన కేసులపై కాదు. |
| eval.tab_all | All | అన్నీ |
| eval.status.CANDIDATE | Candidate | అభ్యర్థి |
| eval.status.APPROVED | Approved | ఆమోదించబడింది |
| eval.status.REJECTED | Rejected | తిరస్కరించబడింది |
| eval.status.RETIRED | Retired | విరమించబడింది |
| eval.run_status.RUNNING | Running | నడుస్తోంది |
| eval.run_status.PASSED | Passed | ఉత్తీర్ణం |
| eval.run_status.FAILED | Failed | విఫలం |
| eval.model | Model | మోడల్ |
| eval.version | Version | వెర్షన్ |
| eval.type | Type | రకం |
| eval.latest_run | Latest run | తాజా రన్ |
| eval.view_metrics | View metrics | కొలమానాలు చూడండి |
| eval.metric | Metric | కొలమానం |
| eval.value | Value | విలువ |
| eval.baseline | Simple baseline | సాధారణ బేస్‌లైన్ |
| eval.threshold | Required | అవసరం |
| eval.result | Result | ఫలితం |
| eval.pass | Pass | ఉత్తీర్ణం |
| eval.fail | Fail | విఫలం |
| eval.no_threshold | No threshold set | పరిమితి నిర్ణయించలేదు |
| eval.metric.PRECISION | Precision | ప్రెసిషన్ |
| eval.metric.RECALL | Recall | రీకాల్ |
| eval.metric.AUC | AUC | AUC |
| eval.metric.FPR | False-positive rate | తప్పుడు పాజిటివ్ రేటు |
| eval.metric.PRECISION_TOP_DECILE | Precision (top 10% areas) | ప్రెసిషన్ (టాప్ 10% ప్రాంతాలు) |
| eval.metric.PAI | Predictive accuracy index | అంచనా ఖచ్చితత్వ సూచిక |
| eval.metric.MASE | Forecast error (MASE) | అంచనా లోపం (MASE) |
| eval.metric.EXECUTION_ACCURACY | Query accuracy | క్వెరీ ఖచ్చితత్వం |
| eval.eval_set | Evaluation set {{version}} · {{hash}} | మూల్యాంకన సెట్ {{version}} · {{hash}} |
| eval.split_rule | Test data: {{rule}} | పరీక్ష డేటా: {{rule}} |
| eval.fairness | Fairness by district and gender | జిల్లా, లింగం వారీగా న్యాయబద్ధత |
| eval.uat_report | Open UAT report | UAT నివేదిక తెరవండి |
| eval.report_not_ready | The report is not ready yet. | నివేదిక ఇంకా సిద్ధం కాలేదు. |
| eval.run | Run evaluation | మూల్యాంకనం నడపండి |
| eval.run_confirm_title | Run evaluation for {{model}} {{version}}? | {{model}} {{version}}కు మూల్యాంకనం నడపాలా? |
| eval.run_confirm_body | If it falls below a threshold this version is marked Rejected; the approved version keeps serving. | పరిమితి కంటే తక్కువ వస్తే ఈ వెర్షన్ తిరస్కరించబడుతుంది; ఆమోదించిన వెర్షన్ సేవలో కొనసాగుతుంది. |
| eval.running_since | Running since {{time}} | {{time}} నుండి నడుస్తోంది |
| eval.run_stuck | This run has not reported back for 30 minutes. Check the analytics service. | ఈ రన్ 30 నిమిషాలుగా స్పందించలేదు. విశ్లేషణ సేవను తనిఖీ చేయండి. |
| eval.finished_passed | Evaluation finished: passed | మూల్యాంకనం పూర్తి: ఉత్తీర్ణం |
| eval.finished_failed | Evaluation finished: below threshold | మూల్యాంకనం పూర్తి: పరిమితి కంటే తక్కువ |
| eval.admin_only | Only platform administrators can run evaluations. | ప్లాట్‌ఫామ్ నిర్వాహకులు మాత్రమే మూల్యాంకనాలు నడపగలరు. |
| eval.empty_title | No models registered yet | ఇంకా మోడల్స్ నమోదు కాలేదు |

**Accessibility.** Focus order: Title, synthetic banner, tabs, version list (name, View metrics, Run evaluation), metrics table, fairness table, UAT report link. Run finished announced once (polite). Pass/Fail = icon + word; metric values with consistent decimals; tables have <caption> including 'synthetic data'. Report link states it opens in a new tab.

**Visual.** 1) status + pass/fail, 2) value vs baseline vs threshold, 3) dataset provenance. Tokens: Banner --color-warning-soft; Fail --color-danger text+icon; Pass --color-success. Density: compact tables >=80rem. **Motion.** Row expand 200ms. Loading: Skeleton rows. Reduced motion: Instant expand.

**Events:** EVT-015, EVT-019 · **Acceptance:** AC-UX-032, AC-UX-033

### SCR-013 Posting editor (platform-web)

- **App / file:** platform-web · `apps/platform-web/src/components/PostingEditor.tsx, opened from UsersPanel.tsx row actions` · route `platform-web admin users panel (panel state)`
- **Purpose:** Let a platform administrator add, schedule and end a user's postings (hierarchy node, role, effective dates, additional charge) and see the posting history; posting changes drive data scope within 15 minutes.
- **User goal:** Post an officer to the right unit from the right date without breaking their access.
- **Trace:** FR-008 AC-008-2, AC-008-4; state machine SM-USER-POSTING → REQ-008, REQ-007, REQ-026
- **Roles:** ROLE-008
- **Entry:** UsersPanel row action 'Postings' (new button next to existing row actions, UsersPanel.tsx:108) · **Exit:** UsersPanel
- **Primary action:** Save posting (`posting.save`) → POST posting -> list refresh
- **Secondary:** End posting (`posting.end`); Close (`common.close`)

**Layout — mobile (< 48rem):** Full-height bottom sheet / Drawer (max-height 90dvh) titled with the user's display name. Sections: (1) Current postings - cards: node name (active language; other language secondary), breadcrumb path, role, from-to, Additional charge badge, StatusBadge (Scheduled/Active), 'End posting' button; (2) Add posting form: Unit (HierarchyNodePicker, all nodes, search by code or English/Telugu name), Role (Select filtered to roles valid at the chosen node level; Analyst allowed at any level), Effective from (date, default today), Effective to (optional), 'Additional charge' Switch with hint, info line posting.scope_delay; (3) History (ended postings, newest first, read-only, collapsed by default). StickyActionBar: Save posting (full width).

**Layout — desktop (≥ 48rem):** >=48rem: right Drawer min(100%, 32rem) over the users table; From/To side by side.

**Components:** CMP-008 Drawer; CMP-016 HierarchyNodePicker (AreaPicker); CMP-021 Form controls: Field, Input, Select, Textarea; CMP-040 Switch; CMP-039 PostingList; CMP-026 StatusBadge; CMP-023 ConfirmDialog; CMP-030 StickyActionBar; CMP-033 Toast; CMP-002 LanguageSwitcher; CMP-031 SkeletonBlock; CMP-041 PermissionNotice

**Data:** postings: `GET /api/v1/platform/admin/users/{userId}/postings (newest effective_from first)`; create: `POST /api/v1/platform/admin/users/{userId}/postings PostingCreate {nodeId, roleTemplate, isAdditionalCharge, effectiveFrom, effectiveTo}`; end: `PATCH /api/v1/platform/admin/users/{userId}/postings/{postingId} {effectiveTo}`; nodes: `GET /api/v1/platform/hierarchy/nodes?q=&under=`; errors: `ENV-PLATFORM envelope { error: { code } } (differs from kavach ENV-API-CORE)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-018 | nodeId | required | posting.validation_node | on submit |
| VAL-019 | roleTemplate | required; must match node level (client mapping; server POSTING_ROLE_LEVEL_MISMATCH) | errors.posting_role_level_mismatch | on node change + submit |
| VAL-020 | effectiveTo | empty or >= effectiveFrom | errors.posting_dates_invalid | on blur |
| VAL-021 | dates | substantive postings must not overlap an existing substantive posting (client check against loaded list; server POSTING_OVERLAP) | errors.posting_overlap | on blur + submit |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| empty | User has no postings: posting.none ('No postings — this user sees no data') above the form. | — |
| default | Current postings + empty Add form. | — |
| loading | Skeleton list; form disabled until loaded (needed for overlap check). | — |
| validation_error | Field-level errors; overlap error names the conflicting posting and offers 'Mark as additional charge' quick fix. | POSTING_OVERLAP, POSTING_DATES_INVALID, POSTING_ROLE_LEVEL_MISMATCH, HIERARCHY_NODE_NOT_FOUND, HIERARCHY_PATH_INVALID, ROLE_TEMPLATE_UNKNOWN, ADMIN_BODY_INVALID |
| success | Toast posting.saved with posting.scope_delay; list refreshes; form resets; focus to the new posting card. | — |
| error | POSTING_HISTORY_IMMUTABLE (trying to edit an ended posting) -> toast + refresh; POSTING_NOT_FOUND / USER_NOT_FOUND -> message + close; network error -> common.network_error. | POSTING_HISTORY_IMMUTABLE, POSTING_NOT_FOUND, USER_NOT_FOUND, INTERNAL_ERROR |
| permission_denied | Non-admin never sees the action; server refusal shows errors.user_manage_permission_required. | USER_MANAGE_PERMISSION_REQUIRED, AUTH_REQUIRED, CLAIMS_DENIED |
| offline | platform-web has no offline cache: Save/End disabled while navigator.onLine is false with common.network_error banner. | — |

| Key | en | te |
|---|---|---|
| posting.open | Postings | పోస్టింగ్‌లు |
| posting.title | Postings for {{name}} | {{name}} పోస్టింగ్‌లు |
| posting.current | Current and upcoming | ప్రస్తుత మరియు రాబోయే |
| posting.history | Posting history | పోస్టింగ్ చరిత్ర |
| posting.add | Add posting | పోస్టింగ్ జోడించండి |
| posting.unit | Unit | యూనిట్ |
| posting.unit_search | Search by code or name (English or Telugu) | కోడ్ లేదా పేరుతో వెతకండి (ఇంగ్లీష్ లేదా తెలుగు) |
| posting.role | Role | పాత్ర |
| posting.from | Effective from | అమలు ప్రారంభం |
| posting.to | Effective to (optional) | అమలు ముగింపు (ఐచ్ఛికం) |
| posting.additional_charge | Additional charge | అదనపు బాధ్యత |
| posting.additional_charge_hint | Use for a temporary extra charge alongside the main posting. Main postings cannot overlap. | ప్రధాన పోస్టింగ్‌తో పాటు తాత్కాలిక అదనపు బాధ్యతకు ఉపయోగించండి. ప్రధాన పోస్టింగ్‌లు అతివ్యాప్తి కాకూడదు. |
| posting.scope_delay | Data access changes within 15 minutes. | డేటా ప్రాప్యత 15 నిమిషాల్లో మారుతుంది. |
| posting.save | Save posting | పోస్టింగ్ సేవ్ చేయండి |
| posting.saved | Posting saved | పోస్టింగ్ సేవ్ అయింది |
| posting.end | End posting | పోస్టింగ్ ముగించండి |
| posting.end_confirm_title | End this posting? | ఈ పోస్టింగ్‌ను ముగించాలా? |
| posting.end_date | Last day of posting | పోస్టింగ్ చివరి రోజు |
| posting.status.SCHEDULED | Scheduled | షెడ్యూల్ అయింది |
| posting.status.ACTIVE | Active | క్రియాశీలం |
| posting.status.ENDED | Ended | ముగిసింది |
| posting.dates | {{from}} – {{to}} | {{from}} – {{to}} |
| posting.open_ended | no end date | ముగింపు తేదీ లేదు |
| posting.none | No postings — this user sees no data. | పోస్టింగ్‌లు లేవు — ఈ వినియోగదారు ఏ డేటా చూడలేరు. |
| posting.make_additional | Mark as additional charge | అదనపు బాధ్యతగా గుర్తించండి |
| posting.validation_node | Choose a unit. | ఒక యూనిట్ ఎంచుకోండి. |
| role.dgp | DGP | DGP |
| role.addl_dgp | Addl. DGP | అదనపు DGP |
| role.range_ig | Range IG | రేంజ్ IG |
| role.range_dig | Range DIG | రేంజ్ DIG |
| role.cp | Commissioner of Police | పోలీస్ కమిషనర్ |
| role.sp | Superintendent of Police | పోలీస్ సూపరింటెండెంట్ |
| role.sdpo | SDPO | SDPO |
| role.acp | ACP | ACP |
| role.ci | Circle Inspector | సర్కిల్ ఇన్‌స్పెక్టర్ |
| role.sho | SHO | SHO |
| role.analyst | Analyst | విశ్లేషకుడు |

**Accessibility.** Focus order: Drawer title, Close, current postings (End posting), Add posting: Unit, Role, Effective from, Effective to, Additional charge, Save; History toggle. Node search results count (polite). Save result toast (role=status); errors role=alert linked to fields. Date inputs type=date with visible format hint; Telugu node names carry lang=te. platform-web users-table rows currently lack data-label; add it when the 'Postings' action is added (table-to-card rule).

**Visual.** 1) active posting, 2) add form, 3) history. Tokens: Active badge --color-state-active; additional charge badge --color-info. Density: comfortable. **Motion.** Drawer 200ms (platform-web existing). Loading: Skeleton cards. Reduced motion: No slide.

**Events:** EVT-016, EVT-019 · **Acceptance:** AC-UX-034, AC-UX-035

### SCR-014 Language switcher (platform-web and kavach-ui headers)

- **App / file:** platform-web + kavach-ui · `apps/platform-web/src/components/LanguageSwitcher.tsx (in ShellHeader, App.tsx:110); apps/kavach-ui/src/components/LanguageSwitcher.tsx` · route `header control (all routes)`
- **Purpose:** Switch the interface between English and Telugu instantly, remember the choice, and set the document language.
- **User goal:** Use the system in Telugu (or English) without hunting for a setting.
- **Trace:** FR-016 AC-016-1; BR-G5 → REQ-026, REQ-017
- **Roles:** ROLE-001, ROLE-002, ROLE-003, ROLE-004, ROLE-005, ROLE-006, ROLE-007, ROLE-008
- **Entry:** Header on every platform-web and kavach-ui screen; Platform login screen header (pre-auth) · **Exit:** SCR-001
- **Primary action:** Language menu (`common.language`) → menu with English / తెలుగు

**Layout — mobile (< 48rem):** Compact button in the app bar: globe icon + current language short name ('EN' / 'తె'), 2.75rem square minimum, aria-label 'Language: English'. Opens a small menu (anchored, or bottom sheet <22.5rem) with two options each written in its own script: 'English', 'తెలుగు' with a check mark on the current one.

**Layout — desktop (≥ 48rem):** >=48rem: button shows globe + full current language name ('English' / 'తెలుగు'); same menu.

**Components:** CMP-002 LanguageSwitcher; CMP-033 Toast

**Data:** persist: `localStorage platform_lang / kavach_lang (try/catch); initial value from SessionUser.language when present (Q-005)`; i18n: `i18next with locales {en,te} (platform-web new; kavach-ui new)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-026 | stored language | value read from storage or session must be en or te; anything else falls back to en | n/a (silent fallback) | on app start |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Current language shown; menu closed. | — |
| open | Menu open; focus on the checked item; Esc closes and returns focus. | — |
| success | Language changes immediately without reload; <html lang> updated; focus returns to the switcher; no toast (the change itself is the feedback). | — |
| loading | Locale bundles are bundled (no network), so no loading state. | — |
| error | localStorage unavailable: change still applies for the session (no error shown). | — |

| Key | en | te |
|---|---|---|
| common.language | Language | భాష |
| common.lang_en | English | English |
| common.lang_te | తెలుగు | తెలుగు |
| common.language_current | Language: {{name}} | భాష: {{name}} |

**Accessibility.** Focus order: Switcher button, then menu items (arrow keys), Esc back to button. None needed beyond the menu semantics; screen readers re-read the page title in the new language after switch (focus returns to the button whose label is now in the new language). Option labels carry lang attributes (lang=en / lang=te) so screen readers pronounce them correctly. Not a <select> because the header must keep 2.75rem targets and show the script. Applies :lang(te) line-height 1.6.

**Visual.** Quiet header control; never competes with page title. Tokens: Ghost button style (.ui-btn--ghost) with --color-text-muted icon. Density: compact. **Motion.** Menu 120ms (existing avatar-menu-in). Loading: n/a Reduced motion: No animation.

**Events:** EVT-017 · **Acceptance:** AC-UX-036, AC-UX-037

### SCR-015 Forensic case detail — legal-mapping approve/reject

- **App / file:** forensic-ui · `apps/forensic-ui/src/views/CaseDetail.tsx (replace badge list at :194-203) + src/components/SignoffDecisionForm.tsx` · route `forensic-ui case detail (existing)`
- **Purpose:** Let a forensic officer approve or reject each AI-suggested legal-section mapping on a case, with the same required basis field, recording through packages/ai-signoff.
- **User goal:** Confirm or reject the AI's legal sections for this case with a reason on record.
- **Trace:** FR-012 Components (forensic CaseDetail gains approve/reject), AC-012-2, AC-012-5, AC-012-6; DATA_MODEL §3.1 forensic.legal_mapping (SUGGESTED/PENDING_APPROVAL/CONFIRMED/REJECTED) → REQ-023, REQ-019, REQ-020, REQ-022, REQ-017
- **Roles:** ROLE-009
- **Entry:** forensic-ui case list -> case detail · **Exit:** forensic-ui case detail (same page, mapping updated)
- **Primary action:** Review (per AI-suggested mapping) (`legal.review`) → Modal with decision form
- **Locales:** forensic-ui: en, hi, pa, te (every new key in all four)

**Layout — mobile (< 48rem):** Section 'Applicable statutes' becomes a list (not badges): each row = statute code + name, source chip ('AI suggested' / 'Entered by officer'), StatusBadge (Suggested / Pending approval / Confirmed / Rejected), and for AI-suggested rows in SUGGESTED/PENDING_APPROVAL a 'Review' button (2.75rem). Review opens Modal as bottom sheet: mapping details, AI explanation and sources (from the linked ai_output), SignoffDecisionForm in approve-reject variant (Approve = CONCUR, Reject = REJECT), basis textarea, sticky footer 'Approve and sign' / 'Reject and sign' (label follows choice) + Cancel. Confirmed/Rejected rows show 'by {{name}}, {{time}}' and a 'View sign-off' disclosure with the basis.

**Layout — desktop (≥ 48rem):** >=48rem: rows as a table (Section, Source, Status, Decision, Action); Modal centred min(100%, 36rem).

**Components:** CMP-029 SignoffDecisionForm; CMP-022 Modal (bottom sheet <48rem); CMP-023 ConfirmDialog; CMP-026 StatusBadge; CMP-021 Form controls: Field, Input, Select, Textarea; CMP-033 Toast; CMP-003 OfflineBanner

**Data:** mappings: `GET /api/v1/legal/mappings/case/{id} (existing; must return status, mapping_source, ai_output_id)`; ai output: `GET /api/v1/ai-outputs/{outputId} (forensic-api, API-SIGN-002)`; sign: `POST /api/v1/ai-outputs/{outputId}/signoff {decision CONCUR|REJECT, basis} (forensic-api; legacy state set in the same transaction)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-022 | basis | same rule as VAL-013 | errors.ai_signoff_basis_invalid | live + submit |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Mappings list with statuses; Review only on AI-suggested pending rows; manual rows need no review. | — |
| empty | No mappings: section hidden (existing behaviour) — keep. | — |
| loading | Modal: skeleton for explanation while ai-output loads. | — |
| validation_error | Inline basis / decision errors. | AI_SIGNOFF_BASIS_INVALID, VALIDATION_ERROR |
| success | Modal closes; row shows Confirmed/Rejected with signer and time; toast signoff.recorded; focus returns to the row. | — |
| error | AI_SIGNOFF_WRITE_FAILED: error in modal, mapping stays pending, form kept. AI_GATE_SIGNOFF_REQUIRED (legacy confirm path hit without sign-off) -> message + refresh. | AI_SIGNOFF_WRITE_FAILED, AI_GATE_SIGNOFF_REQUIRED, AI_SIGNOFF_NOT_PENDING, INTERNAL_ERROR |
| permission_denied | Review button replaced by reason text when the user requested the output (AI_SIGNOFF_SELF), rank < CI (AI_SIGNOFF_RANK), out of jurisdiction, or no ranked posting. | AI_SIGNOFF_SELF, AI_SIGNOFF_RANK, AI_SIGNOFF_OUT_OF_SCOPE, SIGNER_POSTING_REQUIRED |
| offline | Review disabled (forensic-ui isOffline). | — |

| Key | en | te |
|---|---|---|
| legal.applicable_statutes | Applicable statutes | వర్తించే చట్టాలు |
| legal.source_ai | AI suggested | AI సూచించింది |
| legal.source_manual | Entered by officer | అధికారి నమోదు చేశారు |
| legal.status.SUGGESTED | Suggested | సూచించబడింది |
| legal.status.PENDING_APPROVAL | Pending approval | ఆమోదం పెండింగ్ |
| legal.status.CONFIRMED | Confirmed | నిర్ధారించబడింది |
| legal.status.REJECTED | Rejected | తిరస్కరించబడింది |
| legal.review | Review | సమీక్షించండి |
| legal.review_title | Review legal section {{section}} | చట్ట సెక్షన్ {{section}} సమీక్ష |
| legal.approve | Approve | ఆమోదించండి |
| legal.approve_and_sign | Approve and sign | ఆమోదించి సంతకం చేయండి |
| legal.reject_and_sign | Reject and sign | తిరస్కరించి సంతకం చేయండి |
| legal.decided_by | {{decision}} by {{name}}, {{time}} | {{time}}, {{name}} {{decision}} |
| legal.view_signoff | View sign-off | ఆమోదం చూడండి |
| signoff.decision | Your decision | మీ నిర్ణయం |
| signoff.reject | Reject | తిరస్కరించండి |
| signoff.basis | Your independent basis | మీ స్వతంత్ర ఆధారం |
| signoff.basis_hint | In your own words, why you decided this — what you checked beyond the AI. At least 20 characters and 2 words. | మీ మాటల్లో, ఈ నిర్ణయం ఎందుకు — AIకి మించి మీరు ఏమి తనిఖీ చేశారు. కనీసం 20 అక్షరాలు, 2 పదాలు. |
| signoff.basis_counter | {{chars}} characters · {{words}} words | {{chars}} అక్షరాలు · {{words}} పదాలు |
| signoff.permanent_note | A sign-off is permanent. Your name, rank, designation and the server time are recorded. | ఆమోదం శాశ్వతం. మీ పేరు, ర్యాంక్, హోదా మరియు సర్వర్ సమయం నమోదు చేయబడతాయి. |
| signoff.recorded | Sign-off recorded | ఆమోదం నమోదైంది |
| signoff.select_decision | Choose a decision. | ఒక నిర్ణయం ఎంచుకోండి. |

**Accessibility.** Focus order: Section heading, each mapping row (Review), modal: title, details, explanation, decision radios, basis, primary, Cancel. Result toast role=status; modal errors role=alert. Replace the current inline style gap with a class using var(--space-2) (CLAUDE.md §9). Raw <button>s need .ui-btn min-height.

**Visual.** 1) pending AI suggestions, 2) confirmed, 3) rejected (muted). Tokens: Pending --color-state-pending badge. Density: comfortable. **Motion.** Modal 200ms (existing). Loading: Skeleton in modal. Reduced motion: No slide.

**Events:** EVT-012 · **Acceptance:** AC-UX-038

### SCR-016 Domain-app Login -> platform sign-in redirect (DOPAMS, Forensic, Social Media)

- **App / file:** dopams-ui, forensic-ui, social-media-ui · `apps/{dopams,forensic,social-media}-ui/src/Login.tsx and SsoGate.tsx` · route `app root when no session`
- **Purpose:** Replace the direct password form (outside local dev) with a clear hand-off to the platform sign-in (password + authenticator code), and handle SSO return failures without offering a local-credentials path.
- **User goal:** Get into DOPAMS/Forensic/Social Media securely without being confused by two login screens.
- **Trace:** FR-015 AC-015-2, AC-015-5 (AUTH_DIRECT_LOGIN=false default); ADR-K7 → REQ-027, REQ-009, REQ-017
- **Roles:** ROLE-009
- **Entry:** Opening the domain app URL without a session; Return from platform with ?sso= token (SsoGate); Session expiry in the domain app · **Exit:** platform-web LoginScreen, domain app home
- **Primary action:** Continue to platform sign-in (`login.platform_continue`) → platform-web LoginScreen with return URL
- **Locales:** dopams-ui, forensic-ui, social-media-ui: en, hi, pa, te (SsoGate.tsx strings are hardcoded English today and must move to keys)

**Layout — mobile (< 48rem):** Existing login-page card (login.css): app brand (i18n-ignore brand name), heading login.platform_title, body login.platform_body, primary button 'Continue to platform sign-in' (full width, 3rem), small text login.platform_why. Redirect is triggered automatically on first load (location.assign) with the card visible as the fallback; no countdown. SsoGate failed variant: error-specific message, primary 'Return to the platform' (no 'Continue to sign in' local-credentials option). Local dev (AUTH_DIRECT_LOGIN=true): existing form plus a warning banner login.dev_mode.

**Layout — desktop (≥ 48rem):** Same card centred (existing login.css).

**Components:** CMP-038 SsoGate / PlatformRedirect; CMP-003 OfflineBanner; CMP-002 LanguageSwitcher

**Data:** direct-login flag: `build/runtime config of each UI (Q-007); POST /api/v1/auth/login returns 403 DIRECT_LOGIN_DISABLED when off`; sso exchange: `existing POST /api/v1/auth/platform-sso per app`

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Redirect card shown while location.assign to the platform runs. | — |
| loading | SsoGate exchanging (existing) on return. | — |
| error | SsoGate failed with code-specific message and 'Return to the platform'. DIRECT_LOGIN_DISABLED from a stale cached form: switch to redirect card with errors.direct_login_disabled. MFA_REQUIRED: back to platform. | PLATFORM_SSO_TOKEN_INVALID, PLATFORM_SSO_TOKEN_REPLAYED, PLATFORM_SSO_NO_LOCAL_USER, PLATFORM_SSO_NOT_CONFIGURED, DIRECT_LOGIN_DISABLED, MFA_REQUIRED |
| offline | No redirect attempted; login.offline ('Sign-in needs a connection') with Retry. | — |
| dev_direct_login | Only when AUTH_DIRECT_LOGIN=true (local dev/test): existing form + login.dev_mode banner. | — |

| Key | en | te |
|---|---|---|
| login.platform_title | Sign in through the AP Police platform | ఏపీ పోలీస్ ప్లాట్‌ఫామ్ ద్వారా సైన్ ఇన్ చేయండి |
| login.platform_body | {{app}} uses the platform sign-in with your password and authenticator code. | {{app}} మీ పాస్‌వర్డ్, ఆథెంటికేటర్ కోడ్‌తో ప్లాట్‌ఫామ్ సైన్-ఇన్‌ను ఉపయోగిస్తుంది. |
| login.platform_continue | Continue to platform sign-in | ప్లాట్‌ఫామ్ సైన్-ఇన్‌కు కొనసాగండి |
| login.platform_redirecting | Taking you to the platform sign-in… | ప్లాట్‌ఫామ్ సైన్-ఇన్‌కు తీసుకెళ్తున్నాం… |
| login.platform_why | One sign-in with an authenticator code protects every policing app. | ఆథెంటికేటర్ కోడ్‌తో ఒకే సైన్-ఇన్ అన్ని పోలీసింగ్ యాప్‌లను రక్షిస్తుంది. |
| login.offline | Sign-in needs a connection. Reconnect and try again. | సైన్-ఇన్‌కు కనెక్షన్ అవసరం. తిరిగి కనెక్ట్ అయి మళ్లీ ప్రయత్నించండి. |
| login.dev_mode | Development mode: direct sign-in is enabled. It is off in all other environments. | డెవలప్‌మెంట్ మోడ్: నేరుగా సైన్-ఇన్ అనుమతించబడింది. ఇతర అన్ని వాతావరణాల్లో ఇది నిలిపివేయబడింది. |
| sso.exchanging_title | Signing you in… | మిమ్మల్ని సైన్ ఇన్ చేస్తున్నాం… |
| sso.exchanging_body | Completing sign-in from the AP Police platform. | ఏపీ పోలీస్ ప్లాట్‌ఫామ్ నుండి సైన్-ఇన్ పూర్తి చేస్తున్నాం. |
| sso.failed_title | Sign-in didn't complete | సైన్-ఇన్ పూర్తి కాలేదు |
| common.return_to_platform | Return to the platform | ప్లాట్‌ఫామ్‌కు తిరిగి వెళ్లండి |

**Accessibility.** Focus order: Heading, body, Continue button. Card is role=status aria-live=polite; redirect text announced once. No timed redirect without a visible manual link (WCAG 2.2.1). Remove remember-me username storage when the form is not shown.

**Visual.** 1) heading, 2) Continue button, 3) why text. Tokens: Existing login.css card; brand colour on the button. Density: spacious. **Motion.** None. Loading: SsoGate spinner (existing). Reduced motion: Static icon.

**Events:** EVT-018 · **Acceptance:** AC-UX-039, AC-UX-040

### SCR-017 Existing approval screens retrofit (DOPAMS EscalationQueue, Social Media AlertDetail) — inferred

- **App / file:** dopams-ui, social-media-ui · `apps/dopams-ui/src/views/EscalationQueue.tsx:84-85; apps/social-media-ui/src/views/AlertDetail.tsx:302` · route `existing`
- **Purpose:** Make the existing one-click Approve/Reject buttons record through the sign-off gate, which requires a decision and an independent basis (inferred from AC-012-2/AC-012-6; Q-002).
- **User goal:** Keep approving escalations/legal mappings where I already work, now with a recorded basis.
- **Trace:** FR-012 AC-012-2, AC-012-6; DATA_MODEL §3.1 and §9 legacy behaviour note → REQ-023, REQ-019, REQ-022
- **Roles:** ROLE-009
- **Entry:** DOPAMS escalation queue row Approve/Reject; Social Media alert detail legal mapping approve/reject · **Exit:** same screen (row updated)
- **Primary action:** Approve / Reject -> opens decision sheet (`escalation.approve / escalation.reject (existing keys)`) → Modal with SignoffDecisionForm (approve-reject variant)
- **Locales:** dopams-ui and social-media-ui: en, hi, pa, te

**Layout — mobile (< 48rem):** Existing buttons stay; tapping opens a bottom-sheet Modal pre-selecting the tapped decision, showing what is being approved, AI explanation (if any), basis textarea and sticky 'Approve and sign' / 'Reject and sign'.

**Layout — desktop (≥ 48rem):** Centred Modal min(100%, 36rem).

**Components:** CMP-029 SignoffDecisionForm; CMP-022 Modal (bottom sheet <48rem); CMP-023 ConfirmDialog; CMP-021 Form controls: Field, Input, Select, Textarea; CMP-033 Toast; CMP-003 OfflineBanner

**Data:** sign: `POST /api/v1/ai-outputs/{outputId}/signoff in dopams-api / social-media-api (legacy state set in same transaction)`

| ID | Field | Rule | Message key | When |
|---|---|---|---|---|
| VAL-023 | basis | same rule as VAL-013 | errors.ai_signoff_basis_invalid | live + submit |

| State | Behaviour | Error codes (requirements §5 / error-taxonomy) |
|---|---|---|
| default | Existing list/detail. | — |
| validation_error | Inline basis error. | AI_SIGNOFF_BASIS_INVALID |
| success | Row/detail updates to Approved/Rejected with signer; toast. | — |
| error | Write failure keeps item pending and form content. | AI_SIGNOFF_WRITE_FAILED, AI_GATE_SIGNOFF_REQUIRED, AI_SIGNOFF_NOT_PENDING, INTERNAL_ERROR |
| permission_denied | Buttons replaced by reason text when own request / rank / scope / posting fails. | AI_SIGNOFF_SELF, AI_SIGNOFF_RANK, AI_SIGNOFF_OUT_OF_SCOPE, SIGNER_POSTING_REQUIRED |
| offline | Buttons disabled (existing isOffline). | — |

| Key | en | te |
|---|---|---|
| signoff.basis | Your independent basis | మీ స్వతంత్ర ఆధారం |
| signoff.basis_hint | In your own words, why you decided this — what you checked beyond the AI. At least 20 characters and 2 words. | మీ మాటల్లో, ఈ నిర్ణయం ఎందుకు — AIకి మించి మీరు ఏమి తనిఖీ చేశారు. కనీసం 20 అక్షరాలు, 2 పదాలు. |
| signoff.basis_counter | {{chars}} characters · {{words}} words | {{chars}} అక్షరాలు · {{words}} పదాలు |
| signoff.permanent_note | A sign-off is permanent. Your name, rank, designation and the server time are recorded. | ఆమోదం శాశ్వతం. మీ పేరు, ర్యాంక్, హోదా మరియు సర్వర్ సమయం నమోదు చేయబడతాయి. |
| signoff.recorded | Sign-off recorded | ఆమోదం నమోదైంది |
| signoff.approve_and_sign | Approve and sign | ఆమోదించి సంతకం చేయండి |
| signoff.reject_and_sign | Reject and sign | తిరస్కరించి సంతకం చేయండి |

**Accessibility.** Focus order: Modal title, item summary, basis, primary, Cancel. Toast role=status; errors role=alert. Same SignoffDecisionForm behaviour as SCR-010.

**Visual.** 1) what is being approved, 2) basis, 3) action. Tokens: Existing app tokens. Density: comfortable. **Motion.** Modal 200ms (existing). Loading: n/a Reduced motion: No slide.

**Events:** EVT-012 · **Acceptance:** AC-UX-041

## 9. Component inventory

| ID | Component | Source (reuse / new) | Used on | Variants | States | Accessibility |
|---|---|---|---|---|---|---|
| CMP-001 | AppShell (header, sidebar >=48rem, bottom nav + Drawer <48rem) | copy of apps/dopams-ui/src/App.tsx shell pattern (.bottom-nav, Drawer from @puda/shared) | SCR-001 | officer, analyst, admin | default, offline, drawer-open | Skip-to-main link first; <nav aria-label>; hamburger has aria-label + aria-expanded; bottom-nav tabs are <a> with aria-current=page; header and bottom nav carry safe-area padding. |
| CMP-002 | LanguageSwitcher | NEW: apps/kavach-ui/src/components/LanguageSwitcher.tsx and apps/platform-web/src/components/LanguageSwitcher.tsx | SCR-001, SCR-014, SCR-013 | header-compact, header-full | default, open | Menu button (aria-haspopup=menu, aria-expanded) with two menuitemradio options (aria-checked); each option's label carries its own lang attribute (lang=te for తెలుగు); sets <html lang>; 2.75rem target. |
| CMP-003 | OfflineBanner | existing pattern: <Alert variant=warning> rendered when isOffline (dopams-ui App.tsx:853) | SCR-001, SCR-002, SCR-004, SCR-005, SCR-006, SCR-007, SCR-008, SCR-009, SCR-010, SCR-011, SCR-012, SCR-015, SCR-016, SCR-017 | global | shown, hidden | role=status; text, not colour, conveys state; mutation buttons disabled with the banner explaining why. |
| CMP-004 | NlQueryPanel (extended) | REUSE @puda/nl-assistant NlQueryPanel; extend props: onAsk returns QueryResponse, renders KavachAnswerCard instead of plain bubble | SCR-002 | console (full page) | empty, loading, answered, error | Input is a labelled <textarea>; Enter submits, Shift+Enter newline; loading region aria-live=polite announces step changes at most every 3 s. |
| CMP-005 | QueryMessage / KavachAnswerCard (extended) | REUSE @puda/nl-assistant QueryMessage; add optional props sql, rationale, route, truncated, rowCount, onOpenTrace, dataLabel | SCR-002 | answered, answered-no-rows, rejected, llm-unavailable | default | Answer heading level 3; 'Show SQL' is a <button aria-expanded aria-controls>; SQL in <pre> with font-mono and overflow-x:auto; citation markers are buttons named 'Source n: <title>'. |
| CMP-006 | QueryResultTable | REUSE @puda/nl-assistant QueryResultTable; must emit data-label on every <td> for card layout <48rem | SCR-002 | table, cards | default, empty, truncated | <caption> states row count; column headers are <th scope=col>; on mobile cards keep header text via td::before content: attr(data-label). |
| CMP-007 | CitationLink | REUSE @puda/nl-assistant CitationLink | SCR-002, SCR-003 | inline [n] | default, active | Rendered as <button>; accessible name includes document title and page; min 2.75rem tap area via padding. |
| CMP-008 | Drawer | REUSE @puda/shared Drawer (right panel >=48rem; bottom sheet <48rem, max-height 90dvh) | SCR-003, SCR-013 | right, bottom-sheet | open, closed | role=dialog aria-modal=true aria-labelledby title; focus trapped; Esc closes; focus returns to the opener; footer has safe-area bottom padding. |
| CMP-009 | RetrievalTrace | NEW apps/kavach-ui/src/components/RetrievalTrace.tsx | SCR-003 | sql-only, docs-only, both, rejected | default, loading-excerpt, excerpt-error | Steps are an ordered list (<ol>) with step name, duration in text ('NL to SQL, 2.4 seconds'); no timing conveyed by bar length alone. |
| CMP-010 | SyntheticDataBadge | REUSE @puda/shared Badge variant=warning with fixed text key common.synthetic | SCR-002, SCR-005, SCR-008, SCR-010, SCR-011, SCR-012 | inline, header | default | Non-interactive (no 44px requirement); text label, not colour only; aria-label adds 'metrics computed on synthetic data'. |
| CMP-011 | DropZone + camera capture | REUSE @puda/shared DropZone; add a 'Take photo' button wrapping <input type=file accept='image/jpeg,image/png,image/webp' capture=environment> | SCR-004 | drop, camera | idle, drag-over, selected, invalid | Both controls are real buttons with visible labels; drag-and-drop is an enhancement, the button path works alone. |
| CMP-012 | UploadConfirm | REUSE @puda/shared UploadConfirm (progress) | SCR-004 | progress | uploading, done | Progress has role=progressbar with aria-valuenow. |
| CMP-013 | ExternalApiNotice | REUSE @puda/shared Alert variant=warning (not dismissable) | SCR-004 | testing, restricted | default | role=note placed before the upload control in DOM order so screen readers hear it first; never collapsed. |
| CMP-014 | MapCanvas | NEW apps/kavach-ui/src/components/MapCanvas.tsx (MapLibre GL JS + pmtiles protocol; boundary tiles from Martin; all crime layers incl. grid counts from kavach-api, scoped per user (ADR-K11)) | SCR-005, SCR-011, SCR-010 | crime-map, recommendation-cells, thumbnail | loading, ready, layer-error, stale | Canvas has role=region + aria-label; zoom buttons 2.75rem; keyboard pan/zoom enabled; every map has a 'List view' alternative showing the same features as a table; attribution always visible. |
| CMP-015 | LayerToggleGroup | NEW (toggle buttons, pattern of filter chips) | SCR-005 | chips | on, off, loading, error | Each toggle is <button aria-pressed>; >=2.75rem high, >=0.5rem gap; per-layer loading/error text. |
| CMP-016 | HierarchyNodePicker (AreaPicker) | NEW shared in kavach-ui and platform-web; data from GET /api/v1/platform/hierarchy/nodes?q=&under= | SCR-005, SCR-006, SCR-008, SCR-011, SCR-013, SCR-009, SCR-007 | scope-limited (kavach), all-nodes (admin) | idle, searching, results, no-results, error | ARIA 1.2 combobox with listbox; min 2 chars; results show breadcrumb path text and level badge; names shown in the active language with the other language as secondary text. |
| CMP-017 | TimeWindowSelect | REUSE @puda/shared Select with options 24 h / 7 / 30 / 90 / 365 days | SCR-005, SCR-007 | map, alerts | default | Native <select> with visible label; 1rem font. |
| CMP-018 | MapLegend | NEW | SCR-005, SCR-011 | collapsed, expanded | default | Toggle is <button aria-expanded>; each entry pairs swatch + shape + text (e.g. hollow ring = 'approximate: station location'). |
| CMP-019 | StaleDataNotice | REUSE @puda/shared Alert variant=warning + DataFreshness(updatedAt) | SCR-005, SCR-008, SCR-011 | analytics-down, offline-cache | default | role=status; timestamp in absolute local time plus relative ('12 min ago'). |
| CMP-020 | DataQualityPanel | NEW; data from GET /api/v1/map/data-quality | SCR-005 | chip, panel | default, loading, error | Counts in text; chip is a button opening the panel (aria-expanded). |
| CMP-021 | Form controls: Field, Input, Select, Textarea | REUSE @puda/shared Field/Input/Select/Textarea | SCR-002, SCR-004, SCR-006, SCR-010, SCR-011, SCR-012, SCR-013, SCR-015, SCR-017 | default | default, error, disabled | Field wires label/hint/error via aria-describedby; error text announced; inputs 1rem font on mobile. |
| CMP-022 | Modal (bottom sheet <48rem) | REUSE @puda/shared Modal | SCR-006, SCR-015, SCR-017 | form | open, submitting | role=dialog aria-modal; focus first field; sticky footer actions with safe-area; Esc closes only when form is pristine, otherwise asks to discard. |
| CMP-023 | ConfirmDialog | REUSE @puda/shared ConfirmDialog | SCR-010, SCR-011, SCR-012, SCR-013, SCR-015, SCR-017 | irreversible, standard | open | Initial focus on the safe action (Cancel) for irreversible actions; title states the consequence. |
| CMP-024 | EntityTable (table to cards) | REUSE existing .entity-table pattern (dopams-ui) with data-label cells | SCR-006, SCR-007, SCR-009, SCR-011, SCR-012, SCR-013, SCR-005 | table, cards | default, empty, loading | Row actions are visible buttons, not hover-only; <td data-label> on every cell. |
| CMP-025 | FilterChips | REUSE dopams-ui filter-chip pattern / DashboardFilters | SCR-007, SCR-009 | status, app, source | on, off | <button aria-pressed>; counts in text; group has aria-label. |
| CMP-026 | StatusBadge | REUSE @puda/shared Badge mapped to --color-state-* tokens | SCR-007, SCR-009, SCR-010, SCR-011, SCR-012, SCR-013, SCR-015 | open, acknowledged, closed, pending, signed, rejected, expired, issued, candidate, approved, retired, running, passed, failed, scheduled, active, ended | default | Text label always present; colour is secondary. |
| CMP-027 | StatCard (KPI tile) | REUSE .stat-card / .stat-card--clickable (dopams-ui app.css) | SCR-008 | static, clickable | default, loading, no-data | Clickable tiles are <button>; value + label + delta read as one sentence via aria-describedby; delta direction shown by arrow glyph + word. |
| CMP-028 | TrendLineChart with forecast band | REUSE dopams-ui charts/TrendLineChart (recharts) copied into kavach-ui; add 80% interval area | SCR-008 | history, history+forecast | default, loading, stale, no-data | Chart has a text summary and a 'Show as table' toggle; forecast drawn dashed + labelled 'Forecast' (not colour alone). |
| CMP-029 | SignoffDecisionForm | NEW in packages/ai-signoff UI-less contract; React component copied per app (kavach-ui, forensic-ui, dopams-ui, social-media-ui) because @puda/shared takes text via props | SCR-010, SCR-015, SCR-017 | concur-modify-reject (kavach), approve-reject (domain apps) | pristine, invalid, submitting, error, recorded, read-only | <fieldset><legend> radio group; basis <textarea> with live character/word guidance (aria-describedby, polite); errors linked via aria-invalid + aria-describedby. |
| CMP-030 | StickyActionBar | existing sticky form-actions pattern (design-system.css, safe-area bottom padding) | SCR-010, SCR-011, SCR-004, SCR-013 | single, primary+secondary | default, disabled | position: sticky; bottom: 0; padding-bottom: max(var(--space-4), env(safe-area-inset-bottom)); primary button 3rem high, full width on mobile. |
| CMP-031 | SkeletonBlock | REUSE @puda/shared SkeletonBlock | SCR-002, SCR-004, SCR-005, SCR-006, SCR-007, SCR-008, SCR-009, SCR-010, SCR-011, SCR-012, SCR-013 | text, card, tile | animating, static (reduced motion) | aria-hidden; the container sets aria-busy=true. |
| CMP-032 | EmptyState | REUSE dopams-ui components/EmptyState.tsx (copied) | SCR-002, SCR-004, SCR-006, SCR-007, SCR-009, SCR-011, SCR-012 | search, chart, inbox, shield | default | Title is a heading; icon aria-hidden; contains the next action button where one exists. |
| CMP-033 | Toast | REUSE @puda/shared useToast/ToastProvider | SCR-006, SCR-007, SCR-010, SCR-011, SCR-012, SCR-013, SCR-014 | success, error, info | default | Toast container sits above bottom nav with safe-area; network errors use a distinct message key from server errors (CLAUDE.md §15). |
| CMP-034 | Pagination | REUSE @puda/shared Pagination | SCR-007, SCR-009, SCR-012 | default | default | Buttons 2.75rem; current page aria-current. |
| CMP-035 | ExplanationList (feature contributions) | NEW; ConfidenceScore from @puda/shared for scores | SCR-010, SCR-011 | risk contributions, reasons | default, empty | Each contribution: feature name, direction word ('raises'/'lowers'), value; bars are decorative (aria-hidden). |
| CMP-036 | SlaCountdown (expiry) | REUSE @puda/shared SlaCountdown | SCR-009, SCR-010, SCR-011 | expiry | running, expired | Text updates at most once a minute; not live-announced except when under 15 minutes (polite, once). |
| CMP-037 | MetricRow with baseline | NEW row renderer inside EntityTable | SCR-012 | pass, fail, no-threshold | default | Pass/fail shown as icon + word; synthetic label in every row. |
| CMP-038 | SsoGate / PlatformRedirect | REUSE apps/{dopams,forensic,social-media}-ui/src/SsoGate.tsx (i18n'd); NEW PlatformRedirect state in Login.tsx; kavach-ui gets a copy | SCR-001, SCR-016 | exchanging, failed, redirecting, dev-direct-login | default | role=status aria-live=polite; one heading; no timed auto-redirect without a visible link. |
| CMP-039 | PostingList | NEW in platform-web | SCR-013 | current, history | default, empty | List items include status text (Scheduled/Active/Ended) and dates as text. |
| CMP-040 | Switch | native <input type=checkbox role=switch> styled; no new shared component | SCR-006, SCR-013 | enabled, additional-charge | on, off, disabled | role=switch with aria-checked; visible label; 2.75rem hit area. |
| CMP-041 | PermissionNotice | REUSE EmptyState icon=shield | SCR-001, SCR-002, SCR-004, SCR-005, SCR-006, SCR-008, SCR-009, SCR-011, SCR-012, SCR-013 | no-access, no-posting, out-of-scope | default | Heading states the reason; contains link back to the user's home screen. |
| CMP-042 | Tabs | REUSE @puda/shared Tabs (ui-tabs__*) | SCR-008, SCR-012, SCR-011 | underline | default | Arrow-key navigation; tabs 2.75rem high; panels labelled by tab. |
| CMP-043 | SegmentedControl (shift / route) | radio group styled as segments (no new shared component) | SCR-011, SCR-002 | shift, answer-source | default | <fieldset> + native radios; each segment 2.75rem. |

Extensions to shared packages (no forks): `@puda/nl-assistant` `QueryMessage` gains optional `sql`, `rationale`, `route`, `rowCount`, `truncated`, `onOpenTrace` props, and `QueryResultTable` must emit `data-label` on every cell. `@puda/shared` stays text-via-props, so new components that hold copy (SignoffDecisionForm, LanguageSwitcher) live in each app.

## 10. Shared copy

### Common and navigation (kavach-ui; platform-web uses the `common.lang*`/`common.language` subset)
| Key | en | te |
|---|---|---|
| app.brand | AP KAVACH | ఏపీ కవచ్ |
| app.skip_to_main | Skip to main content | ప్రధాన విషయానికి వెళ్లండి |
| nav.dashboard | Dashboard | డాష్‌బోర్డ్ |
| nav.map | Crime map | నేర మ్యాప్ |
| nav.alerts | Alerts | హెచ్చరికలు |
| nav.alert_rules | Alert rules | హెచ్చరిక నియమాలు |
| nav.signoff | Sign-off | ఆమోద సంతకం |
| nav.query | Ask CCTNS | CCTNSను అడగండి |
| nav.images | Image analysis | చిత్ర విశ్లేషణ |
| nav.recommendations | Patrol plans | గస్తీ ప్రణాళికలు |
| nav.evaluation | Model evaluation | మోడల్ మూల్యాంకనం |
| nav.more | More | మరిన్ని |
| nav.menu_open | Open menu | మెనూ తెరవండి |
| nav.menu_close | Close menu | మెనూ మూసివేయండి |
| common.synthetic | Synthetic data | కృత్రిమ డేటా |
| common.synthetic_aria | Computed on synthetic data, not real cases | కృత్రిమ డేటాపై లెక్కించబడింది, నిజమైన కేసులపై కాదు |
| common.offline_banner | You are offline. Showing saved data from {{time}}. Changes are disabled until you reconnect. | మీరు ఆఫ్‌లైన్‌లో ఉన్నారు. {{time}} నాటి సేవ్ చేసిన డేటా చూపిస్తున్నాం. తిరిగి కనెక్ట్ అయ్యే వరకు మార్పులు నిలిపివేయబడ్డాయి. |
| common.offline_action_disabled | Needs a connection | కనెక్షన్ అవసరం |
| common.retry | Try again | మళ్లీ ప్రయత్నించండి |
| common.cancel | Cancel | రద్దు చేయండి |
| common.close | Close | మూసివేయండి |
| common.save | Save | సేవ్ చేయండి |
| common.loading | Loading… | లోడ్ అవుతోంది… |
| common.last_updated | Updated {{relative}} ({{time}}) | {{relative}} నవీకరించబడింది ({{time}}) |
| common.view_list | List view | జాబితా వీక్షణ |
| common.view_map | Map view | మ్యాప్ వీక్షణ |
| common.show_table | Show as table | పట్టికగా చూపించు |
| common.show_chart | Show as chart | చార్ట్‌గా చూపించు |
| common.discard_title | Discard your changes? | మీ మార్పులను వదిలేయాలా? |
| common.discard_confirm | Discard | వదిలేయండి |
| common.no_access_title | You don't have access to this page | ఈ పేజీకి మీకు ప్రాప్యత లేదు |
| common.no_access_body | Your role or posting does not include this. If this is wrong, contact your platform administrator. | మీ పాత్ర లేదా పోస్టింగ్‌లో ఇది లేదు. ఇది తప్పు అయితే, మీ ప్లాట్‌ఫామ్ నిర్వాహకుడిని సంప్రదించండి. |
| common.no_posting_title | No active posting | క్రియాశీల పోస్టింగ్ లేదు |
| common.no_posting_body | Your account has no active posting, so no data can be shown. Ask your platform administrator to add one. | మీ ఖాతాకు క్రియాశీల పోస్టింగ్ లేదు, కాబట్టి డేటా చూపలేము. ఒకటి జోడించమని మీ ప్లాట్‌ఫామ్ నిర్వాహకుడిని అడగండి. |
| common.not_found_or_no_access | This item does not exist or is outside your jurisdiction. | ఈ అంశం లేదు లేదా మీ అధికార పరిధికి వెలుపల ఉంది. |
| common.go_home | Go to my home screen | నా హోమ్ స్క్రీన్‌కు వెళ్లండి |
| common.session_expired_title | Your session has ended | మీ సెషన్ ముగిసింది |
| common.session_expired_body | Open KAVACH again from the platform to continue. | కొనసాగించడానికి ప్లాట్‌ఫామ్ నుండి KAVACHను మళ్లీ తెరవండి. |
| common.return_to_platform | Return to the platform | ప్లాట్‌ఫామ్‌కు తిరిగి వెళ్లండి |
| common.network_error | Could not reach the server. Check your connection and try again. | సర్వర్‌ను చేరుకోలేకపోయాం. మీ కనెక్షన్‌ను తనిఖీ చేసి మళ్లీ ప్రయత్నించండి. |
| common.language | Language | భాష |
| common.lang_en | English | English |
| common.lang_te | తెలుగు | తెలుగు |

### Errors (keys = `user_message_key` in error-taxonomy.yaml)
| Key | en | te |
|---|---|---|
| errors.validation_error | Some details are missing or invalid. Check the highlighted fields. | కొన్ని వివరాలు లేవు లేదా చెల్లవు. గుర్తించిన ఫీల్డ్‌లను తనిఖీ చేయండి. |
| errors.authentication_required | Please sign in through the platform. | దయచేసి ప్లాట్‌ఫామ్ ద్వారా సైన్ ఇన్ చేయండి. |
| errors.invalid_token | Your sign-in is no longer valid. Open the app again from the platform. | మీ సైన్-ఇన్ ఇక చెల్లదు. ప్లాట్‌ఫామ్ నుండి యాప్‌ను మళ్లీ తెరవండి. |
| errors.token_revoked | Your session was ended by an administrator. | మీ సెషన్‌ను నిర్వాహకుడు ముగించారు. |
| errors.session_inactive | Your session timed out. | మీ సెషన్ గడువు ముగిసింది. |
| errors.mfa_required | Sign in with your authenticator code on the platform to continue. | కొనసాగించడానికి ప్లాట్‌ఫామ్‌లో మీ ఆథెంటికేటర్ కోడ్‌తో సైన్ ఇన్ చేయండి. |
| errors.forbidden | You don't have permission to do this. | దీన్ని చేయడానికి మీకు అనుమతి లేదు. |
| errors.scope_not_resolved | Your posting could not be found, so no data can be shown. | మీ పోస్టింగ్ కనుగొనబడలేదు, కాబట్టి డేటా చూపలేము. |
| errors.out_of_scope | That area is outside your jurisdiction. | ఆ ప్రాంతం మీ అధికార పరిధికి వెలుపల ఉంది. |
| errors.not_found | This item does not exist or is outside your jurisdiction. | ఈ అంశం లేదు లేదా మీ అధికార పరిధికి వెలుపల ఉంది. |
| errors.conflict | Someone else changed this. The latest version is now shown. | వేరొకరు దీన్ని మార్చారు. తాజా వెర్షన్ ఇప్పుడు చూపబడింది. |
| errors.rate_limited | Too many requests. Wait {{seconds}} seconds and try again. | చాలా అభ్యర్థనలు. {{seconds}} సెకన్లు ఆగి మళ్లీ ప్రయత్నించండి. |
| errors.internal_error | Something went wrong on the server. Try again; if it continues, report reference {{requestId}}. | సర్వర్‌లో సమస్య వచ్చింది. మళ్లీ ప్రయత్నించండి; కొనసాగితే, రిఫరెన్స్ {{requestId}} తెలియజేయండి. |
| errors.llm_unavailable | The AI service did not respond. Your question is kept — try again. | AI సేవ స్పందించలేదు. మీ ప్రశ్న అలాగే ఉంది — మళ్లీ ప్రయత్నించండి. |
| errors.query_rejected | This question could not be answered safely, so no data was returned. | ఈ ప్రశ్నకు సురక్షితంగా సమాధానం ఇవ్వలేకపోయాం, కాబట్టి డేటా ఇవ్వలేదు. |
| errors.image_rejected | This image was not accepted and nothing was stored. | ఈ చిత్రం అంగీకరించబడలేదు, ఏదీ నిల్వ చేయలేదు. |
| errors.analytics_unavailable | Analytics is unavailable right now. | విశ్లేషణ సేవ ప్రస్తుతం అందుబాటులో లేదు. |
| errors.ai_signoff_write_failed | Your sign-off was not recorded. The output is still pending review — try again. | మీ ఆమోదం నమోదు కాలేదు. అవుట్‌పుట్ ఇంకా సమీక్షలో ఉంది — మళ్లీ ప్రయత్నించండి. |
| errors.signoff_app_unavailable | {{app}} is not responding. Your sign-off was not recorded. | {{app}} స్పందించడం లేదు. మీ ఆమోదం నమోదు కాలేదు. |
| errors.signer_posting_required | You need an active posting with a rank to sign off. | ఆమోదించడానికి మీకు ర్యాంక్‌తో కూడిన క్రియాశీల పోస్టింగ్ అవసరం. |
| errors.evaluation_run_in_progress | An evaluation for this model is already running. | ఈ మోడల్ మూల్యాంకనం ఇప్పటికే నడుస్తోంది. |
| errors.alert_status_invalid | This alert was already updated by someone else. | ఈ హెచ్చరికను ఇప్పటికే వేరొకరు నవీకరించారు. |
| errors.alert_rule_area_outside_node | The area must be inside your jurisdiction. | ప్రాంతం మీ అధికార పరిధిలోనే ఉండాలి. |
| errors.recommendation_already_issued | This patrol plan was already issued. | ఈ గస్తీ ప్రణాళిక ఇప్పటికే జారీ చేయబడింది. |
| errors.recommendation_not_signed | This patrol plan has not been signed off, so it cannot be issued. | ఈ గస్తీ ప్రణాళికకు ఆమోదం లేదు, కాబట్టి జారీ చేయలేము. |
| errors.recommendation_immutable | Patrol plans cannot be edited after they are created. | గస్తీ ప్రణాళికలను సృష్టించిన తర్వాత మార్చలేము. |
| errors.ai_signoff_not_pending | This output has already been decided. | ఈ అవుట్‌పుట్‌పై ఇప్పటికే నిర్ణయం తీసుకున్నారు. |
| errors.ai_signoff_expired | This output expired before it was signed. | ఆమోదం పొందకముందే ఈ అవుట్‌పుట్ గడువు ముగిసింది. |
| errors.ai_signoff_self | You requested this output, so another officer must sign it. | ఈ అవుట్‌పుట్‌ను మీరే అభ్యర్థించారు, కాబట్టి వేరొక అధికారి ఆమోదించాలి. |
| errors.ai_signoff_out_of_scope | This output is outside your jurisdiction. | ఈ అవుట్‌పుట్ మీ అధికార పరిధికి వెలుపల ఉంది. |
| errors.ai_signoff_rank | This output needs an officer of rank {{rank}} or above. | ఈ అవుట్‌పుట్‌కు {{rank}} లేదా అంతకంటే పై ర్యాంక్ అధికారి అవసరం. |
| errors.ai_signoff_immutable | A recorded sign-off cannot be changed. | నమోదైన ఆమోదాన్ని మార్చలేము. |
| errors.ai_signoff_basis_invalid | Write your basis in your own words: at least 20 characters and 2 words. | మీ ఆధారాన్ని మీ మాటల్లో రాయండి: కనీసం 20 అక్షరాలు, 2 పదాలు. |
| errors.ai_signoff_modify_payload_required | Make at least one change, or choose Concur. | కనీసం ఒక మార్పు చేయండి, లేదా ఏకీభవించు ఎంచుకోండి. |
| errors.ai_gate_signoff_required | This needs a recorded officer sign-off first. | దీనికి ముందుగా అధికారి ఆమోదం నమోదు కావాలి. |
| errors.ai_output_no_signoff | This output has no recorded sign-off. | ఈ అవుట్‌పుట్‌కు నమోదైన ఆమోదం లేదు. |
| errors.ai_output_immutable | AI outputs cannot be edited after they are created. | AI అవుట్‌పుట్‌లను సృష్టించిన తర్వాత మార్చలేము. |
| errors.ai_output_status_final | This output has already been decided and cannot change. | ఈ అవుట్‌పుట్‌పై నిర్ణయం అయిపోయింది, మార్చలేము. |
| errors.ai_output_type_protected | This output type always needs an officer's sign-off and cannot be made informational. | ఈ అవుట్‌పుట్ రకానికి ఎల్లప్పుడూ అధికారి ఆమోదం అవసరం; దీన్ని సమాచారం మాత్రమేగా మార్చలేము. |
| errors.ai_output_type_flags_invalid | An output type cannot be both adverse and informational. | ఒక అవుట్‌పుట్ రకం ప్రతికూలమైనదీ, సమాచారం మాత్రమేదీ రెండూ కాలేదు. |
| errors.delegation_token_invalid | (not shown to users: surfaced as the per-app 'not responding' banner, errors.signoff_app_unavailable) | (వినియోగదారులకు చూపబడదు) |
| errors.delegation_token_expired | (not shown to users: kavach-api retries once; otherwise the per-app banner) | (వినియోగదారులకు చూపబడదు) |
| errors.direct_login_disabled | Direct sign-in is turned off. Use the platform sign-in. | నేరుగా సైన్-ఇన్ నిలిపివేయబడింది. ప్లాట్‌ఫామ్ సైన్-ఇన్ ఉపయోగించండి. |
| errors.platform_sso_token_invalid | The launch link is invalid or has expired. | లాంచ్ లింక్ చెల్లదు లేదా గడువు ముగిసింది. |
| errors.platform_sso_token_replayed | This launch link was already used. Launch the app again from the platform. | ఈ లాంచ్ లింక్ ఇప్పటికే ఉపయోగించబడింది. ప్లాట్‌ఫామ్ నుండి యాప్‌ను మళ్లీ లాంచ్ చేయండి. |
| errors.platform_sso_no_local_user | Your platform account is not set up in this app yet. Contact your administrator. | మీ ప్లాట్‌ఫామ్ ఖాతా ఈ యాప్‌లో ఇంకా సెటప్ కాలేదు. మీ నిర్వాహకుడిని సంప్రదించండి. |
| errors.platform_sso_not_configured | Platform sign-in is not configured for this app. | ఈ యాప్‌కు ప్లాట్‌ఫామ్ సైన్-ఇన్ కాన్ఫిగర్ చేయలేదు. |
| errors.posting_overlap | This overlaps the main posting {{node}} ({{from}} – {{to}}). End that posting first, or mark this as an additional charge. | ఇది ప్రధాన పోస్టింగ్ {{node}} ({{from}} – {{to}})తో అతివ్యాప్తి చెందుతోంది. ముందుగా దాన్ని ముగించండి, లేదా దీన్ని అదనపు బాధ్యతగా గుర్తించండి. |
| errors.posting_dates_invalid | The end date must be on or after the start date. | ముగింపు తేదీ ప్రారంభ తేదీ లేదా ఆ తర్వాత ఉండాలి. |
| errors.posting_role_level_mismatch | This role cannot be posted at a {{level}} node. | ఈ పాత్రను {{level}} స్థాయి నోడ్‌లో పోస్ట్ చేయలేము. |
| errors.posting_history_immutable | Past postings cannot be changed. Add a new posting instead. | గత పోస్టింగ్‌లను మార్చలేము. బదులుగా కొత్త పోస్టింగ్ జోడించండి. |
| errors.hierarchy_node_not_found | That unit no longer exists. Choose another. | ఆ యూనిట్ ఇక లేదు. వేరొకటి ఎంచుకోండి. |
| errors.hierarchy_path_invalid | That unit's position in the hierarchy is invalid. | ఆ యూనిట్ క్రమానుగత స్థానం చెల్లదు. |
| errors.role_template_unknown | Unknown role. Reload and choose again. | తెలియని పాత్ర. మళ్లీ లోడ్ చేసి ఎంచుకోండి. |
| errors.user_manage_permission_required | Only platform administrators can change postings. | ప్లాట్‌ఫామ్ నిర్వాహకులు మాత్రమే పోస్టింగ్‌లను మార్చగలరు. |
| evaluation.model_below_threshold | Below threshold — this version is rejected; version {{approved}} stays in service. | పరిమితి కంటే తక్కువ — ఈ వెర్షన్ తిరస్కరించబడింది; వెర్షన్ {{approved}} సేవలో కొనసాగుతుంది. |
| dataQuality.geo_unresolved | {{count}} FIRs have no location and are not on the map. | {{count}} FIRలకు స్థానం లేదు, అవి మ్యాప్‌లో లేవు. |

## 11. Global accessibility and responsive rules

- **standard:** WCAG 2.1 AA (NFR-6) plus root CLAUDE.md mobile-first rules §1-15
- **keyboard:** Every action keyboard-operable; maps have a List view alternative; Enter submits the query, Shift+Enter adds a newline; Esc closes drawers, sheets and menus; no keyboard traps except inside open dialogs.
- **focus:** Visible focus outline 3px solid var(--color-focus) desktop, 2px mobile (existing global rule); route changes move focus to the page h1; dialogs return focus to the opener; skip-to-main link on every page.
- **color_contrast:** Existing tokens meet AA for text on surface in light and dark; status is never colour-only (text label, icon or shape always present); map features use shape + number labels in addition to colour.
- **screen_reader:** Semantic landmarks (header, nav, main); headings per section; aria-live=polite for progress, counts and stale notices (throttled); role=alert for blocking errors; lang attribute switches with the UI language and on mixed-language content (answers, node names).
- **touch_targets:** All interactive elements min-height 2.75rem with >=0.5rem gaps; primary actions 3rem and full width on mobile; icon-only buttons have explicit width/height and aria-label; every :hover style has an :active twin.
- **error_handling:** Errors use the exact codes from error-taxonomy.yaml mapped to errors.* keys; field errors are inline, linked via aria-describedby and summarised at the top of long forms; network errors (common.network_error) are worded differently from server errors; inputs keep the user's content after any error.
- **motion:** Existing prefers-reduced-motion and [data-reduce-motion=true] rules; map flyTo and chart animations disabled under reduced motion.
- **language:** Telugu runs 20-40% longer: no fixed-width labels; bottom-nav labels single-line with ellipsis and full aria-label; :lang(te) line-height 1.6.

Fixed mobile constraints: Mobile-first CSS; min-width media queries at 48rem/80rem; max-width only inside the existing 48rem block; Modals become bottom sheets <48rem (max-height 90dvh, safe-area footer); Tables become cards <48rem with td[data-label]; dvh only, never vh; Interactive min-height 2.75rem; primary actions 3rem on mobile; Every :hover has :active.

## 12. Analytics events

| ID | Name | Trigger | Properties |
|---|---|---|---|
| EVT-001 | query_submitted | Ask pressed and response received | route, language, outcome, reject_reason, latency_ms, row_count |
| EVT-002 | query_sql_expanded | Show SQL opened | query_id |
| EVT-003 | trace_opened | Trace drawer opened | query_id, from (button\|citation) |
| EVT-004 | citation_opened | Citation excerpt read | query_id, n |
| EVT-005 | image_analysed | Analyse finished or rejected | mime, size_bucket, outcome, reject_reason, latency_ms |
| EVT-006 | map_layer_toggled | Layer toggle | layer, on |
| EVT-007 | map_area_changed | Area or window changed | level, window |
| EVT-008 | alert_rule_saved | Rule created/updated/toggled | action, enabled, window_minutes, crime_head_count |
| EVT-009 | alert_acknowledged | Acknowledge/close | action, source, outcome |
| EVT-010 | dashboard_viewed | Dashboard loaded | level, own_node (bool), load_ms |
| EVT-011 | kpi_tile_opened | Tile drill-down | kpi, level |
| EVT-012 | signoff_submitted | Sign-off response | app, output_type, decision, outcome_code, seconds_on_detail, basis_length_bucket |
| EVT-013 | recommendation_generated | Generate response | shift, outcome_code |
| EVT-014 | recommendation_issued | Issue response | outcome_code, station_count |
| EVT-015 | evaluation_run_started | Run evaluation response | model_type, outcome_code |
| EVT-016 | posting_saved | Posting create/end | action, additional_charge, outcome_code |
| EVT-017 | language_changed | Language switch | app, from, to |
| EVT-018 | platform_redirect_shown | Domain app redirect/SSO failure card | app, reason_code |
| EVT-019 | error_shown | Any user-visible error state | screen_id, code |

Events go to existing structured logs. They never include question text, basis text, images, names or record identifiers (A-005).

## 13. Acceptance criteria

| ID | Screen | Flow | REQ | Statement | Priority |
|---|---|---|---|---|---|
| AC-UX-001 | SCR-001 | FLOW-001 | REQ-009 | Given a valid launch token, opening KAVACH from the platform shows the SsoGate then the role home with no login form; with PLATFORM_SSO_TOKEN_REPLAYED the failed card shows errors.platform_sso_token_replayed and only a 'Return to the platform' action. | must |
| AC-UX-002 | SCR-001 | — | REQ-007 | Navigation items match the role matrix: analyst sees Ask CCTNS, Image analysis, Model evaluation only; platform administrator sees Model evaluation only; navigating directly to a hidden route renders the PermissionNotice. | must |
| AC-UX-003 | SCR-001 | — | REQ-017 | At 320px width no screen in kavach-ui scrolls horizontally in en or te; app bar and bottom nav respect safe-area insets; every interactive element is >= 2.75rem high. | must |
| AC-UX-004 | SCR-002 | FLOW-001 | REQ-001 | Asking a valid question shows answer, route badge, rationale, a collapsed 'Show SQL' disclosure containing the executed SQL, a rows table (cards with data-label below 48rem) and the synthetic badge. | must |
| AC-UX-005 | SCR-002 | FLOW-001 | REQ-002 | When the API returns LLM_UNAVAILABLE, the card shows errors.llm_unavailable, keeps the original question, offers 'Try again' that resubmits it, and renders no SQL, rows or answer text. | must |
| AC-UX-006 | SCR-002 | FLOW-001 | REQ-002 | When the API returns QUERY_REJECTED with reason OUT_OF_SCOPE, the card shows errors.query_rejected and query.reject_reason.OUT_OF_SCOPE and no rows. | must |
| AC-UX-007 | SCR-002 | — | REQ-028 | While a question is pending for more than 8 seconds, query.still_working is shown and announced once; the Ask button is disabled until the response arrives. | should |
| AC-UX-008 | SCR-003 | FLOW-001 | REQ-003 | Selecting citation [2] opens the trace drawer with focus on source 2's heading showing document title, page and excerpt; Esc closes it and returns focus to the citation. | must |
| AC-UX-009 | SCR-004 | FLOW-002 | REQ-005 | The external-vision-API notice is visible above the upload controls before any file is chosen, cannot be dismissed, and is read before the upload buttons by a screen reader. | must |
| AC-UX-010 | SCR-004 | FLOW-002 | REQ-006 | Choosing an 11 MB file shows image.reason.TOO_LARGE before upload and makes no network request; a server IMAGE_REJECTED with CONTENT_MISMATCH shows the reason and image.nothing_stored. | must |
| AC-UX-011 | SCR-004 | FLOW-002 | REQ-004 | A successful analysis shows description, objects grouped by category with confidence in words and %, text found, number plates in monospace, SHA-256 prefix and model name; the preview never exceeds 70dvh. | must |
| AC-UX-012 | SCR-005 | FLOW-003 | REQ-010 | Layer toggles are buttons with aria-pressed; turning off Heatmap removes it from the map and the legend; the area picker offers only nodes at or below the user's scope. | must |
| AC-UX-013 | SCR-005 | FLOW-003 | REQ-011 | When hotspot responses carry provenance.stale=true, a status banner shows 'Showing layers computed at <computedAt>' and Recompute is disabled with a reason. | must |
| AC-UX-014 | SCR-005 | — | REQ-012, REQ-013 | With the network disconnected the basemap still renders; attribution '© OpenStreetMap contributors (ODbL)' is visible at all widths; the data-quality chip shows the NONE count from /map/data-quality. | must |
| AC-UX-015 | SCR-005 | — | REQ-017 | 'List view' renders the same incidents and hotspots as a table/cards usable by keyboard and screen reader; station-precision incidents are distinguishable by shape and legend text. | must |
| AC-UX-016 | SCR-006 | FLOW-003 | REQ-014 | Saving a rule with window 10 minutes or no crime head shows inline errors (rules.validation_window, rules.validation_crime_heads) and an error summary; ALERT_RULE_AREA_OUTSIDE_NODE from the server is shown on the Area field. | must |
| AC-UX-017 | SCR-006 | — | REQ-014 | CI, SHO and analyst users have no Alert rules nav item; opening #/alert-rules shows rules.no_access. | must |
| AC-UX-018 | SCR-007 | FLOW-003 | REQ-015 | Acknowledging an open alert updates the row to Acknowledged with 'by you' without reloading the list; if the server returns ALERT_STATUS_INVALID the row refreshes and shows who acted. | must |
| AC-UX-019 | SCR-007 | — | REQ-015 | Status filter chips expose aria-pressed and show counts in text; new alerts found by polling appear as a 'N new alerts' button and do not shift the list until activated. | should |
| AC-UX-020 | SCR-008 | FLOW-003 | REQ-016 | Each dashboard level renders the KPI set defined in handoff.md section 7 for that level, each tile showing value, delta sentence and synthetic label; clickable tiles navigate to the stated drill target. | must |
| AC-UX-021 | SCR-008 | FLOW-004 | REQ-024 | A SHO dashboard shows 'Today's patrol plan' first, listing issued areas with officers, vehicles, issuer and expiry, or dashboard.no_plan when none is issued. | must |
| AC-UX-022 | SCR-008 | — | REQ-017 | The trend chart has a text summary and a 'Show as table' toggle; forecast is dashed and labelled; below district level the card shows dashboard.forecast_district_only. | must |
| AC-UX-023 | SCR-009 | FLOW-006 | REQ-021 | When dopams-api is unavailable, the queue still lists KAVACH, Forensic and Social Media items and shows a DOPAMS unavailable banner with Retry. | must |
| AC-UX-024 | SCR-009 | FLOW-006 | REQ-020 | Items the user requested show queue.own_request and items above the user's rank show queue.rank_view_only; both open read-only. | must |
| AC-UX-025 | SCR-010 | FLOW-006 | REQ-019 | No decision is preselected; the primary button stays disabled until a decision is chosen and the basis has >= 20 characters and >= 2 words of >= 3 letters (Telugu words counted correctly); the request body never contains signedAt, signerRank or signerNodePath. | must |
| AC-UX-026 | SCR-010 | FLOW-006 | REQ-022 | On AI_SIGNOFF_WRITE_FAILED the output remains shown as Pending review, the decision and basis remain filled, and an error alert with 'Try again' is shown. | must |
| AC-UX-027 | SCR-010 | FLOW-006 | REQ-019 | After success, the panel shows decision, signer name, rank, designation and the server timestamp from the response, and focus moves to the 'Sign-off recorded' heading. | must |
| AC-UX-028 | SCR-010 | — | REQ-017 | On a 360px viewport the action bar stays visible at the bottom with safe-area padding while the basis textarea is focused, and the primary button is 3rem high and full width. | must |
| AC-UX-029 | SCR-011 | FLOW-005 | REQ-024 | Generating a plan asks for confirmation explaining who must sign and the end-of-shift expiry, then shows status Pending sign-off with the requester unable to sign it. | must |
| AC-UX-030 | SCR-011 | FLOW-005 | REQ-024 | 'Issue to stations' is available only when the plan is Signed (concur or modified); issuing shows a confirmation listing stations; RECOMMENDATION_ALREADY_ISSUED refreshes the plan to Issued. | must |
| AC-UX-031 | SCR-011 | — | REQ-024, REQ-018 | Each area shows rank, station, predicted risk in words and value, officers, vehicles and reasons; station totals show 'used of available'; the plan carries the synthetic label. | must |
| AC-UX-032 | SCR-012 | FLOW-007 | REQ-025, REQ-018 | Every metric row shows value, baseline, threshold, pass/fail as icon + word and the 'synthetic' label; the page shows the synthetic banner. | must |
| AC-UX-033 | SCR-012 | FLOW-007 | REQ-025 | Run evaluation is visible only to platform administrators; starting a run when one is running shows errors.evaluation_run_in_progress. | must |
| AC-UX-034 | SCR-013 | FLOW-008 | REQ-008 | Adding a substantive posting that overlaps an active one shows errors.posting_overlap naming the conflicting posting and a 'Mark as additional charge' quick fix; the Role list only offers roles valid for the chosen node level. | must |
| AC-UX-035 | SCR-013 | FLOW-008 | REQ-008 | After saving, the posting appears in Current and upcoming with status and dates, and posting.scope_delay is shown. | must |
| AC-UX-036 | SCR-014 | FLOW-009 | REQ-026 | Choosing తెలుగు switches all visible strings without reload, sets <html lang='te'>, and persists across reloads when storage is available. | must |
| AC-UX-037 | SCR-014 | — | REQ-026 | CI locale parity check passes for kavach-ui (en, te), platform-web (en, te) and the new keys in dopams-ui, forensic-ui, social-media-ui (en, hi, pa, te). | must |
| AC-UX-038 | SCR-015 | FLOW-010 | REQ-023 | An AI-suggested legal mapping shows a Review button; approving requires the same basis rule as SCR-010 and updates the row to Confirmed with signer and time; manual mappings show no Review. | must |
| AC-UX-039 | SCR-016 | FLOW-011 | REQ-027 | With AUTH_DIRECT_LOGIN=false, opening the app without a session shows the redirect card and navigates to platform sign-in; no password field is rendered. | must |
| AC-UX-040 | SCR-016 | FLOW-011 | REQ-027 | SsoGate failure never offers 'Sign in with your local credentials' when direct login is disabled; all SsoGate strings come from locale keys in en, hi, pa, te. | must |
| AC-UX-041 | SCR-017 | FLOW-012 | REQ-023 | Approving an escalation in DOPAMS opens the decision sheet requiring a basis before the approval is recorded. | should |

## 14. Design decisions and changes from the literal requirement

- Query console reuses `NlQueryPanel`/`QueryMessage` and extends them with props. The current assistant bubble has no SQL, rationale or trace, which FR-004/005 require.
- Query console is open to officers as well as analysts, following the auth matrix (Q-001).
- Recommendations: 'Generate' and 'Send for sign-off' are merged because the data model has no draft state, and 'Issue' covers all stations in the plan (Q-015).
- Sign-off detail preselects no decision, and its button label states the decision. Eligibility (own request, rank, scope, posting, expiry) is checked before the officer types, so they don't write a basis only to be refused.
- Basis validation uses grapheme-aware letter counting so Telugu works, and the DB CHECK needs the same fix (Q-003).
- Every map has a List view as its accessible alternative, and approximate (station-placed) incidents use a different shape.
- Model evaluation shows the synthetic banner at page level and a 'synthetic' label on every metric row (BR-G1).
- Domain-app login redirects automatically but keeps a visible manual button (no timed redirect). The SsoGate failure screen no longer offers local credentials.
- DOPAMS EscalationQueue and Social Media AlertDetail get the same decision sheet (SCR-017, inferred; Q-002).

## 15. UX quality review (self-assessment after revision)

| Dimension | Score 0-5 | Note |
|---|---|---|
| Learnability | 4 | Reuses familiar policing-app patterns; example questions; plain-language reasons. |
| Efficiency | 4 | Role home, KPI drill-downs, master-detail sign-off, Next item. |
| Navigation clarity | 4 | Role-filtered nav, max 5 bottom tabs; 'More' drawer for the rest. |
| Information architecture | 4 | Monitor / Decide / Analyse grouping. |
| Content clarity | 4 | Sentences instead of codes ('5 or more in 24 hours'); Telugu drafts need review. |
| Consistency | 5 | Same tokens, shell, components as DOPAMS/Forensic/SM. |
| Error prevention | 4 | Client pre-checks mirror server rules; confirmations on irreversible actions. |
| Error recovery | 4 | Inputs kept after every failure; exact codes mapped to actionable copy. |
| Accessibility | 4 | List-view alternatives, no colour-only states, live regions throttled; needs testing with TalkBack in Telugu. |
| Cognitive load | 3 | Sign-off detail is dense by nature; progressive disclosure for SQL, reasons, history. |
| Trust and transparency | 5 | SQL, rows, rationale, trace, synthetic labels, stale timestamps, external-API notice. |
| Visual hierarchy and modern aesthetic | 4 | Deliberately the existing family look; emphasis reserved for exceptions. |
| Motion and feedback | 4 | Existing motion only; skeletons; reduced-motion honoured. |
| Developer readiness | 4 | Endpoints, codes, keys, states, ACs specified; open questions isolated. |

Remaining risks: Telugu basis validation (Q-003, P0 for Telugu users until fixed); patrol plans that expire unsigned (Q-013, P1); KPI facts not yet modelled (A-006, P1); unverified Telugu copy (A-007, P2).


## Amendments after Gate C attempt 1 (2026-12-02)

- **SCR-015 / SCR-017 (sign-off from the cross-app queue):** concurring performs the legacy action immediately (e.g. escalates the alert, confirms the legal mapping) because every sign-off goes through `signOffAndApply()`. The decision sheet states the action before submit (copy key `signoff.applies_action`, en: "Signing will also {action} in {app}.", te: "ఆమోదించడం వలన {app}లో {action} కూడా జరుగుతుంది."). The queue and the in-app screens are equivalent; whichever is used first wins, and the other shows the decided state.
- The old one-click approve buttons stop working; UI and API changes ship in the same release.

## Amendment R-05 (requirements v1.9 §9.1, 2026-12-02)

- **Recommendations (patrol plans):** the district crime analyst sees district + shift pickers and "Generate plan" (requests the plan; it is raised pending sign-off). The district SP sees the generated plan read-only with "Sign" (opens the sign-off sheet) and, after sign-off, "Issue to station". SP/CP and above have no "Generate plan" button. The worker scheduler also generates plans each shift; those show requester "System".
