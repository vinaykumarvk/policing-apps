/**
 * FR-003-tests TC-010..TC-020 (bearer guard, FIR search, FIR detail; AT-FR003-03, AT-FR003-04, AT-FR003-06).
 */
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLIENT_SECRETS, DbUrls, FORM, IDENTIFIERS_SCOPE, TEST_SECRET, basicAuth, freshDb, q, testServer, tokenFor, withClient } from "./helpers";

let db: DbUrls;
let app: Awaited<ReturnType<typeof testServer>>;
let full = "";
let limited = "";
const get = (url: string, token?: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });

beforeAll(async () => {
  db = await freshDb("firs", { load1k: true });
  app = await testServer(db.api);
  full = await tokenFor(app, "kavach-connector");
  limited = await tokenFor(app, "contract-test-limited");
});
afterAll(async () => {
  await app?.close();
});

describe("bearer guard (§4.2)", () => {
  it("TC-010 no bearer -> 401 CCTNS_AUTH_REQUIRED + WWW-Authenticate Bearer realm", async () => {
    const r = await get("/cctns/v1/firs");
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: "CCTNS_AUTH_REQUIRED", statusCode: 401 });
    expect(r.json().requestId).toBeTruthy();
    expect(r.headers["www-authenticate"]).toBe('Bearer realm="cctns"');
  });

  it("TC-011 expired or tampered token -> 401 CCTNS_TOKEN_INVALID", async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = jwt.sign({ iss: "cctns-simulator", aud: "cctns-api", sub: "kavach-connector", scope: "cctns.fir.read", iat: now - 2000, exp: now - 1000 }, TEST_SECRET, { algorithm: "HS256", noTimestamp: true });
    const i = full.length - 3;
    const tampered = full.slice(0, i) + (full[i] === "x" ? "y" : "x") + full.slice(i + 1);
    const none = jwt.sign({ iss: "cctns-simulator", aud: "cctns-api", sub: "kavach-connector", scope: "cctns.fir.read" }, "", { algorithm: "none" } as jwt.SignOptions);
    for (const t of [expired, tampered, none, "abc"]) {
      const r = await get("/cctns/v1/firs", t);
      expect(r.statusCode).toBe(401);
      expect(r.json().error).toBe("CCTNS_TOKEN_INVALID");
    }
  });

  it("TC-012 limited token on /persons and /changes -> 403 CCTNS_SCOPE_INSUFFICIENT with insufficient_scope", async () => {
    for (const [url, scope] of [
      ["/cctns/v1/persons", "cctns.person.read"],
      ["/cctns/v1/changes?after=0", "cctns.changes.read"],
    ]) {
      const r = await get(url, limited);
      expect(r.statusCode).toBe(403);
      expect(r.json().error).toBe("CCTNS_SCOPE_INSUFFICIENT");
      expect(r.headers["www-authenticate"]).toBe(`Bearer error="insufficient_scope", scope="${scope}"`);
    }
  });
});

describe("GET /cctns/v1/firs (cctnsSearchFirs)", () => {
  it("TC-013 page_size=7 until next_page_token is null: union = all FIR ids, strictly ascending, no duplicates (AT-FR003-04)", async () => {
    const ids: number[] = [];
    let tok: string | null = null;
    let pages = 0;
    do {
      const r = await get(`/cctns/v1/firs?page_size=7${tok ? `&page_token=${encodeURIComponent(tok)}` : ""}`, full);
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.page_size).toBe(7);
      ids.push(...b.items.map((x: any) => x.fir_id));
      tok = b.next_page_token;
      pages++;
    } while (tok);
    const all = (await q(db.migrator, "SELECT fir_id FROM cctns.t_fir_registration ORDER BY fir_id")).map((r) => Number(r.fir_id));
    expect(ids).toEqual(all);
    expect(all.length).toBeGreaterThanOrEqual(1000);
    expect(pages).toBe(Math.ceil(all.length / 7));
  });

  it("TC-014 filters dist_cd, top-level crime head, status and the IST window; Z input = IST +05:30", async () => {
    let seen = 0;
    for (const st of ["CS", "UI"]) {
      const url = `/cctns/v1/firs?dist_cd=2814&crime_head_cd=PRP&fir_status_cd=${st}&reg_from=2023-01-01T00:00:00&reg_to=2023-12-31T23:59:59&page_size=200`;
      const r = await get(url, full);
      expect(r.statusCode).toBe(200);
      const items = r.json().items;
      const want = await q(
        db.migrator,
        `SELECT f.fir_id FROM cctns.t_fir_registration f JOIN cctns.m_police_station s USING (ps_cd) JOIN cctns.t_crime_details c USING (fir_id)
          WHERE s.dist_cd = '2814' AND split_part(c.crime_head_cd,'_',1) = 'PRP' AND f.fir_status_cd = $1
            AND f.fir_reg_dt BETWEEN '2023-01-01 00:00:00' AND '2023-12-31 23:59:59' ORDER BY fir_id`,
        [st],
      );
      expect(items.map((x: any) => x.fir_id)).toEqual(want.map((w) => Number(w.fir_id)));
      for (const x of items) {
        expect(x.dist_cd).toBe("2814");
        expect(x.crime_head_cd.split("_")[0]).toBe("PRP");
        expect(x.fir_status_cd).toBe(st);
        expect(x.fir_reg_dt >= "2023-01-01T00:00:00" && x.fir_reg_dt <= "2023-12-31T23:59:59").toBe(true);
      }
      seen += items.length;
    }
    expect(seen).toBeGreaterThan(0);
    // a zoned instant converts to IST: 2023-01-01T00:00:00Z = 2023-01-01 05:30:00 IST
    const first = (await q(db.migrator, "SELECT fir_reg_dt::text AS t FROM cctns.t_fir_registration ORDER BY fir_reg_dt LIMIT 1"))[0].t as string;
    const fromIst = first.replace(" ", "T");
    const asUtc = new Date(Date.parse(fromIst + "Z") - 5.5 * 3600 * 1000).toISOString().slice(0, 19) + "Z";
    const a = (await get(`/cctns/v1/firs?reg_from=${encodeURIComponent(fromIst)}&page_size=1`, full)).json().items[0];
    const b = (await get(`/cctns/v1/firs?reg_from=${encodeURIComponent(asUtc)}&page_size=1`, full)).json().items[0];
    expect(b.fir_id).toBe(a.fir_id);
    expect(a.fir_reg_dt).toBe(fromIst);
  });

  it("TC-015 a page token reused with other filters -> 400 VALIDATION_ERROR", async () => {
    const t = (await get("/cctns/v1/firs?dist_cd=2814&page_size=1", full)).json().next_page_token;
    const r = await get(`/cctns/v1/firs?dist_cd=2801&page_size=1&page_token=${encodeURIComponent(t)}`, full);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("VALIDATION_ERROR");
  });

  it.each(["page_size=0", "page_size=201", "fir_status_cd=XX", "reg_from=2024-01-02T00:00:00&reg_to=2024-01-01T00:00:00", "foo=1", "reg_from=yesterday"])("TC-016 %s -> 400 VALIDATION_ERROR", async (qs) => {
    const r = await get(`/cctns/v1/firs?${qs}`, full);
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ error: "VALIDATION_ERROR", statusCode: 400 });
  });
});

describe("GET /cctns/v1/firs/{firId} (cctnsGetFir)", () => {
  let firId = 0;
  beforeAll(async () => {
    firId = Number((await q(db.migrator, "SELECT f.fir_id FROM cctns.t_fir_registration f WHERE EXISTS (SELECT 1 FROM cctns.t_fir_person p WHERE p.fir_id = f.fir_id AND p.role_cd='ACC') ORDER BY fir_id LIMIT 1"))[0].fir_id);
  });

  it("TC-017 detail: required arrays, ETag \"<id>:<v>\", masked identifiers only", async () => {
    const r = await get(`/cctns/v1/firs/${firId}`, full);
    expect(r.statusCode).toBe(200);
    const b = r.json();
    for (const k of ["fir", "act_sections", "persons", "arrests", "seizures", "final_reports", "court_disposals"]) expect(b[k], k).toBeDefined();
    expect(r.headers.etag).toBe(`"${firId}:${b.fir.record_version}"`);
    const text = r.body;
    expect(text).not.toMatch(/"uid_no"|"mobile_no"/);
    for (const p of b.persons) {
      if (p.uid_no_masked !== null) expect(p.uid_no_masked).toMatch(/^\d{4}$/);
      if (p.mobile_no_masked !== null) expect(p.mobile_no_masked).toMatch(/^\d{4}$/);
    }
    const full12 = await q(db.migrator, "SELECT p.uid_no FROM cctns.t_fir_person fp JOIN cctns.t_person p USING (person_id) WHERE fp.fir_id = $1 AND p.uid_no IS NOT NULL", [firId]);
    for (const u of full12) expect(text).not.toContain(u.uid_no);
  });

  it("D-P5-2: cctns.person.identifiers.read adds unmasked mobile_no / uid_no per person; nothing else changes", async () => {
    const ident = await tokenFor(app, "identifiers-test", `cctns.fir.read%20${IDENTIFIERS_SCOPE}`);
    const withIds = await get(`/cctns/v1/firs/${firId}`, ident);
    expect(withIds.statusCode).toBe(200);
    const plain = (await get(`/cctns/v1/firs/${firId}`, full)).json();
    const b = withIds.json();
    const raw = await q(db.migrator, "SELECT p.person_id, p.mobile_no, p.uid_no FROM cctns.t_fir_person fp JOIN cctns.t_person p USING (person_id) WHERE fp.fir_id = $1", [firId]);
    const byId = new Map(raw.map((x) => [Number(x.person_id), x]));
    expect(b.persons.length).toBe(plain.persons.length);
    for (const [i, p] of b.persons.entries()) {
      expect(p.mobile_no).toBe(byId.get(p.person_id)?.mobile_no ?? null);
      expect(p.uid_no).toBe(byId.get(p.person_id)?.uid_no ?? null);
      const { mobile_no: _m, uid_no: _u, ...rest } = p;
      expect(rest).toEqual(plain.persons[i]);
    }
    expect({ ...b, persons: undefined }).toEqual({ ...plain, persons: undefined });
    // the same client without the scope in its token: masked only
    const noIdent = await tokenFor(app, "identifiers-test", "cctns.fir.read");
    expect((await get(`/cctns/v1/firs/${firId}`, noIdent)).body).not.toMatch(/"uid_no"|"mobile_no"/);
  });

  it("D-P5-2: a client not registered with cctns.person.identifiers.read cannot obtain it (400 invalid_scope)", async () => {
    for (const id of ["kavach-connector", "contract-test", "contract-test-limited"] as const) {
      const r = await app.inject({
        method: "POST", url: "/cctns/v1/oauth/token",
        headers: { ...FORM, authorization: basicAuth(id, CLIENT_SECRETS[id]) },
        payload: `grant_type=client_credentials&scope=cctns.fir.read%20${IDENTIFIERS_SCOPE}`,
      });
      expect(r.statusCode, id).toBe(400);
      expect(r.json().error, id).toBe("invalid_scope");
    }
  });

  it("TC-018 If-None-Match = ETag -> 304 with an empty body", async () => {
    const etag = (await get(`/cctns/v1/firs/${firId}`, full)).headers.etag as string;
    const r = await get(`/cctns/v1/firs/${firId}`, full, { "if-none-match": etag });
    expect(r.statusCode).toBe(304);
    expect(r.body).toBe("");
  });

  it("TC-019 not found / bad id (AT-FR003-06)", async () => {
    expect((await get("/cctns/v1/firs/9223372036854775807", full)).json()).toMatchObject({ error: "CCTNS_NOT_FOUND", statusCode: 404 });
    for (const bad of ["abc", "0", "-1", "9223372036854775808"]) {
      const r = await get(`/cctns/v1/firs/${bad}`, full);
      expect(r.statusCode, bad).toBe(400);
      expect(r.json().error).toBe("VALIDATION_ERROR");
    }
  });

  it("TC-020 the detail is one consistent version under concurrent FIR update + arrest insert", async () => {
    const person = Number((await q(db.migrator, "SELECT person_id FROM cctns.t_fir_person WHERE fir_id = $1 LIMIT 1", [firId]))[0].person_id);
    const ps = (await q(db.migrator, "SELECT ps_cd FROM cctns.t_fir_registration WHERE fir_id = $1", [firId]))[0].ps_cd;
    const base = (await q(db.migrator, "SELECT record_version AS v, (SELECT count(*) FROM cctns.t_arrest WHERE fir_id = $1)::int AS a FROM cctns.t_fir_registration WHERE fir_id = $1", [firId]))[0];
    const writer = withClient(db.api, async (c) => {
      for (let i = 0; i < 10; i++) {
        await c.query("BEGIN");
        await c.query("UPDATE cctns.t_fir_registration SET brief_facts = brief_facts WHERE fir_id = $1", [firId]);
        await c.query("INSERT INTO cctns.t_arrest (fir_id, person_id, arrest_type_cd, arrest_dt, ps_cd) VALUES ($1, $2, 'ARR', now(), $3)", [firId, person, ps]);
        await c.query("COMMIT");
      }
    });
    const reads: any[] = [];
    for (let i = 0; i < 50; i++) reads.push((await get(`/cctns/v1/firs/${firId}`, full)).json());
    await writer;
    // each committed writer txn adds 1 arrest and bumps the version by 2 (UPDATE + arrest child bump)
    for (const b of reads) {
      const k = b.arrests.length - base.a;
      expect(b.fir.record_version, `arrests ${b.arrests.length}`).toBe(Number(base.v) + 2 * k);
    }
  });
});
