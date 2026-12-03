// SCR-004 results (UX handoff; LLD FR-006 §7; AC-UX-011, AT-FR006-E04): Results heading (focus target), description,
// answer (when a question was asked), objects grouped by category with confidence in words + %, text found, number
// plates (mono, break-all), AI caution, and the record (SHA-256 first 12 hex + Copy, model + time, "Analyse another
// image"). Every model-written string is rendered as text (it may echo text from the image itself).
import { forwardRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DetectedObject, ImageAnalysis } from "../../api/images";
import { intlLocale } from "../../i18n";

const CATEGORIES: ReadonlyArray<DetectedObject["category"]> = ["PERSON", "WEAPON", "VEHICLE", "DRUG_PACKET", "OTHER"];

export function confidenceLevel(c: number): "high" | "medium" | "low" {
  if (c >= 0.8) return "high";
  if (c >= 0.5) return "medium";
  return "low";
}

export interface ImageResultsProps {
  analysis: ImageAnalysis;
  /** language the analysis was requested in (lang attribute of model text) */
  language: string;
  onNew: () => void;
}

export const ImageResults = forwardRef<HTMLHeadingElement, ImageResultsProps>(function ImageResults({ analysis, language, onNew }, headingRef) {
  const { t, i18n } = useTranslation();
  const [copied, setCopied] = useState(false);
  const r = analysis.result;
  const objects = r.objects ?? [];
  const groups = CATEGORIES.map((cat) => ({ cat, items: objects.filter((o) => (CATEGORIES.includes(o.category) ? o.category : "OTHER") === cat) })).filter(
    (g) => g.items.length > 0,
  );
  const time = (() => {
    const d = new Date(analysis.createdAt);
    return Number.isNaN(d.getTime()) ? analysis.createdAt : new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: "medium", timeStyle: "short" }).format(d);
  })();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(analysis.sha256);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 3000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="kv-img-results" aria-labelledby="kv-img-results-title">
      <h2 id="kv-img-results-title" ref={headingRef} tabIndex={-1} className="kv-img-results__title">
        {t("image.results")}
      </h2>

      <div className="kv-img-block">
        <h3 className="kv-img-block__title">{t("image.description")}</h3>
        <p className="kv-img-block__text" lang={language}>
          {r.description}
        </p>
      </div>

      {analysis.question && r.answer ? (
        <div className="kv-img-block">
          <h3 className="kv-img-block__title">{t("image.answer")}</h3>
          <p className="kv-img-block__text" lang={language}>
            {r.answer}
          </p>
        </div>
      ) : null}

      <div className="kv-img-block">
        <h3 className="kv-img-block__title">{t("image.objects")}</h3>
        {groups.length === 0 ? (
          <p className="kv-img-block__none">{t("image.none_found")}</p>
        ) : (
          groups.map((g) => (
            <div key={g.cat} className="kv-img-group">
              <h4 className="kv-img-group__title">{t(`image.category.${g.cat}`)}</h4>
              <ul className="kv-img-list">
                {g.items.map((o, i) => (
                  <li key={`${o.label}-${i}`}>
                    <span lang={language}>{o.label}</span>
                    {typeof o.confidence === "number" ? (
                      <>
                        {" — "}
                        <span className="kv-img-conf">
                          {t("image.confidence", { level: t(`image.level.${confidenceLevel(o.confidence)}`), percent: Math.round(o.confidence * 100) })}
                        </span>
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </div>

      <div className="kv-img-block">
        <h3 className="kv-img-block__title">{t("image.text_found")}</h3>
        {(r.text ?? []).length === 0 ? (
          <p className="kv-img-block__none">{t("image.none_found")}</p>
        ) : (
          <ul className="kv-img-list">
            {r.text.map((x, i) => (
              <li key={i} className="kv-img-list__text">
                {x}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="kv-img-block">
        <h3 className="kv-img-block__title">{t("image.plates")}</h3>
        {(r.plates ?? []).length === 0 ? (
          <p className="kv-img-block__none">{t("image.none_found")}</p>
        ) : (
          <ul className="kv-img-list">
            {r.plates.map((x, i) => (
              <li key={i} className="kv-img-plate" lang="en">
                {x}
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="kv-img-caution">{t("image.ai_caution")}</p>

      <div className="kv-img-block kv-img-record">
        <h3 className="kv-img-block__title">{t("image.record")}</h3>
        <div className="kv-img-record__sha">
          <span>{t("image.sha256")}</span>
          <code className="kv-img-record__hash" title={analysis.sha256}>
            {analysis.sha256.slice(0, 12)}
          </code>
          <button type="button" className="kv-btn kv-btn--ghost" onClick={() => void copy()}>
            {t("image.copy_sha")}
          </button>
        </div>
        <p className="kv-img-block__text">{t("image.model", { model: analysis.visionModel, time })}</p>
        <span className="kv-q-sr" role="status" aria-live="polite">
          {copied ? t("image.sha_copied") : ""}
        </span>
        <button type="button" className="kv-btn kv-btn--secondary kv-img-record__new" onClick={onNew}>
          {t("image.new")}
        </button>
      </div>
    </section>
  );
});
