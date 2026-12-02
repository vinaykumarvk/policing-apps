// SCR-013 Posting editor (LLD FR-008 §11.1, §11.2; UX handoff SCR-013). Opened from a UsersPanel row.
// < 48rem: bottom sheet (max-height 90dvh, sticky Save bar with safe-area padding); ≥ 48rem: right drawer.
// Focus order: title, Close, End buttons, Unit, Role, From, To, Additional charge, Save, History. Esc closes.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../i18n";
import {
  NETWORK_ERROR_CODE,
  PlatformRequestError,
  createPosting,
  endPosting,
  listPostings,
  type HierarchyNode,
  type Posting,
  type PostingConflict,
  type PostingRoleSummary,
} from "../platform-api";
import {
  DEFAULT_POSTING_ROLES,
  defaultEndDate,
  findSubstantiveOverlap,
  isIsoDate,
  rolesForLevel,
  splitPostings,
  todayIst,
} from "../posting-logic";
import { HierarchyNodePicker, nodeName } from "./HierarchyNodePicker";
import { PostingList, formatPostingDate } from "./PostingList";

export interface PostingEditorUser {
  userId: string;
  username: string;
  displayName: string;
}

/** Codes after which the editor closes and the users panel shows the message (§11.2). */
const CLOSING_CODES = new Set(["USER_NOT_FOUND", "USER_MANAGE_PERMISSION_REQUIRED", "AUTH_REQUIRED", "CLAIMS_DENIED"]);

type FieldErrors = Partial<Record<"node" | "role" | "dates" | "form", string>>;

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  useEffect(() => {
    const up = (): void => setOnline(true);
    const down = (): void => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

export function PostingEditor({
  user,
  postingRoles,
  onClose,
}: {
  user: PostingEditorUser;
  postingRoles?: readonly PostingRoleSummary[];
  onClose: (message?: string) => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const ids = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const online = useOnline();
  const roles = postingRoles && postingRoles.length ? postingRoles : DEFAULT_POSTING_ROLES;
  const locale = i18n.language === "te" ? "te-IN" : "en-IN";
  const today = todayIst();

  const [postings, setPostings] = useState<Posting[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [node, setNode] = useState<HierarchyNode | null>(null);
  const [role, setRole] = useState("");
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState("");
  const [additional, setAdditional] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [conflict, setConflict] = useState<PostingConflict | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [ending, setEnding] = useState<{ posting: Posting; button: HTMLButtonElement } | null>(null);
  const [pickerKey, setPickerKey] = useState(0);
  const focusAfterLoad = useRef<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await listPostings(user.userId);
      setPostings(response.postings);
      setLoadError(null);
    } catch (cause) {
      const err = cause instanceof PlatformRequestError ? cause : null;
      if (err && CLOSING_CODES.has(err.code)) {
        onClose(errorMessage(err.code, "posting.load_failed"));
        return;
      }
      setLoadError(err?.network ? t("common.network_error") : t("posting.load_failed"));
    }
  }, [user.userId, onClose, t]);

  useEffect(() => {
    titleRef.current?.focus();
    void load();
  }, [load]);

  useEffect(() => {
    if (!postings || !focusAfterLoad.current) return;
    const target = document.getElementById(`posting-card-${focusAfterLoad.current}`);
    focusAfterLoad.current = null;
    target?.focus();
  }, [postings]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (ending) {
        const button = ending.button;
        setEnding(null);
        window.setTimeout(() => button.focus(), 0);
      } else {
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [ending, onClose]);

  const lists = useMemo(() => splitPostings(postings ?? []), [postings]);
  const allowedRoles = node ? rolesForLevel(roles, node.level) : [];
  const loaded = postings !== null;
  const mutationsDisabled = !online || !loaded || saving;

  const conflictText = (c: PostingConflict): string => {
    const name = nodeName({ nameEn: c.nodeNameEn, nameTe: c.nodeNameTe }, i18n.language).primary;
    return t("posting.conflict", {
      node: name,
      from: formatPostingDate(c.effectiveFrom, locale),
      to: c.effectiveTo ? formatPostingDate(c.effectiveTo, locale) : t("posting.open_ended"),
    });
  };

  const checkDates = (nextFrom = from, nextTo = to): string | undefined => {
    if (nextTo && isIsoDate(nextFrom) && isIsoDate(nextTo) && nextTo < nextFrom) return t("errors.posting_dates_invalid");
    return undefined;
  };

  const checkOverlap = (nextAdditional = additional): PostingConflict | null => {
    if (nextAdditional || !postings || !isIsoDate(from)) return null;
    const hit = findSubstantiveOverlap(postings, from, to || null);
    return hit
      ? { postingId: hit.postingId, nodeNameEn: hit.nodeNameEn, nodeNameTe: hit.nodeNameTe, effectiveFrom: hit.effectiveFrom, effectiveTo: hit.effectiveTo }
      : null;
  };

  const resetForm = (): void => {
    setNode(null);
    setRole("");
    setFrom(today);
    setTo("");
    setAdditional(false);
    setErrors({});
    setConflict(null);
    setPickerKey((k) => k + 1);
  };

  const onSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (mutationsDisabled) return;
    const next: FieldErrors = {};
    if (!node) next.node = t("posting.validation_node");
    if (!role) next.role = t("posting.validation_role");
    else if (node && !allowedRoles.some((r) => r.id === role)) {
      next.role = t("errors.posting_role_level_mismatch", { level: t(`posting.level.${node.level}`) });
    }
    if (!isIsoDate(from)) next.dates = t("errors.posting_dates_invalid");
    else if (from < today) next.dates = t("errors.posting_start_past");
    else next.dates = checkDates();
    if (!next.dates) delete next.dates;
    const overlap = checkOverlap();
    setConflict(overlap);
    setErrors(next);
    if (Object.keys(next).length || overlap || !node) return;

    setSaving(true);
    setToast(null);
    try {
      const { posting } = await createPosting(user.userId, {
        nodeId: node.nodeId,
        roleTemplate: role,
        isAdditionalCharge: additional,
        effectiveFrom: from,
        effectiveTo: to || null,
      });
      setToast(`${t("posting.saved")}. ${t("posting.scope_delay")}`);
      resetForm();
      focusAfterLoad.current = posting.postingId;
      await load();
    } catch (cause) {
      handleServerError(cause);
    } finally {
      setSaving(false);
    }
  };

  const handleServerError = (cause: unknown): void => {
    const err = cause instanceof PlatformRequestError ? cause : new PlatformRequestError("INTERNAL_ERROR", 500);
    if (err.code === NETWORK_ERROR_CODE) {
      setErrors({ form: t("common.network_error") });
      return;
    }
    if (CLOSING_CODES.has(err.code)) {
      onClose(errorMessage(err.code, "posting.save_failed"));
      return;
    }
    switch (err.code) {
      case "POSTING_OVERLAP": {
        const c = err.extra.conflict as PostingConflict | undefined;
        setConflict(c ?? { postingId: "", effectiveFrom: from, effectiveTo: to || null });
        return;
      }
      case "POSTING_ROLE_LEVEL_MISMATCH":
      case "ROLE_TEMPLATE_UNKNOWN":
        setErrors({
          role:
            err.code === "POSTING_ROLE_LEVEL_MISMATCH" && node
              ? t("errors.posting_role_level_mismatch", { level: t(`posting.level.${node.level}`) })
              : errorMessage(err.code, "posting.save_failed"),
        });
        return;
      case "POSTING_DATES_INVALID":
        setErrors({ dates: errorMessage(err.code, "posting.save_failed") });
        return;
      case "HIERARCHY_NODE_NOT_FOUND":
        setErrors({ node: errorMessage(err.code, "posting.save_failed") });
        return;
      default:
        setErrors({ form: errorMessage(err.code, "posting.save_failed") });
    }
  };

  const confirmEnd = async (posting: Posting, effectiveTo: string, button: HTMLButtonElement): Promise<void> => {
    setSaving(true);
    setToast(null);
    try {
      await endPosting(user.userId, posting.postingId, { effectiveTo });
      setEnding(null);
      setToast(t("posting.ended"));
      await load();
      titleRef.current?.focus();
    } catch (cause) {
      setEnding(null);
      const err = cause instanceof PlatformRequestError ? cause : null;
      if (err && CLOSING_CODES.has(err.code)) {
        onClose(errorMessage(err.code, "posting.save_failed"));
        return;
      }
      setToast(err?.network ? t("common.network_error") : errorMessage(err?.code ?? "", "posting.save_failed"));
      await load();
      button.focus();
    } finally {
      setSaving(false);
    }
  };

  const nodeErrId = `${ids}-node-err`;
  const roleErrId = `${ids}-role-err`;
  const datesErrId = `${ids}-dates-err`;
  const hintId = `${ids}-charge-hint`;

  return (
    <div className="posting-sheet-backdrop" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <aside
        className="posting-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${ids}-title`}
        onKeyDown={(event) => {
          // Keep Tab inside the modal sheet (aria-modal): wrap from the last to the first focusable and back.
          if (event.key !== "Tab") return;
          const focusable = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.offsetParent !== null || el.tagName === "SUMMARY");
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === titleRef.current)) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <header className="posting-sheet__header">
          <h2 id={`${ids}-title`} ref={titleRef} tabIndex={-1}>
            {t("posting.title", { name: user.displayName })}
          </h2>
          <button type="button" className="posting-sheet__close" aria-label={t("common.close")} onClick={() => onClose()}>
            <span aria-hidden="true">×</span>
          </button>
        </header>

        {!online ? (
          <p className="posting-banner posting-banner--offline" role="status">
            {t("common.network_error")}
          </p>
        ) : null}
        <p className="posting-toast" role="status" aria-live="polite">
          {toast ?? ""}
        </p>

        <section className="posting-section" aria-labelledby={`${ids}-current`}>
          <h3 id={`${ids}-current`}>{t("posting.current")}</h3>
          {!loaded && !loadError ? (
            <div className="posting-skeleton" aria-hidden="true">
              <span />
              <span />
            </div>
          ) : null}
          {loadError ? (
            <p className="login-error" role="alert">
              {loadError}
            </p>
          ) : null}
          {loaded && postings.length === 0 ? <p className="posting-empty">{t("posting.none")}</p> : null}
          {loaded && lists.current.length ? (
            <PostingList
              postings={lists.current}
              variant="current"
              endDisabled={mutationsDisabled}
              onEnd={(posting, button) => setEnding({ posting, button })}
            />
          ) : null}
        </section>

        <form className="posting-form" onSubmit={(event) => void onSubmit(event)} aria-labelledby={`${ids}-add`} noValidate>
          <h3 id={`${ids}-add`}>{t("posting.add")}</h3>
          <fieldset className="posting-form__fields" disabled={!loaded}>
            <div className="posting-field">
              <label htmlFor={`${ids}-unit`}>{t("posting.unit")}</label>
              <HierarchyNodePicker
                key={pickerKey}
                inputId={`${ids}-unit`}
                value={node}
                invalid={Boolean(errors.node)}
                describedBy={errors.node ? nodeErrId : undefined}
                onChange={(next) => {
                  setNode(next);
                  setErrors((e) => ({ ...e, node: undefined }));
                  if (next && role && !rolesForLevel(roles, next.level).some((r) => r.id === role)) setRole("");
                }}
              />
              {errors.node ? (
                <p id={nodeErrId} className="field-error" role="alert">
                  {errors.node}
                </p>
              ) : null}
            </div>

            <div className="posting-field">
              <label htmlFor={`${ids}-role`}>{t("posting.role")}</label>
              <select
                id={`${ids}-role`}
                value={role}
                disabled={!node}
                aria-invalid={errors.role ? true : undefined}
                aria-describedby={errors.role ? roleErrId : undefined}
                onChange={(event) => {
                  setRole(event.target.value);
                  setErrors((e) => ({ ...e, role: undefined }));
                }}
              >
                <option value="">{t("posting.role_choose")}</option>
                {allowedRoles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {t(`role.${r.id}`)}
                  </option>
                ))}
              </select>
              {errors.role ? (
                <p id={roleErrId} className="field-error" role="alert">
                  {errors.role}
                </p>
              ) : null}
            </div>

            <div className="posting-dates">
              <div className="posting-field">
                <label htmlFor={`${ids}-from`}>{t("posting.from")}</label>
                <input
                  id={`${ids}-from`}
                  type="date"
                  value={from}
                  min={today}
                  aria-describedby={`${ids}-date-hint${errors.dates ? ` ${datesErrId}` : ""}`}
                  onChange={(event) => setFrom(event.target.value)}
                  onBlur={() => {
                    setErrors((e) => ({ ...e, dates: checkDates() }));
                    setConflict(checkOverlap());
                  }}
                />
              </div>
              <div className="posting-field">
                <label htmlFor={`${ids}-to`}>{t("posting.to")}</label>
                <input
                  id={`${ids}-to`}
                  type="date"
                  value={to}
                  min={from || today}
                  aria-invalid={errors.dates ? true : undefined}
                  aria-describedby={`${ids}-date-hint${errors.dates ? ` ${datesErrId}` : ""}`}
                  onChange={(event) => setTo(event.target.value)}
                  onBlur={() => {
                    setErrors((e) => ({ ...e, dates: checkDates() }));
                    setConflict(checkOverlap());
                  }}
                />
              </div>
              <p id={`${ids}-date-hint`} className="field-hint">
                {t("posting.date_hint")}
              </p>
              {errors.dates ? (
                <p id={datesErrId} className="field-error" role="alert">
                  {errors.dates}
                </p>
              ) : null}
            </div>

            <div className="posting-switch">
              <input
                id={`${ids}-charge`}
                type="checkbox"
                role="switch"
                checked={additional}
                aria-describedby={hintId}
                onChange={(event) => {
                  setAdditional(event.target.checked);
                  setConflict(checkOverlap(event.target.checked));
                }}
              />
              <label htmlFor={`${ids}-charge`}>{t("posting.additional_charge")}</label>
              <p id={hintId} className="field-hint">
                {t("posting.additional_charge_hint")}
              </p>
            </div>

            {conflict ? (
              <div className="posting-conflict" role="alert">
                <p>{conflictText(conflict)}</p>
                <button
                  type="button"
                  className="posting-secondary-btn"
                  onClick={() => {
                    setAdditional(true);
                    setConflict(null);
                  }}
                >
                  {t("posting.make_additional")}
                </button>
              </div>
            ) : null}

            <p className="posting-info">{t("posting.scope_delay")}</p>
            {errors.form ? (
              <p className="login-error" role="alert">
                {errors.form}
              </p>
            ) : null}
          </fieldset>

          <div className="posting-actionbar">
            <button type="submit" className="posting-save" disabled={mutationsDisabled}>
              {saving ? t("posting.saving") : t("posting.save")}
            </button>
          </div>
        </form>

        <details className="posting-history">
          <summary>{t("posting.history")}</summary>
          {lists.history.length ? (
            <PostingList postings={lists.history} variant="history" />
          ) : (
            <p className="posting-empty">{t("posting.history_none")}</p>
          )}
        </details>

        {ending ? (
          <EndPostingDialog
            posting={ending.posting}
            today={today}
            disabled={mutationsDisabled}
            onCancel={() => {
              const button = ending.button;
              setEnding(null);
              window.setTimeout(() => button.focus(), 0);
            }}
            onConfirm={(date) => void confirmEnd(ending.posting, date, ending.button)}
          />
        ) : null}
      </aside>
    </div>
  );
}

function EndPostingDialog({
  posting,
  today,
  disabled,
  onCancel,
  onConfirm,
}: {
  posting: Posting;
  today: string;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: (date: string) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const ids = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [date, setDate] = useState(() => defaultEndDate(posting, today));
  const invalid = !isIsoDate(date) || date < posting.effectiveFrom;
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  return (
    <div className="confirm-backdrop">
      <div
        className="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${ids}-title`}
        aria-describedby={`${ids}-hint`}
      >
        <h3 id={`${ids}-title`}>{t("posting.end_confirm_title")}</h3>
        <label htmlFor={`${ids}-date`}>{t("posting.end_date")}</label>
        <input
          id={`${ids}-date`}
          type="date"
          value={date}
          min={posting.effectiveFrom}
          aria-invalid={invalid || undefined}
          onChange={(event) => setDate(event.target.value)}
        />
        <p id={`${ids}-hint`} className="field-hint">
          {t("posting.end_hint")}
        </p>
        {invalid ? (
          <p className="field-error" role="alert">
            {t("errors.posting_dates_invalid")}
          </p>
        ) : null}
        <div className="confirm-dialog__actions">
          <button type="button" ref={cancelRef} className="posting-secondary-btn" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="posting-danger-btn" disabled={disabled || invalid} onClick={() => onConfirm(date)}>
            {t("posting.end")}
          </button>
        </div>
      </div>
    </div>
  );
}
