/**
 * TS-FR002-DB-01 — truth isolation as the RUNTIME LOGINS (FR-002-tests TC-028; AT-FR002-12 first step; AC-002-6, AC-004-6).
 * cctns_sim_api (CCTNS_SIM_DATABASE_URL, member of cctns_writer) and kavach_api (CCTNS_QUERY_DATABASE_URL, member of
 * kavach_query + kavach_scope_binder) must get SQLSTATE 42501 on every cctns_truth table; kavach_analytics
 * (CCTNS_TRUTH_DATABASE_URL, kavach_eval) may read it. The serving logins also cannot read the OAuth client store
 * except the simulator itself.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { DbUrls, freshDb, q, withClient } from "./helpers";

const TRUTH = ["generator_run", "hotspot", "anomaly_station_week", "repeat_offender"];
let db: DbUrls;

async function sqlstate(url: string, sql: string, setRole?: string): Promise<string> {
  return withClient(url, async (c) => {
    try {
      await c.query("BEGIN");
      if (setRole) await c.query(`SET LOCAL ROLE ${setRole}`);
      await c.query(sql);
      await c.query("ROLLBACK");
      return "00000";
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      return String((e as { code?: string }).code);
    }
  });
}

beforeAll(async () => {
  db = await freshDb("isolation", { load1k: true });
});

describe("truth isolation (TS-FR002-DB-01)", () => {
  it("the runtime logins are what they claim (not superuser, not owners, expected memberships)", async () => {
    const who = async (url: string) =>
      (await q(url, "SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su, pg_has_role(current_user, 'cctns_writer', 'MEMBER') AS w, pg_has_role(current_user, 'kavach_query', 'MEMBER') AS kq, pg_has_role(current_user, 'kavach_eval', 'MEMBER') AS ev"))[0];
    expect(await who(db.api)).toEqual({ u: "cctns_sim_api", su: false, w: true, kq: false, ev: false });
    expect(await who(db.query)).toEqual({ u: "kavach_api", su: false, w: false, kq: true, ev: false });
    expect(await who(db.truth)).toEqual({ u: "kavach_analytics", su: false, w: false, kq: false, ev: true });
    const owners = await q(db.migrator, "SELECT DISTINCT pg_get_userbyid(c.relowner) AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('cctns','cctns_truth','cctns_outbox','cctns_scope','cctns_api') AND c.relkind IN ('r','S')");
    expect(owners).toEqual([{ o: "cctns_sim_migrator" }]);
  });

  it.each(TRUTH)("TC-028 cctns_sim_api: SELECT 1 FROM cctns_truth.%s -> 42501", async (t) => {
    expect(await sqlstate(db.api, `SELECT 1 FROM cctns_truth.${t} LIMIT 1`)).toBe("42501");
  });

  it.each(TRUTH)("TC-028 kavach_api after SET ROLE kavach_query: SELECT 1 FROM cctns_truth.%s -> 42501 (and as the login itself)", async (t) => {
    expect(await sqlstate(db.query, `SELECT 1 FROM cctns_truth.${t} LIMIT 1`, "kavach_query")).toBe("42501");
    expect(await sqlstate(db.query, `SELECT 1 FROM cctns_truth.${t} LIMIT 1`)).toBe("42501");
  });

  it.each(TRUTH)("TC-028 kavach_analytics (kavach_eval) can read cctns_truth.%s", async (t) => {
    expect(await sqlstate(db.truth, `SELECT 1 FROM cctns_truth.${t} LIMIT 1`)).toBe("00000");
  });

  it("planted rows exist, so the denials above are not vacuous", async () => {
    const n = await q(db.truth, "SELECT (SELECT count(*) FROM cctns_truth.repeat_offender)::int AS r, (SELECT count(*) FROM cctns_truth.hotspot)::int AS h");
    expect(n[0].r).toBeGreaterThan(0);
    expect(n[0].h).toBe(78);
  });

  it("the OAuth client store (cctns_api.oauth_client) is unreadable by kavach_query and kavach_eval; runtime logins cannot write truth/scope", async () => {
    expect(await sqlstate(db.query, "SELECT 1 FROM cctns_api.oauth_client")).toBe("42501");
    expect(await sqlstate(db.truth, "SELECT 1 FROM cctns_api.oauth_client")).toBe("42501");
    expect(await sqlstate(db.api, "SELECT 1 FROM cctns_api.oauth_client")).toBe("00000");
    expect(await sqlstate(db.api, "INSERT INTO cctns_truth.repeat_offender (run_id, person_id) SELECT run_id, 1 FROM cctns_truth.generator_run")).toBe("42501");
    expect(await sqlstate(db.api, "UPDATE cctns_scope.station_scope SET node_path = 'ap' WHERE false")).toBe("42501");
    expect(await sqlstate(db.api, "TRUNCATE cctns.t_appeal")).toBe("42501");
    expect(await sqlstate(db.query, "INSERT INTO cctns.m_state VALUES ('99','x')")).toBe("42501");
  });
});
