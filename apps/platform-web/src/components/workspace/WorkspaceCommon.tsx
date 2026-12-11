// Shared pieces of the Phase 5 workspace views (D-P5-5): load states, API error messages and record links.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import i18n, { intlLocale } from "../../i18n";
import { EntityApiError, recordDeepLink, type RecordRef } from "../../entity-api";

export type LoadState<T> = { status: "loading" } | { status: "error"; code: string } | { status: "ready"; data: T };

export function errorCodeOf(error: unknown): string {
  if (error instanceof EntityApiError) return error.code;
  return error instanceof Error && error.message ? error.message : "NETWORK_ERROR";
}

/** The message for an API error code: workspace_errors.<code> when translated, else the generic text naming the code. */
export function workspaceErrorMessage(code: string): string {
  const key = `workspace_errors.${code.toLowerCase()}`;
  return code && i18n.exists(key) ? i18n.t(key) : i18n.t("workspace_errors.generic", { code });
}

/** Runs `load` on mount and whenever `deps` change; `reload` re-runs it. */
export function useLoad<T>(load: () => Promise<T>, deps: readonly unknown[]): [LoadState<T>, () => void] {
  const [state, setState] = useState<LoadState<T>>({ status: "loading" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    load().then(
      (data) => active && setState({ status: "ready", data }),
      (error: unknown) => active && setState({ status: "error", code: errorCodeOf(error) }),
    );
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return [state, reload];
}

export function WorkspaceLoading({ label }: { label: string }): JSX.Element {
  return (
    <div className="ws-state ws-state--loading" role="status" aria-live="polite">
      <span className="status-spinner" aria-hidden="true" />
      <p>{label}</p>
    </div>
  );
}

export function WorkspaceEmpty({ title, body }: { title: string; body?: string }): JSX.Element {
  return (
    <div className="ws-state ws-state--empty" role="status">
      <h3>{title}</h3>
      {body ? <p>{body}</p> : null}
    </div>
  );
}

export function WorkspaceError({ code, onRetry }: { code: string; onRetry?: () => void }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="ws-state ws-state--error" role="alert">
      <p>{workspaceErrorMessage(code)}</p>
      <p className="ws-code">
        <code>{code}</code>
      </p>
      {onRetry ? (
        <button type="button" className="ws-button ws-button--secondary" onClick={onRetry}>
          {t("workspace.retry")}
        </button>
      ) : null}
    </div>
  );
}

/** A page wrapper: heading band + content. */
export function WorkspacePage({
  headingId,
  eyebrow,
  title,
  children,
}: {
  headingId: string;
  eyebrow: string;
  title: ReactNode;
  children: ReactNode;
}): JSX.Element {
  return (
    <main className="ws-page" id="main" aria-labelledby={headingId}>
      <div className="surface-inner">
        <div className="section-heading">
          <p className="eyebrow">{eyebrow}</p>
          <h2 id={headingId} className="ws-title">
            {title}
          </h2>
        </div>
        {children}
      </div>
    </main>
  );
}

/** "<service> · <record id>" with a deep link into the owning domain app when it has one. */
export function RecordLink({ record }: { record: RecordRef }): JSX.Element {
  const { t } = useTranslation();
  const href = recordDeepLink(record);
  const serviceKey = `workspace.service_${record.service.replace(/-/g, "_")}`;
  const service = i18n.exists(serviceKey) ? t(serviceKey) : record.service;
  const content = (
    <>
      <span className="ws-record__service">{service}</span>
      <code className="ws-record__id">{record.record_id}</code>
    </>
  );
  return href ? (
    <a className="ws-record ws-record--link" href={href}>
      {content}
    </a>
  ) : (
    <span className="ws-record">{content}</span>
  );
}

export function RecordList({ records, emptyLabel }: { records: readonly RecordRef[]; emptyLabel: string }): JSX.Element {
  if (records.length === 0) return <span className="muted">{emptyLabel}</span>;
  return (
    <ul className="ws-record-list">
      {records.map((r) => (
        <li key={`${r.service}:${r.record_id}`}>
          <RecordLink record={r} />
        </li>
      ))}
    </ul>
  );
}

export function formatWhen(value: string, language: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(intlLocale(language), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(date);
}
