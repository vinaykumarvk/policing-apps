import type { EntitlementRequest } from "../../../packages/authz/src";
import { externalMountFor } from "./auth/launch-routes";
import { AP_TENANT_ID, STATE_PROFILES, type StateProfile } from "./auth/role-templates";

export type PlatformAppState = "planned" | "pilot" | "available" | "blocked";

export type PlatformClaimGateStatus = "passed" | "pending" | "failed";

export interface PlatformClaimGate {
  domain: string;
  status: PlatformClaimGateStatus;
  server_side_enforced: boolean;
  evidence_ref: string;
  checked_at: string;
  reason_code: string;
}

export type LaunchEntitlementRequest = Omit<EntitlementRequest, "serverVerified">;

export interface PlatformAppDefinition {
  id: string;
  module: string;
  domain: string;
  label: string;
  state: PlatformAppState;
  description: string;
  launch_url?: string;
  status_reason_code: string;
  platform_claim_gate: PlatformClaimGate;
  entitlement_request?: LaunchEntitlementRequest;
  /**
   * Optional per-tenant pilot contexts (multi-state). Evaluation picks the
   * caller's tenant entry, falling back to entitlement_request (Punjab pilot).
   */
  entitlement_requests_by_tenant?: Readonly<Record<string, LaunchEntitlementRequest>>;
}

export interface PlatformAppView {
  id: string;
  module: string;
  domain: string;
  label: string;
  state: PlatformAppState;
  description: string;
  status_reason_code: string;
  platform_claim_gate: PlatformClaimGate;
  launch_url?: string;
  /** ADR-006 D-P6-2: the same-origin edge mount the launch lands on, for an external app the edge serves. */
  launch_mount?: string;
  launch_block_reason?: string;
}

export interface RegistryValidationIssue {
  app_id: string;
  reason_code: string;
  detail: string;
}

export class AppRegistryConfigurationError extends Error {
  readonly issues: readonly RegistryValidationIssue[];

  constructor(issues: RegistryValidationIssue[]) {
    super(`platform app registry is unsafe: ${issues.map((issue) => issue.reason_code).join(", ")}`);
    this.name = "AppRegistryConfigurationError";
    this.issues = issues.map((issue) => ({ ...issue }));
  }
}

export const PLATFORM_REGISTRY_VERSION = "platform.app_registry.v1";
const DOMAIN_PLATFORM_AUTH_GATE_EVIDENCE_PREFIXES = ["P8-", "P13-", "P14-", "P15-", "R112-"] as const;

const DEFAULT_PLATFORM_APPS: readonly PlatformAppDefinition[] = [
  {
    id: "platform-admin",
    module: "platform_admin",
    domain: "platform",
    label: "Platform Administration",
    state: "available",
    description: "Platform registry, entitlement seed, and health control surface.",
    launch_url: "/platform/admin",
    status_reason_code: "AVAILABLE_PLATFORM_CONTROL_PLANE",
    platform_claim_gate: {
      domain: "platform",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P6-platform-api-local-claim-gate",
      checked_at: "2026-07-02T00:00:00Z",
      reason_code: "PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "platform_admin",
      domain: "platform",
      permission: "app_registry:manage",
      org_id: "platform-ops",
      unit_id: "platform-control-plane",
      jurisdiction: {
        country: "IN",
        state: "PB",
      },
      requiredClearance: "restricted",
      assignment: { queue_id: "platform-admin" },
      purpose: "platform_admin",
      requireMfa: true,
    },
  },
  {
    id: "dopams",
    module: "dopams",
    domain: "dopams",
    label: "DOPAMS",
    state: "pilot",
    description: "Pilot DOPAMS case and lead workflow.",
    launch_url: "/domains/dopams",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    platform_claim_gate: {
      domain: "dopams",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P8-dopams-platform-auth-adapter",
      checked_at: "2026-07-02T00:00:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "dopams",
      domain: "dopams",
      permission: "case:read",
      org_id: "mohali-district",
      unit_id: "narcotics-cell-mohali",
      jurisdiction: {
        country: "IN",
        state: "PB",
        district: "SAS Nagar",
        police_station: "Phase-8",
      },
      requiredClearance: "confidential",
      assignment: { case_id: "CASE-DOPAMS-001" },
      purpose: "investigation",
      requireMfa: true,
    },
  },
  {
    id: "iqw",
    module: "iqw",
    domain: "iqw",
    label: "IQW Intake",
    state: "pilot",
    description: "Pilot complaint intake and queue workflow.",
    launch_url: "/domains/iqw",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    platform_claim_gate: {
      domain: "iqw",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P8-iqw-platform-auth-adapter",
      checked_at: "2026-07-02T00:00:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "iqw",
      domain: "iqw",
      permission: "complaint:read",
      org_id: "mohali-district",
      unit_id: "desk-mohali",
      jurisdiction: {
        country: "IN",
        state: "PB",
        district: "SAS Nagar",
        police_station: "Phase-8",
      },
      requiredClearance: "restricted",
      assignment: { queue_id: "desk-mohali-intake" },
      purpose: "complaint_intake",
      requireMfa: true,
    },
  },
  {
    id: "social-media",
    module: "social_media",
    domain: "social_media",
    label: "Social Media Intelligence",
    state: "pilot",
    description: "Pilot social media intelligence metadata workflow.",
    launch_url: "/domains/social-media",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    platform_claim_gate: {
      domain: "social_media",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P14-social-media-platform-auth-adapter",
      checked_at: "2026-07-02T13:00:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "social_media",
      domain: "social_media",
      permission: "content:metadata-read",
      org_id: "state-intelligence",
      unit_id: "analysis-cell",
      jurisdiction: {
        country: "IN",
        state: "PB",
        district: "SAS Nagar",
      },
      requiredClearance: "confidential",
      assignment: { queue_id: "analysis-state-feed" },
      purpose: "intelligence_analysis",
      requireMfa: true,
    },
  },
  {
    id: "knowledge",
    module: "knowledge",
    domain: "knowledge",
    label: "Knowledge Search",
    state: "pilot",
    description: "Pilot Knowledge Search case-summary retrieval with scoped citations.",
    launch_url: "/domains/knowledge",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    platform_claim_gate: {
      domain: "knowledge",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P15-knowledge-platform-auth-adapter",
      checked_at: "2026-07-02T13:30:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "knowledge",
      domain: "knowledge",
      permission: "query:case-summary",
      org_id: "mohali-district",
      unit_id: "narcotics-cell-mohali",
      jurisdiction: {
        country: "IN",
        state: "PB",
        district: "SAS Nagar",
        police_station: "Phase-8",
      },
      requiredClearance: "confidential",
      assignment: { case_id: "CASE-DOPAMS-001" },
      purpose: "case_review",
      requireMfa: true,
    },
  },
  {
    id: "forensic",
    module: "forensic",
    domain: "forensic",
    label: "Forensic Lab",
    state: "pilot",
    description: "Pilot Forensic evidence metadata workflow.",
    launch_url: "/domains/forensic",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    platform_claim_gate: {
      domain: "forensic",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P13-forensic-platform-auth-adapter",
      checked_at: "2026-07-02T12:22:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "forensic",
      domain: "forensic",
      permission: "evidence:metadata-read",
      org_id: "forensic-lab",
      unit_id: "digital-forensics",
      jurisdiction: {
        country: "IN",
        state: "PB",
        district: "SAS Nagar",
      },
      requiredClearance: "secret",
      assignment: { evidence_id: "EVID-DOPAMS-001" },
      purpose: "forensic_review",
      requireMfa: true,
    },
  },
  // LLD FR-008 §6.1 (AC-008-5, FR-008 §16 step 6 — lands with the kavach-api SSO exchange, AP KAVACH P09).
  // ADR-006 D-P2-4: the launch target is the same-origin mount /kavach/ (MOUNTED_LAUNCH_TARGETS in launch-routes.ts);
  // a PLATFORM_LAUNCH_TARGETS entry for kavach is ignored with a startup warning.
  {
    id: "kavach",
    module: "kavach",
    domain: "kavach",
    label: "AP KAVACH",
    state: "pilot",
    description: "Crime analytics, CCTNS query console and AI sign-off for AP Police.",
    launch_url: "/domains/kavach",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    platform_claim_gate: {
      domain: "kavach",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "P15-kavach-platform-sso",
      checked_at: "2026-12-02T00:00:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "kavach",
      domain: "kavach",
      permission: "kavach:use",
      org_id: "ap-police",
      unit_id: "ap-police",
      jurisdiction: { country: "IN", state: "AP" },
      requiredClearance: "confidential",
      assignment: { queue_id: "kavach-home" },
      purpose: "crime_analytics",
      requireMfa: true,
    },
  },
  // Telangana only. Roles come from platform_app_role (audience raise112), the area from postings.
  {
    id: "raise112",
    module: "raise112",
    domain: "raise112",
    label: "RAISE-112",
    state: "pilot",
    description: "Risk assessment and insights for Dial 112 incidents (demonstration on made-up data).",
    launch_url: "/domains/raise112",
    status_reason_code: "PILOT_DOMAIN_GATE_PASSED",
    platform_claim_gate: {
      domain: "raise112",
      status: "passed",
      server_side_enforced: true,
      evidence_ref: "R112-P02-platform-token-auth",
      checked_at: "2026-12-24T00:00:00Z",
      reason_code: "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED",
    },
    entitlement_request: {
      module: "raise112",
      domain: "raise112",
      permission: "raise112:use",
      org_id: "telangana-police",
      unit_id: "telangana-police",
      jurisdiction: { country: "IN", state: "TG" },
      requiredClearance: "confidential",
      assignment: { queue_id: "raise112-home" },
      purpose: "emergency_response",
      requireMfa: true,
    },
  },
];

function stateEntitlementRequest(
  app: PlatformAppDefinition,
  profile: StateProfile,
): LaunchEntitlementRequest | null {
  const base = app.entitlement_request;
  if (!base) {
    return null;
  }
  const jurisdiction = {
    country: "IN",
    state: profile.stateCode,
    district: profile.district,
    ...(base.jurisdiction.police_station ? { police_station: profile.policeStation } : {}),
  };
  switch (app.domain) {
    case "dopams":
      return {
        ...base,
        org_id: profile.districtOrg,
        unit_id: profile.narcoticsUnit,
        jurisdiction,
        assignment: { case_id: profile.caseId },
      };
    case "iqw":
      return {
        ...base,
        org_id: profile.districtOrg,
        unit_id: profile.deskUnit,
        jurisdiction,
        assignment: { queue_id: profile.intakeQueue },
      };
    case "social_media":
      return { ...base, org_id: profile.intelligenceOrg, jurisdiction };
    case "knowledge":
      return {
        ...base,
        org_id: profile.districtOrg,
        unit_id: profile.narcoticsUnit,
        jurisdiction,
        assignment: { case_id: profile.caseId },
      };
    case "forensic":
      return {
        ...base,
        org_id: profile.forensicOrg,
        jurisdiction,
        assignment: { evidence_id: profile.evidenceId },
      };
    default:
      return null;
  }
}

/** Apps an AP officer launches by module (LLD FR-008 §5.3); kavach joined in P09 (§16 step 6). */
const AP_TENANT_APPS = new Set(["dopams", "forensic", "social-media", "iqw", "kavach"]);

/**
 * AP tenant launch request (LLD FR-008 §5.3, D-11): the app's own module/domain/permission/clearance/purpose/MFA, but
 * org and unit "ap-police" and a state-level jurisdiction (no district, no station) — data scope is enforced inside
 * each app from the posting paths (j).
 */
function apTenantRequest(app: PlatformAppDefinition): LaunchEntitlementRequest | null {
  const base = app.entitlement_request;
  if (!base || !AP_TENANT_APPS.has(app.id)) {
    return null;
  }
  return {
    module: base.module,
    domain: base.domain,
    permission: base.permission,
    requiredClearance: base.requiredClearance,
    purpose: base.purpose,
    requireMfa: true,
    org_id: AP_TENANT_ID,
    unit_id: AP_TENANT_ID,
    jurisdiction: { country: "IN", state: "AP" },
    assignment: { queue_id: `${app.id}-home` },
  };
}

function withTenantRequests(app: PlatformAppDefinition): PlatformAppDefinition {
  if (!app.entitlement_request || app.entitlement_requests_by_tenant) {
    return app;
  }
  const byTenant: Record<string, LaunchEntitlementRequest> = {};
  for (const profile of STATE_PROFILES) {
    const request = stateEntitlementRequest(app, profile);
    if (request) {
      byTenant[profile.tenantId] = request;
    }
  }
  const apRequest = apTenantRequest(app);
  if (apRequest) {
    byTenant[AP_TENANT_ID] = apRequest;
  }
  return Object.keys(byTenant).length > 0
    ? { ...app, entitlement_requests_by_tenant: byTenant }
    : app;
}

export function entitlementRequestForTenant(
  app: PlatformAppDefinition,
  tenantId: string | null,
): LaunchEntitlementRequest | undefined {
  if (tenantId && app.entitlement_requests_by_tenant?.[tenantId]) {
    return app.entitlement_requests_by_tenant[tenantId];
  }
  return app.entitlement_request;
}

export function defaultPlatformApps(): PlatformAppDefinition[] {
  return DEFAULT_PLATFORM_APPS.map(withTenantRequests).map(copyAppDefinition);
}

export function createPlatformAppRegistry(
  apps: readonly PlatformAppDefinition[] = DEFAULT_PLATFORM_APPS.map(withTenantRequests),
): PlatformAppDefinition[] {
  const copied = apps.map(copyAppDefinition);
  const issues = validateAppRegistry(copied);
  if (issues.length > 0) {
    throw new AppRegistryConfigurationError(issues);
  }
  return copied;
}

export function validateAppRegistry(apps: readonly PlatformAppDefinition[]): RegistryValidationIssue[] {
  return apps.flatMap((app) => {
    const issues: RegistryValidationIssue[] = [];
    if ((app.state === "planned" || app.state === "blocked") && app.launch_url) {
      issues.push({
        app_id: app.id,
        reason_code: "INACTIVE_APP_HAS_LAUNCH_URL",
        detail: `${app.state} app ${app.id} must not include a launch URL`,
      });
    }

    if (isLaunchCapableState(app.state) && app.launch_url && !hasPassedPlatformClaimGate(app)) {
      issues.push({
        app_id: app.id,
        reason_code: "LAUNCH_URL_WITHOUT_PLATFORM_CLAIM_GATE",
        detail: `${app.id} has a launch URL before server-side platform claims are enforced`,
      });
    }

    if (isLaunchCapableState(app.state) && app.launch_url && !app.entitlement_request) {
      issues.push({
        app_id: app.id,
        reason_code: "LAUNCH_URL_WITHOUT_ENTITLEMENT_REQUEST",
        detail: `${app.id} has a launch URL without a server-side entitlement request`,
      });
    }

    if (isLaunchCapableState(app.state) && app.domain !== "platform" && hasPassedPlatformClaimGate(app)) {
      if (!hasDomainPlatformAuthGateEvidenceRef(app.platform_claim_gate.evidence_ref)) {
        issues.push({
          app_id: app.id,
          reason_code: "DOMAIN_GATE_EVIDENCE_NOT_PLATFORM_ADAPTER",
          detail: `${app.id} has a launch-capable domain state without platform adapter gate evidence`,
        });
      }
    }

    return issues;
  });
}

export function appView(
  app: PlatformAppDefinition,
  entitlementAllowed = false,
  edgeMounts: readonly string[] = [],
): PlatformAppView {
  const launchUrl = launchUrlForApp(app, entitlementAllowed);
  const launchMount = launchUrl ? externalMountFor(app.id, edgeMounts) : null;
  return {
    id: app.id,
    module: app.module,
    domain: app.domain,
    label: app.label,
    state: app.state,
    description: app.description,
    status_reason_code: app.status_reason_code,
    platform_claim_gate: { ...app.platform_claim_gate },
    ...(launchUrl ? { launch_url: launchUrl } : { launch_block_reason: launchBlockReason(app, entitlementAllowed) }),
    ...(launchMount ? { launch_mount: launchMount } : {}),
  };
}

export function launchUrlForApp(app: PlatformAppDefinition, entitlementAllowed: boolean): string | null {
  if (!app.launch_url) {
    return null;
  }
  if (!isLaunchCapableState(app.state)) {
    return null;
  }
  if (!hasPassedPlatformClaimGate(app)) {
    return null;
  }
  if (!entitlementAllowed) {
    return null;
  }
  return app.launch_url;
}

export function hasPassedPlatformClaimGate(app: PlatformAppDefinition): boolean {
  return app.platform_claim_gate.status === "passed" && app.platform_claim_gate.server_side_enforced === true;
}

export function isLaunchCapableState(state: PlatformAppState): boolean {
  return state === "pilot" || state === "available";
}

function hasDomainPlatformAuthGateEvidenceRef(evidenceRef: string): boolean {
  return DOMAIN_PLATFORM_AUTH_GATE_EVIDENCE_PREFIXES.some((prefix) => evidenceRef.startsWith(prefix));
}

function launchBlockReason(app: PlatformAppDefinition, entitlementAllowed: boolean): string {
  if (!app.launch_url) {
    return "NO_LAUNCH_URL_CONFIGURED";
  }
  if (!isLaunchCapableState(app.state)) {
    return app.state === "blocked" ? "APP_BLOCKED" : "APP_PLANNED";
  }
  if (!hasPassedPlatformClaimGate(app)) {
    return "SERVER_SIDE_PLATFORM_CLAIM_GATE_REQUIRED";
  }
  if (!entitlementAllowed) {
    return "ENTITLEMENT_DENIED";
  }
  return "LAUNCH_BLOCKED";
}

function copyEntitlementRequest(request: LaunchEntitlementRequest): LaunchEntitlementRequest {
  return {
    ...request,
    jurisdiction: { ...request.jurisdiction },
    assignment: request.assignment ? { ...request.assignment } : undefined,
  };
}

function copyAppDefinition(app: PlatformAppDefinition): PlatformAppDefinition {
  return {
    ...app,
    platform_claim_gate: { ...app.platform_claim_gate },
    entitlement_request: app.entitlement_request
      ? copyEntitlementRequest(app.entitlement_request)
      : undefined,
    entitlement_requests_by_tenant: app.entitlement_requests_by_tenant
      ? Object.fromEntries(
          Object.entries(app.entitlement_requests_by_tenant).map(([tenant, request]) => [
            tenant,
            copyEntitlementRequest(request),
          ]),
        )
      : undefined,
  };
}
