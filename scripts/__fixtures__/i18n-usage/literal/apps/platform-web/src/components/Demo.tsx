import { useTranslation } from "react-i18next";

export function Demo(): JSX.Element {
  const { t } = useTranslation();
  return (
    <section>
      <h2>Postings</h2>
      <p>{t("posting.title")}</p>
    </section>
  );
}
