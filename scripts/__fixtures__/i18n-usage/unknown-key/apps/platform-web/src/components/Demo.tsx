import { useTranslation } from "react-i18next";

export function Demo(): JSX.Element {
  const { t } = useTranslation();
  return (
    <section>
      <h2>{t("posting.nope")}</h2>
    </section>
  );
}
