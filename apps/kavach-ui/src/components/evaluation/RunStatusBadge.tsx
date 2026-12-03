// SCR-012 status badges (LLD FR-013 §8): run RUNNING / COMPLETED passed / COMPLETED below threshold / FAILED (run
// error) / ABORTED (cancelled), and the model version status (SM-MODEL-VERSION). Text + colour, never colour alone.
import { useTranslation } from "react-i18next";
import type { EvaluationRun } from "../../api/evaluation";

export function runStatusKey(run: Pick<EvaluationRun, "status" | "passed">): string {
  switch (run.status) {
    case "RUNNING":
      return "eval.run_status.RUNNING";
    case "COMPLETED":
      return run.passed ? "eval.run_status.COMPLETED_PASSED" : "eval.run_status.COMPLETED_FAILED";
    case "FAILED":
      return "eval.run_status.ERRORED";
    default:
      return "eval.run_status.ABORTED";
  }
}

function tone(run: Pick<EvaluationRun, "status" | "passed">): string {
  if (run.status === "RUNNING") return "running";
  if (run.status === "COMPLETED") return run.passed ? "pass" : "fail";
  return "neutral";
}

export function RunStatusBadge({ run }: { run: Pick<EvaluationRun, "status" | "passed"> }): JSX.Element {
  const { t } = useTranslation();
  return (
    <span className={`eval-badge eval-badge--${tone(run)}`} data-run-status={run.status}>
      {t(runStatusKey(run))}
    </span>
  );
}

export function ModelStatusBadge({ status }: { status: string }): JSX.Element {
  const { t } = useTranslation();
  return (
    <span className={`eval-badge eval-badge--model-${status.toLowerCase()}`} data-model-status={status}>
      {t(`eval.status.${status}`)}
    </span>
  );
}
