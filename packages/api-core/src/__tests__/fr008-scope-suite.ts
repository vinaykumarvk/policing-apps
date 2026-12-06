// FR-008 domain-app scope suite (TS-FR008-INT-02, dopams/forensic/social-media part), run by
// apps/{dopams,forensic,social-media}-api/src/__tests__/hierarchy-scope.test.ts (`npm run test:<app> -- scope`).
// Not a test file itself (no *.test.ts suffix).
//
// FR-008-tests: TC-056 (path scoping incl. range / sub-division / circle), TC-057 (IDOR single read → the app's 404),
// TC-058 (unmapped/NULL unit = state node `ap`, D-9), TC-059 (direct-login legacy mode), TC-061 (non-AP tenant without
// paths → legacy), TC-063 (AP session without paths → 403 SCOPE_NOT_RESOLVED), TC-064 / TC-065 (backfill).
// Acceptance: AT-FR008-09, AT-FR008-12 (domain part).
//
// Sessions are real platform-SSO exchanges (FR-015 D-2): per-run Ed25519 keys, only the public JWK reaches the app.
// Every fixture row/unit is created here with a random suffix and removed in afterAll; nothing else is touched.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateTestKeyPair, launchClaims, publicKeysJson, signLaunch, type TestKeyPair } from "../../../authz/src/__tests__/helpers";
import { applyHierarchyBackfill, DEFAULT_HIERARCHY_FILES, DEFAULT_ORG_UNIT_MAP, loadNodePaths, readOrgUnitMap } from "../migrations/hierarchy-backfill";
import type { QueryFn } from "../types";

type AppId = "dopams" | "forensic" | "social-media";
/** Session cookie of each domain app (createAuthMiddleware cookieName). */
const SESSION_COOKIE: Record<AppId, string> = { dopams: "dopams_auth", forensic: "forensic_auth", "social-media": "sm_auth" };

export interface ScopeSuiteConfig {
  appId: AppId;
  buildApp: (logger?: boolean) => Promise<FastifyInstance>;
  query: QueryFn;
  pool: Pool;
  dbReady: boolean;
  getAuthToken: (app: FastifyInstance, username: string, password: string) => Promise<string>;
  /** dopams/forensic: organization_unit.code is the map key; social-media has no code column (unit_id is the key) */
  unitKey: "code" | "unit_id";
  entity: {
    listUrl: string;
    listKey: string;
    idField: string;
    singleUrl: (id: string) => string;
    notFoundCode: string;
    /** inserts one fixture row on `unitId` (null = no unit) and returns its id */
    insert: (unitId: string | null, title: string) => Promise<string>;
    table: string;
    idColumn: string;
    deleteSql: string; // DELETE … WHERE <id> = ANY($1::uuid[])
  };
}

const SSO = "/api/v1/auth/platform-sso";
const P = {
  GNT1: "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001",
  GNT5: "ap.rng_guntur.dst_2814.sdv_281401.cir_28140102.ps_28140005",
  GNT2: "ap.rng_guntur.dst_2814.sdv_281402.cir_28140201.ps_28140002",
  PLN: "ap.rng_guntur.dst_2815.sdv_281501.cir_28150101.ps_28150001",
  KRS: "ap.rng_eluru.dst_2812.sdv_281201.cir_28120101.ps_28120001",
} as const;
type FixtureKey = keyof typeof P | "UNMAPPED";

/** Personas of the acceptance fixtures (FR-008-tests §Setup). */
const PERSONAS = {
  "P-DGP": ["ap"],
  "P-IG-R1": ["ap.rng_guntur"],
  "P-SP-GNT": ["ap.rng_guntur.dst_2814"],
  "P-SDPO-GNT1": ["ap.rng_guntur.dst_2814.sdv_281401"],
  "P-CI-GNT1A": ["ap.rng_guntur.dst_2814.sdv_281401.cir_28140101"],
} as const;

/** Hard expectations (FR-008 AT-FR008-09, D-9). */
const EXPECTED: Record<keyof typeof PERSONAS, FixtureKey[]> = {
  "P-DGP": ["GNT1", "GNT5", "GNT2", "PLN", "KRS", "UNMAPPED"],
  "P-IG-R1": ["GNT1", "GNT5", "GNT2", "PLN"],
  "P-SP-GNT": ["GNT1", "GNT5", "GNT2"],
  "P-SDPO-GNT1": ["GNT1", "GNT5"],
  "P-CI-GNT1A": ["GNT1"],
};

export function runFr008ScopeSuite(cfg: ScopeSuiteConfig): void {
  const { appId } = cfg;
  const run = `fr008-${randomUUID().slice(0, 8)}`;
  let keys: TestKeyPair;
  let app: FastifyInstance;
  const unitIds: Partial<Record<FixtureKey, string>> = {};
  const rowIds: Partial<Record<FixtureKey, string>> = {};
  const extraUnits: string[] = [];

  async function createUnit(label: string, path: string | null): Promise<string> {
    const unitId = randomUUID();
    if (cfg.unitKey === "code") {
      await cfg.query(`INSERT INTO organization_unit (unit_id, name, code) VALUES ($1::uuid, $2, $3)`, [unitId, `${run} ${label}`, `${run}-${label}`]);
    } else {
      await cfg.query(`INSERT INTO organization_unit (unit_id, name, unit_type, is_active) VALUES ($1::uuid, $2, 'POLICE_STATION', true)`, [
        unitId,
        `${run} ${label}`,
      ]);
    }
    if (path) await cfg.query(`UPDATE organization_unit SET hierarchy_path = $2::ltree WHERE unit_id = $1::uuid`, [unitId, path]);
    return unitId;
  }

  async function session(paths: readonly string[], tenant = "ap-police"): Promise<string> {
    const token = await signLaunch(launchClaims({ a: appId, u: "admin", t: tenant, j: [...paths], postings: [] }), {
      key: keys.privateKey,
      kid: keys.kid,
    });
    const res = await app.inject({ method: "POST", url: SSO, payload: { token } });
    expect(res.statusCode, res.body).toBe(200);
    // AM-P05-M2 (P12): the session JWT travels only in the HttpOnly cookie (no token in the JSON body).
    const cookie = String(res.headers["set-cookie"] ?? "").split(";")[0];
    const eq = cookie.indexOf("=");
    expect(eq, "platform-sso set no session cookie").toBeGreaterThan(0);
    return decodeURIComponent(cookie.slice(eq + 1));
  }

  // PPB-003 (AM-PPB003): the domain apps accept the session only from their session cookie.
  const get = (token: string, url: string) => app.inject({ method: "GET", url, cookies: { [SESSION_COOKIE[appId]]: token } });

  async function visibleFixtures(token: string): Promise<FixtureKey[]> {
    const res = await get(token, cfg.entity.listUrl);
    expect(res.statusCode, res.body).toBe(200);
    const ids = new Set((JSON.parse(res.body)[cfg.entity.listKey] as Array<Record<string, string>>).map((r) => r[cfg.entity.idField]));
    return (Object.keys(rowIds) as FixtureKey[]).filter((k) => ids.has(rowIds[k]!)).sort();
  }

  /** SQL ground truth, written independently of the route predicate (LEFT JOIN instead of a scalar sub-select). */
  async function groundTruth(paths: readonly string[]): Promise<FixtureKey[]> {
    const ids = Object.values(rowIds);
    const res = await cfg.query(
      `SELECT t.${cfg.entity.idColumn}::text AS id FROM ${cfg.entity.table} t
       LEFT JOIN organization_unit ou ON ou.unit_id = t.unit_id
       WHERE t.${cfg.entity.idColumn} = ANY($1::uuid[]) AND COALESCE(ou.hierarchy_path, 'ap'::ltree) <@ ANY($2::ltree[])`,
      [ids, [...paths]],
    );
    const visible = new Set(res.rows.map((r: { id: string }) => r.id));
    return (Object.keys(rowIds) as FixtureKey[]).filter((k) => visible.has(rowIds[k]!)).sort();
  }

  beforeAll(async () => {
    if (!cfg.dbReady) return;
    keys = await generateTestKeyPair();
    vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", publicKeysJson(keys));
    process.env.VITEST = "true";
    process.env.RATE_LIMIT_MAX = "10000";
    app = await cfg.buildApp(false);
    await app.ready();
    for (const k of Object.keys(P) as Array<keyof typeof P>) unitIds[k] = await createUnit(k, P[k]);
    unitIds.UNMAPPED = await createUnit("UNMAPPED", null);
    for (const k of Object.keys(unitIds) as FixtureKey[]) rowIds[k] = await cfg.entity.insert(unitIds[k]!, `${run} ${k} record`);
  });

  afterAll(async () => {
    if (!cfg.dbReady) return;
    await cfg.query(cfg.entity.deleteSql, [Object.values(rowIds)]).catch(() => undefined);
    await cfg.query(`DELETE FROM organization_unit WHERE unit_id = ANY($1::uuid[])`, [[...Object.values(unitIds), ...extraUnits]]).catch(() => undefined);
    await app?.close().catch(() => undefined);
    vi.unstubAllEnvs();
  });

  describe(`${appId}: FR-008 hierarchy scope (TS-FR008-INT-02)`, () => {
    // TH-DB-READY: the scope cases must never pass vacuously (P07-X2 selects only this suite).
    it("requires the database (DB_READY)", () => {
      expect(cfg.dbReady, "no database: the FR-008 scope cases cannot run (set the app's DATABASE_URL)").toBe(true);
    });
    it.skipIf(!cfg.dbReady)(
      "fresh install (migrate once, then seed once): every unit in deploy/hierarchy/org-unit-map.csv carries its node path",
      async () => {
        // The suite DB is built exactly that way (test-env.sh up: scripts/migrate.ts, then scripts/seed.ts). The backfill in
        // migrate ran before the seeded AP units existed; seed.ts applies it after inserting them. Nothing here re-runs it.
        const rows = readOrgUnitMap(DEFAULT_ORG_UNIT_MAP).filter((r) => r.app === appId);
        expect(rows.length).toBeGreaterThan(0);
        const paths = loadNodePaths(DEFAULT_HIERARCHY_FILES);
        const res = await cfg.query(
          `SELECT ${cfg.unitKey}::text AS k, hierarchy_path::text AS p FROM organization_unit WHERE ${cfg.unitKey}::text = ANY($1::text[])`,
          [rows.map((r) => r.unitKey)],
        );
        const actual = Object.fromEntries(res.rows.map((r: { k: string; p: string | null }) => [r.k, r.p]));
        const expected = Object.fromEntries(rows.map((r) => [r.unitKey, paths.get(r.nodeCode) ?? "unknown node"]));
        expect(actual).toEqual(expected);
      },
    );
    it.skipIf(!cfg.dbReady)("TC-056 / AT-FR008-09 range, district, sub-division and circle sessions see exactly their subtree (= SQL ground truth)", async () => {
      for (const [persona, paths] of Object.entries(PERSONAS) as Array<[keyof typeof PERSONAS, readonly string[]]>) {
        const token = await session(paths);
        const visible = await visibleFixtures(token);
        expect(visible, persona).toEqual([...EXPECTED[persona]].sort());
        expect(visible, `${persona} ground truth`).toEqual(await groundTruth(paths));
      }
    });

    it.skipIf(!cfg.dbReady)("TC-057 out-of-scope single read → the app's existing 404, body carries no Krishna data", async () => {
      const sp = await session(PERSONAS["P-SP-GNT"]);
      const res = await get(sp, cfg.entity.singleUrl(rowIds.KRS!));
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body).error).toBe(cfg.entity.notFoundCode);
      expect(res.body).not.toContain("KRS");
      const own = await get(sp, cfg.entity.singleUrl(rowIds.GNT1!));
      expect(own.statusCode).toBe(200);
      expect(own.body).toContain(rowIds.GNT1!);
    });

    it.skipIf(!cfg.dbReady)("TC-058 / D-9 a row on an unmapped (NULL hierarchy_path) unit is invisible to SP Guntur and visible to DGP", async () => {
      const sp = await session(PERSONAS["P-SP-GNT"]);
      expect(await visibleFixtures(sp)).not.toContain("UNMAPPED");
      expect((await get(sp, cfg.entity.singleUrl(rowIds.UNMAPPED!))).statusCode).toBe(404);
      const dgp = await session(PERSONAS["P-DGP"]);
      expect(await visibleFixtures(dgp)).toContain("UNMAPPED");
      expect((await get(dgp, cfg.entity.singleUrl(rowIds.UNMAPPED!))).statusCode).toBe(200);
    });

    it.skipIf(!cfg.dbReady)("TC-059 / TC-061 direct-login and non-AP tenant sessions without paths keep the legacy unit filter", async () => {
      const direct = await cfg.getAuthToken(app, "admin", "password");
      expect(direct).toBeTruthy();
      const legacy = await visibleFixtures(direct);
      const kerala = await session([], "kerala-police");
      expect(await visibleFixtures(kerala)).toEqual(legacy);
      // The legacy filter is unit-based: none of the AP fixture units is the admin's unit.
      const adminUnit = await cfg.query(`SELECT unit_id::text AS u FROM user_account WHERE username = 'admin'`);
      const own = adminUnit.rows[0]?.u ?? null;
      expect(Object.values(unitIds)).not.toContain(own);
      expect(legacy.length === 0 || legacy.length === Object.keys(rowIds).length).toBe(true);
    });

    it.skipIf(!cfg.dbReady)("TC-063 / AT-FR008-12 AP session without postings (j = []) → 403 SCOPE_NOT_RESOLVED on list and single read", async () => {
      const none = await session([], "ap-police");
      for (const url of [cfg.entity.listUrl, cfg.entity.singleUrl(rowIds.GNT1!)]) {
        const res = await get(none, url);
        expect(res.statusCode, url).toBe(403);
        expect(JSON.parse(res.body).error, url).toBe("SCOPE_NOT_RESOLVED");
      }
    });
  });

  describe(`${appId}: FR-008 hierarchy_path backfill (scope)`, () => {
    let dir: string;
    const fixture: Record<string, string> = {};
    let control: string;
    beforeAll(async () => {
      if (!cfg.dbReady) return;
      dir = mkdtempSync(join(tmpdir(), "fr008-backfill-"));
      for (const label of ["BF1", "BF2", "BF3"]) {
        const id = await createUnit(label, null);
        extraUnits.push(id);
        fixture[label] = cfg.unitKey === "code" ? `${run}-${label}` : id;
      }
      control = await createUnit("BFCTRL", null);
      extraUnits.push(control);
    });
    afterAll(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    const checksum = async () =>
      (
        await cfg.query(
          `SELECT md5(string_agg((to_jsonb(o) - 'hierarchy_path')::text, ',' ORDER BY o.unit_id)) AS c FROM organization_unit o WHERE o.unit_id = ANY($1::uuid[])`,
          [extraUnits],
        )
      ).rows[0].c as string;
    const paths = async () =>
      (
        await cfg.query(`SELECT unit_id::text AS u, hierarchy_path::text AS p FROM organization_unit WHERE unit_id = ANY($1::uuid[]) ORDER BY unit_id`, [extraUnits])
      ).rows as Array<{ u: string; p: string | null }>;

    it.skipIf(!cfg.dbReady)("TC-064 backfill: 3 rows updated, then 0; only hierarchy_path changes; unmapped units logged", async () => {
      const csv = join(dir, "map.csv");
      writeFileSync(
        csv,
        [
          "app,unit_key,node_code",
          `${appId},${fixture.BF1},28140001`,
          `${appId},${fixture.BF2},2815`,
          `${appId},${fixture.BF3},SWU_CID`,
          // a row of another app is not this app's business (it is resolved by that app's own migrate run)
          `${appId === "dopams" ? "forensic" : "dopams"},${run}-BF1,2812`,
        ].join("\n") + "\n",
      );
      const before = await checksum();
      const logs: string[] = [];
      const first = await applyHierarchyBackfill(cfg.pool, appId, { csvPath: csv, log: (m) => logs.push(m) });
      expect(first.updated).toBe(3);
      const second = await applyHierarchyBackfill(cfg.pool, appId, { csvPath: csv, log: (m) => logs.push(m) });
      expect(second.updated).toBe(0);
      expect(second.unchanged).toBe(3);
      expect(await checksum()).toBe(before);
      const after = new Map((await paths()).map((r) => [r.u, r.p]));
      expect(after.get(control)).toBeNull();
      const controlKey = cfg.unitKey === "code" ? `${run}-BFCTRL` : control;
      expect(first.unmapped).toContain(controlKey);
      expect(logs[0]).toMatch(new RegExp(`^\\[BACKFILL\\] ${appId}: 3 updated, 0 unchanged; unmapped units: .*${controlKey}`));
      const mapped = [...after.values()].filter(Boolean).sort();
      expect(mapped).toEqual(["ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001", "ap.rng_guntur.dst_2815", "ap.swu_cid"].sort());
    });

    it.skipIf(!cfg.dbReady)("TC-065 backfill: an unknown node_code aborts (throws) and updates no row", async () => {
      const id = await createUnit("BFNOPE", null);
      extraUnits.push(id);
      const key = cfg.unitKey === "code" ? `${run}-BFNOPE` : id;
      const csv = join(dir, "bad.csv");
      writeFileSync(csv, `app,unit_key,node_code\n${appId},${key},28140002\n${appId},${key},NOPE\n`);
      await expect(applyHierarchyBackfill(cfg.pool, appId, { csvPath: csv, log: () => undefined })).rejects.toThrow(/unknown node_code NOPE/);
      const row = await cfg.query(`SELECT hierarchy_path::text AS p FROM organization_unit WHERE unit_id = $1::uuid`, [id]);
      expect(row.rows[0].p).toBeNull();
    });
  });
}
