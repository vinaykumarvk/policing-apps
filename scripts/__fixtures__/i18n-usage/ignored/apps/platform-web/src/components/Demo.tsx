import { useTranslation } from "react-i18next";

export function Demo(): JSX.Element {
  const { t } = useTranslation();
  return (
    <section>
      <h2>{t("posting.title")}</h2>
      <strong>AP KAVACH</strong> // i18n-ignore
    </section>
  );
}
