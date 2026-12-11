// Reason dialog for entity review decisions (D-P5-3 / D-P5-5): accept, reject and revert each ask for a reason of
// 3..500 characters. The API error code of a refused decision is shown as a message and the dialog stays open.
// Bottom sheet below 48rem, centred modal above (CLAUDE.md §8); the footer respects the safe-area inset.
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { REASON_MAX, REASON_MIN, isValidReason } from "../../entity-api";
import { errorCodeOf, workspaceErrorMessage } from "./WorkspaceCommon";

export type ReasonAction = "accept" | "reject" | "revert";

const TITLE_KEYS: Record<ReasonAction, string> = {
  accept: "entity_review.accept_title",
  reject: "entity_review.reject_title",
  revert: "entity_detail.revert_title",
};
const BODY_KEYS: Record<ReasonAction, string> = {
  accept: "entity_review.accept_body",
  reject: "entity_review.reject_body",
  revert: "entity_detail.revert_body",
};
const CONFIRM_KEYS: Record<ReasonAction, string> = {
  accept: "entity_review.accept",
  reject: "entity_review.reject",
  revert: "entity_detail.revert",
};

export function ReasonDialog({
  action,
  subject,
  onSubmit,
  onCancel,
  initialError = null,
}: {
  action: ReasonAction;
  /** The id the decision is about (candidate or merge id), shown in the dialog. */
  subject: string;
  /** Resolves when the API accepted the decision; a rejection's error code is shown as a message. */
  onSubmit: (reason: string) => Promise<void>;
  onCancel: () => void;
  initialError?: string | null;
}): JSX.Element {
  const { t } = useTranslation();
  const titleId = useId();
  const bodyId = useId();
  const inputId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(initialError);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const valid = isValidReason(reason);
  const tooLong = reason.trim().length > REASON_MAX;

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!valid || submitting) return;
    setSubmitting(true);
    setErrorCode(null);
    try {
      await onSubmit(reason.trim());
    } catch (error) {
      setErrorCode(errorCodeOf(error));
      setSubmitting(false);
      inputRef.current?.focus();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape" && !submitting) {
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    <div className="reverify-backdrop" onKeyDown={handleKeyDown}>
      <div className="reverify-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId}>
        <form className="reverify-form" onSubmit={handleSubmit} noValidate>
          <div className="reverify-body">
            <h2 id={titleId} className="reverify-title">
              {t(TITLE_KEYS[action])}
            </h2>
            <p id={bodyId} className="reverify-text">
              {t(BODY_KEYS[action])} <code className="ws-code-inline">{subject}</code>
            </p>
            <label htmlFor={inputId} className="reverify-label">
              {t("entity_review.reason_label")}
            </label>
            <textarea
              ref={inputRef}
              id={inputId}
              name="reason"
              className="ws-reason-input"
              rows={4}
              minLength={REASON_MIN}
              maxLength={REASON_MAX}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              aria-describedby={hintId}
              aria-invalid={tooLong || errorCode ? true : undefined}
              required
            />
            <p id={hintId} className="ws-hint">
              {t("entity_review.reason_hint", { min: REASON_MIN, max: REASON_MAX, length: reason.trim().length })}
            </p>
            {errorCode ? (
              <p className="reverify-message reverify-message--error" role="alert">
                {workspaceErrorMessage(errorCode)} <code>{errorCode}</code>
              </p>
            ) : null}
          </div>
          <div className="reverify-actions">
            <button type="button" className="reverify-button reverify-button--secondary" onClick={onCancel} disabled={submitting}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="reverify-button reverify-button--primary" disabled={!valid || submitting}>
              {t(CONFIRM_KEYS[action])}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
