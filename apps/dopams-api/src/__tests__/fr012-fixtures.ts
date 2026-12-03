/**
 * DOPAMS FR-012 test fixtures (not a test file): one app built with a per-run platform key, officers that sign
 * through real platform-SSO sessions (launch j + postings), and rows created in the seeded AP units.
 * Shared builders: packages/ai-signoff/src/testing/domain-fixtures.ts.
 */
import { vi, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import type { PostingClaim } from "@policing-platform/authz";
import {
  GOOD_BASIS,
  anyUnitUnder,
  createLocalUser,
  delegationToken,
  generateTestKeyPair,
  inject,
  posting,
  publicKeysJson,
  ssoSession,
  type TestKeyPair,
} from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { buildApp } from "../app";
import { query } from "../db";

export { GOOD_BASIS, inject, posting, delegationToken };
export const DISTRICT = "ap.rng_guntur.dst_2814";
export const OTHER_DISTRICT = "ap.rng_eluru";

export interface Officer {
  userId: string;
  username: string;
  token: string;
  postings: PostingClaim[];
}

export interface Fr012Env {
  app: FastifyInstance;
  pair: TestKeyPair;
  unit: { unitId: string; path: string };
  officer: (prefix: string, roleKeys: string[], postings: PostingClaim[]) => Promise<Officer>;
}

/** Call in beforeAll BEFORE anything else builds the app (the JWKS env is read at build time). */
export async function setupFr012(): Promise<Fr012Env> {
  const pair = await generateTestKeyPair();
  vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", publicKeysJson(pair));
  const app = await buildApp(false);
  await app.ready();
  const unit = await anyUnitUnder(query, DISTRICT);
  const officer = async (prefix: string, roleKeys: string[], postings: PostingClaim[]): Promise<Officer> => {
    const u = await createLocalUser(query, { prefix, roleKeys, unitId: unit.unitId });
    const token = await ssoSession(app, pair, { appId: "dopams", cookieName: "dopams_auth", username: u.username, postings });
    return { ...u, token, postings };
  };
  return { app, pair, unit, officer };
}

export async function newAlert(unitId: string | null, state = "ASSIGNED"): Promise<string> {
  const r = await query(
    `INSERT INTO alert (alert_type, title, unit_id, state_id, severity) VALUES ('FR012_TEST', 'fr012 alert', $1, $2, 'HIGH') RETURNING alert_id`,
    [unitId, state],
  );
  return r.rows[0].alert_id;
}

export async function anyStatute(offset = 0): Promise<string> {
  const r = await query(`SELECT statute_id FROM statute_library WHERE is_active ORDER BY statute_id OFFSET $1 LIMIT 1`, [offset]);
  return r.rows[0].statute_id;
}

/** An AI-originated (AUTO, unlinked) mapping on an alert of the test unit — as a pre-cutover / unlinked row. */
export async function newMapping(alertId: string, source = "AUTO", statuteOffset = 0): Promise<string> {
  const r = await query(
    `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence)
     VALUES ('dopams_alert', $1, $2, $3, 80) RETURNING mapping_id`,
    [alertId, await anyStatute(statuteOffset), source],
  );
  return r.rows[0].mapping_id;
}

export async function newSubject(unitId: string): Promise<string> {
  const r = await query(`INSERT INTO subject_profile (full_name, unit_id) VALUES ('FR012 Synthetic Subject', $1) RETURNING subject_id`, [unitId]);
  return r.rows[0].subject_id;
}

export async function newTemplate(token: string, app: FastifyInstance): Promise<string> {
  const res = await inject(app, token, "POST", "/api/v1/unocross/templates", {
    templateName: "FR012 Template",
    templateType: "HAWALA",
    queryTemplate: "SELECT * FROM financial_transaction WHERE subject_id = :subjectId",
  });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body).template.template_id;
}

export const concur = (basis = GOOD_BASIS) => ({ decision: "CONCUR", basis });
export const reject = (basis = GOOD_BASIS) => ({ decision: "REJECT", basis });

export async function row(table: string, pkCol: string, pk: string): Promise<Record<string, any>> {
  return (await query(`SELECT * FROM ${table} WHERE ${pkCol} = $1`, [pk])).rows[0];
}

export function body(res: { body: string }): any {
  return JSON.parse(res.body);
}
