// SCR-012 primary action "Run evaluation" (platform administrator only; the server enforces AUTH-KAV-EVAL-003).
// Disabled offline (CLAUDE.md §15) and while a run of this version is RUNNING (VAL-017). The visible text is the
// action; the model + version are appended for screen readers so every row's button has a distinct name.
import { useTranslation } from "react-i18next";

export interface RunEvaluationButtonProps {
  /** "<model> <version>" for the accessible name */
  target: string;
  disabled: boolean;
  onClick: () => void;
}

export function RunEvaluationButton({ target, disabled, onClick }: RunEvaluationButtonProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <button type="button" className="kv-btn kv-btn--primary eval-action eval-action--run" disabled={disabled} onClick={onClick}>
      {t("eval.run")}
      <span className="sr-only">{target}</span>
    </button>
  );
}
