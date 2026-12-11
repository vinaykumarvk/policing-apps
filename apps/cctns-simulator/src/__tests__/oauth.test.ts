/**
 * FR-003-tests TC-001..TC-009, TC-038, TC-041 (OAuth2 client credentials, client store, no secrets in logs).
 */
import { Writable } from "node:stream";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashSecret } from "../oauth/client-store";
import { buildServer } from "../server";
import { CLIENT_SECRETS, DbUrls, FORM, basicAuth, freshDb, q, testConfig, testServer, TEST_SECRET } from "./helpers";

let db: DbUrls;
let app: Awaited<ReturnType<typeof testServer>>;
const tok = (headers: Record<string, string>, payload: string) => app.inject({ method: "POST", url: "/cctns/v1/oauth/token", headers, payload });

beforeAll(async () => {
  db = await freshDb("oauth", { load1k: true });
  app = await testServer(db.api);
});
afterAll(async () => {
  await app?.close();
});

describe("POST /cctns/v1/oauth/token (cctnsIssueToken)", () => {
  it("TC-001 Basic auth: 200, Bearer, 900 s, 3 scopes, no-store, JWT iss/aud/sub", async () => {
    const r = await tok({ ...FORM, authorization: basicAuth("kavach-connector", CLIENT_SECRETS["kavach-connector"]) }, "grant_type=client_credentials");
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b).toMatchObject({ token_type: "Bearer", expires_in: 900, scope: "cctns.fir.read cctns.person.read cctns.changes.read" });
    expect(r.headers["cache-control"]).toBe("no-store");
    const claims = jwt.verify(b.access_token, TEST_SECRET) as jwt.JwtPayload;
    expect(claims).toMatchObject({ iss: "cctns-simulator", aud: "cctns-api", sub: "kavach-connector" });
    expect((claims.exp as number) - (claims.iat as number)).toBe(900);
    expect(jwt.decode(b.access_token, { complete: true })!.header.alg).toBe("HS256");
  });

  it("TC-002 body credentials + scope subset", async () => {
    const r = await tok(FORM, `grant_type=client_credentials&client_id=kavach-connector&client_secret=${CLIENT_SECRETS["kavach-connector"]}&scope=cctns.fir.read`);
    expect(r.statusCode).toBe(200);
    expect(r.json().scope).toBe("cctns.fir.read");
  });

  it("TC-003 both credential styles -> 400 invalid_request", async () => {
    const r = await tok({ ...FORM, authorization: basicAuth("kavach-connector", CLIENT_SECRETS["kavach-connector"]) }, `grant_type=client_credentials&client_id=kavach-connector&client_secret=${CLIENT_SECRETS["kavach-connector"]}`);
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ error: "invalid_request" });
  });

  it("TC-004 wrong secret / unknown client -> 401 invalid_client with WWW-Authenticate Basic; both run scrypt (timings within 2x)", async () => {
    const wrong = () => tok({ ...FORM, authorization: basicAuth("kavach-connector", "wrong-secret") }, "grant_type=client_credentials");
    const unknown = () => tok({ ...FORM, authorization: basicAuth("nobody", "whatever") }, "grant_type=client_credentials");
    const timed = async (f: () => ReturnType<typeof wrong>) => {
      const t = performance.now();
      const r = await f();
      return { r, ms: performance.now() - t };
    };
    const runs: { a: number[]; b: number[] } = { a: [], b: [] };
    let a!: Awaited<ReturnType<typeof wrong>>;
    let b!: Awaited<ReturnType<typeof wrong>>;
    for (let i = 0; i < 5; i++) {
      const x = await timed(wrong);
      const y = await timed(unknown);
      a = x.r;
      b = y.r;
      runs.a.push(x.ms);
      runs.b.push(y.ms);
    }
    for (const r of [a, b]) {
      expect(r.statusCode).toBe(401);
      expect(r.json()).toMatchObject({ error: "invalid_client" });
      expect(r.headers["www-authenticate"]).toBe('Basic realm="cctns"');
      expect(r.json().access_token).toBeUndefined();
    }
    const med = (v: number[]) => [...v].sort((p, q2) => p - q2)[Math.floor(v.length / 2)];
    const [da, dbt] = [med(runs.a), med(runs.b)];
    expect(Math.max(da, dbt) / Math.min(da, dbt)).toBeLessThan(2);
  });

  it("TC-005 grant_type=password -> 400 unsupported_grant_type", async () => {
    const r = await tok({ ...FORM, authorization: basicAuth("kavach-connector", CLIENT_SECRETS["kavach-connector"]) }, "grant_type=password");
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("unsupported_grant_type");
  });

  it("TC-006 missing grant_type -> 400 invalid_request; duplicated keys -> invalid_request", async () => {
    const r = await tok({ ...FORM, authorization: basicAuth("kavach-connector", CLIENT_SECRETS["kavach-connector"]) }, "scope=cctns.fir.read");
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("invalid_request");
    const d = await tok({ ...FORM, authorization: basicAuth("kavach-connector", CLIENT_SECRETS["kavach-connector"]) }, "grant_type=client_credentials&grant_type=client_credentials");
    expect(d.json().error).toBe("invalid_request");
  });

  it("TC-007 limited client asks cctns.changes.read -> 400 invalid_scope", async () => {
    const r = await tok({ ...FORM, authorization: basicAuth("contract-test-limited", CLIENT_SECRETS["contract-test-limited"]) }, "grant_type=client_credentials&scope=cctns.changes.read");
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("invalid_scope");
  });

  it("TC-008 JSON body -> 400 invalid_request", async () => {
    const r = await app.inject({ method: "POST", url: "/cctns/v1/oauth/token", headers: { "content-type": "application/json", authorization: basicAuth("kavach-connector", CLIENT_SECRETS["kavach-connector"]) }, payload: JSON.stringify({ grant_type: "client_credentials" }) });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("invalid_request");
  });

  it("TC-009 client removed from CCTNS_SIM_CLIENTS: active=false, token 401 invalid_client, old token 401 CCTNS_TOKEN_INVALID", async () => {
    const old = (await tok({ ...FORM, authorization: basicAuth("contract-test", CLIENT_SECRETS["contract-test"]) }, "grant_type=client_credentials")).json().access_token;
    const cfg = await testConfig(db.api);
    const restarted = await buildServer({ config: { ...cfg, clients: cfg.clients.filter((c) => c.client_id !== "contract-test") }, logger: false, activeCacheTtlMs: 0 });
    try {
      expect((await q(db.migrator, "SELECT active FROM cctns_api.oauth_client WHERE client_id = 'contract-test'"))[0].active).toBe(false);
      const r = await restarted.inject({ method: "POST", url: "/cctns/v1/oauth/token", headers: { ...FORM, authorization: basicAuth("contract-test", CLIENT_SECRETS["contract-test"]) }, payload: "grant_type=client_credentials" });
      expect(r.statusCode).toBe(401);
      expect(r.json().error).toBe("invalid_client");
      const g = await restarted.inject({ method: "GET", url: "/cctns/v1/firs", headers: { authorization: `Bearer ${old}` } });
      expect(g.statusCode).toBe(401);
      expect(g.json().error).toBe("CCTNS_TOKEN_INVALID");
    } finally {
      await restarted.close();
    }
    // re-seed so the other tests keep their client
    const again = await buildServer({ config: cfg, logger: false });
    await again.close();
  });

  it("TC-038 logs carry no Authorization value, client_secret or token string", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _e, cb) { lines.push(String(chunk)); cb(); } });
    const logged = await buildServer({ config: await testConfig(db.api), logger: { level: "trace", stream, redact: ["req.headers.authorization", "req.headers.cookie"] }, activeCacheTtlMs: 0 });
    try {
      const secret = CLIENT_SECRETS["kavach-connector"];
      const basic = basicAuth("kavach-connector", secret);
      const r = await logged.inject({ method: "POST", url: "/cctns/v1/oauth/token", headers: { ...FORM, authorization: basic }, payload: "grant_type=client_credentials" });
      const access = r.json().access_token as string;
      await logged.inject({ method: "GET", url: "/cctns/v1/firs", headers: { authorization: `Bearer ${access}` } });
      await logged.inject({ method: "POST", url: "/cctns/v1/oauth/token", headers: FORM, payload: `grant_type=client_credentials&client_id=kavach-connector&client_secret=${secret}` });
      await logged.inject({ method: "GET", url: "/cctns/v1/firs" }); // TC-010 path
      const all = lines.join("\n");
      expect(all.length).toBeGreaterThan(0);
      for (const s of [secret, basic.slice(6), access, "client_secret=", "scrypt$"]) expect(all).not.toContain(s);
    } finally {
      await logged.close();
    }
  });
});

describe("migrations 004/005 (TC-041)", () => {
  it("fir_change.txid is NOT NULL; oauth_client CHECKs reject client_id 'A' and scope cctns.admin; hashes stored as scrypt", async () => {
    expect((await q(db.migrator, "SELECT is_nullable FROM information_schema.columns WHERE table_schema='cctns_outbox' AND table_name='fir_change' AND column_name='txid'"))[0].is_nullable).toBe("NO");
    expect(await q(db.migrator, "SELECT change_seq FROM cctns_outbox.fir_change WHERE txid IS NULL")).toEqual([]);
    const h = await hashSecret("x-test");
    await expect(q(db.migrator, "INSERT INTO cctns_api.oauth_client (client_id, client_secret_hash, scopes) VALUES ('A', $1, '{cctns.fir.read}')", [h])).rejects.toMatchObject({ code: "23514" });
    await expect(q(db.migrator, "INSERT INTO cctns_api.oauth_client (client_id, client_secret_hash, scopes) VALUES ('abc', $1, '{cctns.admin}')", [h])).rejects.toMatchObject({ code: "23514" });
    const rows = await q(db.migrator, "SELECT client_secret_hash FROM cctns_api.oauth_client");
    for (const r of rows) expect(r.client_secret_hash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(await q(db.migrator, "SELECT client_id FROM cctns_api.oauth_client WHERE NOT (scopes <@ ARRAY['cctns.fir.read','cctns.person.read','cctns.changes.read','cctns.person.identifiers.read'])")).toEqual([]);
  });

  it("migration 006 (D-P5-2): the scopes CHECK accepts cctns.person.identifiers.read and still rejects unknown scopes", async () => {
    const h = await hashSecret("x-test");
    await q(db.migrator, "INSERT INTO cctns_api.oauth_client (client_id, client_secret_hash, scopes, active) VALUES ('ident-check', $1, '{cctns.person.identifiers.read}', false)", [h]);
    await q(db.migrator, "DELETE FROM cctns_api.oauth_client WHERE client_id = 'ident-check'");
    await expect(q(db.migrator, "INSERT INTO cctns_api.oauth_client (client_id, client_secret_hash, scopes) VALUES ('abd', $1, '{cctns.person.identifiers.write}')", [h])).rejects.toMatchObject({ code: "23514" });
  });
});
