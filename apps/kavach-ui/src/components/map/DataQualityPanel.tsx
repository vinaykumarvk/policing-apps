// CMP-020 DataQualityPanel (SCR-005; §5 row 5): a chip-button that loads GET /map/data-quality on open and states how
// many FIRs have no location (never shown) and how many sit at their police station.
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DataQuality } from "../../api/map";

export function DataQualityPanel({
  load,
  initiallyOpen,
}: {
  load: () => Promise<DataQuality>;
  initiallyOpen?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ kind: "idle" | "loading" | "error" } | { kind: "ready"; dq: DataQuality }>({ kind: "idle" });
  const fetchIt = () => {
    setState({ kind: "loading" });
    load().then(
      (dq) => setState({ kind: "ready", dq }),
      () => setState({ kind: "error" }),
    );
  };
  useEffect(() => {
    if (initiallyOpen) {
      setOpen(true);
      fetchIt();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="data-quality">
      <button
        type="button"
        className="fr-chip-btn"
        aria-expanded={open}
        aria-controls={`${id}-p`}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && state.kind !== "ready") fetchIt();
        }}
      >
        {t("map.data_quality")}
      </button>
      <div id={`${id}-p`} className="data-quality__body" hidden={!open} role="status">
        {state.kind === "loading" ? t("common.loading") : null}
        {state.kind === "error" ? t("map.layer_error") : null}
        {state.kind === "ready" ? t("map.data_quality_body", { none: state.dq.counts.NONE, station: state.dq.counts.STATION }) : null}
      </div>
    </div>
  );
}
