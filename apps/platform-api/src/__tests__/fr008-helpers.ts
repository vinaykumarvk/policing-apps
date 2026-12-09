// Shared fixtures for the FR-008 platform-api DB suites (hierarchy, postings, registry-sync) — LLD FR-008-tests Setup.
// Every test file clones its own database from the migrated template provided by src/test-global-setup.ts.
// Session cookies are minted with the gateway's own session format and a per-file secret (no login round-trips: the
// MFA login flow itself is covered by mfa-login.test.ts). Signing keys are generated per run; nothing is persisted.
import { randomBytes, randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { expect, inject } from "vitest";
import { generateTestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { createPlatformApp } from "../app";
import { createSessionToken, generateTotpSecret, hashPassword } from "../auth/crypto";
import { createAuthGateway, type AuthGateway, type AuthGatewayOptions } from "../auth/gateway";
import type { PlatformUser, UserEntitlement } from "../auth/identity";
import { createPgEvidenceStore } from "../auth/pg-evidence-store";
import { createPgIdentityStore } from "../auth/pg-identity-store";
import { createPgPostingStore } from "../auth/pg-posting-store";
import { createPgSessionStore } from "../auth/session-store";
import { findRoleTemplate } from "../auth/role-templates";
import { addDays, todayIst } from "../auth/posting-store";

/** Fake clock (D-2): starts at 2026-12-02T04:30:00Z = 10:00 IST. */
export function fakeClock(start = "2026-12-02T04:30:00Z") {
  let current = new Date(start);
  return {
    now: () => new Date(current.getTime()),
    set: (iso: string) => {
      current = new Date(iso);
    },
    advanceMinutes: (m: number) => {
      current = new Date(current.getTime() + m * 60_000);
    },
    today: () => todayIst(current),
    day: (offset: number) => addDays(todayIst(current), offset),
  };
}
export type FakeClock = ReturnType<typeof fakeClock>;

export function requireDbReady(): void {
  expect(inject("DB_READY"), "DB_READY=false: the throwaway platform test database could not be started (see [test-global-setup])").toBe(
    true,
  );
}

/** A fresh database cloned from the migrated template (001-006 + hierarchy seed + registry sync). */
export async function cloneDb(label: string): Promise<{ pool: Pool; url: string; drop: () => Promise<void> }> {
  requireDbReady();
  const { adminBase, template } = inject("platformDb");
  const name = `t_${label}_${randomBytes(4).toString("hex")}`;
  const admin = new Client({ connectionString: `${adminBase}/postgres` });
  await admin.connect();
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
        break;
      } catch (e) {
        if (attempt >= 20) throw e;
        await new Promise((r) => setTimeout(r, 250 + Math.random() * 500));
      }
    }
  } finally {
    await admin.end();
  }
  const url = `${adminBase}/${name}`;
  const pool = new Pool({ connectionString: url, max: 6 });
  return {
    pool,
    url,
    drop: async () => {
      await pool.end();
    },
  };
}

/** The template's admin URL for a named database (TC-013 runs the migrate runner again on a clone). */
export function adminUrl(db: string): string {
  return `${inject("platformDb").adminBase}/${db}`;
}

export interface Persona {
  userId: string;
  username: string;
  templateId: string;
}

/** Creates a platform user from a role template (P-ADMIN → platform_administrator, AP personas → ap_officer). */
export async function createUser(
  pool: Pool,
  username: string,
  templateId: string,
  extraEntitlements: UserEntitlement[] = [],
): Promise<Persona> {
  const template = findRoleTemplate(templateId);
  if (!template) throw new Error(`template ${templateId} missing`);
  const store = createPgIdentityStore(pool);
  const user: PlatformUser = {
    userId: `user-${randomUUID()}`,
    username,
    passwordHash: hashPassword(randomBytes(16).toString("hex")),
    totpSecret: generateTotpSecret(),
    displayName: username,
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
  };
  await store.createUser(user, [...template.entitlements, ...extraEntitlements]);
  return { userId: user.userId, username, templateId };
}

/** Inserts a posting directly (fixtures for back-dated history; the API refuses back-dating, D-4). */
export async function insertPosting(
  pool: Pool,
  p: { userId: string; nodeId: string; role: string; from: string; to?: string | null; additional?: boolean; createdBy?: string },
): Promise<string> {
  const postingId = `pst-${randomUUID()}`;
  await pool.query(
    `INSERT INTO platform.user_posting (posting_id, user_id, node_id, role_template, is_additional_charge, effective_from, effective_to, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8)`,
    [postingId, p.userId, p.nodeId, p.role, p.additional ?? false, p.from, p.to ?? null, p.createdBy ?? "fixture"],
  );
  return postingId;
}

export interface Harness {
  gateway: AuthGateway;
  /** Full request path as server.ts serves it: auth routes → launch routes → claims headers → platform app. */
  serve: (request: Request) => Promise<Response>;
  cookie: (userId: string) => Promise<string>;
  get: (path: string, userId?: string) => Promise<Response>;
  send: (method: string, path: string, body: unknown, userId?: string) => Promise<Response>;
  /** the per-run platform signing key pair (public JWK for verifying minted launch / delegation tokens) */
  pair: Awaited<ReturnType<typeof generateTestKeyPair>>;
}

export async function harness(
  pool: Pool,
  clock: FakeClock,
  launchTargets?: Record<string, string>,
  extra: Pick<AuthGatewayOptions, "kavachServiceClient" | "appRoleStore"> = {},
): Promise<Harness> {
  const sessionSecret = randomBytes(16).toString("hex");
  const pair = await generateTestKeyPair();
  const { loadSigningKey } = await import("../../../../packages/authz/src");
  const signingKey = await loadSigningKey(await pair.privateJwkJson());
  const evidence = createPgEvidenceStore(pool);
  // ADR-006 D-P1-3: a session cookie is only honoured while its sid is a live platform_session row.
  const sessionStore = createPgSessionStore(pool);
  const gateway = createAuthGateway({
    sessionStore,
    store: createPgIdentityStore(pool),
    sessionSecret,
    now: clock.now,
    secureCookies: false,
    evidenceSink: evidence,
    evidenceReader: evidence,
    postingStore: createPgPostingStore(pool),
    signingKey,
    launchTargets,
    ...extra,
  });
  const app = createPlatformApp({ now: clock.now });
  const serve = async (request: Request): Promise<Response> => {
    const auth = await gateway.handleAuthRoute(request.clone());
    if (auth) return auth;
    const launch = await gateway.handleLaunchRoute(request.clone());
    if (launch) return launch;
    const headers = new Headers(request.headers);
    headers.delete("x-platform-claims");
    headers.delete("x-platform-claims-verified");
    const claimHeaders = await gateway.claimsHeadersFor(request.clone());
    if (claimHeaders) for (const [k, v] of Object.entries(claimHeaders)) headers.set(k, v);
    return app.fetch(new Request(request.url, { method: request.method, headers, body: request.body, duplex: "half" } as RequestInit));
  };
  const cookie = async (userId: string) => {
    const at = clock.now();
    const sid = await sessionStore.create(userId, at);
    return `platform_session=${await createSessionToken(userId, sessionSecret, at.getTime(), 8 * 3600, "totp", at.getTime(), sid)}`;
  };
  const get = async (path: string, userId?: string) =>
    serve(new Request(`http://platform${path}`, { headers: userId ? { cookie: await cookie(userId) } : {} }));
  const send = async (method: string, path: string, body: unknown, userId?: string) =>
    serve(
      new Request(`http://platform${path}`, {
        method,
        headers: { "content-type": "application/json", ...(userId ? { cookie: await cookie(userId) } : {}) },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  return { gateway, serve, cookie, get, send, pair };
}

/** Node ids used across the suites (from apps/cctns-simulator/data/ap-hierarchy.json). */
export const NODES = {
  AP: "AP",
  RNG_GUNTUR: "RNG_GUNTUR",
  RNG_ELURU: "RNG_ELURU",
  GUNTUR: "2814",
  PALNADU: "2815",
  KRISHNA: "2812",
  SDV_GNT1: "281401",
  CIR_GNT1A: "28140101",
  PS_GNT1: "28140001",
} as const;
