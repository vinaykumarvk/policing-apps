# AP KAVACH P04 — Telugu i18n infrastructure (FR-016 part 1): evidence

*Executor run 2026-12-02 · branch `ap-kavach-p04` (worktree), base `feat/ap-kavach-p01` @ `1f10ff6` · gate: auto*

## 1. Phase-executor block

```text
objective: Telugu i18n infrastructure — platform-web i18next + en/te locales + LanguageSwitcher,
  scripts/check-locales.mjs + check-i18n-usage.mjs with failing negative fixtures, Noto Sans Telugu
  in the domain UIs, CI wiring; 0 locale/usage findings, 0 serious/critical a11y violations.
changed_files: see §3 (5 commits, §2)
tests_run:
  - node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs            -> exit 0, 0 errors / 0 findings
  - node --test scripts/__tests__/check-locales.test.mjs                           -> 21/21 pass
  - npm --workspace apps/platform-web run test                                     -> 13/13 pass (2 files)
  - npm --workspace apps/platform-web run build                                    -> exit 0
  - npx playwright test --config=e2e/playwright.platform.config.ts --repeat-each=3 -> 126 passed (320x568, 360x640, 1280x800)
  - npm run test:e2e:a11y                                                          -> 18 passed
  - rg -U -n '<Field\b[^>]*?\slabel=\{t\(' apps/citizen/src -g '*.tsx'             -> 0 matches (check P04-UI)
  - domain UI builds (dopams-ui, forensic-ui, social-media-ui)                     -> exit 0
  - npm run test:dopams && npm run test:forensic && npm run test:social-media       -> exit 0 (no DB, see §7)
  - bash docs/spec/ap-kavach/pipeline/checks/p04.sh                                -> exit 0, GREEN (§5)
results: all exit criteria P04-X1..X4 GREEN; plan verification commands all exit 0
traceability_updates: §6 (docs/spec/traceability.json is not present in this repo; mapping kept here)
remaining_risks: §8
verification_gaps: §7
```

## 2. Commits (this phase)

| SHA | Subject |
|---|---|
| `0da43cf` | Noto Sans Telugu in domain UIs; SsoGate/Login strings to locales (FR-016 D-9, D-10) |
| `215fac1` | platform-web Telugu i18n and header LanguageSwitcher (FR-016 AC-016-1) |
| `9060c91` | check-locales + check-i18n-usage with fixtures, CI i18n-checks job (FR-016 AC-016-2) |
| `fb45f83` | platform-web language + axe E2E in en/te at 320/360/1280 (TC-UI-001..006 platform part) |
| `378fb47` | TC-025 font-token test across every design-system copy |
| (this commit) | evidence + manifest phase record |

## 3. Changed files → LLD (docs/spec/ap-kavach/lld/FR-016.md)

| File | LLD |
|---|---|
| `apps/platform-web/package.json` (+ i18next ^25.8.4, react-i18next ^16.5.4, @fontsource/noto-sans-telugu ^5.1.0) | §2; DEP-NPM-I18NEXT, DEP-FONT-NOTO-SANS-TELUGU |
| `apps/platform-web/src/i18n.ts` (NEW) | §3, D-2, D-4 |
| `apps/platform-web/src/locales/{en,te}.ts` (NEW, 122 keys each) | §5.1, D-3 |
| `apps/platform-web/src/components/LanguageSwitcher.tsx` (NEW) | §4 |
| `apps/platform-web/src/main.tsx` (font + i18n imports) | §2, D-10 |
| `apps/platform-web/src/{App,routes}.tsx`, `components/{AppLauncher,DecisionAuditPanel,GovBranding,LoginScreen,UsersPanel}.tsx` | §5.1 (string extraction; `errors.<code>` mapping in `i18n.ts:errorMessage`) |
| `apps/platform-web/src/styles.css` (font token l.11, `:lang(te)`, switcher styles, tables → cards < 48rem) | §4.2, §10, D-10 |
| `apps/platform-web/vitest.config.ts`, `src/__tests__/{setup-i18n.ts,i18n.test.tsx}` | test spec Setup |
| `apps/{dopams,forensic,social-media}-ui/src/main.tsx` + `design-system.css` + `package.json` | D-10 |
| `apps/{citizen,officer}/src/design-system.css` (font name only, l.3) | D-10, O-2 |
| `apps/{dopams,forensic,social-media}-ui/src/SsoGate.tsx`, `apps/dopams-ui/src/Login.tsx`, their `locales/{en,hi,pa,te}.ts` | D-9 scope, §5.3 (`sso.*`, `login.test_credential_*`) |
| `scripts/check-locales.mjs`, `scripts/check-i18n-usage.mjs`, `scripts/lib/locale-loader.mjs` (NEW) | §6, §7, D-7, D-8, D-9 |
| `scripts/__fixtures__/locales/**`, `scripts/__fixtures__/i18n-usage/**`, `scripts/__tests__/check-locales.test.mjs` (NEW) | §6 fixture test; test spec Setup |
| `package.json` (`check:locales`, `check:i18n-usage`) | §8 |
| `.github/workflows/ci.yml` (job `i18n-checks`, Node 22, no path filter; platform-web build + unit tests in `build-and-typecheck`; platform-web build in `ui-a11y-smoke`) | §8 |
| `e2e/tests/platform-{language,a11y-smoke}.spec.ts`, `e2e/tests/platform-fixtures.ts`, `e2e/playwright.platform.config.ts` (NEW); `e2e/playwright.a11y.config.ts` (platform projects) | test spec E2E, TS-UI-A11Y-01 |

## 4. Exit criteria → command output

| ID | Command | Result | Log |
|---|---|---|---|
| P04-X1 | `node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs` | exit 0 — `check-locales: 20 locale files, 0 errors, 0 warnings`; `check-i18n-usage: 16 files scanned, 0 findings` | `docs/spec/ap-kavach/pipeline/logs/checks/p04-20261202-142301/P04-X1.log` (gitignored) |
| P04-X2 | `node --test scripts/__tests__/check-locales.test.mjs` | exit 0 — `tests 21, pass 21, fail 0`; negative fixtures exit 1 as designed (TC-002 `te.ts: missing key a.b`, TC-003, TC-005 `no en.ts`, TC-006, TC-010..012) | `…/P04-X2.log` |
| P04-X3 | `npm run test:e2e:a11y` | exit 0 — `18 passed` (citizen ×2 projects + mobile, officer, platform-web en+te desktop 1280x800 and 320x568) | `…/P04-X3.log` |
| P04-X4 | `rg -n '@media[^{]*[0-9]+px\|100vh' apps/platform-web/src -g '*.css' \| wc -l` | `0` | check line `ok P04-X4 … (0)` |
| P04-V | `npm --workspace apps/platform-web run build` | exit 0; dist contains `noto-sans-telugu-telugu-400-normal-7lz0FJyD.woff2` (TC-026); `grep -rlE 'fonts\.(googleapis\|gstatic)' apps/platform-web/dist` → 0 files | `…/P04-V.log` |

## 5. Last output of `bash docs/spec/ap-kavach/pipeline/checks/p04.sh` (2026-12-02 14:23, exit 0)

```text
== P04 exit-criteria ==
  ok   apps/platform-web/src/i18n.ts
  ok   apps/platform-web/src/locales/en.ts
  ok   apps/platform-web/src/locales/te.ts
  ok   apps/platform-web/src/components/LanguageSwitcher.tsx
  ok   scripts/check-locales.mjs
  ok   scripts/check-i18n-usage.mjs
  ok   scripts/__tests__/check-locales.test.mjs
  ok   P04-X1 check-locales + check-i18n-usage (0 findings)
  ok   P04-X2 check-locales negative-fixture test
  ok   P04-X3 a11y (0 serious/critical)
  ok   P04-X4 px breakpoints / 100vh in apps/platform-web/src/*.css (0)
  ok   P04-V platform-web build
  ok   dir apps/platform-web/src
  ok   P04-UI no px media-query breakpoints in apps/platform-web/src (0)
  ok   P04-UI no 100vh in apps/platform-web/src (0)
  ok   P04-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  HUMAN reviewer: LanguageSwitcher aria-pressed, >= 2.75rem targets, blocked-storage survival; no visual change to citizen/officer
  HUMAN release: Telugu native review of platform-web strings (FR-016 O-1)
== GREEN — P04 exit-criteria met ==
```

Environment: default ports (citizen 4173, officer 4174, platform-web 4176 — no other listener at run time); `apps/citizen/dist` and `apps/officer/dist` were built in this worktree first (`test:e2e:a11y` previews existing builds; the new platform-web webServer builds before previewing). No database and no Docker were needed (the check does not call `baseline_regression`). Parallel-safe re-runs used `CITIZEN_PREVIEW_PORT=56473 OFFICER_PREVIEW_PORT=56474 PLATFORM_PREVIEW_PORT=56476`.

## 6. Traceability (TC / acceptance → test file:line)

| Case | Test |
|---|---|
| TC-001 | `scripts/__tests__/check-locales.test.mjs:25` |
| TC-002, AT-FR016-04 (fixture) | `scripts/__tests__/check-locales.test.mjs:31` (fixture `scripts/__fixtures__/locales/missing/`) |
| TC-003 | `scripts/__tests__/check-locales.test.mjs:37` |
| TC-004 | `scripts/__tests__/check-locales.test.mjs:43` |
| TC-005 | `scripts/__tests__/check-locales.test.mjs:49` |
| TC-006 | `scripts/__tests__/check-locales.test.mjs:55` |
| TC-007, AT-FR016-04 (repository) | `scripts/__tests__/check-locales.test.mjs:61` |
| TC-008, AT-FR016-05 | `scripts/__tests__/check-locales.test.mjs:87` (platform-web te, dopams-ui hi, forensic-ui pa, social-media-ui te, citizen hi; kavach-ui te auto-included once P09 adds it) |
| TC-009 | `scripts/__tests__/check-locales.test.mjs:67` |
| TC-010, AT-FR016-03 | `scripts/__tests__/check-locales.test.mjs:131` |
| TC-011 | `scripts/__tests__/check-locales.test.mjs:137` |
| TC-012 | `scripts/__tests__/check-locales.test.mjs:143` |
| TC-013 | `scripts/__tests__/check-locales.test.mjs:149` |
| TC-014, AT-FR016-03 (repository) | `scripts/__tests__/check-locales.test.mjs:154` |
| TC-015 | `apps/platform-web/src/__tests__/i18n.test.tsx:52` |
| TC-016 | `apps/platform-web/src/__tests__/i18n.test.tsx:58` |
| TC-017, AT-FR016-07 | `apps/platform-web/src/__tests__/i18n.test.tsx:66`; `e2e/tests/platform-language.spec.ts:141` |
| TC-018, AT-FR016-07 | `apps/platform-web/src/__tests__/i18n.test.tsx:73` |
| TC-020, TC-021 | `e2e/tests/platform-language.spec.ts:64` |
| TC-022 | `e2e/tests/platform-language.spec.ts:89` |
| TC-023 (platform-web part) | `apps/platform-web/src/__tests__/i18n.test.tsx:91`; `e2e/tests/platform-language.spec.ts:51` (title) |
| TC-024 | `apps/platform-web/src/__tests__/i18n.test.tsx:112` |
| TC-025 | `scripts/__tests__/check-locales.test.mjs:161` |
| TC-026 | build output, §4 P04-V |
| TC-UI-001, AT-FR016-01 | `e2e/tests/platform-language.spec.ts:24`, `:51` |
| TC-UI-002, AT-FR016-01 | `e2e/tests/platform-language.spec.ts:112` |
| TC-UI-004 (platform shell), AT-FR016-06 (platform part) | `e2e/tests/platform-language.spec.ts:127` at 320x568/360x640/1280x800 |
| TC-UI-005, AT-FR016-07 | `e2e/tests/platform-language.spec.ts:151` |
| TC-UI-006 (platform-web part), TS-UI-A11Y-01 | `e2e/tests/platform-a11y-smoke.spec.ts:28`, `:40`, `:48` (en + te) |
| TS-FR016-I18N-01 | `node scripts/check-locales.mjs` + CI job `i18n-checks` (`.github/workflows/ci.yml`) |
| Deferred to P09 | TC-019, TC-023 kavach part, TC-UI-003, TC-UI-004/006 kavach routes, AT-FR016-02 |

## 7. Verification gaps

- **No jsdom / Testing Library**: neither is in `contracts/dependency-register.yaml`, so the unit tests run in vitest's node environment with stubbed `window`/`document` (`i18n.test.tsx:36-44`) and the interactive switcher cases TC-020..TC-022 run in a real browser (Playwright, already a dependency) instead of `LanguageSwitcher.test.tsx`. Same assertions, different harness; no new dependency.
- **Domain API suites without a database**: `npm run test:dopams && npm run test:forensic && npm run test:social-media` exit 0 after `npm run build:packages` + building `packages/{authz,audit-ledger,case-core,evidence-core,nl-assistant}`, but logged `database not available: DB-backed tests will skip` (dopams 112 passed / 279 skipped; forensic 359 / 34; social-media 257 / 292). This phase changes no API code (UI files, locales, CSS and package manifests only), so DB_READY was not re-established; P01 evidence records the DB-backed baseline.
- TC-026's "no request to a third-party font host at runtime" is checked statically (no Google Fonts URL in `dist` / `index.html`), not by network capture.
- `npm run test:e2e:a11y` requires `apps/citizen/dist` and `apps/officer/dist` to exist (pre-existing behaviour; CI builds them in `ui-a11y-smoke`).

## 8. Remaining risks and reviewer notes

- **Telugu copy is a draft** (all `te` strings in `apps/platform-web/src/locales/te.ts`, and the new `sso.*` / `login.test_credential_*` strings in domain `hi`/`pa`/`te`): pending native review, operator item FR-016 O-1. Marked as draft in `te.ts:2`.
- **Review criterion "aria-pressed per option" vs LLD §4.2 / TC-021**: the LLD and test spec specify a `role="menu"` with `menuitemradio` options carrying `aria-checked`; `aria-pressed` is not an allowed attribute on `menuitemradio` (axe `aria-allowed-attr`). Implemented per the LLD/test spec; reviewer should read the criterion as "per-option selected state exposed to AT". Not escalated (judged by the human gate, no oracle edited).
- `LanguageSwitcher` takes an optional `tone` prop (`light`|`dark`) not in LLD §4.1 ("no props") so it keeps contrast on the navy pre-auth `GovBanner`; default behaviour matches the LLD.
- Error fallbacks use context keys (`login.failed`, `users.action_failed`, `users.create_failed`, …) instead of one `errors.unknown`, preserving the pre-existing messages; known codes map to `errors.<code lower>` (§5.1).
- `check-i18n-usage.mjs` refinements within LLD §7: HTML entities (`&larr;`, `&rsquo;`) are decoded before the letter test; `__tests__/` and `*.test.tsx` are not user-visible and are skipped.
- Still English in Telugu mode (data, per §5.1 "data values are not translated"): officials' names/titles from `src/officials.ts`, registry labels/descriptions and reason codes from the API, usernames/personas. Malayalam brand lines (`lang="ml"`) and Kerala branding are unchanged (string extraction only; rebranding is out of scope).
- Pre-existing ad-hoc breakpoints `64rem` and `30rem` in `apps/platform-web/src/styles.css` (rem, so the check passes) were not changed in this phase.
- Mobile-first fixes made while touching the screens: users table and route table become labelled cards below 48rem (`data-label` on every cell); `.users-actions button` min-height 2.75rem (was 2.25rem); `.module-card:active` added for the existing `:hover`.
- PUDA citizen/officer: only `"Noto Sans Telugu"` added to `--font-sans` (l.3); no font files loaded there, so no visual change (O-2).
- `docs/spec/ap-kavach/manifest.json` is edited by parallel phases too; only the keys `phase_runs.P04` and `requirements.FR-016` were added.

## 9. Escalations

None. No escalate_when condition was met (no oracle edit, no new dependency outside the register, no new error code, no DB change; first implement-to-green iteration ended GREEN after two test-harness fixes: waiting for entry animations before axe/measurement).
