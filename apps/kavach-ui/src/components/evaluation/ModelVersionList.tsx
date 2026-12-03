// SCR-012 CMP-024 EntityTable of model versions (LLD FR-013 §8): desktop table (Model, Version, Type, Status, Latest
// run, Actions); < 48rem every row is a card (td::before = data-label). Row: model StatusBadge, RunStatusBadge,
// "Running since {{time}}", the 30-minute stuck warning (Q-017; the server aborts at EVALUATION_RUN_TIMEOUT_S),
// below-threshold note with the version still serving (AT-FR013-E03), "View metrics" (aria-expanded) and, for platform
// administrators only, Run evaluation / Cancel run. The expanded metrics are rendered by the caller.
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import type { ModelVersion } from "../../api/evaluation";
import { intlLocale } from "../../i18n";
import { CancelRunButton } from "./CancelRunButton";
import { ModelStatusBadge, RunStatusBadge } from "./RunStatusBadge";
import { RunEvaluationButton } from "./RunEvaluationButton";

export const STUCK_MS = 30 * 60_000;

export interface ModelVersionListProps {
  versions: ModelVersion[];
  /** every version (all tabs) — to name the approved version still serving */
  all: ModelVersion[];
  isAdmin: boolean;
  online: boolean;
  now: number;
  expanded: ReadonlySet<string>;
  onToggle: (v: ModelVersion) => void;
  onRun: (v: ModelVersion) => void;
  onCancel: (v: ModelVersion) => void;
  busy: ReadonlySet<string>;
  renderDetail: (v: ModelVersion) => JSX.Element;
}

export function ModelVersionList(p: ModelVersionListProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const timeFmt = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: "medium", timeStyle: "short" });
  return (
    <table className="eval-table eval-versions">
      <caption className="sr-only">{t("eval.versions_caption")}</caption>
      <thead>
        <tr>
          <th scope="col">{t("eval.model")}</th>
          <th scope="col">{t("eval.version")}</th>
          <th scope="col">{t("eval.type")}</th>
          <th scope="col">{t("eval.status_label")}</th>
          <th scope="col">{t("eval.latest_run")}</th>
          <th scope="col">{t("eval.actions")}</th>
        </tr>
      </thead>
      <tbody>
        {p.versions.map((v) => {
          const run = v.latestRun ?? null;
          const running = run?.status === "RUNNING";
          const stuck = running && p.now - new Date(run.startedAt).getTime() > STUCK_MS;
          const below = v.status === "REJECTED" || (run?.status === "COMPLETED" && run.passed === false);
          const serving = below ? p.all.find((o) => o.modelName === v.modelName && o.status === "APPROVED" && o.modelVersionId !== v.modelVersionId) : undefined;
          const open = p.expanded.has(v.modelVersionId);
          const target = `${v.modelName} ${v.version}`;
          const detailId = `eval-detail-${v.modelVersionId}`;
          return (
            <Fragment key={v.modelVersionId}>
              <tr id={`eval-row-${v.modelVersionId}`} className={`eval-row${running ? " eval-row--running" : ""}`} tabIndex={-1} data-model-version-id={v.modelVersionId}>
                <th scope="row" data-label={t("eval.model")} className="eval-row__model eval-mono">
                  {v.modelName}
                </th>
                <td data-label={t("eval.version")} className="eval-mono">
                  {v.version}
                </td>
                <td data-label={t("eval.type")}>{t(`eval.model_type.${v.modelType}`)}</td>
                <td data-label={t("eval.status_label")}>
                  <ModelStatusBadge status={v.status} />
                </td>
                <td data-label={t("eval.latest_run")} className="eval-row__run">
                  {run ? (
                    <div className="eval-run">
                      <RunStatusBadge run={run} />
                      {running ? (
                        <span className="eval-muted">{t("eval.running_since", { time: timeFmt.format(new Date(run.startedAt)) })}</span>
                      ) : (
                        <span className="eval-muted">{timeFmt.format(new Date(run.finishedAt ?? run.startedAt))}</span>
                      )}
                      {stuck ? (
                        <p className="eval-alert eval-alert--warning eval-stuck" role="status">
                          {t("eval.run_stuck")}
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <span className="eval-muted">{t("eval.no_runs")}</span>
                  )}
                  {below ? (
                    <p className="eval-below">
                      {t("evaluation.model_below_threshold")}
                      {serving ? <span className="eval-serving"> {t("eval.serving_note", { version: serving.version })}</span> : null}
                    </p>
                  ) : null}
                </td>
                <td data-label={t("eval.actions")} className="eval-row__actions">
                  <div className="eval-actions">
                    <button
                      type="button"
                      className="kv-btn kv-btn--ghost eval-action eval-action--toggle"
                      aria-expanded={open}
                      aria-controls={open ? detailId : undefined}
                      onClick={() => p.onToggle(v)}
                    >
                      {t("eval.view_metrics")}
                      <span className="sr-only">{target}</span>
                    </button>
                    {p.isAdmin && v.modelType !== "LLM_ROUTE" ? (
                      running ? (
                        <CancelRunButton target={target} disabled={!p.online || p.busy.has(v.modelVersionId)} onClick={() => p.onCancel(v)} />
                      ) : (
                        <RunEvaluationButton target={target} disabled={!p.online || p.busy.has(v.modelVersionId)} onClick={() => p.onRun(v)} />
                      )
                    ) : null}
                  </div>
                </td>
              </tr>
              {open ? (
                <tr className="eval-detail-row">
                  <td colSpan={6} id={detailId} className="eval-detail-cell">
                    {p.renderDetail(v)}
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
