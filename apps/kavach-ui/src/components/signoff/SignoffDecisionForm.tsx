// CMP-029 SignoffDecisionForm (LLD FR-012 §9.2; UX SCR-010, VAL-012..015; AMB-17 / AMB-24).
//   - <fieldset><legend> with three native radios as cards; NONE checked initially (no nudge toward concur).
//   - MODIFY only for PATROL_RECOMMENDATION and LEGAL_SECTION_SUGGESTION, else disabled with signoff.modify_unavailable.
//   - Basis textarea (5 rows, 1rem, lang = UI language) with a polite counter updated after a 500 ms pause.
// State lives in SignoffDetail so a failed submit or a refetch never clears what the officer typed. The submit button
// is in the sticky action bar (SignoffDetail).
import { useEffect, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { AiOutput, Decision } from "../../api/signoff";
import { basisStats, isBasisValid } from "./basis";
import { isRankedPlan, patrolAreasOf, strengthChecks } from "./renderers/PatrolPlan";
import { sectionLabel, sectionsOf } from "./renderers/LegalSuggestion";

export const MODIFIABLE_TYPES = ["PATROL_RECOMMENDATION", "LEGAL_SECTION_SUGGESTION"];

export interface ModifyEdits {
  areas?: Array<{ officers: number; vehicles: number }>;
  keep?: boolean[];
}

export function initialEdits(item: AiOutput): ModifyEdits {
  if (item.outputType === "PATROL_RECOMMENDATION") return { areas: patrolAreasOf(item.payload).map((a) => ({ officers: a.officers, vehicles: a.vehicles })) };
  if (item.outputType === "LEGAL_SECTION_SUGGESTION") return { keep: sectionsOf(item.payload).map(() => true) };
  return {};
}

/** The modified payload and whether anything changed (VAL-014). */
export function buildModified(item: AiOutput, edits: ModifyEdits): { payload: Record<string, unknown>; changed: boolean; valid: boolean } {
  if (item.outputType === "PATROL_RECOMMENDATION" && edits.areas) {
    const areas = patrolAreasOf(item.payload);
    let changed = false;
    let valid = true;
    areas.forEach((a, i) => {
      const e = edits.areas?.[i];
      if (!e) return;
      if (!Number.isInteger(e.officers) || e.officers < 0 || e.officers > 50 || !Number.isInteger(e.vehicles) || e.vehicles < 0 || e.vehicles > 20) valid = false;
      if (e.officers !== a.officers || e.vehicles !== a.vehicles) changed = true;
    });
    if (isRankedPlan(item.payload)) {
      // LLD FR-014 §6: every area once, only officers / vehicles change, per-station totals within the strength snapshot
      if (strengthChecks(item.payload, edits.areas).some((c) => c.over)) valid = false;
      const payload = {
        areas: areas
          .map((a, i) => ({ rankNo: a.rankNo, beatOfficers: edits.areas?.[i]?.officers ?? a.officers, vehicles: edits.areas?.[i]?.vehicles ?? a.vehicles }))
          .sort((x, y) => x.rankNo - y.rankNo),
      };
      return { payload, changed, valid };
    }
    const original = Array.isArray(item.payload.areas) ? (item.payload.areas as Array<Record<string, unknown>>) : [];
    const legacy = original.map((a, i) => {
      const e = edits.areas?.[i];
      return e ? { ...a, officers: e.officers, vehicles: e.vehicles } : a;
    });
    return { payload: { ...item.payload, areas: legacy }, changed, valid };
  }
  if (item.outputType === "LEGAL_SECTION_SUGGESTION" && edits.keep) {
    const sections = sectionsOf(item.payload);
    const kept = sections.filter((_, i) => edits.keep?.[i] !== false);
    return { payload: { ...item.payload, sections: kept }, changed: kept.length !== sections.length, valid: kept.length > 0 };
  }
  return { payload: item.payload, changed: false, valid: false };
}

export interface DecisionFormProps {
  item: AiOutput;
  decision: Decision | null;
  onDecision: (d: Decision) => void;
  basis: string;
  onBasis: (v: string) => void;
  edits: ModifyEdits;
  onEdits: (e: ModifyEdits) => void;
  disabled: boolean;
  fieldError: { field: "decision" | "basis" | "modify"; message: string } | null;
  basisRef: RefObject<HTMLTextAreaElement>;
  decisionRef: RefObject<HTMLFieldSetElement>;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

export function SignoffDecisionForm(p: DecisionFormProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const [touched, setTouched] = useState(false);
  const modifiable = MODIFIABLE_TYPES.includes(p.item.outputType);
  const settled = useDebounced(p.basis, 500);
  const stats = basisStats(settled);
  const met = isBasisValid(settled);
  const basisError =
    p.fieldError?.field === "basis" ? p.fieldError.message : touched && p.basis.trim() !== "" && !isBasisValid(p.basis) ? t("errors.ai_signoff_basis_invalid") : null;

  const options: Array<{ value: Decision; label: string; hint: string; disabled: boolean }> = [
    { value: "CONCUR", label: t("signoff.concur"), hint: t("signoff.concur_hint"), disabled: false },
    { value: "MODIFY", label: t("signoff.modify"), hint: modifiable ? t("signoff.modify_hint") : t("signoff.modify_unavailable"), disabled: !modifiable },
    { value: "REJECT", label: t("signoff.reject"), hint: t("signoff.reject_hint"), disabled: false },
  ];

  return (
    <div className="signoff-form">
      <fieldset
        ref={p.decisionRef}
        className="signoff-decisions"
        disabled={p.disabled}
        tabIndex={-1}
        aria-describedby={p.fieldError?.field === "decision" ? "signoff-decision-error" : undefined}
      >
        <legend className="signoff-section__heading">{t("signoff.decision")}</legend>
        {options.map((o) => (
          <label
            key={o.value}
            className={`decision-card${p.decision === o.value ? " decision-card--selected" : ""}${o.value === "REJECT" ? " decision-card--reject" : ""}${o.disabled ? " decision-card--disabled" : ""}`}
          >
            <input
              type="radio"
              name="signoff-decision"
              value={o.value}
              className="decision-card__radio"
              checked={p.decision === o.value}
              disabled={o.disabled || p.disabled}
              onChange={() => p.onDecision(o.value)}
            />
            <span className="decision-card__text">
              <span className="decision-card__label">{o.label}</span>
              <span className="decision-card__hint">{o.hint}</span>
            </span>
          </label>
        ))}
        {p.fieldError?.field === "decision" ? (
          <p id="signoff-decision-error" className="signoff-field-error" role="alert">
            {p.fieldError.message}
          </p>
        ) : null}
      </fieldset>

      {p.decision === "MODIFY" && modifiable ? (
        <ModifyEditor item={p.item} edits={p.edits} onEdits={p.onEdits} disabled={p.disabled} error={p.fieldError?.field === "modify" ? p.fieldError.message : null} />
      ) : null}

      <div className="signoff-field">
        <label htmlFor="signoff-basis" className="signoff-field__label">
          {t("signoff.basis")}
        </label>
        <p id="signoff-basis-hint" className="signoff-field__hint">
          {t("signoff.basis_hint")}
        </p>
        <textarea
          id="signoff-basis"
          ref={p.basisRef}
          className="signoff-textarea"
          rows={5}
          lang={i18n.language}
          value={p.basis}
          maxLength={4000}
          disabled={p.disabled}
          aria-invalid={basisError ? true : undefined}
          aria-describedby={`signoff-basis-hint signoff-basis-counter${basisError ? " signoff-basis-error" : ""}`}
          onChange={(e) => p.onBasis(e.target.value)}
          onBlur={() => setTouched(true)}
        />
        <p id="signoff-basis-counter" className="signoff-field__counter" aria-live="polite">
          {t("signoff.basis_counter", { chars: stats.chars, words: stats.words })}
          {met ? ` ${t("signoff.basis_met")}` : ""}
        </p>
        {basisError ? (
          <p id="signoff-basis-error" className="signoff-field-error" role="alert">
            {basisError}
          </p>
        ) : null}
      </div>
      <p className="signoff-note">{t("signoff.permanent_note")}</p>
    </div>
  );
}

function ModifyEditor({ item, edits, onEdits, disabled, error }: { item: AiOutput; edits: ModifyEdits; onEdits: (e: ModifyEdits) => void; disabled: boolean; error: string | null }): JSX.Element {
  const { t } = useTranslation();
  if (item.outputType === "PATROL_RECOMMENDATION") {
    const areas = patrolAreasOf(item.payload);
    const checks = isRankedPlan(item.payload) ? strengthChecks(item.payload, edits.areas ?? []) : [];
    const set = (i: number, field: "officers" | "vehicles", raw: string) => {
      const next = (edits.areas ?? []).map((a) => ({ ...a }));
      const n = raw === "" ? NaN : Number(raw);
      next[i] = { ...(next[i] ?? { officers: 0, vehicles: 0 }), [field]: n };
      onEdits({ ...edits, areas: next });
    };
    return (
      <fieldset className="signoff-modify reco-modify" disabled={disabled}>
        <legend className="signoff-field__label">{t("signoff.modify_changes")}</legend>
        {areas.map((a, i) => (
          <div className="signoff-modify__row reco-modify__row" key={i} data-rank={a.rankNo}>
            <span className="signoff-modify__area reco-modify__area">{[t("reco.area_rank", { rank: a.rankNo }), a.station].filter(Boolean).join(" · ")}</span>
            <label className="signoff-modify__field">
              <span>{t("reco.officers")}</span>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                step={1}
                className="signoff-input"
                value={Number.isFinite(edits.areas?.[i]?.officers) ? String(edits.areas?.[i]?.officers) : ""}
                onChange={(e) => set(i, "officers", e.target.value)}
              />
            </label>
            <label className="signoff-modify__field">
              <span>{t("reco.vehicles")}</span>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                step={1}
                className="signoff-input"
                value={Number.isFinite(edits.areas?.[i]?.vehicles) ? String(edits.areas?.[i]?.vehicles) : ""}
                onChange={(e) => set(i, "vehicles", e.target.value)}
              />
            </label>
          </div>
        ))}
        {checks.length > 0 ? (
          <ul className="reco-modify__totals" aria-live="polite" data-testid="modify-totals">
            {checks.map((c) => (
              <li key={c.psCd} className={c.over ? "reco-modify__total--over" : undefined}>
                {c.over ? (
                  <span role="alert">
                    {t("reco.validation_strength", {
                      station: c.psCd,
                      requested: c.over === "beatOfficers" ? c.officers : c.vehicles,
                      available: c.over === "beatOfficers" ? c.availableOfficers : c.availableVehicles,
                    })}
                  </span>
                ) : (
                  t("reco.modify_totals", { station: c.psCd, officers: c.officers, availableOfficers: c.availableOfficers, vehicles: c.vehicles, availableVehicles: c.availableVehicles })
                )}
              </li>
            ))}
          </ul>
        ) : null}
        {error ? (
          <p className="signoff-field-error" role="alert">
            {error}
          </p>
        ) : null}
      </fieldset>
    );
  }
  const sections = sectionsOf(item.payload);
  return (
    <fieldset className="signoff-modify" disabled={disabled}>
      <legend className="signoff-field__label">{t("signoff.modify_changes")}</legend>
      {sections.map((s, i) => (
        <label className="signoff-check" key={i}>
          <input
            type="checkbox"
            checked={edits.keep?.[i] !== false}
            onChange={(e) => {
              const keep = sections.map((_, j) => edits.keep?.[j] !== false);
              keep[i] = e.target.checked;
              onEdits({ ...edits, keep });
            }}
          />
          <span>{t("signoff.modify_keep_section", { section: sectionLabel(s) })}</span>
        </label>
      ))}
      {error ? (
        <p className="signoff-field-error" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
