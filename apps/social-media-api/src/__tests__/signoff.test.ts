// TS-FR012-INT-01 (Social Media part; `npm run test:social-media -- signoff`): the legacy approve paths record through
// the gate (one write path), a direct approval without a signed output is refused, the same sign-off through the
// generic, federated (delegation) and legacy endpoint yields identical ai_signoff + legacy state, sign-offs are audited,
// and the app refuses to start with an incomplete registry (FR-012-legacy §4.2 startup check, TC-024).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import path from "path";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { startupRegistryCheck } from "../ai-signoff-audit";
import { SM_LEGACY_REGISTRY } from "../ai-signoff-registry";
import {
  GOOD_BASIS,
  GUNTUR_DIST,
  body,
  delegationToken,
  gateRows,
  inject,
  newAlert,
  posting,
  row,
  smEnv,
  unlinkedAutoMapping,
  type SmEnv,
} from "./helpers/sm-signoff";

let env: SmEnv;

beforeAll(async () => {
  env = await smEnv();
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("legacy approve path records through the gate", () => {
  it.skipIf(!DB_READY)("direct approval of an AI row without a signed output → AI_GATE_SIGNOFF_REQUIRED (fail closed)", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    const err = await query(`UPDATE legal_mapping SET reviewer_status = 'APPROVED' WHERE mapping_id = $1`, [id]).then(
      () => "OK",
      (e: Error) => e.message.split(":")[0],
    );
    expect(err).toBe("AI_GATE_SIGNOFF_REQUIRED");
  });

  it.skipIf(!DB_READY)("generic (by output id), federated (delegation, by subject) and legacy endpoint produce the identical sign-off + legacy state", async () => {
    const dlg = await delegationToken(env.pair, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
    const results: Array<{ signoff: Record<string, unknown>; legacy: Record<string, unknown> }> = [];
    for (const how of ["legacy", "generic", "federated"] as const) {
      const id = await unlinkedAutoMapping(await newAlert());
      let res;
      if (how === "legacy") {
        res = await inject(env.app, env.signer.session, "PATCH", `/api/v1/legal/mappings/${id}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS });
      } else if (how === "federated") {
        res = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/subjects/${encodeURIComponent(`legal_mapping:${id}`)}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
      } else {
        // generic route by output id: the row is first raised + linked (pattern A) by the map path's helper
        void id;
        const id2 = await unlinkedAutoMapping(await newAlert());
        const { raiseLegalSuggestion } = await import("../ai-signoff-registry");
        const { pool } = await import("../db");
        const c = await pool.connect();
        let outId: string;
        try {
          await c.query("BEGIN");
          outId = await raiseLegalSuggestion(c, id2, "system:social-media:legal-mapper");
          await c.query("COMMIT");
        } finally {
          c.release();
        }
        res = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/${outId}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
        expect(res.statusCode, res.body).toBe(201);
        const lm = await row("legal_mapping", "mapping_id", id2);
        const g = await gateRows(query, `legal_mapping:${id2}`);
        results.push({ signoff: { ...g.signoffs[0], signoff_id: undefined, output_id: undefined }, legacy: { confirmed: lm.confirmed, reviewer_status: lm.reviewer_status, confirmed_by: lm.confirmed_by, linked: lm.ai_output_id === outId, uses: g.uses.length } });
        continue;
      }
      expect(res.statusCode, `${how}: ${res.body}`).toBe(200);
      const lm = await row("legal_mapping", "mapping_id", id);
      const g = await gateRows(query, `legal_mapping:${id}`);
      results.push({ signoff: { ...g.signoffs[0], signoff_id: undefined, output_id: undefined }, legacy: { confirmed: lm.confirmed, reviewer_status: lm.reviewer_status, confirmed_by: lm.confirmed_by, linked: lm.ai_output_id === body(res).outputId, uses: g.uses.length } });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    expect(results[0].legacy).toEqual({ confirmed: true, reviewer_status: "APPROVED", confirmed_by: env.signer.userId, linked: true, uses: 1 });
  });

  it.skipIf(!DB_READY)("every sign-off attempt is audited (signoff.submit ALLOWED / DENIED) in audit_log", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    const denied = await inject(env.app, env.lowRank.session, "PATCH", `/api/v1/legal/mappings/${id}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(denied.statusCode).toBe(403);
    const ok = await inject(env.app, env.signer.session, "PATCH", `/api/v1/legal/mappings/${id}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(ok.statusCode, ok.body).toBe(200);
    const rows = await query(
      `SELECT event_type, actor_id, payload_jsonb FROM audit_log WHERE entity_type = 'ai_output' AND payload_jsonb->>'action' = 'signoff.submit'
         AND actor_id = ANY($1::uuid[]) ORDER BY created_at`,
      [[env.lowRank.userId, env.signer.userId]],
    );
    const mine = rows.rows.filter((r: { payload_jsonb: { resource: string } }) => r.payload_jsonb.resource.includes(id) || r.payload_jsonb.resource.includes(body(ok).outputId));
    expect(mine.map((r: { event_type: string }) => r.event_type)).toEqual(["SIGNOFF_DENIED", "SIGNOFF_SUBMIT"]);
    expect(mine[0].payload_jsonb).toMatchObject({ outcome: "DENIED", errorCode: "AI_SIGNOFF_RANK", actor: env.lowRank.username });
    expect(JSON.stringify(mine)).not.toContain(GOOD_BASIS); // never the basis / payload
  });
});

describe("startup registry check (FR-012-legacy §4.2, TC-024)", () => {
  it.skipIf(!DB_READY)("complete registry passes; a trg_gate table missing or mapped to NO_LEGACY_STATE → exit 1", async () => {
    const exits: number[] = [];
    const log = { error: () => undefined };
    expect(await startupRegistryCheck(SM_LEGACY_REGISTRY, undefined, (c) => void exits.push(c), log)).toBe(true);
    const { sm_alert: _omit, ...missing } = SM_LEGACY_REGISTRY;
    void _omit;
    expect(await startupRegistryCheck(missing, undefined, (c) => void exits.push(c), log)).toBe(false);
    expect(await startupRegistryCheck({ ...SM_LEGACY_REGISTRY, report_instance: "NO_LEGACY_STATE" }, undefined, (c) => void exits.push(c), log)).toBe(false);
    expect(exits).toEqual([1, 1]);
    const gated = await query(`SELECT DISTINCT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = 'trg_gate' ORDER BY 1`);
    expect(gated.rows.map((r: { relname: string }) => r.relname)).toEqual(Object.keys(SM_LEGACY_REGISTRY).sort());
  });
});

describe("single write path (lint, §10)", () => {
  it("no direct insert into the ai_signoff table anywhere in apps/social-media-api (signOffAndApply only)", () => {
    const root = path.resolve(__dirname, "..", "..");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        if (f === "node_modules" || f === "dist") continue;
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|sql)$/.test(f) && /insert\s+into\s+ai_signoff\b/i.test(readFileSync(p, "utf8"))) hits.push(p);
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
