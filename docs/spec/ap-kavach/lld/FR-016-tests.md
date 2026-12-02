# Test Specification: FR-016 — Telugu everywhere
*Tier: 2 | Source LLD: `docs/spec/ap-kavach/lld/FR-016.md` | Suites: TS-FR016-I18N-01, TS-UI-A11Y-01 (en + te runs) | Black-box oracle: AT-FR016-01 … 07*

## Setup
- Script tests: `node --test scripts/__tests__/check-locales.test.mjs` with fixture trees under `scripts/__fixtures__/locales/` (`ok`, `missing`, `empty`, `extra`, `noen`, `badexport`) and `scripts/__fixtures__/i18n-usage/` (`clean`, `literal`, `attr`, `unknown-key`, `ignored`).
- Unit tests: vitest + jsdom in `apps/platform-web` and `apps/kavach-ui` (`src/__tests__/i18n.test.ts`, `LanguageSwitcher.test.tsx`), `localStorage` mocked; one variant where every storage call throws.
- E2E: Playwright `e2e/tests/platform-language.spec.ts`, `e2e/tests/kavach-language.spec.ts`; viewports 320×568, 360×640, 1280×800.

## Test cases

| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-001 | Parity pass | Script | `--root scripts/__fixtures__/locales/ok` | exit 0; summary row `missing 0` |
| TC-002 | Missing key fails (AT-FR016-04) | Script | `…/missing` (te lacks `a.b`) | exit 1; stdout `te.ts: missing key a.b` |
| TC-003 | Empty value counts as missing | Script | `…/empty` | exit 1 |
| TC-004 | Extra key only warns | Script | `…/extra` | exit 0; warning line |
| TC-005 | No en.ts | Script | `…/noen` | exit 1 `no en.ts` |
| TC-006 | Non-object default export | Script | `…/badexport` (`export default 5`) | exit 1 |
| TC-007 | Repository passes (AT-FR016-04) | Script | repo root | exit 0 |
| TC-008 | Every app covered (AT-FR016-05) | Script (throwaway copy of the repo tree in a temp dir) | delete one key from each of kavach-ui te, platform-web te, dopams-ui hi, forensic-ui pa, social-media-ui te, citizen hi — one at a time | exit 1 each time, naming that file |
| TC-009 | Multi-line / single-quoted values parsed | Script | fixture with `'k': 'a\nb'` and a value on the next line | key detected (transpile path, D-8) |
| TC-010 | JSX literal flagged (AT-FR016-03) | Script | `i18n-usage/literal` (`<h2>Postings</h2>`) | exit 1 `file:line: JSX text` |
| TC-011 | Attribute literal flagged | Script | `aria-label="Close"` | exit 1 |
| TC-012 | Unknown key flagged | Script | `t("posting.nope")` | exit 1 `unknown key posting.nope` |
| TC-013 | Ignore marker | Script | `<strong>AP KAVACH</strong> // i18n-ignore` | exit 0 |
| TC-014 | Repository usage check | Script | repo root | exit 0 |
| TC-015 | Initial language default | Unit | empty storage | `i18n.language === 'en'`; `<html lang="en">` |
| TC-016 | Stored te | Unit | storage `platform_lang = te` | `te`; `<html lang="te">` |
| TC-017 | Bad stored value (AT-FR016-07) | Unit | storage `xx` | `en`, no error |
| TC-018 | Storage throws (AT-FR016-07) | Unit | getItem/setItem throw; choose తెలుగు | language `te` for the session; no exception surfaces |
| TC-019 | kavach-ui session language | Unit | no stored value, `SessionUser.language = 'te'`; stored `en` + session `te` | `te`; `en` (storage wins) |
| TC-020 | Switch without reload | Unit (`LanguageSwitcher.test.tsx`) | click button, choose తెలుగు | visible header strings Telugu; no `location.reload`; focus back on the button; `aria-expanded` false |
| TC-021 | Menu semantics | Unit | open | `role=menu`; two `menuitemradio` with `aria-checked`; options have `lang="en"` / `lang="te"` |
| TC-022 | Keyboard | Unit | ArrowDown on button, ArrowDown, Enter; Esc path | focus moves to checked item, next item; selection applied; Esc closes and refocuses |
| TC-023 | Document title follows language | Unit | change to te | `document.title === te['shell.title']` (platform-web) / `te['app.brand']`-based (kavach-ui) |
| TC-024 | No missing-key fallback at runtime | Unit | render every platform-web component with `te`, spy on i18next `missingKey` | 0 missing-key events |
| TC-025 | Font token in every copy | Static | grep `--font-sans` in the 6 design-system.css copies and platform-web styles.css | each contains `"Noto Sans Telugu"` after Manrope |
| TC-026 | Font files bundled | Build | `npm --workspace apps/platform-web run build` | output contains a `noto-sans-telugu-telugu-400` woff2 asset; no request to a third-party font host at runtime |

## SQL invariant queries
None (FR-016 writes no data).

## UI test scenarios
| TC | Page/Component | Action | Expected |
|---|---|---|---|
| TC-UI-001 | platform-web login + shell (AT-FR016-01) | choose తెలుగు; reload; switch back | all strings Telugu without reload; `<html lang='te'>`; persists after reload; back to English |
| TC-UI-002 | platform-web switcher size | measure | ≥ 44×44 px at 360 px; options in own script with `lang` |
| TC-UI-003 | kavach-ui (AT-FR016-02) | te; visit SCR-001…SCR-012 main states | no visible string equals its `en` value except allow-list (brand, codes, numbers, data values); no raw keys (`/\b[a-z_]+\.[a-z_.]+\b/` pattern absent from visible text) |
| TC-UI-004 | Small phone (AT-FR016-06) | te at 320×568, every kavach-ui route and platform-web shell | `document.documentElement.scrollWidth <= 320`; bottom-nav labels single-line with ellipsis and full text in `aria-label`; KPI numbers not truncated |
| TC-UI-005 | Blocked storage (AT-FR016-07) | context with storage disabled; switch to te | Telugu applies; no error UI |
| TC-UI-006 | axe en/te | platform-web shell, PostingEditor, kavach-ui shell | 0 serious/critical (NFR-6) |

## Coverage checklist
- [x] Happy path (TC-020, TC-UI-001)
- [x] Validation of stored value (TC-017) and storage failure (TC-018)
- [x] CI check positive and negative (TC-001…014)
- [x] Every app's locale files covered (TC-008)
- [x] Accessibility: menu semantics, keyboard, lang attributes (TC-021, 022, UI-006)
- [x] Mobile: 320 px overflow, touch target (UI-002, UI-004)
- [x] No error codes or data writes (none applicable)
