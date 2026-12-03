/**
 * Shared set-up of the forensic FR-012 suites (signoff, delegation, legacy-gate, legal-mappings-read, subject-signoff).
 * Not collected by vitest (no .test.ts suffix). Officers sign through real platform-SSO sessions (launch j + postings);
 * the platform key pair is generated per run and only its public JWK reaches the app (PLATFORM_TOKEN_PUBLIC_KEYS).
 */
import { vi, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  anyUnitUnder,
  createLocalUser,
  generateTestKeyPair,
  posting,
  publicKeysJson,
  ssoSession,
  type TestKeyPair,
} from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { query } from "../db";
import { buildTestApp } from "../test-helpers";

export const GNT_DISTRICT = "ap.rng_guntur.dst_2814";
export const KRS_DISTRICT = "ap.rng_eluru.dst_2812";
/** forensic signer roles: legal approve (SUPERVISOR/LEGAL_ADVISOR), finding write + workflow (FORENSIC_ANALYST), report APPROVE (SUPERVISOR) */
export const SIGNER_ROLES = ["SUPERVISOR", "FORENSIC_ANALYST", "LEGAL_ADVISOR"];

export interface Officer {
  userId: string;
  username: string;
  token: string;
}

export interface Fr012Ctx {
  app: FastifyInstance;
  pair: TestKeyPair;
  gntUnit: { unitId: string; path: string };
  krsUnit: { unitId: string; path: string };
  /** two Guntur SPs (rank 4), a Guntur SHO (rank 1), a Krishna SP (rank 4) */
  supA: Officer;
  supB: Officer;
  sho: Officer;
  krs: Officer;
}

async function officer(app: FastifyInstance, pair: TestKeyPair, prefix: string, path: string, level: 1 | 4): Promise<Officer> {
  const u = await createLocalUser(query, { prefix, roleKeys: SIGNER_ROLES });
  const token = await ssoSession(app, pair, {
    appId: "forensic",
    cookieName: "forensic_auth",
    username: u.username,
    postings: [level === 4 ? posting(path, 4, "SP", "Superintendent of Police") : posting(path, 1, "SHO", "Station House Officer")],
  });
  return { ...u, token };
}

/** Call BEFORE anything else in beforeAll (the JWKS resolver is created when the app is built). */
export async function setupFr012(): Promise<Fr012Ctx> {
  const pair = await generateTestKeyPair();
  vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", publicKeysJson(pair));
  const app = await buildTestApp();
  const gntUnit = await anyUnitUnder(query, GNT_DISTRICT);
  const krsUnit = await anyUnitUnder(query, KRS_DISTRICT);
  return {
    app,
    pair,
    gntUnit,
    krsUnit,
    supA: await officer(app, pair, "p12-supa", GNT_DISTRICT, 4),
    supB: await officer(app, pair, "p12-supb", GNT_DISTRICT, 4),
    sho: await officer(app, pair, "p12-sho", GNT_DISTRICT, 1),
    krs: await officer(app, pair, "p12-krs", KRS_DISTRICT, 4),
  };
}

export async function newCase(unitId: string, description = "synthetic P12 case"): Promise<string> {
  const r = await query(`INSERT INTO forensic_case (title, description, unit_id) VALUES ($1, $2, $3::uuid) RETURNING case_id`, [
    `P12 case ${Date.now()}`,
    description,
    unitId,
  ]);
  return r.rows[0].case_id;
}

export async function anyStatute(offset = 0): Promise<string> {
  const r = await query(`SELECT statute_id FROM statute_library WHERE is_active IS NOT FALSE ORDER BY statute_id OFFSET $1 LIMIT 1`, [offset]);
  return r.rows[0].statute_id;
}

/** An AI (AUTO) or MANUAL legal mapping on a forensic case, unlinked (pre-cutover shape). */
export async function newMapping(caseId: string, source: "AUTO" | "MANUAL" = "AUTO", statuteOffset = 0): Promise<string> {
  const r = await query(
    `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence) VALUES ('forensic_case', $1, $2, $3, 80) RETURNING mapping_id`,
    [caseId, await anyStatute(statuteOffset), source],
  );
  return r.rows[0].mapping_id;
}

export async function newFinding(caseId: string, findingType = "MALWARE_INDICATOR"): Promise<string> {
  const r = await query(
    `INSERT INTO ai_finding (case_id, finding_type, title, description, confidence) VALUES ($1, $2, 'P12 finding', 'synthetic', 0.9) RETURNING finding_id`,
    [caseId, findingType],
  );
  return r.rows[0].finding_id;
}

/** A report awaiting approval; ai_assisted marks an LLM-drafted report (DRAFTED_DOCUMENT is raised lazily). */
export async function newReport(caseId: string, aiAssisted: boolean, state = "PENDING_APPROVAL"): Promise<string> {
  const r = await query(
    `INSERT INTO report (case_id, title, content_jsonb, state_id, ai_assisted) VALUES ($1, 'P12 report', '{"summary":"synthetic"}', $2, $3) RETURNING report_id`,
    [caseId, state, aiAssisted],
  );
  return r.rows[0].report_id;
}

export function json(res: { body: string }): any {
  return JSON.parse(res.body);
}

/** Error code of a failed SQL statement (as the owner/superuser test login): the P0001 message prefix or the SQLSTATE. */
export async function sqlError(sql: string, params: unknown[] = []): Promise<string> {
  try {
    await query(sql, params);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return err.code === "P0001" ? String(err.message).split(":")[0].trim() : String(err.code);
  }
  return "OK";
}

export function expectError(res: { statusCode: number; body: string }, status: number, code: string): void {
  expect(res.statusCode, res.body).toBe(status);
  expect(json(res).error, res.body).toBe(code);
}
