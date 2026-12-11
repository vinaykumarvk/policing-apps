// Synthetic pilot case context of the evidence projection (org, unit, jurisdiction, assignment per pilot case id).
// ADR-006 P5-04 (D-P5-4) removed the fixture Case360 and its case fixture file; the evidence projection keeps the ABAC
// context it needs for the pilot evidence in fixtures/platform/evidence.json here. Synthetic data only.
import type { PlatformCaseJurisdiction } from "../../../../packages/case-core/src";

/** Default freshness window of the synthetic pilot projections (seconds). */
export const DEFAULT_PILOT_PROJECTION_TTL_SECONDS = 300;

export interface PilotAssignment {
  case_id?: string;
  queue_id?: string;
  evidence_id?: string;
}

export interface PilotCaseContext {
  case_id: string;
  org_id: string;
  unit_id: string;
  jurisdiction: PlatformCaseJurisdiction;
  assignment: PilotAssignment;
}

const jurisdiction = (state: string, district: string, policeStation: string): PlatformCaseJurisdiction => ({
  country: "IN",
  state,
  district,
  police_station: policeStation,
});

export const PILOT_CASE_CONTEXTS: readonly PilotCaseContext[] = [
  {
    case_id: "CASE-DOPAMS-001",
    org_id: "mohali-district",
    unit_id: "narcotics-cell-mohali",
    jurisdiction: jurisdiction("PB", "SAS Nagar", "Phase-8"),
    assignment: { case_id: "CASE-DOPAMS-001" },
  },
  {
    case_id: "CASE-IQW-001",
    org_id: "mohali-district",
    unit_id: "desk-mohali",
    jurisdiction: jurisdiction("PB", "SAS Nagar", "Phase-8"),
    assignment: { queue_id: "desk-mohali-intake" },
  },
  {
    case_id: "CASE-DOPAMS-KL-001",
    org_id: "ernakulam-district",
    unit_id: "narcotics-cell-kochi",
    jurisdiction: jurisdiction("KL", "Ernakulam", "Fort Kochi"),
    assignment: { case_id: "CASE-DOPAMS-KL-001" },
  },
  {
    case_id: "CASE-IQW-KL-001",
    org_id: "ernakulam-district",
    unit_id: "desk-kochi",
    jurisdiction: jurisdiction("KL", "Ernakulam", "Fort Kochi"),
    assignment: { queue_id: "desk-kochi-intake" },
  },
  {
    case_id: "CASE-DOPAMS-TG-001",
    org_id: "hyderabad-district",
    unit_id: "eagle-cell-hyderabad",
    jurisdiction: jurisdiction("TG", "Hyderabad", "Banjara Hills"),
    assignment: { case_id: "CASE-DOPAMS-TG-001" },
  },
  {
    case_id: "CASE-IQW-TG-001",
    org_id: "hyderabad-district",
    unit_id: "desk-hyderabad",
    jurisdiction: jurisdiction("TG", "Hyderabad", "Banjara Hills"),
    assignment: { queue_id: "desk-hyderabad-intake" },
  },
];
