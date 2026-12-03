// Shared FR-011 UI pieces (UX handoff CMP-010 SyntheticDataBadge, CMP-016 HierarchyNodePicker, CMP-017 TimeWindowSelect,
// CMP-019 StaleDataNotice, CMP-022 Modal / bottom sheet, CMP-023 ConfirmDialog, CMP-033 Toast, CMP-031 SkeletonBlock,
// CMP-032 EmptyState). Every string via t(); every target >= 2.75rem; sheets are bottom sheets < 48rem.
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { fetchNodes, nodeName, resolveNode, type HierarchyNode } from "../../api/hierarchy";
import { intlLocale } from "../../i18n";
import "../../styles/fr011.css";

/** `#/route?a=b` → URLSearchParams of the part after `?`. */
export function hashParams(hash: string): URLSearchParams {
  const i = hash.indexOf("?");
  return new URLSearchParams(i >= 0 ? hash.slice(i + 1) : "");
}

/** Replace the query part of the current hash route without a hashchange (no navigation, no session re-check). */
export function replaceHashParams(route: string, params: Record<string, string | null | undefined>): void {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  try {
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}#/${route}${s ? `?${s}` : ""}`);
  } catch {
    /* history unavailable */
  }
}

/** true at ≥ 48rem (the primary mobile/desktop boundary, --bp-tablet). */
export function useWide(): boolean {
  const query = "(min-width: 48rem)";
  const get = () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : true);
  const [wide, setWide] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(query);
    const on = () => setWide(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return wide;
}

/** Officer roles that configure rules and recompute hotspots (sub-division and above, SR-RULE-CONFIG). */
export const CONFIGURER_ROLES = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp"];

export function useReducedMotion(): boolean {
  const [reduced] = useState(() => {
    try {
      return (
        document.documentElement.getAttribute("data-reduce-motion") === "true" ||
        (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      );
    } catch {
      return false;
    }
  });
  return reduced;
}

export function formatTime(iso: string | number | null | undefined, lang: string, opts: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" }): string {
  if (iso === null || iso === undefined || iso === "") return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(intlLocale(lang), { ...opts, timeZone: "Asia/Kolkata" }).format(d);
}

export function formatNumber(n: number, lang: string): string {
  return new Intl.NumberFormat(intlLocale(lang)).format(n);
}

export function SyntheticDataBadge(): JSX.Element {
  const { t } = useTranslation();
  return (
    <span className="fr-synthetic" title={t("common.synthetic_aria")}>
      <span aria-hidden="true">◆ </span>
      {t("common.synthetic")}
      <span className="sr-only">{t("common.synthetic_aria")}</span>
    </span>
  );
}

/** Stale (analytics down) or offline (cache) notice with the computed / saved time; role=status, announced once. */
export function StaleDataNotice({ kind, time }: { kind: "stale" | "offline"; time: string }): JSX.Element {
  const { t } = useTranslation();
  return (
    <p className="fr-stale" role="status">
      {kind === "stale" ? t("map.stale", { time }) : t("common.cached_at", { time })}
    </p>
  );
}

export function SkeletonBlock({ lines = 3 }: { lines?: number }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="fr-skeleton" aria-busy="true">
      <span className="sr-only">{t("common.loading")}</span>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} className="fr-skeleton__line" aria-hidden="true" />
      ))}
    </div>
  );
}

export function EmptyState({ title, body, action }: { title: string; body?: string; action?: ReactNode }): JSX.Element {
  return (
    <section className="fr-empty">
      <h2 className="fr-empty__title">{title}</h2>
      {body ? <p className="fr-empty__body">{body}</p> : null}
      {action}
    </section>
  );
}

export function ErrorAlert({ message, onRetry }: { message: string; onRetry?: () => void }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="fr-error" role="alert">
      <p className="fr-error__text">{message}</p>
      {onRetry ? (
        <button type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={onRetry}>
          {t("common.retry")}
        </button>
      ) : null}
    </div>
  );
}

/** One live toast at a time (role=status). */
export function useToast(): { toast: ReactNode; show: (message: string, tone?: "info" | "error") => void } {
  const [msg, setMsg] = useState<{ text: string; tone: "info" | "error"; n: number } | null>(null);
  useEffect(() => {
    if (!msg) return undefined;
    const id = window.setTimeout(() => setMsg(null), 6000);
    return () => window.clearTimeout(id);
  }, [msg]);
  const show = useCallback((text: string, tone: "info" | "error" = "info") => setMsg((m) => ({ text, tone, n: (m?.n ?? 0) + 1 })), []);
  const toast = (
    <div className="fr-toast-region" role="status" aria-live="polite">
      {msg ? (
        <p key={msg.n} className={`fr-toast fr-toast--${msg.tone}`}>
          {msg.text}
        </p>
      ) : null}
    </div>
  );
  return { toast, show };
}

/** Modal: bottom sheet < 48rem (max-height 90dvh, sticky footer with safe area), centred min(100%, 36rem) ≥ 48rem. */
export function Sheet({
  title,
  onClose,
  children,
  footer,
  initialFocus,
  role = "dialog",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  initialFocus?: React.RefObject<HTMLElement>;
  role?: "dialog" | "alertdialog";
}): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(typeof document !== "undefined" ? document.activeElement : null);
  useEffect(() => {
    const first = initialFocus?.current ?? panel.current?.querySelector<HTMLElement>("input, select, textarea, button:not(.fr-sheet__close)");
    (first ?? panel.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Tab" && panel.current) {
        const f = Array.from(panel.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex='0']"));
        if (f.length === 0) return;
        const a = document.activeElement;
        if (e.shiftKey && a === f[0]) {
          e.preventDefault();
          f[f.length - 1].focus();
        } else if (!e.shiftKey && a === f[f.length - 1]) {
          e.preventDefault();
          f[0].focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    const back = opener.current;
    return () => {
      document.removeEventListener("keydown", onKey);
      if (back instanceof HTMLElement && document.contains(back)) back.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="fr-sheet-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} className="fr-sheet" role={role} aria-modal="true" aria-labelledby={`${id}-t`} tabIndex={-1}>
        <div className="fr-sheet__header">
          <h2 id={`${id}-t`} className="fr-sheet__title">
            {title}
          </h2>
          <button type="button" className="kv-icon-btn fr-sheet__close" aria-label={t("common.close")} onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <div className="fr-sheet__body">{children}</div>
        {footer ? <div className="fr-sheet__footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export function ConfirmDialog({ title, body, confirmLabel, onConfirm, onCancel }: { title: string; body: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void }): JSX.Element {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Sheet
      title={title}
      onClose={onCancel}
      role="alertdialog"
      initialFocus={cancelRef as React.RefObject<HTMLElement>}
      footer={
        <>
          <button ref={cancelRef} type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="kv-btn kv-btn--primary fr-btn" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="fr-sheet__text">{body}</p>
    </Sheet>
  );
}

/** Scope-limited node picker (LLD §8.2): a button showing the node; opens a sheet with search over nodes under `under`. */
export function HierarchyNodePicker({
  label,
  value,
  under,
  onChange,
  disabled,
}: {
  label: string;
  value: HierarchyNode | null;
  /** root(s) of the search; the server only answers nodes within the caller's scope */
  under: string | null;
  onChange: (n: HierarchyNode) => void;
  disabled?: boolean;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [items, setItems] = useState<HierarchyNode[] | null>(null);
  const [failed, setFailed] = useState(false);
  const inputId = useId();
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    const term = q.trim();
    const h = window.setTimeout(() => {
      setFailed(false);
      fetchNodes({ ...(term.length >= 2 ? { q: term } : {}), ...(under ? { under } : {}), limit: 30 }).then(
        (r) => live && setItems(r.items),
        () => live && setFailed(true),
      );
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(h);
    };
  }, [open, q, under]);
  return (
    <>
      <button type="button" className="kv-btn kv-btn--secondary fr-btn fr-picker" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} disabled={disabled}>
        <span className="fr-picker__label">{label}</span>
        <span className="fr-picker__value">{nodeName(value, i18n.language, value?.nodePath ?? t("common.loading"))}</span>
      </button>
      {open ? (
        <Sheet title={label} onClose={() => setOpen(false)}>
          <label className="fr-field__label" htmlFor={inputId}>
            {t("picker.search")}
          </label>
          <input id={inputId} className="fr-input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("picker.search_placeholder")} autoComplete="off" />
          {failed ? <p className="fr-field__error">{t("common.network_error")}</p> : null}
          {items === null ? (
            <SkeletonBlock lines={3} />
          ) : items.length === 0 ? (
            <p className="fr-muted">{t("picker.none")}</p>
          ) : (
            <ul className="fr-picker__list">
              {items.map((n) => (
                <li key={n.nodePath}>
                  <button
                    type="button"
                    className="fr-picker__option"
                    aria-current={value?.nodePath === n.nodePath ? "true" : undefined}
                    onClick={() => {
                      onChange(n);
                      setOpen(false);
                    }}
                  >
                    <span>{nodeName(n, i18n.language, n.nodePath)}</span>
                    <span className="fr-muted">{t(`level.${n.level}`)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Sheet>
      ) : null}
    </>
  );
}

/** Hierarchy nodes for a set of paths (names in en/te), resolved lazily through the scope-limited picker endpoint. */
export function useNodeNames(paths: readonly string[]): Map<string, HierarchyNode> {
  const [names, setNames] = useState<Map<string, HierarchyNode>>(() => new Map());
  const key = [...new Set(paths)].sort().join("|");
  useEffect(() => {
    let live = true;
    const list = key ? key.split("|") : [];
    void Promise.all(list.map((p) => resolveNode(p).catch(() => null))).then((nodes) => {
      if (!live) return;
      const m = new Map<string, HierarchyNode>();
      nodes.forEach((n) => n && m.set(n.nodePath, n));
      setNames(m);
    });
    return () => {
      live = false;
    };
  }, [key]);
  return names;
}

/** "24 hours" / "3 days" / "45 minutes" for a rule window (LLD §10.6 rules.window_*). */
export function windowText(minutes: number | null | undefined, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (!minutes || minutes <= 0) return "";
  if (minutes % 1440 === 0 && minutes >= 2880) return t("rules.window_days", { count: minutes / 1440 });
  if (minutes % 60 === 0) return t("rules.window_hours", { count: minutes / 60 });
  return t("rules.window_minutes", { count: minutes });
}

export const WINDOWS = [7, 30, 90, 365] as const;

export function TimeWindowSelect({ value, onChange }: { value: number; onChange: (d: number) => void }): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="fr-select-wrap">
      <label className="fr-field__label" htmlFor={id}>
        {t("map.window")}
      </label>
      <select id={id} className="fr-input fr-select" value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {WINDOWS.map((d) => (
          <option key={d} value={d}>
            {t(`map.window_${d}d`)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** "Saved {{time}}" stamp for cached data. */
export function cachedNote(at: number | null, lang: string): string {
  return at ? formatTime(at, lang) : "";
}
