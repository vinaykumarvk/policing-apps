/**
 * Shared fixtures of the Social Media FR-012 suites (signoff, legacy-gate, delegation, legal-mappings-read,
 * subject-signoff). Officers sign through real platform-SSO sessions (launch-token j + postings); keys and passwords
 * are generated per run (packages/ai-signoff/src/testing/domain-fixtures.ts).
 */
import { vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  createLocalUser,
  generateTestKeyPair,
  posting,
  publicKeysJson,
  ssoSession,
  type TestKeyPair,
} from "../../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { query } from "../../db";
import { buildTestApp } from "../../test-helpers";

export * from "../../../../../packages/ai-signoff/src/testing/domain-fixtures";

export const GUNTUR_DIST = "ap.rng_guntur.dst_2814";
export const GUNTUR_PS01 = "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001";
export const GUNTUR_DIST_ID = "5a7e0000-0000-4000-8000-000000002814";
export const GUNTUR_PS01_ID = "5a7e0000-0000-4000-8000-000028140001";
export const ELURU_RANGE = "ap.rng_eluru";

export interface Officer {
  userId: string;
  username: string;
  session: string;
}

export interface SmEnv {
  app: FastifyInstance;
  pair: TestKeyPair;
  /** SUPERVISOR, SP (rank 4) at the Guntur district */
  signer: Officer;
  /** a second SUPERVISOR, IG (rank 5) at the Guntur range */
  signer2: Officer;
  /** SUPERVISOR, SI (rank 1) at the Guntur district — below every min rank */
  lowRank: Officer;
  /** SUPERVISOR, rank 5 at the Eluru range — out of the Guntur jurisdiction */
  outOfScope: Officer;
  /** INTELLIGENCE_ANALYST with a rank-4 Guntur posting (requests escalations / reports) */
  analyst: Officer;
}

export async function smEnv(): Promise<SmEnv> {
  const pair = await generateTestKeyPair();
  vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", publicKeysJson(pair));
  const app = await buildTestApp();
  const mk = async (prefix: string, roles: string[], p: ReturnType<typeof posting>): Promise<Officer> => {
    const u = await createLocalUser(query, { prefix, roleKeys: roles, unitId: GUNTUR_DIST_ID });
    const session = await ssoSession(app, pair, { appId: "social-media", cookieName: "sm_auth", username: u.username, postings: [p] });
    return { ...u, session };
  };
  return {
    app,
    pair,
    signer: await mk("p12sm-sp", ["SUPERVISOR"], posting(GUNTUR_DIST, 4, "SP", "Superintendent of Police")),
    signer2: await mk("p12sm-ig", ["SUPERVISOR", "LEGAL_REVIEWER"], posting("ap.rng_guntur", 5, "IGP", "Inspector General of Police")),
    lowRank: await mk("p12sm-si", ["SUPERVISOR"], posting(GUNTUR_DIST, 1, "SI", "Sub-Inspector")),
    outOfScope: await mk("p12sm-oos", ["SUPERVISOR"], posting(ELURU_RANGE, 5, "IGP", "Inspector General of Police")),
    analyst: await mk("p12sm-an", ["INTELLIGENCE_ANALYST", "INVESTIGATOR"], posting(GUNTUR_DIST, 4, "SP", "Superintendent of Police")),
  };
}

export async function newAlert(unitId: string = GUNTUR_PS01_ID, extra: { state?: string; source?: string | null } = {}): Promise<string> {
  const r = await query(
    `INSERT INTO sm_alert (alert_type, title, unit_id, state_id, escalation_source) VALUES ('P12_GATE', 'p12 gate alert', $1, $2, $3) RETURNING alert_id`,
    [unitId, extra.state ?? "NEW", extra.source ?? null],
  );
  return r.rows[0].alert_id;
}

export async function newCase(unitId: string = GUNTUR_PS01_ID): Promise<string> {
  const r = await query(`INSERT INTO case_record (title, unit_id) VALUES ('p12 gate case', $1) RETURNING case_id`, [unitId]);
  return r.rows[0].case_id;
}

export async function statuteIds(n = 2): Promise<string[]> {
  const r = await query(`SELECT statute_id FROM statute_library WHERE is_active ORDER BY statute_id LIMIT $1`, [n]);
  return r.rows.map((x: { statute_id: string }) => x.statute_id);
}

/** An AUTO legal mapping on an sm_alert, UNLINKED (as rows created before migration 002 are). */
export async function unlinkedAutoMapping(alertId: string, statuteId?: string): Promise<string> {
  const sid = statuteId ?? (await statuteIds(1))[0];
  const r = await query(
    `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence, reviewer_status)
     VALUES ('sm_alert', $1, $2, 'AUTO', 80, 'PENDING') RETURNING mapping_id`,
    [alertId, sid],
  );
  return r.rows[0].mapping_id;
}

export async function row(table: "sm_alert" | "legal_mapping" | "report_instance" | "classification_result", pkCol: string, id: string) {
  return (await query(`SELECT * FROM ${table} WHERE ${pkCol} = $1`, [id])).rows[0];
}

export function body(r: { body: string }): any {
  return JSON.parse(r.body);
}
