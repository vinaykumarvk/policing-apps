// PATROL_RECOMMENDATION renderer for SCR-010 (LLD FR-014 §8.2, §5.6 payload): summary line reco.summary, allocation
// table from payload.areas (rank, station, risk word + value, officers, vehicles, reasons), station totals 'x of y'
// from payload.stations (strength snapshot, synthetic). The MODIFY editor (SignoffDecisionForm) uses the helpers below:
// per-area officers / vehicles, live per-station totals, refused above strength, modifiedPayload =
// {areas: [{rankNo, beatOfficers, vehicles}]} for every area (the shape validatePatrolModify accepts, LLD §6).
// Payload values are data, rendered as text only.
import { useTranslation } from "react-i18next";
import type { Reason } from "../../../api/recommendations";
import { AllocationTable, StationTotals, stationRows, type AreaRow } from "../../recommendations/AllocationParts";
import { list, obj, text, type RendererProps } from "./shared";

export interface PatrolArea {
  rankNo: number;
  label: string;
  station: string;
  psCd: string;
  risk: number;
  officers: number;
  vehicles: number;
  reasons: Reason[];
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

/** Areas of a patrol payload (FR-014 shape; earlier stub payloads with areaName / stationName / officers still read). */
export function patrolAreasOf(payload: Record<string, unknown>): PatrolArea[] {
  return list(payload.areas).map((a, i) => {
    const o = obj(a);
    const rankNo = Number.isInteger(o.rankNo) ? (o.rankNo as number) : i + 1;
    return {
      rankNo,
      label: text(o.areaName ?? o.areaId) || String(rankNo),
      station: text(o.psCd ?? o.stationName ?? o.station),
      psCd: text(o.psCd ?? o.stationName ?? o.station),
      risk: num(o.predictedRisk ?? o.risk),
      officers: num(o.beatOfficers ?? o.officers),
      vehicles: num(o.vehicles),
      reasons: Array.isArray(o.reasons) ? (o.reasons as Reason[]) : [],
    };
  });
}

/** true when the payload carries FR-014 areas (rankNo on each) — the MODIFY payload then is {areas:[{rankNo,…}]}. */
export function isRankedPlan(payload: Record<string, unknown>): boolean {
  const areas = list(payload.areas);
  return areas.length > 0 && areas.every((a) => Number.isInteger(obj(a).rankNo));
}

export interface StrengthCheck {
  psCd: string;
  officers: number;
  vehicles: number;
  availableOfficers: number;
  availableVehicles: number;
  over: "beatOfficers" | "vehicles" | null;
}

/** Per-station totals of edited values against payload.stations (station absent → 0 available, LLD §6 step 4). */
export function strengthChecks(payload: Record<string, unknown>, values: Array<{ officers: number; vehicles: number }>): StrengthCheck[] {
  const areas = patrolAreasOf(payload);
  const snap = new Map(list(payload.stations).map((s) => [text(obj(s).psCd), obj(s)]));
  const sums = new Map<string, { o: number; v: number }>();
  areas.forEach((a, i) => {
    const s = sums.get(a.psCd) ?? { o: 0, v: 0 };
    s.o += Number.isFinite(values[i]?.officers) ? values[i].officers : 0;
    s.v += Number.isFinite(values[i]?.vehicles) ? values[i].vehicles : 0;
    sums.set(a.psCd, s);
  });
  return [...sums.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([psCd, s]) => {
      const st = snap.get(psCd) ?? {};
      const ao = num(st.availableOfficers);
      const av = num(st.availableVehicles);
      return { psCd, officers: s.o, vehicles: s.v, availableOfficers: ao, availableVehicles: av, over: s.o > ao ? "beatOfficers" : s.v > av ? "vehicles" : null };
    });
}

export function PatrolPlan({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  const areas = patrolAreasOf(payload);
  const rows: AreaRow[] = areas.map((a) => ({ rankNo: a.rankNo, psCd: a.psCd, predictedRisk: a.risk, beatOfficers: a.officers, vehicles: a.vehicles, reasons: a.reasons }));
  const stations = list(payload.stations).map((s) => obj(s));
  return (
    <div className="signoff-renderer">
      <p className="signoff-renderer__heading">{patrolSummaryText(t, payload)}</p>
      {areas.length > 0 ? <AllocationTable areas={rows} /> : null}
      {stations.length > 0 ? <StationTotals stations={stationRows(rows, stations)} /> : null}
    </div>
  );
}

function patrolSummaryText(t: (k: string, o?: Record<string, unknown>) => string, payload: Record<string, unknown>): string {
  const shift = text(payload.shift);
  return t("reco.summary", {
    n: patrolAreasOf(payload).length,
    district: text(payload.districtName ?? payload.district ?? payload.districtPath),
    shift: ["MORNING", "EVENING", "NIGHT"].includes(shift) ? t(`reco.shift.${shift}`) : shift,
    date: text(payload.shiftDate),
  });
}

export function patrolSummary(payload: Record<string, unknown>): string {
  const areas = patrolAreasOf(payload);
  return [text(payload.districtName ?? payload.district ?? payload.districtPath), text(payload.shift), text(payload.shiftDate), areas.length ? `${areas.length}` : ""]
    .filter(Boolean)
    .join(" · ");
}
