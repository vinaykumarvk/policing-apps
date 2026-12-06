/**
 * CMP-029 SignoffDecisionForm in a decision sheet (FR-012-legacy §5 "UI changes"; ux SCR-015 / SCR-017).
 * Every legacy approve / confirm / escalate / transition of an AI-originated item records a sign-off through the
 * API gate: an explicit decision (no default), a required independent basis (VAL-013) and, for legal mappings only,
 * "concur with changes". The request never carries rank, node or time — the server takes them from the session.
 * Below 48rem the sheet is a bottom sheet with a sticky, safe-area-padded action bar; offline disables submission.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Button, Field, Input, Textarea } from "@puda/shared";
import { Bilingual } from "../Bilingual";
import "./signoff-decision.css";

export type SignoffDecision = "CONCUR" | "MODIFY" | "REJECT";
export type SignoffBody = { decision: SignoffDecision; basis: string; modifiedPayload?: { statuteId: string } };

export const BASIS_MIN = 20;
export const BASIS_MAX = 4000;
/** A word = at least three letters, a letter plus its combining marks counting as one (Telugu works; VAL-013). */
const WORD_RE = /(?:\p{L}\p{M}*){3,}/u;

export function basisWordCount(basis: string): number {
  return basis.trim().split(/\s+/).filter((w) => WORD_RE.test(w)).length;
}

/** VAL-013 → message key, or null when the basis is acceptable. */
export function basisProblem(basis: string): string | null {
  const s = basis.trim();
  if (!s) return "signoff.basis_required";
  if (s.length < BASIS_MIN) return "signoff.basis_too_short";
  if (s.length > BASIS_MAX) return "signoff.basis_too_long";
  if (basisWordCount(s) < 2) return "errors.ai_signoff_basis_invalid";
  return null;
}

const KNOWN_ERRORS = [
  "AI_SIGNOFF_SELF",
  "AI_SIGNOFF_RANK",
  "AI_SIGNOFF_OUT_OF_SCOPE",
  "AI_SIGNOFF_BASIS_INVALID",
  "AI_SIGNOFF_NOT_PENDING",
  "AI_SIGNOFF_EXPIRED",
  "AI_SIGNOFF_MODIFY_NOT_ALLOWED",
  "AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED",
  "AI_SIGNOFF_WRITE_FAILED",
  "SIGNER_POSTING_REQUIRED",
  "AI_GATE_SIGNOFF_REQUIRED",
  "AI_GATE_TYPE_MISMATCH",
  "AI_GATE_SUBJECT_MISMATCH",
  "AI_GATE_UNIT_MISMATCH",
  "AI_GATE_OUTPUT_CONSUMED",
  "AI_GATE_ORIGIN_ONE_WAY",
  "AI_GATE_LINK_FROZEN",
  "VALIDATION_ERROR",
  "CONFLICT",
  "FORBIDDEN",
] as const;

/** Error code of a failed sign-off response → locale key (errors.<code>), else the generic message. */
export async function signoffErrorKey(res: Response): Promise<string> {
  try {
    const body = await res.json();
    const code = typeof body?.error === "string" ? body.error : body?.error?.code;
    if (typeof code === "string" && (KNOWN_ERRORS as readonly string[]).includes(code)) return `errors.${code.toLowerCase()}`;
  } catch {
    // non-JSON body
  }
  return "errors.signoff_failed";
}

/** Decisions for a gated workflow transition: reject / false-positive transitions are REJECT sign-offs, the rest CONCUR. */
export function transitionDecisions(transitionId: string): SignoffDecision[] {
  return /^(REJECT|FALSE_POS|MARK_FP)/.test(transitionId) ? ["REJECT"] : ["CONCUR"];
}

/**
 * The API refused a transition / approval because it now needs a sign-off (an AI-originated item sent without
 * decision + basis): open the decision sheet instead of showing an error.
 */
export async function responseNeedsDecision(res: Response): Promise<boolean> {
  if (res.ok) return false;
  try {
    const body = await res.clone().json();
    const code = typeof body?.error === "string" ? body.error : body?.error?.code;
    // AM-PPB005: an AI-draft refusal is not a request for this action's decision — the classification needs sign-off
    if (code === "AI_GATE_SIGNOFF_REQUIRED" && body?.aiDraft) return false;
    if (code === "AI_GATE_SIGNOFF_REQUIRED") return true;
    if (code === "VALIDATION_ERROR" && /decision|basis/i.test(String(body?.message ?? ""))) return true;
  } catch {
    // non-JSON body
  }
  return false;
}

const OPTION: Record<SignoffDecision, { label: string; hint: string; submit: string }> = {
  CONCUR: { label: "signoff.concur", hint: "signoff.concur_hint", submit: "signoff.approve_and_sign" },
  MODIFY: { label: "signoff.modify", hint: "signoff.modify_hint", submit: "signoff.submit_modify" },
  REJECT: { label: "signoff.reject", hint: "signoff.reject_hint", submit: "signoff.reject_and_sign" },
};

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

type Props = {
  open: boolean;
  /** Bilingual title key (+ interpolation values). */
  titleKey: string;
  titleValues?: Record<string, unknown>;
  /** What is being decided (statute, alert, finding, report). */
  summary?: ReactNode;
  /** Allowed decisions; MODIFY only for legal mappings (LLD §5.1). */
  decisions: SignoffDecision[];
  /** The decision the officer tapped (SCR-017 Approve / Reject buttons); otherwise nothing is preselected. */
  initialDecision?: SignoffDecision;
  isOffline: boolean;
  onClose: () => void;
  onSubmit: (body: SignoffBody) => Promise<Response>;
  onRecorded: () => void;
};

export default function SignoffDecisionForm({
  open,
  titleKey,
  titleValues,
  summary,
  decisions,
  initialDecision,
  isOffline,
  onClose,
  onSubmit,
  onRecorded,
}: Props) {
  const { t, i18n } = useTranslation();
  const uid = useId().replace(/[:]/g, "");
  const titleId = `signoff-title-${uid}`;
  const basisId = `signoff-basis-${uid}`;
  const statuteId = `signoff-statute-${uid}`;
  const dialogRef = useRef<HTMLDivElement>(null);
  const [decision, setDecision] = useState<SignoffDecision | null>(initialDecision ?? null);
  const [basis, setBasis] = useState("");
  const [statute, setStatute] = useState("");
  const [touched, setTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDecision(initialDecision ?? null);
    setBasis("");
    setStatute("");
    setTouched(false);
    setServerError(null);
  }, [open, initialDecision]);

  // Focus trap + Escape (same behaviour as the shared Modal).
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!submitting) onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const items = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKey);
      previous?.focus();
    };
  }, [open, onClose, submitting]);

  if (!open) return null;

  const problem = basisProblem(basis);
  const statuteMissing = decision === "MODIFY" && statute.trim() === "";
  const valid = decision !== null && problem === null && !statuteMissing;
  const chars = basis.trim().length;
  const words = basisWordCount(basis);

  const submit = async () => {
    setTouched(true);
    if (!valid || !decision || isOffline || submitting) return;
    setSubmitting(true);
    setServerError(null);
    try {
      const body: SignoffBody = { decision, basis: basis.trim() };
      if (decision === "MODIFY") body.modifiedPayload = { statuteId: statute.trim() };
      const res = await onSubmit(body);
      if (!res.ok) {
        setServerError(await signoffErrorKey(res));
        return;
      }
      onRecorded();
    } catch {
      setServerError("errors.network");
    } finally {
      setSubmitting(false);
    }
  };

  const submitLabel = decision ? t(OPTION[decision].submit) : t("signoff.select_decision");

  return (
    <div
      className="ui-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} className="ui-modal signoff-sheet">
        <div className="ui-modal__header">
          <h2 id={titleId} className="ui-modal__title signoff-sheet__title">
            <Bilingual tKey={titleKey} values={titleValues} />
          </h2>
          <Button type="button" variant="ghost" size="sm" className="ui-modal__close" onClick={onClose} disabled={submitting} aria-label={t("signoff.close")}>
            <span aria-hidden="true">×</span>
          </Button>
        </div>
        <div className="ui-modal__body">
          {summary ? <div className="signoff-sheet__summary">{summary}</div> : null}
          <p className="signoff-sheet__ai-notice">{t("signoff.ai_notice")}</p>
          {isOffline ? <Alert variant="warning">{t("signoff.offline")}</Alert> : null}
          <fieldset className="signoff-sheet__decision" disabled={submitting}>
            <legend>
              <Bilingual tKey="signoff.decision" />
            </legend>
            {decisions.map((d) => (
              <label
                key={d}
                className={`signoff-option${decision === d ? " signoff-option--selected" : ""}${d === "REJECT" ? " signoff-option--reject" : ""}`}
              >
                <input
                  type="radio"
                  name={`signoff-decision-${uid}`}
                  value={d}
                  checked={decision === d}
                  onChange={() => {
                    setDecision(d);
                    setServerError(null);
                  }}
                />
                <span className="signoff-option__text">
                  <span className="signoff-option__label">{t(OPTION[d].label)}</span>
                  <span className="signoff-option__hint">{t(OPTION[d].hint)}</span>
                </span>
              </label>
            ))}
            {touched && decision === null ? (
              <p className="ui-field__error" role="alert">
                {t("signoff.select_decision")}
              </p>
            ) : null}
          </fieldset>
          {decision === "MODIFY" ? (
            <Field
              label={<Bilingual tKey="signoff.modified_statute" />}
              htmlFor={statuteId}
              required
              hint={t("signoff.modified_statute_hint")}
              error={touched && statuteMissing ? t("errors.ai_signoff_modify_payload_required") : undefined}
            >
              <Input id={statuteId} value={statute} onChange={(e) => setStatute(e.target.value)} disabled={submitting} />
            </Field>
          ) : null}
          <Field
            label={<Bilingual tKey="signoff.basis" />}
            htmlFor={basisId}
            required
            hint={t("signoff.basis_hint")}
            error={touched && problem ? t(problem) : undefined}
          >
            <Textarea
              id={basisId}
              className="signoff-sheet__basis"
              rows={5}
              maxLength={BASIS_MAX}
              lang={i18n.language}
              value={basis}
              onChange={(e) => setBasis(e.target.value)}
              onBlur={() => setTouched(true)}
              disabled={submitting}
            />
          </Field>
          <p className="signoff-sheet__counter" aria-live="polite">
            {t("signoff.basis_counter", { chars, words })}
          </p>
          <p className="signoff-sheet__note">{t("signoff.permanent_note")}</p>
          {serverError ? (
            <Alert variant="error" role="alert">
              {t(serverError)}
            </Alert>
          ) : null}
        </div>
        <div className="ui-modal__actions">
          <Button type="button" variant="secondary" onClick={onClose} disabled={submitting}>
            {t("signoff.cancel")}
          </Button>
          <Button
            type="button"
            variant={decision === "REJECT" ? "danger" : "primary"}
            onClick={submit}
            disabled={!valid || submitting || isOffline}
          >
            {submitting ? t("signoff.submitting") : submitLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
