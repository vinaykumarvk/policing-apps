// TS-FR008-INT-01 (hierarchy part) — docs/spec/ap-kavach/lld/FR-008-tests.md TC-010..TC-017, TC-020..TC-024 and the
// SQL invariants; acceptance AT-FR008-01, AT-FR008-02, AT-FR008-E01 (server side). Real Postgres (TH-DB-READY).
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrationManifest } from "../../../../packages/api-core/src/migrations/manifest";
import { migrationManifest as platformMigrations } from "../migration-manifest";
import { seedHierarchy, type HierarchySeedNode } from "../seed/hierarchy-seed";
import { cloneDb, createUser, fakeClock, harness, NODES, type Harness, type Persona } from "./fr008-helpers";

const REPO = resolve(__dirname, "../../../..");
const HIERARCHY_FILE = join(REPO, "apps/cctns-simulator/data/ap-hierarchy.json");
const STATEWIDE_FILE = join(REPO, "apps/platform-api/seed/ap-statewide-units.json");
const fileNodes = (JSON.parse(readFileSync(HIERARCHY_FILE, "utf8")) as { nodes: HierarchySeedNode[] }).nodes;

let db: Awaited<ReturnType<typeof cloneDb>>;
let pool: Pool;
let h: Harness;
let reader: Persona;
const clock = fakeClock();

beforeAll(async () => {
  db = await cloneDb("hierarchy");
  pool = db.pool;
  h = await harness(pool, clock);
  reader = await createUser(pool, "p-sp-gnt", "ap_officer");
});

afterAll(async () => {
  await db?.drop();
});

describe("TC-010 migration 005/006 are byte copies of schema-amendments.sql", () => {
  it("005 = l.3-61 and 006 = l.63-82 (sha256)", () => {
    const amendments = readFileSync(join(REPO, "docs/spec/ap-kavach/data-model/schema-amendments.sql"), "utf8").split("\n");
    const range = (a: number, b: number) => `${amendments.slice(a - 1, b).join("\n")}\n`;
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const migration = (f: string) => readFileSync(join(__dirname, "../migrations", f), "utf8");
    expect(sha(migration("005_hierarchy_postings.sql"))).toBe(sha(range(3, 61)));
    expect(sha(migration("006_hierarchy_parent_level.sql"))).toBe(sha(range(63, 82)));
  });
});

describe("TC-011 seed loads the FR-002 file verbatim (AT-FR008-01)", () => {
  it("node count = file + 5; stations match path, cctns code and coordinates; ancestor levels ordered; code unique", async () => {
    const count = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM platform.hierarchy_node");
    expect(count.rows[0].n).toBe(fileNodes.length + 5);

    const rows = await pool.query<{ node_id: string; path: string; cctns_ps_cd: string | null; latitude: number | null; longitude: number | null }>(
      "SELECT node_id, path::text AS path, cctns_ps_cd, latitude::float8 AS latitude, longitude::float8 AS longitude FROM platform.hierarchy_node WHERE level = 'POLICE_STATION'",
    );
    const byId = new Map(rows.rows.map((r) => [r.node_id, r]));
    const stations = fileNodes.filter((n) => n.level === "POLICE_STATION");
    expect(rows.rowCount).toBe(stations.length);
    for (const s of stations) {
      const r = byId.get(s.node_id);
      expect(r, s.node_id).toBeDefined();
      expect(r!.path).toBe(s.path);
      expect(r!.cctns_ps_cd).toBe(s.cctns_ps_cd);
      const withheld = s.coords_withheld === true;
      expect(r!.latitude).toBe(withheld ? null : s.latitude);
      expect(r!.longitude).toBe(withheld ? null : s.longitude);
    }

    const badAncestry = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM platform.hierarchy_node s
        WHERE s.level = 'POLICE_STATION'
          AND (SELECT array_agg(a.level ORDER BY nlevel(a.path)) FROM platform.hierarchy_node a WHERE a.path @> s.path AND a.node_id <> s.node_id)
              NOT IN (ARRAY['STATE','RANGE','DISTRICT','SUB_DIVISION','CIRCLE'], ARRAY['STATE','COMMISSIONERATE','DISTRICT','SUB_DIVISION','CIRCLE'])`,
    );
    expect(badAncestry.rows[0].n).toBe(0);
    const dupCodes = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM (SELECT code FROM platform.hierarchy_node GROUP BY code HAVING count(*) > 1) d",
    );
    expect(dupCodes.rows[0].n).toBe(0);
  });
});

describe("TC-012 state-wide units (AT-FR008-02)", () => {
  it("5 STATEWIDE_UNIT rows under AP with ap.swu_* paths", async () => {
    const r = await pool.query<{ node_id: string; parent_id: string; path: string }>(
      "SELECT node_id, parent_id, path::text AS path FROM platform.hierarchy_node WHERE level = 'STATEWIDE_UNIT' ORDER BY node_id",
    );
    expect(r.rows.map((x) => x.node_id)).toEqual(["SWU_CID", "SWU_CYBER", "SWU_GRP", "SWU_INT", "SWU_WOMEN"]);
    for (const row of r.rows) {
      expect(row.parent_id).toBe("AP");
      expect(row.path).toBe(`ap.${row.node_id.toLowerCase()}`);
    }
  });
});

describe("TC-013 seed idempotent", () => {
  it("re-running the migrate runner applies 0 migrations and leaves the hierarchy byte-identical", async () => {
    const fingerprint = async () =>
      (
        await pool.query<{ n: number; md5: string }>(
          "SELECT count(*)::int AS n, md5(string_agg(path::text || name_en || name_te, ',' ORDER BY node_id)) AS md5 FROM platform.hierarchy_node",
        )
      ).rows[0];
    const before = await fingerprint();
    const { applied } = await runMigrationManifest(pool, platformMigrations, { log: () => undefined });
    expect(applied).toEqual([]);
    expect(await fingerprint()).toEqual(before);
  });
});

describe("TC-014/TC-015 seed safety (file copies)", () => {
  it("TC-014 a moved station is refused and the transaction rolls back", async () => {
    const other = await cloneDb("moved");
    try {
      const dir = mkdtempSync(join(tmpdir(), "fr008-"));
      const nodes = fileNodes.map((n) => ({ ...n }));
      const station = nodes.find((n) => n.level === "POLICE_STATION")!;
      const sibling = nodes.find((n) => n.level === "CIRCLE" && n.node_id !== station.parent_code)!;
      station.path = `${sibling.path}.${station.path.split(".").pop()}`;
      station.parent_code = sibling.code;
      const file = join(dir, "moved.json");
      writeFileSync(file, JSON.stringify({ version: 1, nodes }));
      const before = await other.pool.query("SELECT md5(string_agg(node_id || path::text || active::text, ',' ORDER BY node_id)) AS m FROM platform.hierarchy_node");
      await expect(seedHierarchy(other.pool, { hierarchyFile: file, statewideFile: STATEWIDE_FILE, log: () => undefined })).rejects.toThrow(
        /moved/,
      );
      const after = await other.pool.query("SELECT md5(string_agg(node_id || path::text || active::text, ',' ORDER BY node_id)) AS m FROM platform.hierarchy_node");
      expect(after.rows[0].m).toBe(before.rows[0].m);
    } finally {
      await other.drop();
    }
  });

  it("TC-015 nodes absent from the file are deactivated, never deleted", async () => {
    const other = await cloneDb("absent");
    try {
      const circle = fileNodes.find((n) => n.level === "CIRCLE")!;
      const kept = fileNodes.filter((n) => n.path !== circle.path && !n.path.startsWith(`${circle.path}.`));
      const removed = fileNodes.length - kept.length;
      const dir = mkdtempSync(join(tmpdir(), "fr008-"));
      const file = join(dir, "absent.json");
      writeFileSync(file, JSON.stringify({ version: 1, nodes: kept }));
      const result = await seedHierarchy(other.pool, { hierarchyFile: file, statewideFile: STATEWIDE_FILE, log: () => undefined });
      expect(result.deactivated).toBe(removed);
      const r = await other.pool.query<{ total: number; inactive: number }>(
        "SELECT count(*)::int AS total, count(*) FILTER (WHERE NOT active)::int AS inactive FROM platform.hierarchy_node WHERE path <@ $1::ltree",
        [circle.path],
      );
      expect(r.rows[0]).toEqual({ total: removed, inactive: removed });
    } finally {
      await other.drop();
    }
  });
});

describe("TC-016/TC-017 hierarchy triggers (F-009, CAV-B10 D-7)", () => {
  const insert = (id: string, level: string, parent: string, path: string) =>
    pool.query(
      `INSERT INTO platform.hierarchy_node (node_id, code, level, name_en, name_te, parent_id, path)
       VALUES ($1, $1, $2, $1, $1, $3, $4::ltree)`,
      [id, level, parent, path],
    );
  const expectInvalid = async (p: Promise<unknown>) => {
    try {
      await p;
      expect.unreachable("insert should have been refused");
    } catch (e) {
      expect((e as { code?: string }).code).toBe("P0001");
      expect((e as Error).message).toBe("HIERARCHY_PATH_INVALID");
    }
  };

  it("TC-016 path must be parent path + one label", async () => {
    await expectInvalid(insert("T16_X", "RANGE", "AP", "ap.rng_guntur.x"));
  });

  it("TC-017 parent level order", async () => {
    await expectInvalid(insert("T17_PS", "POLICE_STATION", NODES.GUNTUR, "ap.rng_guntur.dst_2814.ps_t17"));
    await expectInvalid(insert("T17_DST", "DISTRICT", "AP", "ap.dst_t17"));
    await insert("T17_CIR", "CIRCLE", NODES.SDV_GNT1, "ap.rng_guntur.dst_2814.sdv_281401.cir_t17");
    await pool.query("DELETE FROM platform.hierarchy_node WHERE node_id = 'T17_CIR'");
  });
});

describe("API-PLAT-001/002 node search and breadcrumb", () => {
  const search = (qs: string) => h.get(`/api/v1/platform/hierarchy/nodes?${qs}`, reader.userId);

  it("TC-020 search by English, Telugu and code; too-short q refused (AT-FR008-E01 server side)", async () => {
    // §7.2 orders by nlevel(path), then name_en: the Guntur RANGE (nlevel 2) precedes the Guntur DISTRICT (nlevel 3),
    // and Guntur is the first DISTRICT returned.
    for (const q of ["Gun", encodeURIComponent("గుంటూరు")]) {
      const r = await search(`q=${q}`);
      expect(r.status).toBe(200);
      const { nodes } = (await r.json()) as { nodes: Array<{ nodeId: string; level: string; path: string }> };
      const levels = nodes.map((n) => n.path.split(".").length);
      expect(levels).toEqual([...levels].sort((a, b) => a - b));
      expect(nodes.find((n) => n.level === "DISTRICT")?.nodeId).toBe(NODES.GUNTUR);
    }
    const byCode = (await (await search("q=2814")).json()) as { nodes: Array<{ nodeId: string; nameEn: string; nameTe: string; path: string; level: string }> };
    expect(byCode.nodes[0]).toMatchObject({ nodeId: "2814", nameEn: "Guntur", nameTe: "గుంటూరు", path: "ap.rng_guntur.dst_2814", level: "DISTRICT" });
    const short = await search("q=g");
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: { code: "ADMIN_BODY_INVALID" } });
    const none = await h.get("/api/v1/platform/hierarchy/nodes", reader.userId);
    expect(none.status).toBe(400);
  });

  it("TC-021 under + level filters; limit bound", async () => {
    const r = await search("under=ap.rng_guntur&level=DISTRICT");
    const { nodes } = (await r.json()) as { nodes: Array<{ nodeId: string; path: string; level: string }> };
    expect(nodes.map((n) => n.nodeId).sort()).toEqual(["2814", "2815", "2816", "2817", "2818"]);
    expect(nodes.every((n) => n.level === "DISTRICT" && n.path.startsWith("ap.rng_guntur."))).toBe(true);
    const tooMany = await search("level=DISTRICT&limit=201");
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual({ error: { code: "ADMIN_BODY_INVALID" } });
    expect((await search("under=AP.X")).status).toBe(400);
    expect((await search("level=COUNTY")).status).toBe(400);
  });

  it("TC-022 LIKE wildcards are literal", async () => {
    const r = await search(`q=${encodeURIComponent("%_")}`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { nodes: unknown[] }).nodes).toEqual([]);
  });

  it("TC-023 node with ancestors; unknown id → 404", async () => {
    const r = await h.get(`/api/v1/platform/hierarchy/nodes/${NODES.PS_GNT1}`, reader.userId);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { node: { nodeId: string; cctnsPsCd: string }; ancestors: Array<{ level: string }> };
    expect(body.node.nodeId).toBe(NODES.PS_GNT1);
    expect(body.node.cctnsPsCd).toBe("28140001");
    expect(body.ancestors.map((a) => a.level)).toEqual(["STATE", "RANGE", "DISTRICT", "SUB_DIVISION", "CIRCLE"]);
    const missing = await h.get("/api/v1/platform/hierarchy/nodes/NOPE", reader.userId);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "HIERARCHY_NODE_NOT_FOUND" } });
  });

  it("TC-024 unauthenticated → 401 AUTH_REQUIRED", async () => {
    for (const path of ["/api/v1/platform/hierarchy/nodes?q=Gun", `/api/v1/platform/hierarchy/nodes/${NODES.GUNTUR}`, "/api/v1/platform/me/scope"]) {
      const r = await h.get(path);
      expect(r.status, path).toBe(401);
      expect(await r.json()).toEqual({ error: { code: "AUTH_REQUIRED" } });
    }
  });
});

describe("SQL invariants (FR-008-tests: must return 0)", () => {
  it("path, parent-level and registry gate invariants hold after the seed", async () => {
    const queries = [
      `SELECT count(*)::int AS n FROM platform.hierarchy_node c JOIN platform.hierarchy_node p ON p.node_id = c.parent_id
        WHERE subpath(c.path, 0, nlevel(c.path) - 1) <> p.path`,
      `SELECT count(*)::int AS n FROM platform.hierarchy_node c JOIN platform.hierarchy_node p ON p.node_id = c.parent_id
        WHERE NOT ((c.level IN ('RANGE','COMMISSIONERATE','STATEWIDE_UNIT') AND p.level='STATE') OR (c.level='DISTRICT' AND p.level IN ('RANGE','COMMISSIONERATE'))
          OR (c.level='SUB_DIVISION' AND p.level='DISTRICT') OR (c.level='CIRCLE' AND p.level='SUB_DIVISION') OR (c.level='POLICE_STATION' AND p.level='CIRCLE'))`,
      `SELECT count(*)::int AS n FROM platform.app_registry WHERE launch_url IS NOT NULL AND (platform_claim_gate_status <> 'passed' OR NOT server_side_claims_enforced)`,
    ];
    for (const q of queries) {
      expect((await pool.query<{ n: number }>(q)).rows[0].n, q).toBe(0);
    }
  });
});
