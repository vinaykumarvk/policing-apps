// SCR-006 rule form (LLD FR-011 §10.2): Name; Area (scope-limited picker; fixed when editing); Crime heads (fieldset of
// checkboxes with a search filter, top-level heads first); Within (number + unit → minutes); Threshold; Rule is on
// (role=switch); preview sentence (aria-live polite, 500 ms debounce). Client validation VAL-006..009 with an error
// summary linking to the fields; server ALERT_RULE_AREA_OUTSIDE_NODE / OUT_OF_SCOPE / FORBIDDEN map to the Area field.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NetworkError } from "../../auth/session";
import type { AlertRule, AlertRuleInput } from "../../api/alerts";
import type { CrimeHead } from "../../api/crimeHeads";
import { nodeName, type HierarchyNode } from "../../api/hierarchy";
import { HierarchyNodePicker, Sheet, windowText } from "./common";

type Unit = "minutes" | "hours" | "days";
const FACTOR: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };

function splitWindow(minutes: number): { n: string; unit: Unit } {
  if (minutes % 1440 === 0 && minutes >= 2880) return { n: String(minutes / 1440), unit: "days" };
  if (minutes % 60 === 0) return { n: String(minutes / 60), unit: "hours" };
  return { n: String(minutes), unit: "minutes" };
}

export interface RuleFormProps {
  rule: AlertRule | null;
  heads: CrimeHead[];
  defaultNode: HierarchyNode | null;
  ruleNode: HierarchyNode | null;
  online: boolean;
  onCancel: () => void;
  /** throws an error with `code` on a server refusal */
  onSave: (input: AlertRuleInput) => Promise<void>;
}

type FieldId = "name" | "area" | "heads" | "window" | "threshold";

export function RuleForm({ rule, heads, defaultNode, ruleNode, online, onCancel, onSave }: RuleFormProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const [name, setName] = useState(rule?.name ?? "");
  const [node, setNode] = useState<HierarchyNode | null>(rule ? ruleNode : defaultNode);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(rule?.crimeHeads ?? []));
  const [search, setSearch] = useState("");
  const init = splitWindow(rule?.windowMinutes ?? 1440);
  const [winN, setWinN] = useState(init.n);
  const [unit, setUnit] = useState<Unit>(init.unit);
  const [threshold, setThreshold] = useState(String(rule?.threshold ?? 5));
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [errors, setErrors] = useState<Partial<Record<FieldId, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState("");
  const summaryRef = useRef<HTMLDivElement>(null);

  const ordered = useMemo(
    () => [...heads].sort((a, b) => Number(!!a.parentCode) - Number(!!b.parentCode) || a.code.localeCompare(b.code)),
    [heads],
  );
  const visibleHeads = ordered.filter((h) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return h.code.toLowerCase().includes(q) || h.nameEn.toLowerCase().includes(q) || h.nameTe.includes(search.trim());
  });
  const headLabel = (code: string) => {
    const h = heads.find((x) => x.code === code);
    return h ? (i18n.language === "te" ? h.nameTe || h.nameEn : h.nameEn) : code;
  };
  const minutes = Number(winN) * FACTOR[unit];

  const validate = (): Partial<Record<FieldId, string>> => {
    const e: Partial<Record<FieldId, string>> = {};
    const nm = name.trim();
    if (nm.length < 3 || nm.length > 200) e.name = t("rules.validation_name");
    if (!node) e.area = t("rules.validation_area");
    if (selected.size === 0) e.heads = t("rules.validation_crime_heads");
    if (!/^\d+$/.test(winN) || !(minutes >= 15 && minutes <= 43200)) e.window = t("rules.validation_window");
    if (!/^\d+$/.test(threshold) || Number(threshold) < 1) e.threshold = t("rules.validation_threshold");
    return e;
  };

  useEffect(() => {
    const h = window.setTimeout(() => {
      const ok = node && selected.size > 0 && Number(threshold) >= 1 && minutes >= 15;
      setPreview(
        ok
          ? t("rules.preview", {
              threshold,
              crimeHeads: [...selected].map(headLabel).join(", "),
              area: nodeName(node, i18n.language, node?.nodePath ?? ""),
              window: windowText(minutes, t),
            })
          : "",
      );
    }, 500);
    return () => window.clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node, selected, threshold, minutes, i18n.language]);

  const submit = async () => {
    const e = validate();
    setErrors(e);
    setFormError(null);
    if (Object.keys(e).length > 0) {
      window.setTimeout(() => summaryRef.current?.focus(), 0);
      return;
    }
    setSaving(true);
    try {
      await onSave({ name: name.trim(), nodePath: node!.nodePath, crimeHeads: [...selected], windowMinutes: minutes, threshold: Number(threshold), enabled });
    } catch (err) {
      const code = err instanceof NetworkError ? "NETWORK_ERROR" : (err as { code?: string }).code ?? "";
      if (code === "ALERT_RULE_AREA_OUTSIDE_NODE" || code === "OUT_OF_SCOPE" || code === "FORBIDDEN") {
        setErrors({ area: t(`errors.${code.toLowerCase()}`) });
        window.setTimeout(() => summaryRef.current?.focus(), 0);
      } else if (code === "NETWORK_ERROR") {
        setFormError(t("common.network_error"));
      } else {
        setFormError(i18n.exists(`errors.${code.toLowerCase()}`) ? t(`errors.${code.toLowerCase()}`, { requestId: "", seconds: "" }) : t("errors.internal_error", { requestId: "" }));
      }
    } finally {
      setSaving(false);
    }
  };

  const errorList = Object.entries(errors) as Array<[FieldId, string]>;
  const fieldId = (f: FieldId) => `rule-${f}`;

  return (
    <Sheet
      title={t(rule ? "rules.form_title_edit" : "rules.form_title_new")}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="kv-btn kv-btn--primary fr-btn" onClick={() => void submit()} disabled={saving || !online}>
            {t("rules.save")}
          </button>
        </>
      }
    >
      <form
        className="rule-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {errorList.length > 0 ? (
          <div ref={summaryRef} className="fr-error-summary" role="alert" tabIndex={-1}>
            <p className="fr-error-summary__title">{t("rules.error_summary", { count: errorList.length })}</p>
            <ul>
              {errorList.map(([f, msg]) => (
                <li key={f}>
                  <a
                    href={`#${fieldId(f)}`}
                    onClick={(e) => {
                      e.preventDefault();
                      document.getElementById(fieldId(f))?.focus();
                    }}
                  >
                    {msg}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {formError ? (
          <p className="fr-error" role="alert">
            {formError}
          </p>
        ) : null}

        <div className="fr-field">
          <label className="fr-field__label" htmlFor={fieldId("name")}>
            {t("rules.name")}
          </label>
          <input
            id={fieldId("name")}
            className="fr-input"
            value={name}
            maxLength={200}
            autoComplete="off"
            aria-invalid={!!errors.name}
            aria-describedby={errors.name ? `${fieldId("name")}-e` : undefined}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => setErrors((x) => ({ ...x, name: name.trim().length < 3 || name.trim().length > 200 ? t("rules.validation_name") : undefined }))}
          />
          {errors.name ? (
            <p id={`${fieldId("name")}-e`} className="fr-field__error">
              {errors.name}
            </p>
          ) : null}
        </div>

        <div className="fr-field" id={fieldId("area")} tabIndex={-1}>
          <p className="fr-field__label">{t("rules.area")}</p>
          <HierarchyNodePicker label={t("rules.area")} value={node} under={null} onChange={setNode} disabled={!!rule} />
          <p className="fr-muted">{t("rules.area_hint")}</p>
          {errors.area ? <p className="fr-field__error">{errors.area}</p> : null}
        </div>

        <fieldset className="fr-field fr-fieldset" id={fieldId("heads")} tabIndex={-1} aria-invalid={!!errors.heads}>
          <legend className="fr-field__label">{t("rules.crime_heads")}</legend>
          <label className="sr-only" htmlFor="rule-heads-search">
            {t("rules.crime_heads_search")}
          </label>
          <input id="rule-heads-search" className="fr-input" type="search" value={search} placeholder={t("rules.crime_heads_search")} onChange={(e) => setSearch(e.target.value)} autoComplete="off" />
          <div className="rule-form__heads">
            {visibleHeads.map((h) => (
              <label key={h.code} className={`fr-check${h.parentCode ? " fr-check--child" : ""}`}>
                <input
                  type="checkbox"
                  checked={selected.has(h.code)}
                  onChange={(e) =>
                    setSelected((s) => {
                      const n = new Set(s);
                      if (e.target.checked) n.add(h.code);
                      else n.delete(h.code);
                      return n;
                    })
                  }
                />
                <span>{i18n.language === "te" ? h.nameTe || h.nameEn : h.nameEn}</span>
              </label>
            ))}
          </div>
          {errors.heads ? <p className="fr-field__error">{errors.heads}</p> : null}
        </fieldset>

        <div className="rule-form__row">
          <div className="fr-field">
            <label className="fr-field__label" htmlFor={fieldId("window")}>
              {t("rules.window")}
            </label>
            <div className="rule-form__window">
              <input
                id={fieldId("window")}
                className="fr-input"
                type="number"
                inputMode="numeric"
                min={1}
                value={winN}
                aria-invalid={!!errors.window}
                onChange={(e) => setWinN(e.target.value)}
                onBlur={() => setErrors((x) => ({ ...x, window: !(minutes >= 15 && minutes <= 43200) ? t("rules.validation_window") : undefined }))}
              />
              <label className="sr-only" htmlFor="rule-window-unit">
                {t("rules.window_unit")}
              </label>
              <select id="rule-window-unit" className="fr-input fr-select" value={unit} onChange={(e) => setUnit(e.target.value as Unit)}>
                <option value="minutes">{t("rules.unit_minutes")}</option>
                <option value="hours">{t("rules.unit_hours")}</option>
                <option value="days">{t("rules.unit_days")}</option>
              </select>
            </div>
            {errors.window ? <p className="fr-field__error">{errors.window}</p> : null}
          </div>
          <div className="fr-field">
            <label className="fr-field__label" htmlFor={fieldId("threshold")}>
              {t("rules.threshold")}
            </label>
            <input
              id={fieldId("threshold")}
              className="fr-input"
              type="number"
              inputMode="numeric"
              min={1}
              value={threshold}
              aria-invalid={!!errors.threshold}
              onChange={(e) => setThreshold(e.target.value)}
              onBlur={() => setErrors((x) => ({ ...x, threshold: !/^\d+$/.test(threshold) || Number(threshold) < 1 ? t("rules.validation_threshold") : undefined }))}
            />
            {errors.threshold ? <p className="fr-field__error">{errors.threshold}</p> : null}
          </div>
        </div>

        <button type="button" role="switch" aria-checked={enabled} className="fr-switch" onClick={() => setEnabled((v) => !v)}>
          <span className={`fr-switch__track${enabled ? " fr-switch__track--on" : ""}`} aria-hidden="true" />
          <span>{t("rules.enabled")}</span>
        </button>

        <p className="rule-form__preview" aria-live="polite">
          {preview}
        </p>
      </form>
    </Sheet>
  );
}
