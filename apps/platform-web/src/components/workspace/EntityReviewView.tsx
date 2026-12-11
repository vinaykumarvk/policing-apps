// Entity review queue (#entities/review, D-P5-5): GET /api/entity-registry/v1/candidates (D-P5-3). An officer accepts or
// rejects a proposed same-person candidate with a reason (OD-1: nothing merges without that accept). Each side shows
// its entity and source records by service and record id; the basis lists the kinds of identifier shared, never values.
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../../i18n";
import {
  acceptCandidate,
  entityHash,
  listCandidates,
  rejectCandidate,
  type Candidate,
  type CandidateBasis,
  type CandidateStatus,
} from "../../entity-api";
import { ReasonDialog, type ReasonAction } from "./ReasonDialog";
import { RecordList, WorkspaceEmpty, WorkspaceError, WorkspaceLoading, WorkspacePage, useLoad, type LoadState } from "./WorkspaceCommon";

const STATUSES: readonly CandidateStatus[] = ["open", "accepted", "rejected"];
const BASES: readonly CandidateBasis[] = ["strong", "weak", "all"];

function basisLabel(kind: string): string {
  const key = `entity_review.basis_${kind}`;
  return i18n.exists(key) ? i18n.t(key) : kind;
}

export function CandidateCard({
  candidate,
  onDecide,
}: {
  candidate: Candidate;
  onDecide?: (action: Extract<ReasonAction, "accept" | "reject">, candidate: Candidate) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const open = candidate.status === "open";
  return (
    <li className="ws-card ws-candidate" data-status={candidate.status}>
      <div className="ws-candidate__head">
        <span className="ws-chip" data-status={candidate.status}>
          {t(`entity_review.status_${candidate.status}`, { defaultValue: candidate.status })}
        </span>
        <span className="ws-score">{t("entity_review.score", { score: Math.round(candidate.score * 100) })}</span>
        <ul className="ws-chip-list" aria-label={t("entity_review.basis_label")}>
          {candidate.basis.map((b) => (
            <li key={b} className="ws-chip ws-chip--muted">
              {basisLabel(b)}
            </li>
          ))}
        </ul>
      </div>
      <p className="ws-meta">
        {t("entity_review.candidate_id")} <code>{candidate.candidate_id}</code>
      </p>
      <div className="ws-sides">
        {(
          [
            ["entity_review.side_a", candidate.entity_a, candidate.records_a],
            ["entity_review.side_b", candidate.entity_b, candidate.records_b],
          ] as const
        ).map(([labelKey, entityId, records]) => (
          <div className="ws-side" key={labelKey}>
            <h4>{t(labelKey)}</h4>
            <a className="ws-link-button" href={entityHash(entityId)}>
              <code>{entityId}</code>
            </a>
            <RecordList records={records} emptyLabel={t("entity_review.no_visible_records")} />
          </div>
        ))}
      </div>
      {open && onDecide ? (
        <div className="ws-actions">
          <button type="button" className="ws-button ws-button--secondary" onClick={() => onDecide("reject", candidate)}>
            {t("entity_review.reject")}
          </button>
          <button type="button" className="ws-button ws-button--primary" onClick={() => onDecide("accept", candidate)}>
            {t("entity_review.accept")}
          </button>
        </div>
      ) : null}
    </li>
  );
}

export function CandidateQueue({
  state,
  onRetry,
  onDecide,
}: {
  state: LoadState<Candidate[]>;
  onRetry?: () => void;
  onDecide?: (action: Extract<ReasonAction, "accept" | "reject">, candidate: Candidate) => void;
}): JSX.Element {
  const { t } = useTranslation();
  if (state.status === "loading") return <WorkspaceLoading label={t("entity_review.loading")} />;
  if (state.status === "error") return <WorkspaceError code={state.code} onRetry={onRetry} />;
  if (state.data.length === 0) return <WorkspaceEmpty title={t("entity_review.empty_title")} body={t("entity_review.empty_body")} />;
  return (
    <ul className="ws-candidates">
      {state.data.map((c) => (
        <CandidateCard key={c.candidate_id} candidate={c} onDecide={onDecide} />
      ))}
    </ul>
  );
}

type Notice = { kind: "accepted"; mergeId: string; survivor: string } | { kind: "rejected"; candidateId: string };

export function EntityReviewView(): JSX.Element {
  const { t } = useTranslation();
  const headingId = useId();
  const statusId = useId();
  const basisId = useId();
  const [status, setStatus] = useState<CandidateStatus>("open");
  const [basis, setBasis] = useState<CandidateBasis>("strong");
  const [state, reload] = useLoad(() => listCandidates({ status, basis }).then((r) => r.candidates), [status, basis]);
  const [pending, setPending] = useState<{ action: "accept" | "reject"; candidate: Candidate } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const submit = async (reason: string): Promise<void> => {
    if (!pending) return;
    if (pending.action === "accept") {
      const r = await acceptCandidate(pending.candidate.candidate_id, reason);
      setNotice({ kind: "accepted", mergeId: r.merge_id, survivor: r.survivor_entity_id });
    } else {
      const r = await rejectCandidate(pending.candidate.candidate_id, reason);
      setNotice({ kind: "rejected", candidateId: r.candidate_id });
    }
    setPending(null);
    reload();
  };

  return (
    <WorkspacePage headingId={headingId} eyebrow={t("entity_review.eyebrow")} title={t("entity_review.heading")}>
      <p className="ws-lead">{t("entity_review.lead")}</p>
      <div className="ws-filters">
        <div className="ws-field">
          <label htmlFor={statusId}>{t("entity_review.status_label")}</label>
          <select id={statusId} className="ws-input" value={status} onChange={(e) => setStatus(e.target.value as CandidateStatus)}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`entity_review.status_${s}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="ws-field">
          <label htmlFor={basisId}>{t("entity_review.basis_filter_label")}</label>
          <select id={basisId} className="ws-input" value={basis} onChange={(e) => setBasis(e.target.value as CandidateBasis)}>
            {BASES.map((b) => (
              <option key={b} value={b}>
                {t(`entity_review.basis_filter_${b}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
      {notice ? (
        <p className="ws-banner ws-banner--success" role="status">
          {notice.kind === "accepted" ? (
            <>
              {t("entity_review.accepted_notice")} <code>{notice.mergeId}</code>{" "}
              <a className="ws-link-button" href={entityHash(notice.survivor)}>
                {t("entity_review.open_survivor")}
              </a>
            </>
          ) : (
            <>
              {t("entity_review.rejected_notice")} <code>{notice.candidateId}</code>
            </>
          )}
        </p>
      ) : null}
      <CandidateQueue
        state={state}
        onRetry={reload}
        onDecide={(action, candidate) => {
          setNotice(null);
          setPending({ action, candidate });
        }}
      />
      {pending ? (
        <ReasonDialog
          action={pending.action}
          subject={pending.candidate.candidate_id}
          onSubmit={submit}
          onCancel={() => setPending(null)}
        />
      ) : null}
    </WorkspacePage>
  );
}
