// Vehicles from a partial number (FR-10): "TS09 ?? 4587", or the last four digits with colour and type.
import { askSources, type SourceConfigs, type SourceStatus } from "@puda/api-integrations";
import { recordsOf } from "../geo/nearby";
import { fromScene } from "../leads/direction";
import { pointOf, vehicleKind, type Subject } from "../risk/findings";

export const MOST = 20;
/** ? stands for one character nobody read. Fewer than four known ones would fetch half the register. */
export const plateOf = (typed: string): string | null => {
  const p = typed.toUpperCase().replace(/[\s.-]/g, "");
  return /^[A-Z0-9?]{4,12}$/.test(p) && p.replace(/\?/g, "").length >= 4 ? p : null;
};
export const plain = (registration: string) => registration.toUpperCase().replace(/[^A-Z0-9]/g, "");
const fits = (pattern: string, registration: string) => pattern.length === registration.length && [...pattern].every((c, i) => c === "?" || c === registration[i]);

export interface VehicleAsk { plate?: string; last4?: string; colour?: string; type?: string }
export interface VehicleFound {
  id: string;
  registration: string;
  type: string | null;
  colour: string | null;
  /** null: not on record. It is no reason to rule a vehicle out, nor to stop one */
  linkedToCrime: boolean | null;
  seenAt: string | null;
  /** from the scene to where it was last seen */
  from: ReturnType<typeof fromScene>;
  recordTime: string;
  confidence: number;
}
export interface Vehicles {
  /** TOO_MANY: over 20 fit, so none is shown and more detail is needed (AC-10-2) */
  state: "OK" | "TOO_MANY";
  asked: VehicleAsk;
  source: { status: SourceStatus; rejected: number; retrievedAt: string };
  total: number;
  vehicles: VehicleFound[];
}

export async function findVehicles(cfgs: SourceConfigs, s: Subject, ask: VehicleAsk): Promise<Vehicles> {
  const params = Object.fromEntries(Object.entries(ask).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const [a] = await askSources(cfgs, ["vehicles"], { incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category: null, location: null, params });
  const scene = pointOf(s);
  // checked here as well: a source that ignores part of the question must not put other people's vehicles on the screen
  const rows = (recordsOf([a], "vehicles") ?? []).filter(({ data: d }) => {
    const reg = plain(d.registration);
    return (!ask.plate || fits(ask.plate, reg)) && (!ask.last4 || reg.endsWith(ask.last4)) && (!ask.colour || !d.colour || d.colour.trim().toLowerCase() === ask.colour) && (!ask.type || !d.type || vehicleKind(d.type) === ask.type);
  });
  const base = { asked: ask, source: { status: a.status, rejected: a.rejected, retrievedAt: a.retrievedAt }, total: rows.length };
  if (rows.length > MOST) return { ...base, state: "TOO_MANY", vehicles: [] };
  return {
    ...base, state: "OK",
    vehicles: rows.map(({ id, recordTime, confidence, data: d }): VehicleFound => ({
      id, registration: plain(d.registration), type: d.type ?? null, colour: d.colour ?? null, linkedToCrime: d.linkedToCrime ?? null, seenAt: d.seenAt ?? null, recordTime, confidence,
      from: fromScene(scene, d),
    })).sort((x, y) => Date.parse(y.seenAt ?? y.recordTime) - Date.parse(x.seenAt ?? x.recordTime) || (x.id < y.id ? -1 : 1)),
  };
}
