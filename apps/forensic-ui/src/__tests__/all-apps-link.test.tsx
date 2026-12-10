// ADR-006 D-P2-6 (P2-05): the header carries an "All apps" link to the platform shell ("/"), same tab, translated in
// every locale the app ships.
import { createInstance } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { describe, expect, it } from "vitest";
import { AllAppsLink } from "../components/AllAppsLink";
import en from "../locales/en";
import hi from "../locales/hi";
import pa from "../locales/pa";
import te from "../locales/te";

const locales = { en, hi, pa, te } as const;

async function render(lng: keyof typeof locales): Promise<string> {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    resources: Object.fromEntries(Object.entries(locales).map(([k, v]) => [k, { translation: v }])),
    lng,
    fallbackLng: "en",
    interpolation: { escapeValue: false },
  });
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <AllAppsLink />
    </I18nextProvider>,
  );
}

describe("All apps link (D-P2-6)", () => {
  it("is a same-tab anchor to / labelled 'All apps'", async () => {
    const markup = await render("en");
    expect(markup).toMatch(/^<a href="\/" class="all-apps-link">/);
    expect(markup).not.toMatch(/target=/);
    expect(markup).toContain(">All apps</span>");
  });

  it.each(Object.keys(locales) as (keyof typeof locales)[])("has a non-empty nav.allApps label in %s", async (lng) => {
    const label = locales[lng]["nav.allApps"];
    expect(label?.trim()).toBeTruthy();
    expect(await render(lng)).toContain(`>${label}</span>`);
  });
});
