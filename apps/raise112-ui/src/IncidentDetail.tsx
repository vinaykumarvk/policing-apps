import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { IncidentData, IncidentView } from "./api";

const ORDER: readonly (keyof IncidentData)[] = ["place", "description", "vehicle", "weapon", "callerPhone", "callTakerNotes", "transcript"];

export function useCategoryLabel(): (c?: string) => string {
  const { t, i18n } = useTranslation();
  return (c) => (c ? (i18n.exists(`category.${c}`) ? t(`category.${c}`) : c) : t("field.not_known"));
}

export function placeText(p: IncidentData["place"], accuracy: (m: number) => string): string | null {
  if (!p?.text) return null;
  return p.accuracyM ? `${p.text} (${accuracy(p.accuracyM)})` : p.text;
}

/** Shows only what the server sent. A field withheld from this role is not mentioned; a missing one says "not known". */
export function IncidentDetail({ incident, busy, onPurpose }: { incident: IncidentView; busy: boolean; onPurpose: (purpose: string) => void }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const [purpose, setPurpose] = useState("");
  const { data, withheld } = incident;
  const text = (f: keyof IncidentData) =>
    f === "place" ? placeText(data.place, (metres) => t("field.accuracy", { metres })) : ((data[f] as string | undefined) ?? null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (purpose.trim().length >= 5) onPurpose(purpose.trim());
  };
  return (
    <article className="r-card r-detail">
      <h2>{category(data.category)}</h2>
      {data.safetyWarning && (
        <p className="r-warning" role="note">
          <strong>{t("field.safetyWarning")}:</strong> {data.safetyWarning}
        </p>
      )}
      <dl className="r-facts">
        <div>
          <dt>{t("incidents.received")}</dt>
          <dd>{new Date(incident.receivedAt).toLocaleString(i18n.language === "te" ? "te-IN" : "en-IN", { timeZone: "Asia/Kolkata" })}</dd>
        </div>
        {ORDER.filter((f) => !withheld.includes(f)).map((f) => (
          <div key={f}>
            <dt>{t(`field.${f}`)}</dt>
            <dd className={text(f) ? undefined : "r-muted"}>{text(f) ?? t("field.not_known")}</dd>
          </div>
        ))}
      </dl>
      {!withheld.includes("suspectLeads") && (
        <section>
          <h3>{t("field.suspectLeads")}</h3>
          <p className="r-warning">{t("leads.disclaimer")}</p>
          <p>{t("leads.count", { n: data.suspectLeads?.length ?? 0 })}</p>
        </section>
      )}
      {incident.purposeNeededFor.includes("suspectLeads") && (
        <form onSubmit={submit} className="r-form">
          <label htmlFor="purpose">{t("leads.purpose")}</label>
          <textarea id="purpose" name="purpose" rows={2} maxLength={300} value={purpose} onChange={(e) => setPurpose(e.target.value)} aria-describedby="purpose-hint" />
          <p id="purpose-hint" className="r-muted">{t("leads.purpose_hint")}</p>
          <button type="submit" className="r-btn r-btn--primary" disabled={busy || purpose.trim().length < 5}>
            {t("leads.show")}
          </button>
        </form>
      )}
    </article>
  );
}
