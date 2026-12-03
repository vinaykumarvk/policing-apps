// SCR-010 sign-off detail and decision (LLD FR-012 §9.1–§9.3; UX SCR-010 states). Full page < 48rem (the bottom nav
// gives way to the sticky action bar), right pane of the queue ≥ 48rem.
//   Order: Back, heading, status/expiry, AI output, Why, Sources, Your decision, basis, primary action, Next.
//   The server decides; the client pre-check (isSignableBy) only replaces the form by a read-only reason.
//   Result handling follows §9.2 (recorded / already decided / expired / reason / field error / alert + one refetch).
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isSignableBy, type IneligibleReason } from "@puda/ai-signoff/eligibility";
import { ApiError, NetworkError, isSessionEnded, type SessionUser } from "../../auth/session";
import { errorMessage } from "../../i18n";
import {
  SignoffApiError,
  fetchItem,
  readCached,
  submitSignoff,
  writeCached,
  type AiOutput,
  type AppId,
  type Decision,
  type Signoff,
} from "../../api/signoff";
import { OutputRenderer } from "./OutputRenderer";
import { ExplanationList } from "./ExplanationList";
import { SourcesList } from "./SourcesList";
import { RecordedPanel, DECISION_KEY, formatServerTime } from "./RecordedPanel";
import { SignoffDecisionForm, buildModified, initialEdits, type ModifyEdits } from "./SignoffDecisionForm";
import { AppBadge, SlaCountdown, TypeBadge, reasonText, typeLabel, useMinuteClock } from "./QueueCard";
import { isBasisValid } from "./basis";

const SUBMIT_KEY: Record<Decision, string> = { CONCUR: "signoff.submit_concur", MODIFY: "signoff.submit_modify", REJECT: "signoff.submit_reject" };
const REASON_CODES = ["AI_SIGNOFF_SELF", "AI_SIGNOFF_RANK", "AI_SIGNOFF_OUT_OF_SCOPE", "SIGNER_POSTING_REQUIRED", "FORBIDDEN"];
const FIELD_CODES = ["AI_SIGNOFF_BASIS_INVALID", "AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED", "VALIDATION_ERROR"];
const REFETCH_CODES = ["AI_SIGNOFF_WRITE_FAILED", "SIGNOFF_APP_UNAVAILABLE", "DELEGATION_UNAVAILABLE", "INTERNAL_ERROR"];

export interface SignoffDetailProps {
  app: AppId;
  outputId: string;
  user: SessionUser;
  online: boolean;
  nextHref: string | null;
  onSessionEnded: () => void;
  onItemChanged: (item: AiOutput) => void;
}

type Load = { kind: "loading" } | { kind: "not_found" } | { kind: "error"; message: string } | { kind: "ready"; item: AiOutput };

function ConfirmDialog({ title, body, confirmLabel, onConfirm, onCancel }: { title: string; body: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void }): JSX.Element {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus(); // irreversible action: Cancel first (UX SCR-010)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      } else if (e.key === "Tab") {
        const els = [cancelRef.current, okRef.current].filter(Boolean) as HTMLElement[];
        const i = els.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        els[(i + (e.shiftKey ? els.length - 1 : 1)) % els.length]?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="signoff-dialog-backdrop" onClick={onCancel}>
      <div
        className="signoff-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="signoff-confirm-title"
        aria-describedby="signoff-confirm-body"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="signoff-confirm-title" className="signoff-dialog__title">
          {title}
        </h2>
        <p id="signoff-confirm-body" className="signoff-dialog__body">
          {body}
        </p>
        <div className="signoff-dialog__actions">
          <button ref={cancelRef} type="button" className="kv-btn kv-btn--secondary" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button ref={okRef} type="button" className="kv-btn kv-btn--primary" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SignoffDetail(p: SignoffDetailProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const now = useMinuteClock();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  // form state lives here so failures and refetches never clear it (AT-FR012-E03)
  const [decision, setDecision] = useState<Decision | null>(null);
  const [basis, setBasis] = useState("");
  const [edits, setEdits] = useState<ModifyEdits>({});
  const [fieldError, setFieldError] = useState<{ field: "decision" | "basis" | "modify"; message: string } | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [recorded, setRecorded] = useState<Signoff | null>(null);
  const [decidedElsewhere, setDecidedElsewhere] = useState<{ notice: string; note: string } | null>(null);
  const [expiredByServer, setExpiredByServer] = useState(false);
  const [reasonOverride, setReasonOverride] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const basisRef = useRef<HTMLTextAreaElement>(null);
  const decisionRef = useRef<HTMLFieldSetElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const recordedRef = useRef<HTMLHeadingElement>(null);
  const cacheKey = `signoff.item.${p.app}.${p.outputId}`;

  // phone: the detail is a full page; the bottom nav gives way to the sticky action bar
  useEffect(() => {
    document.body.classList.add("kv-detail-open");
    return () => document.body.classList.remove("kv-detail-open");
  }, []);

  const loadItem = useCallback(async (): Promise<AiOutput | null> => {
    try {
      const item = await fetchItem(p.app, p.outputId);
      writeCached(p.user.username, cacheKey, item);
      setLoad({ kind: "ready", item });
      p.onItemChanged(item);
      return item;
    } catch (err) {
      if (isSessionEnded(err)) {
        p.onSessionEnded();
        return null;
      }
      const cached = readCached<AiOutput>(p.user.username, cacheKey);
      if (err instanceof NetworkError && cached) {
        setLoad({ kind: "ready", item: cached.data });
        return cached.data;
      }
      if (err instanceof ApiError && err.status === 404) setLoad({ kind: "not_found" });
      else if (err instanceof NetworkError) setLoad({ kind: "error", message: t("common.network_error") });
      else setLoad({ kind: "error", message: errorMessage((err as ApiError).code, "common.network_error") });
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.app, p.outputId, p.user.username]);

  useEffect(() => {
    setLoad({ kind: "loading" });
    setDecision(null);
    setBasis("");
    setEdits({});
    setFieldError(null);
    setAlert(null);
    setRecorded(null);
    setDecidedElsewhere(null);
    setExpiredByServer(false);
    setReasonOverride(null);
    if (!p.online) {
      const cached = readCached<AiOutput>(p.user.username, cacheKey);
      if (cached) {
        setLoad({ kind: "ready", item: cached.data });
        return;
      }
    }
    void loadItem();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.app, p.outputId]);

  useEffect(() => {
    if (!toast) return undefined;
    const id = window.setTimeout(() => setToast(null), 5000);
    return () => window.clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    if (recorded) recordedRef.current?.focus();
  }, [recorded]);

  if (load.kind === "loading") {
    return (
      <div className="signoff-detail" aria-busy="true">
        <a href="#/signoff" className="signoff-back">
          {t("detail.back")}
        </a>
        <p className="signoff-muted">{t("detail.loading")}</p>
      </div>
    );
  }
  if (load.kind === "not_found" || load.kind === "error") {
    return (
      <div className="signoff-detail">
        <a href="#/signoff" className="signoff-back">
          {t("detail.back")}
        </a>
        <p className="signoff-alert signoff-alert--error" role="alert">
          {load.kind === "not_found" ? t("common.not_found_or_no_access") : load.message}
        </p>
      </div>
    );
  }

  const item = load.item;
  const minRank = item.minRankLevel ?? 1;
  const elig = isSignableBy(
    { username: p.user.username, postings: p.user.postings ?? [] },
    { requestedBy: item.requestedBy, nodePath: item.nodePath, minRankLevel: minRank, status: item.status, expiresAt: item.expiresAt ?? null },
    now,
  );
  const reason: IneligibleReason | null = elig.signable ? null : elig.reason;
  const expired = expiredByServer || item.status === "EXPIRED" || reason === "EXPIRED";
  const shownSignoff = recorded ?? (item.status !== "PENDING_REVIEW" ? item.signoff ?? null : null);
  const viewReason = reasonOverride ?? reasonText(t, reason, minRank);
  const showForm = !shownSignoff && !expired && !viewReason && item.status === "PENDING_REVIEW";

  const mod = decision === "MODIFY" ? buildModified(item, edits) : null;
  const canSubmit = showForm && p.online && !submitting && decision !== null && isBasisValid(basis) && (decision !== "MODIFY" || (mod?.changed === true && mod.valid));

  const onDecision = (d: Decision) => {
    setDecision(d);
    setFieldError(null);
    if (d === "MODIFY" && Object.keys(edits).length === 0) setEdits(initialEdits(item));
  };

  const openConfirm = () => {
    setFieldError(null);
    if (!decision) {
      setFieldError({ field: "decision", message: t("signoff.select_decision") });
      decisionRef.current?.focus();
      return;
    }
    if (!isBasisValid(basis)) {
      setFieldError({ field: "basis", message: t("errors.ai_signoff_basis_invalid") });
      basisRef.current?.focus();
      return;
    }
    if (decision === "MODIFY" && !(mod?.changed && mod.valid)) {
      setFieldError({ field: "modify", message: t("errors.ai_signoff_modify_payload_required") });
      return;
    }
    setConfirming(true);
  };

  const closeConfirm = () => {
    setConfirming(false);
    window.setTimeout(() => primaryRef.current?.focus(), 0);
  };

  const submit = async () => {
    if (!decision) return;
    setConfirming(false);
    setSubmitting(true);
    setAlert(null);
    setFieldError(null);
    try {
      const res = await submitSignoff(item.app, item.outputId, {
        decision,
        basis,
        ...(decision === "MODIFY" && mod ? { modifiedPayload: mod.payload } : {}),
      });
      const updated: AiOutput = { ...item, status: res.outputStatus, signoff: res.signoff };
      setLoad({ kind: "ready", item: updated });
      writeCached(p.user.username, cacheKey, updated);
      p.onItemChanged(updated);
      setRecorded(res.signoff);
      setToast(t("signoff.recorded"));
    } catch (err) {
      if (isSessionEnded(err)) {
        p.onSessionEnded();
        return;
      }
      if (err instanceof NetworkError) {
        setAlert(t("common.network_error"));
        return;
      }
      const code = err instanceof ApiError ? err.code : "INTERNAL_ERROR";
      if (code === "AI_SIGNOFF_NOT_PENDING" || code === "AI_OUTPUT_STATUS_FINAL" || code === "AI_SIGNOFF_IMMUTABLE") {
        setDecidedElsewhere({ notice: errorMessage(code, "errors.ai_signoff_not_pending"), note: basis });
        await loadItem();
      } else if (code === "AI_SIGNOFF_EXPIRED") {
        setExpiredByServer(true);
        await loadItem();
      } else if (REASON_CODES.includes(code)) {
        setReasonOverride(errorMessage(code, "errors.forbidden"));
      } else if (FIELD_CODES.includes(code)) {
        if (code === "AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED") setFieldError({ field: "modify", message: errorMessage(code, "errors.validation_error") });
        else {
          setFieldError({ field: "basis", message: errorMessage(code, "errors.validation_error") });
          basisRef.current?.focus();
        }
      } else if (code === "RATE_LIMITED") {
        const seconds = err instanceof SignoffApiError && err.retryAfterSeconds ? err.retryAfterSeconds : 60;
        setAlert(t("errors.rate_limited", { seconds }));
      } else {
        const requestId = err instanceof ApiError ? err.requestId ?? "-" : "-";
        setAlert(code === "INTERNAL_ERROR" ? t("errors.internal_error", { requestId }) : errorMessage(code, "errors.internal_error"));
        if (REFETCH_CODES.includes(code)) {
          // the POST may have committed elsewhere: reload once; a decided item shows its recorded sign-off
          const fresh = await loadItem();
          if (fresh && fresh.status !== "PENDING_REVIEW") setAlert(null);
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  const area = item.nodePath;
  const primaryLabel = submitting ? t("signoff.submitting") : decision ? t(SUBMIT_KEY[decision]) : t("signoff.submit");
  const recommendationId = typeof item.payload?.recommendationId === "string" ? item.payload.recommendationId : null;

  return (
    <article className="signoff-detail" aria-labelledby="signoff-detail-heading">
      <a href="#/signoff" className="signoff-back">
        {t("detail.back")}
      </a>
      <header className="signoff-detail__header">
        <h2 id="signoff-detail-heading" className="signoff-detail__title">
          {typeLabel(t, item.outputType)} · {area}
        </h2>
        <div className="signoff-detail__badges">
          <TypeBadge outputType={item.outputType} />
          <AppBadge app={item.app} />
          <span className={`signoff-badge signoff-status signoff-status--${item.status.toLowerCase()}`} data-testid="signoff-status">
            {t(`detail.status.${item.status}`, { defaultValue: item.status })}
          </span>
          {item.app === "kavach" ? <span className="signoff-badge signoff-badge--synthetic">{t("detail.synthetic")}</span> : null}
        </div>
        <p className="signoff-detail__meta">{t("detail.area", { area })}</p>
        <p className="signoff-detail__meta">{t("detail.requested", { name: item.requestedBy, time: formatServerTime(item.createdAt, i18n.language) })}</p>
        <p className="signoff-detail__meta">{t("detail.model", { model: item.modelRef })}</p>
        {item.expiresAt && item.status === "PENDING_REVIEW" ? <SlaCountdown expiresAt={item.expiresAt} now={now} /> : null}
      </header>

      <section className="signoff-section" aria-labelledby="signoff-output-heading">
        <h2 id="signoff-output-heading" className="signoff-section__heading">
          {t("detail.ai_output")}
        </h2>
        <OutputRenderer outputType={item.outputType} payload={item.payload} />
      </section>

      <section className="signoff-section" aria-labelledby="signoff-why-heading">
        <h2 id="signoff-why-heading" className="signoff-section__heading">
          {t("detail.why")}
        </h2>
        <ExplanationList explanation={item.explanation} />
      </section>

      <section className="signoff-section" aria-labelledby="signoff-sources-heading">
        <h2 id="signoff-sources-heading" className="signoff-section__heading">
          {t("detail.sources")}
        </h2>
        <SourcesList sources={item.sources} />
      </section>

      <section className="signoff-section signoff-section--decision" aria-label={t("signoff.decision")}>
        {shownSignoff ? (
          <RecordedPanel ref={recordedRef} signoff={shownSignoff} notice={decidedElsewhere?.notice} unsentNote={decidedElsewhere?.note || undefined} />
        ) : expired ? (
          <div className="signoff-reason" data-testid="signoff-expired">
            <h2 className="signoff-section__heading">{t("signoff.decision")}</h2>
            <p className="signoff-alert signoff-alert--warning">{t("errors.ai_signoff_expired")}</p>
            {item.outputType === "PATROL_RECOMMENDATION" ? (
              <a className="kv-btn kv-btn--secondary" href={recommendationId ? `#/recommendations?id=${encodeURIComponent(recommendationId)}` : "#/recommendations"}>
                {t("detail.new_plan")}
              </a>
            ) : null}
          </div>
        ) : viewReason ? (
          <div className="signoff-reason" data-testid="signoff-reason">
            <h2 className="signoff-section__heading">{t("signoff.decision")}</h2>
            <p className="signoff-alert signoff-alert--info">{viewReason}</p>
          </div>
        ) : showForm ? (
          <>
            {alert ? (
              <p className="signoff-alert signoff-alert--error" role="alert">
                {alert}
              </p>
            ) : null}
            <SignoffDecisionForm
              item={item}
              decision={decision}
              onDecision={onDecision}
              basis={basis}
              onBasis={(v) => {
                setBasis(v);
                if (fieldError?.field === "basis") setFieldError(null);
              }}
              edits={edits}
              onEdits={setEdits}
              disabled={!p.online || submitting}
              fieldError={fieldError}
              basisRef={basisRef}
              decisionRef={decisionRef}
            />
            {item.app !== "kavach" ? (
              <p className="signoff-note">
                {t("signoff.applies_action", {
                  action: t(`signoff.action.${item.outputType}`, { defaultValue: typeLabel(t, item.outputType) }),
                  app: t(`queue.app.${item.app}`),
                })}
              </p>
            ) : null}
          </>
        ) : null}
      </section>

      {showForm || p.nextHref ? (
      <div className="sticky-action-bar" data-testid="sticky-action-bar">
        {showForm ? (
          <>
            {!p.online ? <p className="sticky-action-bar__note">{t("common.offline_action_disabled")}</p> : null}
            <button ref={primaryRef} type="button" className="kv-btn kv-btn--primary sticky-action-bar__primary" disabled={!canSubmit} onClick={openConfirm}>
              {primaryLabel}
            </button>
          </>
        ) : null}
        {p.nextHref ? (
          <a className="kv-btn kv-btn--secondary sticky-action-bar__secondary" href={p.nextHref}>
            {t("detail.next")}
          </a>
        ) : null}
      </div>
      ) : null}

      {confirming && decision ? (
        <ConfirmDialog
          title={t("signoff.confirm_title")}
          body={t("signoff.confirm_body", { decision: t(DECISION_KEY[decision]), output: `${typeLabel(t, item.outputType)} · ${area}` })}
          confirmLabel={t("signoff.confirm_yes")}
          onConfirm={() => void submit()}
          onCancel={closeConfirm}
        />
      ) : null}

      {toast ? (
        <div className="signoff-toast" role="status">
          {toast}
        </div>
      ) : null}
    </article>
  );
}
