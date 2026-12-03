/**
 * P11 fixtures (LLD FR-012-tests "DB fixtures"): principals with server-verified postings, a per-suite fresh gate DB
 * (001 + 003, kavach-shaped) and the output factory `raise(type, nodePath, requestedBy, expiresAt?)` via raiseOutput.
 */
import { expect, inject } from "vitest";
import pg from "pg";
import { buildGateSchema } from "./gate-db";
import { raiseOutput } from "../raise";
import type { AppId } from "../migrations";
import type { PostingClaim, VerifiedPrincipal } from "../types";

export const P = {
  GNT_RANGE: "ap.rng_guntur",
  GNT: "ap.rng_guntur.2807",
  GNT1: "ap.rng_guntur.2807.280701",
  GNT1A: "ap.rng_guntur.2807.280701.28070101",
  PS1: "ap.rng_guntur.2807.280701.28070101.2807000101",
  KRS: "ap.rng_eluru.2812",
  PALNADU: "ap.rng_guntur.2818",
} as const;

export function posting(path: string, rank: string | null, level: PostingClaim["rank_level"], designation?: string, additionalCharge?: boolean): PostingClaim {
  return { path, rank, rank_level: level, designation: designation ?? (rank ? `${rank} ${path}` : null), ...(additionalCharge ? { additionalCharge } : {}) };
}

export function principal(username: string, postings: PostingClaim[], roles: string[], source: "session" | "delegation" = "session", jti?: string): VerifiedPrincipal {
  return { username, source, scopePaths: postings.map((p) => p.path), postings, roles, ...(jti ? { jti } : {}) };
}

export const PR = {
  sp_gnt: () => principal("sp_gnt", [posting(P.GNT, "SP", 4, "Superintendent of Police, Guntur")], ["sp"]),
  ig_r1: () => principal("ig_r1", [posting(P.GNT_RANGE, "IGP", 5, "Inspector General of Police, Guntur Range")], ["range_ig"]),
  dgp: () => principal("dgp", [posting("ap", "DGP", 7, "Director General of Police")], ["dgp"]),
  sdpo_gnt1: () => principal("sdpo_gnt1", [posting(P.GNT1, "DSP", 3, "SDPO Guntur-1")], ["sdpo"]),
  ci_gnt1a: () => principal("ci_gnt1a", [posting(P.GNT1A, "CI", 2, "Circle Inspector")], ["ci"]),
  sho_ps1: () => principal("sho_ps1", [posting(P.PS1, "SI", 1, "Station House Officer")], ["sho"]),
  sp_krs: () => principal("sp_krs", [posting(P.KRS, "SP", 4, "Superintendent of Police, Krishna")], ["sp"]),
  analyst_gnt: () => principal("analyst_gnt", [posting(P.GNT, null, null, null)], ["analyst"]),
  admin: () => principal("admin", [], ["platform_administrator"]),
  nopost: () => principal("nopost", [], ["sp"]),
  svc_ci: () => principal("svc_ci", [posting("ap", "DGP", 7)], ["dgp"]),
  system_risk: () => principal("system:risk-scoring", [posting("ap", "DGP", 7)], ["dgp"]),
};

export const BASIS = "Checked the linked FIRs and the allocation is proportionate";

export function gateEnv() {
  const g = inject("gateKavach");
  expect(g.ready, `gate DB not ready (TH-DB-READY: FAIL, never skip): ${g.reason}`).toBe(true);
  return g;
}

export interface SuiteDb {
  owner: pg.Pool;
  runtime: pg.Pool;
  /** dopams_worker: ai_signoff_runtime only — never a signer (AM-012-1) */
  worker: pg.Pool;
  close(): Promise<void>;
}

/** A fresh database for one suite: CREATE DATABASE, 001 + 003, CONNECT for dopams_api. */
export async function freshGateDb(name: string): Promise<SuiteDb> {
  const g = gateEnv();
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("bad db name");
  const admin = new pg.Client({ connectionString: `${g.adminBase}/postgres` });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO dopams_api, dopams_worker`);
  } finally {
    await admin.end();
  }
  const ownerUrl = `${g.adminBase}/${name}`;
  await buildGateSchema(ownerUrl);
  const runtimeUrl = g.runtimeUrl.replace(/\/[^/]+$/, `/${name}`);
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 4 });
  await owner.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  const runtime = new pg.Pool({ connectionString: runtimeUrl, max: 6 });
  const worker = new pg.Pool({ connectionString: runtimeUrl.replace("//dopams_api:", "//dopams_worker:"), max: 2 });
  return {
    owner,
    runtime,
    worker,
    async close() {
      await runtime.end();
      await worker.end();
      await owner.end();
    },
  };
}

/** Output factory (own transaction, via the package's raiseOutput as the runtime login). */
export async function raiseFixture(
  pool: pg.Pool,
  type: string,
  nodePath: string,
  requestedBy: string,
  opts: { expiresAt?: Date | string | null; payload?: object; app?: AppId; subjectRef?: string | null; explanation?: object } = {},
): Promise<string> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await raiseOutput(c, {
      app: opts.app ?? "kavach",
      outputType: type,
      nodePath,
      payload: opts.payload ?? { summary: `${type} at ${nodePath}`, value: 3 },
      ...(opts.explanation ? { explanation: opts.explanation } : {}),
      modelRef: "stub-model@1",
      requestedBy,
      ...(opts.subjectRef !== undefined ? { subjectRef: opts.subjectRef } : {}),
      ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
    });
    await c.query("COMMIT");
    return r.outputId;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export function inHours(h: number): Date {
  return new Date(Date.now() + h * 3600_000);
}

/** SQL invariants of FR-012-tests (0 rows after every DB/INT test). */
export const SQL_INVARIANTS: { name: string; sql: string }[] = [
  {
    name: "signed status without the matching sign-off",
    sql: `SELECT o.output_id FROM ai_output o LEFT JOIN ai_signoff s USING (output_id)
           WHERE (o.status = 'SIGNED_CONCUR' AND s.decision IS DISTINCT FROM 'CONCUR')
              OR (o.status = 'SIGNED_MODIFIED' AND s.decision IS DISTINCT FROM 'MODIFY')
              OR (o.status = 'REJECTED' AND s.decision IS DISTINCT FROM 'REJECT')`,
  },
  {
    name: "sign-off on an output that was not pending",
    sql: `SELECT s.signoff_id FROM ai_signoff s JOIN ai_output o USING (output_id) WHERE o.status IN ('PENDING_REVIEW','EXPIRED','INFORMATIONAL')`,
  },
  {
    name: "signer = requester / not covering / rank below minimum",
    sql: `SELECT s.signoff_id FROM ai_signoff s JOIN ai_output o USING (output_id) JOIN ai_output_type t USING (output_type)
           WHERE s.signer_user_id = o.requested_by OR NOT (o.node_path <@ s.signer_node_path) OR s.signer_rank_level < t.min_rank_level`,
  },
  {
    name: "expiry-requiring output without expiry",
    sql: `SELECT o.output_id FROM ai_output o JOIN ai_output_type t USING (output_type) WHERE t.requires_expiry AND o.expires_at IS NULL`,
  },
  { name: "signature before the output", sql: `SELECT s.signoff_id FROM ai_signoff s JOIN ai_output o USING (output_id) WHERE s.signed_at < o.created_at` },
  { name: "protected type lost its flags", sql: `SELECT output_type FROM ai_output_type WHERE is_protected AND (informational OR NOT adverse_capable)` },
];

export async function expectInvariants(pool: pg.Pool): Promise<void> {
  for (const inv of SQL_INVARIANTS) {
    const r = await pool.query(inv.sql);
    expect(r.rows, `SQL invariant violated: ${inv.name}`).toEqual([]);
  }
}
