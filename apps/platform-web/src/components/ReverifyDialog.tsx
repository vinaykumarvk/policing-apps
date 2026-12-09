// FR-015 WP-5 step-up re-verification (LLD docs/spec/ap-kavach/lld/FR-015.md §WP-5 "platform-web ReverifyDialog").
// Shown by App.tsx when the URL has `reverify=1` and the user is signed in: the platform asks for a fresh
// authenticator code (POST /api/v1/platform/auth/reverify) and then continues to `next` — only when `next` is a
// step-up launch path on this platform; anything else (absolute URLs, traversal, other paths) goes to `/`.
// Bottom sheet below 48rem, centred modal above (CLAUDE.md §8); the footer respects the safe-area inset.
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { continueAfterReverify, platformReverify } from "../platform-api";

/** The only continuation targets a re-verification may follow (LLD WP-5 allow-list). */
export const REVERIFY_NEXT_RE = /^\/domains\/[a-z-]+\?stepup=[a-z_]+$/;

/** `next` when it is an allowed step-up launch path, else `/` (TC-060). */
export function safeReverifyNext(next: string | null | undefined): string {
  return typeof next === "string" && REVERIFY_NEXT_RE.test(next) ? next : "/";
}

/** Reads the re-verify request from a location search string (`?reverify=1&next=…`), or null when absent. */
export function readReverifyRequest(search: string): { next: string } | null {
  const params = new URLSearchParams(search);
  if (params.get("reverify") !== "1") {
    return null;
  }
  return { next: safeReverifyNext(params.get("next")) };
}

function isOffline(): boolean {
  try {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  } catch {
    return false;
  }
}

export function ReverifyDialog({
  next,
  onCancel,
  // D-P1-5: mint the app's access token (now carrying stepup_at) before continuing to the step-up launch.
  onVerified = (target) => void continueAfterReverify(target),
}: {
  /** Already allow-listed continuation (safeReverifyNext). */
  next: string;
  onCancel: () => void;
  onVerified?: (target: string) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const titleId = useId();
  const bodyId = useId();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [offline, setOffline] = useState(isOffline);

  useEffect(() => {
    inputRef.current?.focus();
    const update = () => setOffline(isOffline());
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  const codeComplete = /^\d{6}$/.test(code);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!codeComplete || submitting || offline) {
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    try {
      await platformReverify({ totp: code, action: "report_publish" });
      onVerified(safeReverifyNext(next));
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "NETWORK_ERROR";
      // LLD WP-5 error texts: errors.login_locked, common.network_error, otherwise errors.login_failed.
      setErrorText(
        reason === "LOGIN_LOCKED"
          ? t("errors.login_locked")
          : reason === "NETWORK_ERROR"
            ? t("common.network_error")
            : t("errors.login_failed"),
      );
      setCode("");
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
              {t("reverify.title")}
            </h2>
            <p id={bodyId} className="reverify-text">
              {t("reverify.body")}
            </p>
            <label htmlFor={inputId} className="reverify-label">
              {t("login.totp")}
            </label>
            <input
              ref={inputRef}
              id={inputId}
              name="totp"
              className="reverify-input"
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              autoComplete="one-time-code"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
              aria-invalid={errorText ? true : undefined}
              required
            />
            {offline ? (
              <p className="reverify-message reverify-message--offline" role="status">
                {t("common.network_error")}
              </p>
            ) : null}
            {errorText ? (
              <p className="reverify-message reverify-message--error" role="alert">
                {errorText}
              </p>
            ) : null}
          </div>
          <div className="reverify-actions">
            <button type="button" className="reverify-button reverify-button--secondary" onClick={onCancel} disabled={submitting}>
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              className="reverify-button reverify-button--primary"
              disabled={!codeComplete || submitting || offline}
            >
              {t("reverify.confirm")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
