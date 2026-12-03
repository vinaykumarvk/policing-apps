// SCR-012 "Cancel run" (platform administrator only, RUNNING runs only; T-ER-03 via POST /runs/{id}/cancel).
// Disabled offline (CLAUDE.md §15).
import { useTranslation } from "react-i18next";

export function CancelRunButton({ target, disabled, onClick }: { target: string; disabled: boolean; onClick: () => void }): JSX.Element {
  const { t } = useTranslation();
  return (
    <button type="button" className="kv-btn kv-btn--secondary eval-action eval-action--cancel" disabled={disabled} onClick={onClick}>
      {t("eval.cancel")}
      <span className="sr-only">{target}</span>
    </button>
  );
}
