// AP posting roles (LLD FR-008 §5.1) = auth-matrix RLR-POSTING. Shared by platform-api, kavach-api and the domain
// apps (platform-api re-exports it from apps/platform-api/src/auth/ap-roles.ts). Telugu labels are drafts (O-2).

import { isWithinScope } from "./scope";

export type HierarchyLevel =
  | "STATE"
  | "RANGE"
  | "COMMISSIONERATE"
  | "ZONE"
  | "DISTRICT"
  | "SUB_DIVISION"
  | "CIRCLE"
  | "POLICE_STATION"
  | "STATEWIDE_UNIT";

export const HIERARCHY_LEVELS: readonly HierarchyLevel[] = [
  "STATE",
  "RANGE",
  "COMMISSIONERATE",
  "ZONE",
  "DISTRICT",
  "SUB_DIVISION",
  "CIRCLE",
  "POLICE_STATION",
  "STATEWIDE_UNIT",
];

export type PostingRole =
  | "dgp"
  | "addl_dgp"
  | "range_ig"
  | "range_dig"
  | "cp"
  | "dcp"
  | "sp"
  | "sdpo"
  | "acp"
  | "ci"
  | "sho"
  | "analyst";

export interface PostingRoleDef {
  role: PostingRole;
  nodeLevels: readonly HierarchyLevel[] | "any";
  rankLevel: 1 | 2 | 3 | 4 | 5 | 6 | 7 | null;
  rankCode: string | null;
  labelEn: string;
  labelTe: string;
}

export const AP_POSTING_ROLES: Readonly<Record<PostingRole, PostingRoleDef>> = {
  dgp: { role: "dgp", nodeLevels: ["STATE"], rankLevel: 7, rankCode: "DGP", labelEn: "Director General of Police", labelTe: "పోలీస్ డైరెక్టర్ జనరల్" },
  addl_dgp: {
    role: "addl_dgp",
    nodeLevels: ["STATE", "STATEWIDE_UNIT"],
    rankLevel: 6,
    rankCode: "ADDL_DGP",
    labelEn: "Additional Director General of Police",
    labelTe: "అదనపు పోలీస్ డైరెక్టర్ జనరల్",
  },
  range_ig: {
    role: "range_ig",
    nodeLevels: ["RANGE", "COMMISSIONERATE"],
    rankLevel: 5,
    rankCode: "IGP",
    labelEn: "Inspector General of Police",
    labelTe: "పోలీస్ ఇన్‌స్పెక్టర్ జనరల్",
  },
  range_dig: {
    role: "range_dig",
    nodeLevels: ["RANGE", "COMMISSIONERATE"],
    rankLevel: 5,
    rankCode: "DIGP",
    labelEn: "Deputy Inspector General of Police",
    labelTe: "పోలీస్ డిప్యూటీ ఇన్‌స్పెక్టర్ జనరల్",
  },
  // ZONE exists only in the Telangana tree (platform-api migration 012); dcp is its commander. cp heads a
  // commissionerate outside Andhra Pradesh only (roleAllowedAtLevel).
  cp: { role: "cp", nodeLevels: ["DISTRICT", "COMMISSIONERATE"], rankLevel: 4, rankCode: "CP", labelEn: "Commissioner of Police", labelTe: "పోలీస్ కమిషనర్" },
  dcp: {
    role: "dcp",
    nodeLevels: ["ZONE"],
    rankLevel: 4,
    rankCode: "DCP",
    labelEn: "Deputy Commissioner of Police",
    labelTe: "డిప్యూటీ పోలీస్ కమిషనర్",
  },
  sp: {
    role: "sp",
    nodeLevels: ["DISTRICT", "STATEWIDE_UNIT"],
    rankLevel: 4,
    rankCode: "SP",
    labelEn: "Superintendent of Police",
    labelTe: "పోలీస్ సూపరింటెండెంట్",
  },
  sdpo: {
    role: "sdpo",
    nodeLevels: ["SUB_DIVISION"],
    rankLevel: 3,
    rankCode: "SDPO",
    labelEn: "Sub-Divisional Police Officer",
    labelTe: "సబ్-డివిజనల్ పోలీస్ అధికారి",
  },
  acp: {
    role: "acp",
    nodeLevels: ["SUB_DIVISION"],
    rankLevel: 3,
    rankCode: "ACP",
    labelEn: "Assistant Commissioner of Police",
    labelTe: "అసిస్టెంట్ పోలీస్ కమిషనర్",
  },
  ci: { role: "ci", nodeLevels: ["CIRCLE"], rankLevel: 2, rankCode: "CI", labelEn: "Circle Inspector", labelTe: "సర్కిల్ ఇన్‌స్పెక్టర్" },
  sho: {
    role: "sho",
    nodeLevels: ["POLICE_STATION"],
    rankLevel: 1,
    rankCode: "SHO",
    labelEn: "Station House Officer",
    labelTe: "స్టేషన్ హౌస్ ఆఫీసర్",
  },
  analyst: { role: "analyst", nodeLevels: "any", rankLevel: null, rankCode: null, labelEn: "Analyst", labelTe: "విశ్లేషకుడు" },
};

export const POSTING_ROLE_IDS: readonly PostingRole[] = Object.keys(AP_POSTING_ROLES) as PostingRole[];

export function isPostingRole(value: unknown): value is PostingRole {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(AP_POSTING_ROLES, value);
}

export function isHierarchyLevel(value: unknown): value is HierarchyLevel {
  return typeof value === "string" && (HIERARCHY_LEVELS as readonly string[]).includes(value);
}

/** RLR-POSTING: may `role` be posted at the node `path` of `level`? The analyst role fits every level. */
export function roleAllowedAtLevel(role: PostingRole, level: HierarchyLevel, path: string): boolean {
  const def = AP_POSTING_ROLES[role];
  if (!def) return false;
  if (role === "cp" && level === "COMMISSIONERATE" && isWithinScope(path, ["ap"])) return false;
  return def.nodeLevels === "any" || def.nodeLevels.includes(level);
}
