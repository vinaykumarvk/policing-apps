// CMP-035 ExplanationList (UX SCR-010 "Why the AI suggested this"): explanation.contributions → feature, raises/
// lowers word, value; explanation.reasons → list; otherwise detail.no_explanation.
import { useTranslation } from "react-i18next";
import { list, obj, text } from "./renderers/shared";

export function ExplanationList({ explanation }: { explanation: Record<string, unknown> }): JSX.Element {
  const { t } = useTranslation();
  const e = obj(explanation);
  const contributions = list(e.contributions).map(obj);
  const reasons = list(e.reasons).map(text).filter(Boolean);
  if (contributions.length === 0 && reasons.length === 0) return <p className="signoff-muted">{t("detail.no_explanation")}</p>;
  return (
    <ul className="signoff-list">
      {contributions.map((c, i) => {
        const v = Number(c.contribution ?? c.weight ?? c.value);
        return (
          <li key={`c${i}`}>
            <span className="signoff-strong">{text(c.feature ?? c.name)}</span> {t(v < 0 ? "detail.lowers" : "detail.raises")}
            {Number.isFinite(v) ? <span className="signoff-muted"> ({v})</span> : null}
          </li>
        );
      })}
      {reasons.map((r, i) => (
        <li key={`r${i}`}>{r}</li>
      ))}
    </ul>
  );
}
