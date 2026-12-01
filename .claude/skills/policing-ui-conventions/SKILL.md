---
name: policing-ui-conventions
description: Repo-scoped UI conventions for policing-apps. Overrides the generic ui-review, vibe-coding-guardrails and uiux-designer skills for this repo; its scopes, checks, severities and exceptions win over the generic guidance. Use it for any UI work or UI review in apps/*-ui, apps/citizen, apps/officer, apps/platform-web and packages/shared.
---

# policing-apps UI conventions (override)

This skill holds only what is specific to this repo. Everything else comes from the generic `ui-review`, `vibe-coding-guardrails` and `uiux-designer` skills. The binding rule text is in the root `CLAUDE.md` (Bilingual Compliance, i18n General Rule, Mobile-First Responsive Design §1–15). Read it first; this file does not repeat it. It adds what the generic skills cannot detect on their own: which app gets which check, the exact commands, severities, and known false positives.

Load `policing-project-context` too. It has the app map and the language decision: policing UIs ship English plus Telugu at minimum.

## 1. App roles and file scopes

There is no `project.config.yaml` app-role section, so use this table. Do not infer roles from app names.

| App | Generic role | Locales (`src/locales/`) | Bilingual contract | Offline/cache contract | Styles |
|-----|--------------|--------------------------|--------------------|------------------------|--------|
| `apps/citizen` | public-facing | en, hi, pa | **Yes (mandatory)** | Yes: `src/cache.ts`, `isOffline` | `design-system.css` + per-screen `*.css` |
| `apps/officer` | internal | en, hi, pa | No (component exists, optional) | Yes: `src/cache.ts`, `isOffline` | `design-system.css` + `app.css` |
| `apps/dopams-ui` | internal | en, hi, pa, te | No | Yes: `src/cache.ts`, `isOffline` | `design-system.css`, `app.css`, `login.css` |
| `apps/forensic-ui` | internal | en, hi, pa, te | No | Yes | same |
| `apps/social-media-ui` | internal | en, hi, pa, te | No (component exists, used in 4 files) | Yes | same |
| `apps/platform-web` | internal | **none** (no i18n yet) | No | No | single `src/styles.css` |
| `packages/shared` (`@puda/shared`) | shared UI | n/a, takes text through props | n/a | n/a | no CSS; styles live in each app's `design-system.css` |

Bucket mapping for `vibe-coding-guardrails` Phase 0. This replaces the generic public/internal buckets.

| Glob | Phases |
|------|--------|
| `apps/citizen/src/**/*.tsx` | 1.1–1.4, 2, 3, 5, 6 (incl. 6.3), 7 (incl. 7.4), 9, plus §3 citizen checks below |
| `apps/{officer,dopams-ui,forensic-ui,social-media-ui}/src/**/*.tsx` | **1.2–1.4** (repo delta: i18n applies to internal apps too), 2, 3, 5, 6 (incl. 6.3), 7, 9. Skip 1.1 |
| `apps/platform-web/src/**/*.tsx` | 2, 3, 5, 6.1–6.2, 7.1–7.3, 9. Skip Phase 1 (no locales), 6.3 and 7.4 |
| `apps/*/src/**/*.css` | 2, 3.6, plus §4 checks below |
| `apps/*/src/locales/*.ts` | 1.3 (parity check in §3.2) |
| `packages/shared/src/**/*.tsx` | 3, 5, 7. Text must come in through props, so new hardcoded English is P2 (§6) |
| `apps/{api,dopams-api,forensic-api,social-media-api,platform-api}/**` | not UI. Use the generic api-ts bucket |

Generic `ui-review` "Project Context" and "Locale Matrix": fill them from the table above.

## 2. Requirements and build commands

- BRDs: policing `docs/policing_apps_brd/`, PUDA `BRD_*.md` at the repo root. Use them for the `ui-review` Phase 10 matrix.
- Builds (`ui-review` only; guardrails never builds): `npm run build:citizen`, `build:officer`, `build:dopams-ui`, `build:forensic-ui`, `build:social-media-ui`, `build:platform` (platform-web + platform-api).
- Citizen: `import.meta.env` errors from raw `tsc` are expected. Judge the build by `vite build` (the scripts above), not by `tsc`.
- Repo UI checks: `npm run check:frontend-budgets`, `npm run test:e2e:a11y`, `npm run test:e2e:resilience` (this one builds citizen first). Playwright configs are in `e2e/`.
- There is no theme-token lint script and no Tailwind or shadcn/ui. Skip generic `ui-review` §2-I. The component library is `@puda/shared` (`packages/shared/src/ui.tsx`: `Button`, `Input`, `Select`, `Field`, `Modal`, `Drawer`, `Tabs`, `Alert`, `SkeletonBlock`, …). Theming is CSS custom properties switched by `:root[data-theme="…"]`, so Tailwind `dark:` classes would be dead code.

## 3. i18n rules

### 3.1 Which rule applies where

| Rule | citizen | officer | dopams / forensic / social-media UI | platform-web |
|------|---------|---------|-------------------------------------|--------------|
| `<Field label>`, headings, card/page titles, detail labels and nav labels use `<Bilingual tKey>` | **Required** | Optional (not a finding) | Not required. `label={t(...)}` is the norm (≈480 uses) and is **not** a finding | n/a |
| Every user-visible string goes through `t()` / `tKey` | Required | Required | Required | Not yet (TODO in §7) |
| Every key exists in **every** locale file of that app | en, hi, pa | en, hi, pa | en, hi, pa, **te** | n/a |
| Non-English files hold real translations, not English copies | hi, pa | hi, pa | hi, pa, te | n/a |
| Key naming `section.snake_case` | Required | Required | Required | n/a |

`Bilingual` is a per-app copy at `apps/{citizen,officer,social-media-ui}/src/Bilingual.tsx` (identical files). It needs `SecondaryLanguageContext` and `bilingual.css`. It is not in `@puda/shared`.

### 3.2 Exact checks

```bash
# P0 (guardrails) / P1 (ui-review): <Field> label via t() in citizen.
# Same check as the root CLAUDE.md pre-commit grep: multi-line <Field>, ignores aria-label
# and string label props on other components (see §5).
rg -U -n '<Field\b[^>]*?\slabel=\{t\(' apps/citizen/src -g '*.tsx'

# P1: citizen headings rendered with t() instead of <Bilingual>
rg -n '<h[1-6][^>]*>\s*\{t\(' apps/citizen/src -g '*.tsx'

# P0 (guardrails) / P1 (ui-review): locale parity. Keys are flat quoted strings ("a.b": "...").
for d in apps/{citizen,officer,dopams-ui,forensic-ui,social-media-ui}/src/locales; do
  for f in "$d"/*.ts; do [ "$(basename "$f")" = en.ts ] && continue
    comm -23 <(rg -o '^\s*"([^"]+)"\s*:' -r '$1' "$d/en.ts" | sort -u) \
             <(rg -o '^\s*"([^"]+)"\s*:' -r '$1' "$f" | sort -u) | sed "s#^#MISSING $f: #"
  done
done
# Also run it the other way (each locale against en) to catch orphan keys (P3).

# P1: keys used in changed TSX but missing from that app's en.ts
rg -o --no-filename "(tKey=\"|t\(\")([a-z_]+\.[a-z0-9_.]+)" -r '$2' <changed-tsx> | sort -u

# P2: hardcoded Yes/No badges in policing views (use common.yes / common.no)
rg -n '"Yes"|"No"' apps/{dopams-ui,forensic-ui,social-media-ui}/src/views -g '*.tsx'
```

Telugu, Hindi and Punjabi run longer than English. Run the generic "layout resilience for longer strings" checks with `te` selected for policing UIs and `pa` for citizen. In tight spots (bottom nav, chips), `.bilingual__secondary` needs truncation or a smaller font (CLAUDE.md §11).

## 4. Design tokens and responsive checks

Token source: `apps/<app>/src/design-system.css` in citizen, officer, dopams-ui, forensic-ui and social-media-ui. platform-web defines the same space, radius and shadow values in `apps/platform-web/src/styles.css`, but it has no `--bp-*` tokens. Each design-system.css is a **copy**, not shared: officer, forensic and social-media are byte-identical to citizen, and dopams-ui has drifted by about 60 lines. Make token changes in all copies and flag new drift as P2.

| Token | Values |
|-------|--------|
| Breakpoints (literal values, since `var()` does not work inside `@media`) | `22.5rem`, `48rem` (primary), `80rem` |
| Spacing | `--space-1` 0.25rem · `-2` 0.5 · `-3` 0.75 · `-4` 1 · `-5` 1.25 · `-6` 1.5 · `-7` 2 · `-8` 2.5rem |
| Radius | `--radius-sm` 0.5 · `-md` 0.75 · `-lg` 1 · `-xl` 1.25rem |
| Shadow | `--shadow-xs` / `-sm` / `-md` |
| Focus | `--color-focus` |
| Themes | `:root` (light), `[data-theme="dark"]`, `"rolex"`, `"nord"`, … (labels in each app's `THEME_LABELS`) |
| Motion | `@media (prefers-reduced-motion: reduce)` + `[data-reduce-motion="true"]` (set on `<html>` by the app shell) |

Touch targets: the shared `Button` renders `.ui-btn`, which gets `min-height: 2.75rem` in design-system.css. Raw `<button>` elements need their own class with a min-height.

```bash
# P1: breakpoint not in {22.5rem, 48rem, 80rem}. 30rem is the tolerated exception (§5).
rg -n '@media[^{]*(min|max)-width:\s*[0-9.]+(px|r?em)' apps/*/src -g '*.css' \
  | rg -v '(22\.5|48|80|30)rem'
# P0 (guardrails) / P2 (ui-review): px in @media
rg -n '@media[^{]*[0-9]+px' apps/*/src -g '*.css'
# P0 / P1: 100vh in CSS or inline styles (currently 0 matches; keep it that way)
rg -n '\b100vh\b' apps/*/src packages/shared/src -g '*.css' -g '*.tsx'
# P1: fixed/sticky rules in changed CSS without safe-area. Inspect each match's rule block.
rg -n -A8 'position:\s*(fixed|sticky)' <changed-css> | rg -n 'position:|env\(safe-area-inset'
# P1: viewport must allow safe-area insets (CLAUDE.md §4)
rg -n 'name="viewport"' apps/*/index.html | rg -v 'viewport-fit=cover'
# P1: raw <button> in changed TSX. Each needs a class whose CSS sets min-height >= 2.75rem
rg -n '<button\b' <changed-tsx> | rg -v 'className='
# P2: inputs below 1rem on mobile (iOS zoom). Check selectors for input/select/textarea
rg -n -B3 'font-size:\s*0\.[0-9]+rem' <changed-css> | rg 'input|select|textarea'
# P2: hardcoded colours outside token definitions
rg -n '#[0-9a-fA-F]{3,8}\b|rgba?\(' apps/*/src -g '*.css' -g '!design-system.css'
# P2: inline spacing literals (CLAUDE.md §9: inline only with var(--space-*))
rg -n 'style=\{\{[^}]*(padding|margin|gap|width|height):\s*"?[0-9.]+(px|rem)' <changed-tsx>
```

### Policing-UI component patterns (validate where present)

The generic `ui-review` already covers facets, login card, stat-card drill-down, underline tabs, keyboard rows and auto-fit grids. These are the concrete bindings in this repo:

- Facets: helper `facetOptions` in dopams-ui, forensic-ui and social-media-ui list views. Endpoints are `/api/v1/<entity>/facets` in `apps/{dopams,forensic,social-media}-api/src/routes`, registered before `/:id`. `unit_id` filters cast with `::uuid`: `rg -n '= \$[0-9]+::text' apps/{dopams,forensic,social-media}-api/src` should find nothing.
- Login: `src/Login.tsx` + `src/login.css` in citizen and the 3 policing UIs. Officer uses `OfficerLogin.tsx`, platform-web uses `components/LoginScreen.tsx`. Remember-me localStorage keys: `dopams_remember`, `forensic_remember`, `sm_remember` (username only, P0 if a password is stored).
- Stat cards: `.stat-card--clickable` `<button>` in each policing `views/Dashboard.tsx` + `app.css`, wired through the `onNavigate` prop.
- Tabs: shared `<Tabs>` renders `ui-tabs__*`. All three policing UIs use `<Tabs>`, but only `apps/dopams-ui/src/app.css` styles it. Missing styles in forensic-ui or social-media-ui are P2.
- Loading: `SkeletonBlock` from `@puda/shared`, not spinners.
- Offline: mutation buttons `disabled={isOffline}`. Cache through each app's `src/cache.ts` `readCached`/`writeCached`.

## 5. Severity mapping and known false positives

Project-specific severities. Generic rows that are not listed here stay as the generic skills set them.

| Violation | guardrails | ui-review |
|-----------|-----------|-----------|
| citizen `<Field label={t(...)}>` | P0 | P1 |
| citizen heading, card title or detail label via `t()` or hardcoded text | P1 | P1 |
| officer or policing-UI `label={t(...)}` | not a finding | not a finding |
| key missing from any locale file of its app (incl. `te`, `pa`) | P0 | P1 |
| hardcoded English in officer or policing-UI JSX | P1 (repo delta: generic skips internal apps) | P1 |
| locale file contains English copies instead of translations | P2 | P1 |
| new ad-hoc breakpoint (not 22.5/48/80rem) | P1 | P2 |
| new `@media (max-width: 30rem)` | P3 (tolerated, prefer 22.5rem) | P3 |
| `index.html` viewport without `viewport-fit=cover` | P1 | P1 |
| `design-system.css` copy drift between apps | P2 | P2 |
| platform-web hardcoded English | not a finding until it has locales | P3 backlog |
| hardcoded English `aria-label` in `packages/shared/src/ui.tsx` | P2 | P2 |

Known false positives:

1. **A bare `grep 'label={t('` also matches `aria-label={t(...)}`** (≈15 hits in citizen and officer). CLAUDE.md now uses the §3.2 `<Field`-scoped pattern, which avoids this.
2. **String-only `label` props on non-Field components** are correct as `t()`: `AssistantFab label={t("assistant.open")}` (citizen and officer `AssistantIntegration.tsx`) and `DropZone label={t("locker.drop_file", …)}` (`DocumentLocker.tsx`). They take a string, not JSX.
3. `apps/citizen/src/ErrorBoundary.tsx` heading uses `t()`. The boundary wraps `<App>` in `main.tsx`, outside `SecondaryLanguageProvider`, so `Bilingual` cannot work there and `t()` is correct.
4. Hex/rgba colours inside `design-system.css` and the `:root`/`[data-theme]` blocks at the top of `platform-web/src/styles.css` are token definitions, not violations.
5. `@media (max-width: 30rem)` in citizen `login.css`, `onboarding.css` and `dashboard.css`, forensic and social-media `login.css`, and `platform-web/styles.css`, are established small-phone layouts. Do not report existing uses. `36rem` in `citizen/onboarding.css` and `64rem` in `platform-web/styles.css` are real ad-hoc breakpoints (P2 backlog).
6. `aria-label` English-only strings are not exempt here. The generic exception for screen-reader English does not apply, because screen-reader users read in their own language too. Use `t()`.
7. Brand names (`DOPAMS`, `PUDA`) as text are acceptable when marked `{/* i18n-ignore: brand name */}`.

## 6. uiux-designer bindings

When designing for this repo, do not invent a new token system. Step 6 ("design direction and visual system") must reuse the tokens in §4, add new tokens to every `design-system.css` copy, and pick from the existing `data-theme` set. Screen specs must list the locale set from §1 and, for citizen, mark which labels are `<Bilingual>`. Use the CLAUDE.md mobile patterns (bottom-sheet modals under 48rem, sticky safe-area action bars, table-to-card with `data-label`) as fixed constraints, not options.

## 7. Open gaps (verify before relying on them)

- forensic-ui `pa.ts` was missing 10 keys present in `en.ts` (§3.2 parity loop) when this skill was written.
- `apps/officer/index.html` and `apps/platform-web/index.html` lack `viewport-fit=cover`.
- forensic-ui and social-media-ui use `<Tabs>` but have no `ui-tabs__*` styles.
- platform-web has no i18n. Decide whether it must ship en and te.
