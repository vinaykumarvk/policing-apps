// Entity detail (#entities/<id>, D-P5-5): GET /api/entity-registry/v1/entities/:id (D-P5-3) — the visible source records
// by service and record id (deep links into the owning domain app) and the merge history; an officer reverts a merge
// with a reason (POST /api/entity-registry/v1/merges/:id/revert).
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { entityHash, getEntity, revertMerge, type EntityDetail, type EntityMerge } from "../../entity-api";
import { ReasonDialog } from "./ReasonDialog";
import {
  RecordLink,
  WorkspaceEmpty,
  WorkspaceError,
  WorkspaceLoading,
  WorkspacePage,
  formatWhen,
  useLoad,
  type LoadState,
} from "./WorkspaceCommon";

export function EntityDetailPanel({
  state,
  onRetry,
  onRevert,
}: {
  state: LoadState<EntityDetail>;
  onRetry?: () => void;
  onRevert?: (merge: EntityMerge) => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  if (state.status === "loading") return <WorkspaceLoading label={t("entity_detail.loading")} />;
  if (state.status === "error") {
    return state.code === "ENTITY_NOT_FOUND" ? (
      <WorkspaceEmpty title={t("entity_detail.not_found_title")} body={t("entity_detail.not_found_body")} />
    ) : (
      <WorkspaceError code={state.code} onRetry={onRetry} />
    );
  }
  const e = state.data;
  const merges = e.merges ?? [];
  return (
    <div className="ws-stack">
      {e.merged_into ? (
        <p className="ws-banner ws-banner--warning" role="status">
          {t("entity_detail.merged_into")}{" "}
          <a className="ws-link-button" href={entityHash(e.merged_into)}>
            <code>{e.merged_into}</code>
          </a>
        </p>
      ) : null}

      <section className="ws-card" aria-labelledby="entity-summary">
        <h3 id="entity-summary">{t("entity_detail.summary_heading")}</h3>
        <dl className="ws-facts">
          <div>
            <dt>{t("entity_detail.entity_id")}</dt>
            <dd>
              <code>{e.entity_id}</code>
            </dd>
          </div>
          <div>
            <dt>{t("entity_detail.entity_type")}</dt>
            <dd>{e.entity_type}</dd>
          </div>
          <div>
            <dt>{t("entity_detail.version")}</dt>
            <dd>{String(e.version)}</dd>
          </div>
        </dl>
      </section>

      <section className="ws-card" aria-labelledby="entity-records">
        <h3 id="entity-records">{t("entity_detail.records_heading")}</h3>
        {e.records.length === 0 ? (
          <WorkspaceEmpty title={t("entity_detail.records_empty")} />
        ) : (
          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead>
                <tr>
                  <th scope="col">{t("entity_detail.col_record")}</th>
                  <th scope="col">{t("entity_detail.col_status")}</th>
                </tr>
              </thead>
              <tbody>
                {e.records.map((r) => (
                  <tr key={`${r.service}:${r.record_id}`}>
                    <td data-label={t("entity_detail.col_record")}>
                      <RecordLink record={r} />
                    </td>
                    <td data-label={t("entity_detail.col_status")}>{r.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="ws-card" aria-labelledby="entity-merges">
        <h3 id="entity-merges">{t("entity_detail.merges_heading")}</h3>
        {merges.length === 0 ? (
          <WorkspaceEmpty title={t("entity_detail.merges_empty")} />
        ) : (
          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead>
                <tr>
                  <th scope="col">{t("entity_detail.col_merge")}</th>
                  <th scope="col">{t("entity_detail.col_survivor")}</th>
                  <th scope="col">{t("entity_detail.col_merged")}</th>
                  <th scope="col">{t("entity_detail.col_decided")}</th>
                  <th scope="col">{t("entity_detail.col_action")}</th>
                </tr>
              </thead>
              <tbody>
                {merges.map((m) => (
                  <tr key={m.merge_id}>
                    <td data-label={t("entity_detail.col_merge")}>
                      <code>{m.merge_id}</code>
                    </td>
                    <td data-label={t("entity_detail.col_survivor")}>
                      <a className="ws-link-button" href={entityHash(m.survivor_entity_id)}>
                        <code>{m.survivor_entity_id}</code>
                      </a>
                    </td>
                    <td data-label={t("entity_detail.col_merged")}>
                      <a className="ws-link-button" href={entityHash(m.merged_entity_id)}>
                        <code>{m.merged_entity_id}</code>
                      </a>
                    </td>
                    <td data-label={t("entity_detail.col_decided")}>{formatWhen(m.decided_at, i18n.language)}</td>
                    <td data-label={t("entity_detail.col_action")}>
                      {m.reverted_at ? (
                        <span className="muted">{t("entity_detail.reverted_at", { time: formatWhen(m.reverted_at, i18n.language) })}</span>
                      ) : onRevert ? (
                        <button type="button" className="ws-button ws-button--secondary" onClick={() => onRevert(m)}>
                          {t("entity_detail.revert")}
                        </button>
                      ) : null}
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

export function EntityDetailView({ entityId }: { entityId: string }): JSX.Element {
  const { t } = useTranslation();
  const headingId = useId();
  const [state, reload] = useLoad(() => getEntity(entityId), [entityId]);
  const [pending, setPending] = useState<EntityMerge | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const submit = async (reason: string): Promise<void> => {
    if (!pending) return;
    const r = await revertMerge(pending.merge_id, reason);
    setNotice(r.merge_id);
    setPending(null);
    reload();
  };

  return (
    <WorkspacePage
      headingId={headingId}
      eyebrow={t("entity_detail.eyebrow")}
      title={
        <>
          {t("entity_detail.heading")} <code className="ws-code-inline">{entityId}</code>
        </>
      }
    >
      <p className="ws-back">
        <a className="ws-link-button" href="#entities/review">
          {t("workspace.back_to_review")}
        </a>
      </p>
      {notice ? (
        <p className="ws-banner ws-banner--success" role="status">
          {t("entity_detail.reverted_notice")} <code>{notice}</code>
        </p>
      ) : null}
      <EntityDetailPanel
        state={state}
        onRetry={reload}
        onRevert={(m) => {
          setNotice(null);
          setPending(m);
        }}
      />
      {pending ? <ReasonDialog action="revert" subject={pending.merge_id} onSubmit={submit} onCancel={() => setPending(null)} /> : null}
    </WorkspacePage>
  );
}
