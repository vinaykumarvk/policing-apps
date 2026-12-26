import { useTranslation } from "react-i18next";
import type { IncidentData, IncidentView } from "./api";
import { when } from "./i18n";
import { ScoreCard } from "./Score";
import { Speech } from "./Speech";
import { Notes, Understanding, type Change } from "./Understanding";
import type { ScreenName } from "./views/Screen";

const ORDER: readonly (keyof IncidentData)[] = ["place", "description", "vehicle", "weapon", "callerPhone", "callTakerNotes", "transcript"];

export function useCategoryLabel(): (c?: string) => string {
  const { t, i18n } = useTranslation();
  return (c) => (c ? (i18n.exists(`category.${c}`) ? t(`category.${c}`) : c) : t("field.not_known"));
}

/** Facts come as English words ("black motorcycle 4587"); known ones are shown in the officer's language. */
export function useWords(): (v: string) => string {
  const { t, i18n } = useTranslation();
  return (v) => v.replace(/[^\s,]+/g, (w) => (i18n.exists(`value.${w}`) ? t(`value.${w}`) : w));
}

export function placeText(p: IncidentData["place"], accuracy: (m: number) => string): string | null {
  if (!p?.text) return null;
  return p.accuracyM ? `${p.text} (${accuracy(p.accuracyM)})` : p.text;
}

/** Shows only what the server sent. A field withheld from this role is not mentioned; a missing one says "not known". */
/** `under`: it stands under the head of that screen, which already says what, how serious and which danger. */
export function IncidentDetail({ incident, busy, onChange, under }: { incident: IncidentView; busy: boolean; onChange: (c: Change) => Promise<boolean>; under?: ScreenName }) {
  const { t } = useTranslation();
  const category = useCategoryLabel();
  const { data, withheld } = incident;
  const words = useWords();
  const text = (f: keyof IncidentData) =>
    f === "place" ? placeText(data.place, (metres) => t("field.accuracy", { metres })) : (f === "vehicle" || f === "weapon" ? (data[f] ? words(data[f]) : null) : ((data[f] as string | undefined) ?? null));
  const score = <ScoreCard key="score" incident={incident} busy={busy} onChange={onChange} />;
  const understood = <Understanding key="understood" incident={incident} busy={busy} onChange={onChange} />;
  return (
    <article className="r-card r-detail">
      <h2>{under ? t("call.title") : category(data.category)}</h2>
      {!withheld.includes("speech") && <Speech incident={incident} />}
      {/* a call taker's work is to check what was understood while the caller is on the line */}
      {under === "call_taker" ? understood : score}
      {!under && !!data.safetyWarning?.length && (
        <p className="r-warning" role="note">
          <strong>{t("field.safetyWarning")}:</strong> {data.safetyWarning.map((f) => t(`fact.${f}`)).join(", ")}
        </p>
      )}
      <dl className="r-facts">
        <div>
          <dt>{t("incidents.received")}</dt>
          <dd>{when(incident.receivedAt)}</dd>
        </div>
        {ORDER.filter((f) => !withheld.includes(f) && !(f === "transcript" && data.speech)).map((f) => (
          <div key={f}>
            <dt>{t(`field.${f}`)}</dt>
            <dd className={text(f) ? undefined : "r-muted"}>{text(f) ?? t("field.not_known")}</dd>
          </div>
        ))}
      </dl>
      {under === "call_taker" ? score : understood}
      <Notes incident={incident} busy={busy} onChange={onChange} />
    </article>
  );
}
