import type { Band, ConfidenceBand } from "./risk/score";
import type { ScoreView } from "./risk/store";
import type { CategoryView, FactView, TimelineEntry } from "./understanding/store";

// Who sees what. One table decides it for every route: a field no role grants is left out and named in `withheld`.
export const RAISE_ROLES = ["call_taker", "dispatcher", "first_responder", "investigating_officer", "supervisor", "command_centre", "administrator"] as const;
export type RaiseRole = (typeof RAISE_ROLES)[number];

export interface Meet { callSign: string; roads: string[]; soonest: string; at: string; /** the call has changed since it was chosen */ changed: boolean }

/** A spoken call that is turned into text. missed: phrases that could not be understood. CUT: the sound stopped coming */
export interface Speech { state: "LISTENING" | "DONE" | "CUT"; heardMs: number; missed: number }

/** `data` of an incident. Every key must have a row in FIELD_ROLES. */
export interface IncidentData {
  category?: string;
  callerPhone?: string;
  transcript?: string;
  speech?: Speech;
  callTakerNotes?: string;
  place?: { text: string; latitude?: number; longitude?: number; accuracyM?: number };
  description?: string;
  vehicle?: string;
  weapon?: string;
  /** which way they went, in the words of the call */
  direction?: string;
  /** where the dispatcher chose to have a unit wait: the interception a first responder needs to know of */
  meet?: Meet;
  /** names of the safety facts now standing */
  safetyWarning?: string[];
  /** where the category comes from, the second choice, and what a correction replaced */
  classification?: CategoryView;
  /** each with the caller's own words */
  facts?: FactView[];
  timeline?: TimelineEntry[];
  /** the colour in use, the calculated one when an officer set another, and the safety rule: all a first responder gets of the score */
  risk?: { band: Band; calculated: Band | null; safetyRule: string | null; confidenceBand: ConfidenceBand };
  /** the number with its colour, reasons, confidence, sources and any override. It is never sent without them (AC-RISK-2) */
  score?: ScoreView;
}

const CONTROL_ROOM: readonly RaiseRole[] = ["call_taker", "dispatcher"];
const DESK: readonly RaiseRole[] = [...CONTROL_ROOM, "investigating_officer", "supervisor", "command_centre"];
const EVERYONE: readonly RaiseRole[] = [...DESK, "first_responder"];

export const FIELD_ROLES: Readonly<Record<keyof IncidentData, readonly RaiseRole[]>> = {
  category: EVERYONE,
  callerPhone: DESK, // masked unless a role is in FULL_PHONE_ROLES
  transcript: DESK,
  speech: DESK,
  callTakerNotes: DESK,
  place: EVERYONE,
  description: EVERYONE,
  vehicle: EVERYONE,
  weapon: EVERYONE,
  direction: EVERYONE,
  meet: ["first_responder"], // the desk sees the decisions themselves
  safetyWarning: EVERYONE,
  classification: DESK,
  facts: DESK,
  timeline: DESK,
  risk: EVERYONE,
  score: DESK,
};
export const FULL_PHONE_ROLES: readonly RaiseRole[] = [...CONTROL_ROOM, "investigating_officer"];
/** Roles that see every incident in their area. The others need an assignment as well. */
export const AREA_ROLES: readonly RaiseRole[] = [...CONTROL_ROOM, "supervisor", "command_centre"];
export const ASSIGNED_ROLES: readonly RaiseRole[] = ["first_responder", "investigating_officer"];
/** Who may correct what the system understood (AC-03-2, AC-04-3), and who may add to the timeline (AC-01-3). */
export const CORRECT_ROLES: readonly RaiseRole[] = ["call_taker"];
export const NOTE_ROLES: readonly RaiseRole[] = [...CONTROL_ROOM, "first_responder", "investigating_officer", "supervisor"];
/** Who may listen to a spoken call: a voice tells more than its words, so only those who also get the caller's number. */
export const SOUND_ROLES: readonly RaiseRole[] = FULL_PHONE_ROLES;
/** Who may ask what else happened nearby. The call taker sees the score and its reasons; the first responder never sees history. */
export const NEARBY_ROLES: readonly RaiseRole[] = ["dispatcher", "investigating_officer", "supervisor", "command_centre"];
/** Who may set another colour than the calculated one (AC-RISK-8). */
export const OVERRIDE_ROLES: readonly RaiseRole[] = ["dispatcher", "supervisor"];
/** Who may ask for suspect names, each time with a reason that is recorded (AC-07-5). */
export const LEAD_ROLES: readonly RaiseRole[] = ["investigating_officer", "supervisor"];
/** Who may ask which cameras to look at. */
export const CAMERA_ROLES: readonly RaiseRole[] = ["dispatcher", "investigating_officer", "supervisor", "command_centre"];

/** Who may ask for likely routes and for units near by. The call taker sees neither. */
export const ROUTE_ROLES: readonly RaiseRole[] = ["dispatcher", "investigating_officer", "supervisor", "command_centre"];
/** Who decides which unit goes (AC-PAT-3). */
export const DISPATCH_ROLES: readonly RaiseRole[] = ["dispatcher"];
/** Who may search vehicles, see watched ones, and who may put a watch on one. */
export const VEHICLE_ROLES: readonly RaiseRole[] = ["dispatcher", "investigating_officer", "supervisor", "command_centre"];
export const WATCH_ROLES: readonly RaiseRole[] = ["dispatcher", "investigating_officer", "supervisor"];
/** Who gets insight cards. The call taker sees the score and its reasons; the first responder never sees history. */
export const INSIGHT_ROLES: readonly RaiseRole[] = ["dispatcher", "investigating_officer", "supervisor", "command_centre"];
/** Who sees which officers are on an incident. */
export const TEAM_ROLES: readonly RaiseRole[] = INSIGHT_ROLES;
export type AssignedRole = "first_responder" | "investigating_officer";
/** Who may put an officer on an incident, by the role the officer gets there. */
export const ASSIGN_ROLES: Readonly<Record<AssignedRole, readonly RaiseRole[]>> = { first_responder: ["dispatcher", "supervisor"], investigating_officer: ["supervisor"] };
/** Who reads the investigation pack, decides about its tasks and adds evidence. */
export const INVESTIGATION_ROLES: readonly RaiseRole[] = ["investigating_officer", "supervisor"];
/** Who has the command centre: the map of their area and its emerging hotspots. */
export const COMMAND_ROLES: readonly RaiseRole[] = ["supervisor", "command_centre"];
/** Timeline lines that not everyone who sees the timeline may read. */
export const LINE_ROLES: Readonly<Record<string, readonly RaiseRole[]>> = { PATROL: ROUTE_ROLES, VEHICLE: VEHICLE_ROLES, ASSIGN: TEAM_ROLES, PACK: INVESTIGATION_ROLES, TASK: INVESTIGATION_ROLES, EVIDENCE: INVESTIGATION_ROLES };

export function knownRoles(roles: readonly string[] | undefined): RaiseRole[] {
  return RAISE_ROLES.filter((r) => roles?.includes(r));
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length <= 4 ? "****" : `******${digits.slice(-2)}`;
}

export interface FieldView {
  data: Partial<IncidentData>;
  withheld: string[];
}

/**
 * `roles` are the roles that make THIS incident visible to the caller, not every role the caller holds. `withheld` lists
 * every field closed to them, present or not, so it never tells that an incident HAS, say, call-taker notes.
 */
export function viewFor(roles: readonly RaiseRole[], data: IncidentData): FieldView {
  const out: Record<string, unknown> = {};
  const open = (field: keyof IncidentData) => FIELD_ROLES[field].some((r) => roles.includes(r));
  const withheld = (Object.keys(FIELD_ROLES) as (keyof IncidentData)[]).filter((f) => !open(f));
  for (const [key, value] of Object.entries(data)) {
    const field = key as keyof IncidentData;
    if (!Object.hasOwn(FIELD_ROLES, field) || !open(field)) continue; // a field nobody listed is left out
    out[key] = field === "callerPhone" && !FULL_PHONE_ROLES.some((r) => roles.includes(r)) ? maskPhone(String(value)) : value;
  }
  return { data: out as Partial<IncidentData>, withheld: withheld.sort() };
}
