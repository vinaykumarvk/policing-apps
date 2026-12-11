// Case360 (#cases/<caseId>, D-P5-5): GET /api/read-models/v1/case360/:caseId (D-P5-4). Shows the case, its forensic
// findings and the persons on it by service and record id (deep links into the owning domain app), with the confirmed
// entity and its records in other domains. No hashed identifier, name or raw identifier is ever shown (OD-2).
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { dopamsCaseLink, entityHash, forensicFindingLink, getCase360, type Case360 } from "../../entity-api";
import {
  RecordLink,
  RecordList,
  WorkspaceEmpty,
  WorkspaceError,
  WorkspaceLoading,
  WorkspacePage,
  formatWhen,
  useLoad,
  type LoadState,
} from "./WorkspaceCommon";

export function Case360Panel({ state, onRetry }: { state: LoadState<Case360>; onRetry?: () => void }): JSX.Element {
  const { t, i18n } = useTranslation();
  if (state.status === "loading") return <WorkspaceLoading label={t("case360.loading")} />;
  if (state.status === "error") {
    return state.code === "CASE_NOT_FOUND" ? (
      <WorkspaceEmpty title={t("case360.not_found_title")} body={t("case360.not_found_body")} />
    ) : (
      <WorkspaceError code={state.code} onRetry={onRetry} />
    );
  }
  const { case: c, findings, persons, degraded } = state.data;
  return (
    <div className="ws-stack">
      {degraded.length > 0 ? (
        <p className="ws-banner ws-banner--warning" role="status">
          {t("case360.degraded", { parts: degraded.join(", ") })}
        </p>
      ) : null}

      <section className="ws-card" aria-labelledby="case360-summary">
        <h3 id="case360-summary">{t("case360.summary_heading")}</h3>
        <dl className="ws-facts">
          <div>
            <dt>{t("case360.case_id")}</dt>
            <dd>
              <code>{c.case_id}</code>
            </dd>
          </div>
          <div>
            <dt>{t("case360.fir_reg_num")}</dt>
            <dd>{c.fir_reg_num ?? t("workspace.none")}</dd>
          </div>
          <div>
            <dt>{t("case360.fir_id")}</dt>
            <dd>
              <code>{String(c.fir_id)}</code>
            </dd>
          </div>
          <div>
            <dt>{t("case360.ps_cd")}</dt>
            <dd>
              <code>{c.ps_cd}</code>
            </dd>
          </div>
          <div>
            <dt>{t("case360.last_change")}</dt>
            <dd>{c.last_change_type}</dd>
          </div>
          <div>
            <dt>{t("case360.record_version")}</dt>
            <dd>{String(c.record_version)}</dd>
          </div>
          <div>
            <dt>{t("case360.updated_at")}</dt>
            <dd>{formatWhen(c.updated_at, i18n.language)}</dd>
          </div>
        </dl>
      </section>

      <section className="ws-card" aria-labelledby="case360-persons">
        <h3 id="case360-persons">{t("case360.persons_heading")}</h3>
        {persons.length === 0 ? (
          <WorkspaceEmpty title={t("case360.persons_empty")} />
        ) : (
          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead>
                <tr>
                  <th scope="col">{t("case360.col_record")}</th>
                  <th scope="col">{t("case360.col_status")}</th>
                  <th scope="col">{t("case360.col_entity")}</th>
                  <th scope="col">{t("case360.col_candidates")}</th>
                  <th scope="col">{t("case360.col_other_records")}</th>
                </tr>
              </thead>
              <tbody>
                {persons.map((p) => (
                  <tr key={`${p.source_ref.service}:${p.source_ref.record_id}`}>
                    <td data-label={t("case360.col_record")}>
                      <RecordLink record={p.source_ref} />
                    </td>
                    <td data-label={t("case360.col_status")}>{p.status}</td>
                    <td data-label={t("case360.col_entity")}>
                      {p.entity_id ? (
                        <a className="ws-link-button" href={entityHash(p.entity_id)}>
                          <code>{p.entity_id}</code>
                        </a>
                      ) : (
                        <span className="muted">{t("case360.no_entity")}</span>
                      )}
                    </td>
                    <td data-label={t("case360.col_candidates")}>
                      {p.open_candidates > 0 ? (
                        <a className="ws-link-button" href="#entities/review">
                          {t("case360.open_candidates", { n: p.open_candidates })}
                        </a>
                      ) : (
                        <span className="muted">{t("workspace.none")}</span>
                      )}
                    </td>
                    <td data-label={t("case360.col_other_records")}>
                      <RecordList records={p.other_records} emptyLabel={t("workspace.none")} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="ws-card" aria-labelledby="case360-findings">
        <h3 id="case360-findings">{t("case360.findings_heading")}</h3>
        {findings.length === 0 ? (
          <WorkspaceEmpty title={t("case360.findings_empty")} />
        ) : (
          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead>
                <tr>
                  <th scope="col">{t("case360.col_finding")}</th>
                  <th scope="col">{t("case360.col_type")}</th>
                  <th scope="col">{t("case360.col_severity")}</th>
                  <th scope="col">{t("case360.col_state")}</th>
                  <th scope="col">{t("case360.col_case_refs")}</th>
                </tr>
              </thead>
              <tbody>
                {findings.map((f) => (
                  <tr key={f.finding_id}>
                    <td data-label={t("case360.col_finding")}>
                      <a className="ws-record ws-record--link" href={forensicFindingLink(f.finding_id)}>
                        <span className="ws-record__service">{t("workspace.service_forensic")}</span>
                        <code className="ws-record__id">{f.finding_id}</code>
                      </a>
                    </td>
                    <td data-label={t("case360.col_type")}>{f.finding_type}</td>
                    <td data-label={t("case360.col_severity")}>{f.severity}</td>
                    <td data-label={t("case360.col_state")}>{f.state}</td>
                    <td data-label={t("case360.col_case_refs")}>
                      {f.case_number ? <code>{f.case_number}</code> : null}
                      {f.dopams_case_ref ? (
                        <a className="ws-record ws-record--link" href={dopamsCaseLink(f.dopams_case_ref)}>
                          <span className="ws-record__service">{t("workspace.service_dopams")}</span>
                          <code className="ws-record__id">{f.dopams_case_ref}</code>
                        </a>
                      ) : null}
                      {!f.case_number && !f.dopams_case_ref ? <span className="muted">{t("workspace.none")}</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export function Case360View({ caseId }: { caseId: string }): JSX.Element {
  const { t } = useTranslation();
  const headingId = useId();
  const [state, reload] = useLoad(() => getCase360(caseId), [caseId]);
  return (
    <WorkspacePage
      headingId={headingId}
      eyebrow={t("case360.eyebrow")}
      title={
        <>
          {t("case360.heading")} <code className="ws-code-inline">{caseId}</code>
        </>
      }
    >
      <p className="ws-back">
        <a className="ws-link-button" href="#search">
          {t("workspace.back_to_search")}
        </a>
      </p>
      <Case360Panel state={state} onRetry={reload} />
    </WorkspacePage>
  );
}
