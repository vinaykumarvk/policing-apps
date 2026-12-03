// kavach MODIFY validators (LLD FR-012 D-5, §5.4; LLD FR-014 §6, D-11; UX Q-009). kavach-api registers exactly one:
// PATROL_RECOMMENDATION — the signer may change officers and vehicles per area, within the station strengths recorded in
// the output payload; areas, ranks and cells cannot change. Runs inside the sign-off transaction (signOffAndApply);
// a refusal writes nothing. The stored modified_payload is exactly the validated object, areas sorted by rankNo.
import type { ModifyValidator } from "@puda/ai-signoff";
import { signoffError } from "@puda/ai-signoff";

interface AreaPatch {
  rankNo: number;
  beatOfficers: number;
  vehicles: number;
}

function intIn(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

/** §6 step 1: `{ areas: [{ rankNo ≥ 1, beatOfficers 0..50, vehicles 0..20 }] }`, no other keys. */
function parsePatch(mp: object): AreaPatch[] {
  const o = mp as Record<string, unknown>;
  const bad = () => signoffError("VALIDATION_ERROR", "modifiedPayload must be { areas: [{ rankNo, beatOfficers, vehicles }] }");
  if (Object.keys(o).length !== 1 || !Array.isArray(o.areas) || o.areas.length === 0 || o.areas.length > 200) throw bad();
  return o.areas.map((a: unknown) => {
    if (!a || typeof a !== "object" || Array.isArray(a)) throw bad();
    const x = a as Record<string, unknown>;
    if (Object.keys(x).sort().join(",") !== "beatOfficers,rankNo,vehicles") throw bad();
    if (!intIn(x.rankNo, 1, 10_000) || !intIn(x.beatOfficers, 0, 50) || !intIn(x.vehicles, 0, 20)) throw bad();
    return { rankNo: x.rankNo, beatOfficers: x.beatOfficers, vehicles: x.vehicles };
  });
}

interface PayloadArea {
  rankNo: number;
  psCd: string;
  beatOfficers: number;
  vehicles: number;
}

function payloadAreas(payload: object): PayloadArea[] {
  const areas = (payload as { areas?: unknown }).areas;
  if (!Array.isArray(areas)) return [];
  return areas
    .filter((a): a is Record<string, unknown> => !!a && typeof a === "object")
    .map((a) => ({ rankNo: Number(a.rankNo), psCd: String(a.psCd ?? ""), beatOfficers: Number(a.beatOfficers ?? 0), vehicles: Number(a.vehicles ?? 0) }));
}

/** payload.stations: `{ [psCd]: { availableOfficers, availableVehicles } }` or an array of `{ psCd, … }` (snapshot). */
function stationOf(payload: object, psCd: string): { availableOfficers: number; availableVehicles: number } {
  const st = (payload as { stations?: unknown }).stations;
  let s: Record<string, unknown> | undefined;
  if (Array.isArray(st)) s = st.find((x) => x && typeof x === "object" && (x as Record<string, unknown>).psCd === psCd) as Record<string, unknown> | undefined;
  else if (st && typeof st === "object" && Object.prototype.hasOwnProperty.call(st, psCd)) s = (st as Record<string, Record<string, unknown>>)[psCd];
  return { availableOfficers: Number(s?.availableOfficers ?? 0) || 0, availableVehicles: Number(s?.availableVehicles ?? 0) || 0 };
}

export const validatePatrolModify: ModifyValidator = async (client, output, mp) => {
  const patch = parsePatch(mp);
  // §6 step 2: the output must back a kavach.recommendation (server defect otherwise)
  const rec = await client.query("SELECT 1 FROM kavach.recommendation WHERE output_id = $1::uuid", [output.outputId]);
  if (rec.rowCount === 0) throw signoffError("INTERNAL_ERROR", "patrol output without a recommendation");
  // step 3: each payload area exactly once
  const original = payloadAreas(output.payload);
  const want = original.map((a) => a.rankNo).sort((a, b) => a - b);
  const got = patch.map((a) => a.rankNo).sort((a, b) => a - b);
  if (want.length !== got.length || want.some((v, i) => v !== got[i])) {
    throw signoffError("VALIDATION_ERROR", "areas must match the plan", { reason: "AREAS_MISMATCH" });
  }
  // step 4: per-station totals within the strength snapshot
  const byRank = new Map(original.map((a) => [a.rankNo, a]));
  const totals = new Map<string, { beatOfficers: number; vehicles: number }>();
  for (const a of patch) {
    const ps = byRank.get(a.rankNo)!.psCd;
    const t = totals.get(ps) ?? { beatOfficers: 0, vehicles: 0 };
    t.beatOfficers += a.beatOfficers;
    t.vehicles += a.vehicles;
    totals.set(ps, t);
  }
  for (const [psCd, t] of totals) {
    const s = stationOf(output.payload, psCd);
    if (t.beatOfficers > s.availableOfficers) {
      throw signoffError("VALIDATION_ERROR", "allocation exceeds station strength", { psCd, field: "beatOfficers", available: s.availableOfficers, requested: t.beatOfficers });
    }
    if (t.vehicles > s.availableVehicles) {
      throw signoffError("VALIDATION_ERROR", "allocation exceeds station vehicles", { psCd, field: "vehicles", available: s.availableVehicles, requested: t.vehicles });
    }
  }
  // step 5: no change → nothing to modify
  if (patch.every((a) => byRank.get(a.rankNo)!.beatOfficers === a.beatOfficers && byRank.get(a.rankNo)!.vehicles === a.vehicles)) {
    throw signoffError("AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED");
  }
  // stored modified_payload = the validated object, areas sorted by rankNo
  (mp as { areas: AreaPatch[] }).areas = [...patch].sort((a, b) => a.rankNo - b.rankNo);
};

/** D-5: the only kavach output type whose MODIFY is allowed. */
export const KAVACH_MODIFY_VALIDATORS = Object.freeze({ PATROL_RECOMMENDATION: validatePatrolModify });
