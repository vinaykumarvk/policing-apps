// Shared fixtures for the FR-015 platform-api suites (mfa-login, removed-demo-flags, jwks, launch-token).
// Every signing key is generated per run (packages/authz test helpers); nothing secret is persisted.
import { hashPassword, totpCode } from "../auth/crypto";
import { createAuthGateway, type AuthGateway, type AuthGatewayOptions } from "../auth/gateway";
import { createInMemoryIdentityStore, type PlatformUser, type UserEntitlement } from "../auth/identity";
import { findRoleTemplate } from "../auth/role-templates";

export const NOW = new Date("2026-12-02T10:00:00Z");
export const SESSION_SECRET = "fr015-test-session-secret";
export const PASSWORD = "a-long-password-123";
/** RFC 6238 test secret (ASCII "12345678901234567890") — a public test vector, not a credential. */
export const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

export const PERSONA_TEMPLATES = [
  "platform_administrator",
  "pilot_operator",
  "forensic_analyst",
  "intelligence_analyst",
  "investigating_officer",
] as const;

export function userFromTemplate(templateId: string, overrides: Partial<PlatformUser> = {}): PlatformUser {
  const template = findRoleTemplate(templateId)!;
  return {
    userId: `user-${templateId}`,
    username: templateId,
    passwordHash: hashPassword(PASSWORD),
    totpSecret: TOTP_SECRET,
    displayName: template.label,
    persona: template.persona,
    tenantId: template.tenantId,
    orgId: template.orgId,
    unitIds: template.unitIds,
    orgScope: template.orgScope,
    jurisdiction: template.jurisdiction,
    clearance: template.clearance,
    assignment: template.assignment,
    purposeAllowed: template.purposeAllowed,
    status: "active",
    ...overrides,
  };
}

export function personaStore(templates: readonly string[] = PERSONA_TEMPLATES) {
  const users = templates.map((id) => userFromTemplate(id));
  const entitlements: Record<string, UserEntitlement[]> = {};
  for (const id of templates) {
    entitlements[`user-${id}`] = [...findRoleTemplate(id)!.entitlements];
  }
  return createInMemoryIdentityStore(users, entitlements);
}

export function personaGateway(extra: Partial<AuthGatewayOptions> = {}, now: () => Date = () => NOW): AuthGateway {
  return createAuthGateway({
    store: personaStore(),
    sessionSecret: SESSION_SECRET,
    now,
    secureCookies: false,
    ...extra,
  });
}

export function loginRequest(body: unknown): Request {
  return new Request("http://platform/api/v1/platform/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function currentCode(at: Date = NOW, secret = TOTP_SECRET): Promise<string> {
  return totpCode(secret, at.getTime());
}

export function cookieOf(response: Response | null | undefined): string {
  return (response?.headers.get("set-cookie") ?? "").split(";")[0];
}

/** A response normalised for "identical behaviour" comparisons (status, body, whether a session cookie was set). */
export async function snapshot(response: Response | null | undefined) {
  return {
    status: response?.status,
    body: response ? await response.clone().json() : null,
    sessionCookie: (response?.headers.get("set-cookie") ?? "").startsWith("platform_session=") &&
      !(response?.headers.get("set-cookie") ?? "").includes("Max-Age=0"),
  };
}
