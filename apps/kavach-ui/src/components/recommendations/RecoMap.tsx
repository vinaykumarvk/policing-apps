// SCR-011 map of numbered priority cells (CMP-014 MapCanvas, variant recommendation-cells; LLD FR-014 §8.1). Loaded on
// demand (MapLibre stays out of the first bundle); the list view in Recommendations.tsx shows the same areas as text.
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { MapCanvas } from "../map/MapCanvas";
import type { Feature } from "../../api/map";
import type { RecommendationArea } from "../../api/recommendations";
import { useReducedMotion } from "../fr011/common";
import "../../styles/map.css";

const VISIBLE = new Set(["grid", "boundaries"]);

function bboxOf(areas: RecommendationArea[]): [number, number, number, number] | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const a of areas) {
    const ring = (a.cellGeom?.coordinates as number[][][] | undefined)?.[0] ?? [];
    for (const p of ring) {
      if (!Array.isArray(p) || p.length < 2) continue;
      x0 = Math.min(x0, p[0]);
      y0 = Math.min(y0, p[1]);
      x1 = Math.max(x1, p[0]);
      y1 = Math.max(y1, p[1]);
    }
  }
  return Number.isFinite(x0) ? [x0 - 0.02, y0 - 0.02, x1 + 0.02, y1 + 0.02] : null;
}

export default function RecoMap({ areas }: { areas: RecommendationArea[] }): JSX.Element {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const data = useMemo(() => {
    const grid: Feature[] = areas
      .filter((a) => a.cellGeom)
      .map((a) => ({ type: "Feature", geometry: a.cellGeom, properties: { rank: a.rankNo, count: Math.round(a.predictedRisk * 100) } }));
    return { incidents: [], heat: [], hotspots: [], grid };
  }, [areas]);
  const bbox = useMemo(() => bboxOf(areas), [areas]);
  return (
    <div className="reco-map">
      <MapCanvas regionLabel={t("reco.map_region")} data={data} visible={VISIBLE} bbox={bbox} reducedMotion={reducedMotion} onPick={() => undefined} />
      <p className="fr-muted reco-map__attribution">{t("map.attribution")}</p>
    </div>
  );
}
