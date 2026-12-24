// Who sees what. One table decides it for every route: a field no role grants is left out and named in `withheld`.
export const RAISE_ROLES = ["call_taker", "dispatcher", "first_responder", "investigating_officer", "supervisor", "command_centre", "administrator"] as const;
export type RaiseRole = (typeof RAISE_ROLES)[number];

/** `data` of an incident. Every key must have a row in FIELD_ROLES. */
export interface IncidentData {
  category?: string;
  callerPhone?: string;
  transcript?: string;
  callTakerNotes?: string;
  place?: { text: string; latitude?: number; longitude?: number; accuracyM?: number };
  description?: string;
  vehicle?: string;
  weapon?: string;
  safetyWarning?: string;
  suspectLeads?: unknown[];
}

const CONTROL_ROOM: readonly RaiseRole[] = ["call_taker", "dispatcher"];
const DESK: readonly RaiseRole[] = [...CONTROL_ROOM, "investigating_officer", "supervisor", "command_centre"];
const EVERYONE: readonly RaiseRole[] = [...DESK, "first_responder"];

export const FIELD_ROLES: Readonly<Record<keyof IncidentData, readonly RaiseRole[]>> = {
  category: EVERYONE,
  callerPhone: DESK, // masked unless a role is in FULL_PHONE_ROLES
  transcript: DESK,
  callTakerNotes: DESK,
  place: EVERYONE,
  description: EVERYONE,
  vehicle: EVERYONE,
  weapon: EVERYONE,
  safetyWarning: EVERYONE,
  suspectLeads: ["investigating_officer", "supervisor"],
};
export const FULL_PHONE_ROLES: readonly RaiseRole[] = [...CONTROL_ROOM, "investigating_officer"];
/** Roles that see every incident in their area. The others need an assignment as well. */
export const AREA_ROLES: readonly RaiseRole[] = [...CONTROL_ROOM, "supervisor", "command_centre"];
export const ASSIGNED_ROLES: readonly RaiseRole[] = ["first_responder", "investigating_officer"];
/** Fields that need a recorded purpose. */
export const PURPOSE_FIELDS: readonly (keyof IncidentData)[] = ["suspectLeads"];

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

/** `roles` are the roles that make THIS incident visible to the caller, not every role the caller holds. */
export function viewFor(roles: readonly RaiseRole[], data: IncidentData, purpose: string | null): FieldView {
  const out: Record<string, unknown> = {};
  const withheld: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    const field = key as keyof IncidentData;
    const allowed = (FIELD_ROLES[field] ?? []).some((r) => roles.includes(r)); // an unlisted field is withheld
    if (!allowed || (PURPOSE_FIELDS.includes(field) && !purpose)) {
      withheld.push(key);
      continue;
    }
    out[key] = field === "callerPhone" && !FULL_PHONE_ROLES.some((r) => roles.includes(r)) ? maskPhone(String(value)) : value;
  }
  return { data: out as Partial<IncidentData>, withheld: withheld.sort() };
}
