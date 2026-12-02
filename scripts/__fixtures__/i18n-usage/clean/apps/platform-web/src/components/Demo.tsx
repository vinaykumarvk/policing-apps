import { useTranslation } from "react-i18next";

export function Demo(): JSX.Element {
  const { t } = useTranslation();
  return (
    <section>
      <h2>{t("posting.title")}</h2>
      <button type="button" aria-label={t("common.close")}>&times;</button>
    </section>
  );
}
