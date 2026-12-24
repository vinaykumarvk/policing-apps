import { useTranslation } from "react-i18next";
import type { IncidentData, IncidentView } from "./api";
import { when } from "./i18n";
import { ScoreCard } from "./Score";
import { Notes, Understanding, type Change } from "./Understanding";

const ORDER: readonly (keyof IncidentData)[] = ["place", "description", "vehicle", "weapon", "callerPhone", "callTakerNotes", "transcript"];

export function useCategoryLabel(): (c?: string) => string {
  const { t, i18n } = useTranslation();
  return (c) => (c ? (i18n.exists(`category.${c}`) ? t(`category.${c}`) : c) : t("field.not_known"));
}

/** Facts come as English words ("black motorcycle 4587"); known ones are shown in the officer's language. */
export function useWords(): (v: string) => string {
  const { t, i18n } = useTranslation();
  return (v) => v.split(" ").map((w) => (i18n.exists(`value.${w}`) ? t(`value.${w}`) : w)).join(" ");
}

export function placeText(p: IncidentData["place"], accuracy: (m: number) => string): string | null {
  if (!p?.text) return null;
  return p.accuracyM ? `${p.text} (${accuracy(p.accuracyM)})` : p.text;
}

/** Shows only what the server sent. A field withheld from this role is not mentioned; a missing one says "not known". */
export function IncidentDetail({ incident, busy, onChange }: { incident: IncidentView; busy: boolean; onChange: (c: Change) => Promise<boolean> }) {
  const { t } = useTranslation();
  const category = useCategoryLabel();
  const { data, withheld } = incident;
  const words = useWords();
  const text = (f: keyof IncidentData) =>
    f === "place" ? placeText(data.place, (metres) => t("field.accuracy", { metres })) : (f === "vehicle" || f === "weapon" ? (data[f] ? words(data[f]) : null) : ((data[f] as string | undefined) ?? null));
  return (
    <article className="r-card r-detail">
      <h2>{category(data.category)}</h2>
      <ScoreCard incident={incident} busy={busy} onChange={onChange} />
      {!!data.safetyWarning?.length && (
        <p className="r-warning" role="note">
          <strong>{t("field.safetyWarning")}:</strong> {data.safetyWarning.map((f) => t(`fact.${f}`)).join(", ")}
        </p>
      )}
      <dl className="r-facts">
        <div>
          <dt>{t("incidents.received")}</dt>
          <dd>{when(incident.receivedAt)}</dd>
        </div>
        {ORDER.filter((f) => !withheld.includes(f)).map((f) => (
          <div key={f}>
            <dt>{t(`field.${f}`)}</dt>
            <dd className={text(f) ? undefined : "r-muted"}>{text(f) ?? t("field.not_known")}</dd>
          </div>
        ))}
      </dl>
      <Understanding incident={incident} busy={busy} onChange={onChange} />
      <Notes incident={incident} busy={busy} onChange={onChange} />
    </article>
  );
}
