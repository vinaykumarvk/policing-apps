// CMP-015 LayerToggleGroup (SCR-005): one <button aria-pressed> per layer; per-layer 'Loading' text, or the error with a
// Retry for that layer only (other layers unaffected).
import { useTranslation } from "react-i18next";
import { LAYER_IDS, type LayerId } from "../../api/map";

export type LayerState = "idle" | "loading" | "ready" | "error";

export function LayerToggleGroup({
  active,
  states,
  onToggle,
  onRetry,
}: {
  active: ReadonlySet<string>;
  states: Partial<Record<LayerId, LayerState>>;
  onToggle: (id: LayerId) => void;
  onRetry: (id: LayerId) => void;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <ul className="layer-toggles" aria-label={t("map.layers")}>
      {LAYER_IDS.map((id) => {
        const on = active.has(id);
        const st = states[id];
        return (
          <li key={id} className="layer-toggles__item">
            <button type="button" className="layer-toggle" aria-pressed={on} data-layer={id} onClick={() => onToggle(id)}>
              <span className={`layer-toggle__box${on ? " layer-toggle__box--on" : ""}`} aria-hidden="true">
                {on ? "✓" : ""}
              </span>
              <span>{t(`map.layer_${id}`)}</span>
            </button>
            {on && st === "loading" ? (
              <span className="layer-toggles__status" role="status">
                {t("map.layer_loading")}
              </span>
            ) : null}
            {on && st === "error" ? (
              <span className="layer-toggles__status layer-toggles__status--error">
                {t("map.layer_error")}{" "}
                <button type="button" className="fr-link-btn" onClick={() => onRetry(id)}>
                  {t("common.retry")}
                </button>
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
