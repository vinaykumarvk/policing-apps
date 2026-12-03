// UX SCR-010 success / already_decided state: the recorded sign-off, read-only, from the SERVER response (decision,
// signer name, rank, designation and server time). The heading receives focus after a successful submit.
import { forwardRef } from "react";
import { useTranslation } from "react-i18next";
import { intlLocale } from "../../i18n";
import type { Signoff } from "../../api/signoff";

export const DECISION_KEY: Record<string, string> = { CONCUR: "signoff.concur", MODIFY: "signoff.modify", REJECT: "signoff.reject" };

export function formatServerTime(iso: string, language: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(intlLocale(language), { dateStyle: "medium", timeStyle: "medium" }).format(d);
}

export const RecordedPanel = forwardRef<HTMLHeadingElement, { signoff: Signoff; notice?: string; unsentNote?: string }>(function RecordedPanel(
  { signoff, notice, unsentNote },
  ref,
) {
  const { t, i18n } = useTranslation();
  return (
    <section className="signoff-recorded" aria-labelledby="signoff-recorded-heading">
      <h2 id="signoff-recorded-heading" ref={ref} tabIndex={-1} className="signoff-section__heading">
        {t("signoff.recorded")}
      </h2>
      {notice ? (
        <p className="signoff-alert signoff-alert--info" role="status">
          {notice}
        </p>
      ) : null}
      <p className="signoff-recorded__detail" data-testid="signoff-recorded-detail">
        {t("signoff.recorded_detail", {
          decision: t(DECISION_KEY[signoff.decision] ?? "signoff.concur"),
          name: signoff.signerUserId,
          rank: signoff.signerRank,
          designation: signoff.signerDesignation,
          time: formatServerTime(signoff.signedAt, i18n.language),
        })}
      </p>
      <p className="signoff-recorded__basis">
        {t("signoff.recorded_basis", { basis: signoff.basis })}
      </p>
      {unsentNote ? (
        <details className="signoff-unsent">
          <summary className="signoff-unsent__summary">{t("detail.unsent_note")}</summary>
          <p className="signoff-unsent__text">{unsentNote}</p>
        </details>
      ) : null}
    </section>
  );
});
