/** FR-003-tests TC-021..TC-023 (GET /cctns/v1/persons; AT-FR003-06 second step). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DbUrls, freshDb, q, testServer, tokenFor } from "./helpers";

let db: DbUrls;
let app: Awaited<ReturnType<typeof testServer>>;
let full = "";
const get = (url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${full}` } });

beforeAll(async () => {
  db = await freshDb("persons", { load1k: true });
  app = await testServer(db.api);
  full = await tokenFor(app, "kavach-connector");
});
afterAll(async () => {
  await app?.close();
});

async function all(qs: string): Promise<any[]> {
  const out: any[] = [];
  let tok: string | null = null;
  do {
    const r = await get(`/cctns/v1/persons?${qs}&page_size=200${tok ? `&page_token=${encodeURIComponent(tok)}` : ""}`);
    expect(r.statusCode, r.body).toBe(200);
    out.push(...r.json().items);
    tok = r.json().next_page_token;
  } while (tok);
  return out;
}

describe("GET /cctns/v1/persons (cctnsSearchPersons)", () => {
  it("TC-021 house-name prefix 'Kot' + role ACC: only matching persons, one item per (person, role), masked ids", async () => {
    const items = await all("name=Kot&role_cd=ACC");
    expect(items.length).toBeGreaterThan(0);
    const want = await q(db.migrator, "SELECT DISTINCT p.person_id FROM cctns.t_person p JOIN cctns.t_fir_person fp USING (person_id) WHERE fp.role_cd = 'ACC' AND p.name_en ILIKE 'Kot%' ORDER BY 1");
    expect(items.map((x) => x.person_id)).toEqual(want.map((w) => Number(w.person_id)));
    for (const x of items) {
      expect(x.name_en.toLowerCase().startsWith("kot")).toBe(true);
      expect(x.role_cd).toBe("ACC");
      expect(x).not.toHaveProperty("uid_no");
      expect(x).not.toHaveProperty("mobile_no");
      if (x.uid_no_masked !== null) expect(x.uid_no_masked).toMatch(/^\d{4}$/);
    }
    const keys = items.map((x) => `${x.person_id}|${x.role_cd}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("TC-021 Telugu prefix కొత్ matches name_te", async () => {
    const items = await all(`name=${encodeURIComponent("కొత్")}`);
    expect(items.length).toBeGreaterThan(0);
    for (const x of items) expect(x.name_te.startsWith("కొత్")).toBe(true);
  });

  it("TC-022 LIKE wildcards are literal: name=%%% -> 200 with 0 items (AT-FR003-06 empty page)", async () => {
    for (const n of ["%%%", "___", "a\\_%"]) {
      const r = await get(`/cctns/v1/persons?name=${encodeURIComponent(n)}`);
      expect(r.statusCode).toBe(200);
      expect(r.json().items).toEqual([]);
    }
  });

  it("TC-023 name shorter than 3 -> 400 VALIDATION_ERROR; unknown params / bad enums too", async () => {
    for (const qs of ["name=ab", "role_cd=XYZ", "gender_cd=Q", "foo=1", "page_size=0"]) {
      const r = await get(`/cctns/v1/persons?${qs}`);
      expect(r.statusCode, qs).toBe(400);
      expect(r.json().error).toBe("VALIDATION_ERROR");
    }
  });

  it("paging by (person_id, role) is complete for a FIR filter", async () => {
    const fir = Number((await q(db.migrator, "SELECT fir_id FROM cctns.t_fir_person GROUP BY fir_id ORDER BY count(*) DESC LIMIT 1"))[0].fir_id);
    const want = await q(db.migrator, "SELECT person_id, role_cd FROM cctns.t_fir_person WHERE fir_id = $1 ORDER BY person_id, role_cd", [fir]);
    const items: any[] = [];
    let tok: string | null = null;
    do {
      const r = await get(`/cctns/v1/persons?fir_id=${fir}&page_size=1${tok ? `&page_token=${encodeURIComponent(tok)}` : ""}`);
      items.push(...r.json().items);
      tok = r.json().next_page_token;
    } while (tok);
    expect(items.map((x) => `${x.person_id}|${x.role_cd}`)).toEqual(want.map((w) => `${w.person_id}|${w.role_cd}`));
  });
});
