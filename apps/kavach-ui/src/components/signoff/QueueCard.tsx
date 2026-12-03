// SCR-009 queue card (LLD FR-012 §9.1): ONE <a> to #/signoff/<app>/<id> (≥ 2.75rem) with type badge, app badge,
// summary, area, requester + relative time, SlaCountdown and the view-only reason from isSignableBy. View-only cards
// are muted. Also exports the small shared pieces (badges, countdown, time formatting) used by SignoffDetail.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { intlLocale } from "../../i18n";
import type { AiOutput } from "../../api/signoff";
import { summaryOf } from "./OutputRenderer";
import type { IneligibleReason } from "@puda/ai-signoff/eligibility";

export function typeLabel(t: (k: string, o?: Record<string, unknown>) => string, outputType: string): string {
  return t(`output_type.${outputType}`, { defaultValue: outputType });
}

export function TypeBadge({ outputType }: { outputType: string }): JSX.Element {
  const { t } = useTranslation();
  return <span className="signoff-badge signoff-badge--type">{typeLabel(t, outputType)}</span>;
}

export function AppBadge({ app }: { app: string }): JSX.Element {
  const { t } = useTranslation();
  return <span className="signoff-badge signoff-badge--app">{t(`queue.app.${app}`, { defaultValue: app })}</span>;
}

/** "2 hr 5 min" in the UI language (Intl unit formatting). */
export function formatDuration(ms: number, language: string): string {
  const locale = intlLocale(language);
  const totalMin = Math.max(1, Math.ceil(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const fmt = (n: number, unit: "hour" | "minute") => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short" }).format(n);
  if (h === 0) return fmt(m, "minute");
  return m === 0 ? fmt(h, "hour") : `${fmt(h, "hour")} ${fmt(m, "minute")}`;
}

export function formatRelative(iso: string, language: string, now: Date): string {
  const d = new Date(iso).getTime();
  if (Number.isNaN(d)) return "";
  const rtf = new Intl.RelativeTimeFormat(intlLocale(language), { numeric: "auto" });
  const diffMin = Math.round((d - now.getTime()) / 60000);
  if (Math.abs(diffMin) < 60) return rtf.format(diffMin, "minute");
  const diffH = Math.round(diffMin / 60);
  if (Math.abs(diffH) < 48) return rtf.format(diffH, "hour");
  return rtf.format(Math.round(diffH / 24), "day");
}

/** Ticks once a minute (UX: countdown text updates once a minute). */
export function useMinuteClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

/** CMP-036 SlaCountdown: expiry countdown; < 1 h uses the warning colour; announced only below 15 min. */
export function SlaCountdown({ expiresAt, now }: { expiresAt: string; now: Date }): JSX.Element {
  const { t, i18n } = useTranslation();
  const left = new Date(expiresAt).getTime() - now.getTime();
  if (!(left > 0)) return <span className="signoff-countdown signoff-countdown--expired">{t("queue.expired")}</span>;
  const urgent = left < 3600000;
  return (
    <span className={`signoff-countdown${urgent ? " signoff-countdown--urgent" : ""}`} {...(left < 900000 ? { role: "timer", "aria-live": "polite" as const } : {})}>
      {t("queue.expires_in", { time: formatDuration(left, i18n.language) })}
    </span>
  );
}

export function reasonText(t: (k: string, o?: Record<string, unknown>) => string, reason: IneligibleReason | null, minRankLevel: number | undefined): string | null {
  if (reason === "OWN_REQUEST") return t("queue.own_request");
  if (reason === "RANK") return t("queue.rank_view_only", { rank: t(`rank.${minRankLevel ?? 1}`) });
  if (reason === "OUT_OF_SCOPE" || reason === "NO_POSTING") return t("signoff.not_eligible");
  return null;
}

export function QueueCard({ item, reason, now, selected }: { item: AiOutput; reason: IneligibleReason | null; now: Date; selected: boolean }): JSX.Element {
  const { t, i18n } = useTranslation();
  const viewOnly = reasonText(t, reason, item.minRankLevel);
  const summary = summaryOf(item.outputType, item.payload);
  return (
    <a
      href={`#/signoff/${item.app}/${item.outputId}`}
      className={`queue-card${viewOnly ? " queue-card--view-only" : ""}${selected ? " queue-card--selected" : ""}`}
      aria-current={selected ? "true" : undefined}
      data-output-id={item.outputId}
    >
      <span className="queue-card__badges">
        <TypeBadge outputType={item.outputType} />
        <AppBadge app={item.app} />
      </span>
      {summary ? <span className="queue-card__summary">{summary}</span> : null}
      <span className="queue-card__area">{item.nodePath}</span>
      <span className="queue-card__meta">{t("queue.requested_by", { name: item.requestedBy, relative: formatRelative(item.createdAt, i18n.language, now) })}</span>
      {item.expiresAt ? <SlaCountdown expiresAt={item.expiresAt} now={now} /> : null}
      {viewOnly ? <span className="queue-card__reason">{viewOnly}</span> : null}
    </a>
  );
}
