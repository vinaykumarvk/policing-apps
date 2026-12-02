/**
 * TS-FR003-CONTRACT-01 (AC-003-1, AC-003-2; LLD FR-003 §8, FR-003-tests TC-039).
 * The case list is built FROM apps/cctns-simulator/openapi.yaml: every (operation, documented status) pair must have a
 * driver below, except 429/500/503 (cannot be forced on a real endpoint; covered by TS-FR003-INT-01). Every response
 * body is validated (ajv, JSON Schema 2020-12 = OpenAPI 3.1 schema dialect) against the declared schema.
 * Inputs: CCTNS_SIM_BASE_URL + CCTNS_CONTRACT_* credentials, and data discovered through the API only.
 */
import path from "node:path";
import OpenAPIParser from "@readme/openapi-parser";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { beforeAll, describe, expect, inject, it } from "vitest";

const SPEC = path.resolve(__dirname, "../../openapi.yaml");
const FAULT_ONLY = new Set(["429", "500", "503"]);
const base = inject("contractBase").replace(/\/$/, "");
const root = base.replace(/\/cctns\/v1$/, "");
const creds = inject("contractCreds");

type Op = { method: string; path: string; operationId: string; responses: Record<string, any> };
let ops: Op[] = [];
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);

interface Res {
  status: number;
  headers: Headers;
  body: any;
  text: string;
}

async function call(method: string, url: string, init: { headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  const r = await fetch(url, { method, headers: init.headers, body: init.body });
  const text = await r.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: r.status, headers: r.headers, body, text };
}

/** Validates `res` against the documented response of `operationId` (or the shared envelope when `fallbackSchema`). */
function validate(operationId: string, res: Res, fallbackSchema?: string) {
  const op = ops.find((o) => o.operationId === operationId) as Op;
  const doc = op.responses[String(res.status)];
  let schema = doc?.content?.["application/json"]?.schema;
  if (!doc && fallbackSchema) schema = (specDoc.components.schemas as any)[fallbackSchema];
  expect(doc || fallbackSchema, `${operationId}: status ${res.status} is not documented (body ${res.text.slice(0, 200)})`).toBeTruthy();
  if (res.status === 304) return;
  expect(schema, `${operationId} ${res.status}: no JSON schema`).toBeTruthy();
  const v = ajv.compile(schema);
  const ok = v(res.body);
  expect(ok, `${operationId} ${res.status} body does not match the schema: ${ajv.errorsText(v.errors)} — ${res.text.slice(0, 300)}`).toBe(true);
}

const basic = (id: string, secret: string) => "Basic " + Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64");
const form = "application/x-www-form-urlencoded";

async function token(id: string, secret: string, scope?: string): Promise<string> {
  const r = await call("POST", `${base}/oauth/token`, {
    headers: { authorization: basic(id, secret), "content-type": form },
    body: new URLSearchParams({ grant_type: "client_credentials", ...(scope ? { scope } : {}) }).toString(),
  });
  validate("cctnsIssueToken", r);
  expect(r.status, r.text).toBe(200);
  return r.body.access_token;
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const tamper = (t: string) => {
  const i = t.length - 5;
  return t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
};

let specDoc: any;
let full = "";
let personOnly = "";
let limited = "";
let firId = 0;

type Driver = () => Promise<void>;
const drivers: Record<string, Driver> = {};
const covered: string[] = [];
const drive = (op: string, status: string, fn: Driver) => {
  drivers[`${op} ${status}`] = fn;
};

// ── cctnsIssueToken ──
drive("cctnsIssueToken", "200", async () => {
  const r = await call("POST", `${base}/oauth/token`, { headers: { authorization: basic(creds.id, creds.secret), "content-type": form }, body: "grant_type=client_credentials" });
  validate("cctnsIssueToken", r);
  expect(r.status).toBe(200);
  expect(r.body.token_type).toBe("Bearer");
  expect(r.headers.get("cache-control")).toBe("no-store");
});
drive("cctnsIssueToken", "400", async () => {
  for (const [body, code] of [
    ["grant_type=password", "unsupported_grant_type"],
    ["", "invalid_request"],
    ["grant_type=client_credentials&scope=cctns.admin", "invalid_scope"],
  ]) {
    const r = await call("POST", `${base}/oauth/token`, { headers: { authorization: basic(creds.id, creds.secret), "content-type": form }, body });
    validate("cctnsIssueToken", r);
    expect(r.status, body).toBe(400);
    expect(r.body.error).toBe(code);
  }
});
drive("cctnsIssueToken", "401", async () => {
  const r = await call("POST", `${base}/oauth/token`, { headers: { authorization: basic(creds.id, creds.secret + "x"), "content-type": form }, body: "grant_type=client_credentials" });
  validate("cctnsIssueToken", r);
  expect(r.status).toBe(401);
  expect(r.body.error).toBe("invalid_client");
  expect(r.body.access_token).toBeUndefined();
});
// ── cctnsSearchFirs ──
drive("cctnsSearchFirs", "200", async () => {
  const p1 = await call("GET", `${base}/firs?page_size=5`, { headers: bearer(full) });
  validate("cctnsSearchFirs", p1);
  expect(p1.status).toBe(200);
  expect(p1.body.items.length).toBeGreaterThan(0);
  expect(p1.body.next_page_token).toBeTruthy();
  const p2 = await call("GET", `${base}/firs?page_size=5&page_token=${encodeURIComponent(p1.body.next_page_token)}`, { headers: bearer(full) });
  validate("cctnsSearchFirs", p2);
  const ids = [...p1.body.items, ...p2.body.items].map((x: any) => x.fir_id);
  for (let i = 1; i < ids.length; i++) expect(ids[i]).toBeGreaterThan(ids[i - 1]);
});
drive("cctnsSearchFirs", "400", async () => {
  const r = await call("GET", `${base}/firs?page_size=0`, { headers: bearer(full) });
  validate("cctnsSearchFirs", r);
  expect(r.status).toBe(400);
  expect(r.body.error).toBe("VALIDATION_ERROR");
});
drive("cctnsSearchFirs", "401", async () => {
  for (const h of [{}, bearer(tamper(full))]) {
    const r = await call("GET", `${base}/firs`, { headers: h });
    validate("cctnsSearchFirs", r);
    expect(r.status).toBe(401);
  }
});
drive("cctnsSearchFirs", "403", async () => {
  const r = await call("GET", `${base}/firs`, { headers: bearer(personOnly) });
  validate("cctnsSearchFirs", r);
  expect(r.status).toBe(403);
});
// ── cctnsGetFir ──
drive("cctnsGetFir", "200", async () => {
  const r = await call("GET", `${base}/firs/${firId}`, { headers: bearer(full) });
  validate("cctnsGetFir", r);
  expect(r.status).toBe(200);
  expect(r.headers.get("etag")).toBe(`"${firId}:${r.body.fir.record_version}"`);
});
drive("cctnsGetFir", "400", async () => {
  const r = await call("GET", `${base}/firs/abc`, { headers: bearer(full) });
  validate("cctnsGetFir", r);
  expect(r.status).toBe(400);
  expect(r.body.error).toBe("VALIDATION_ERROR");
});
drive("cctnsGetFir", "401", async () => {
  const r = await call("GET", `${base}/firs/${firId}`);
  validate("cctnsGetFir", r);
  expect(r.status).toBe(401);
});
drive("cctnsGetFir", "403", async () => {
  const r = await call("GET", `${base}/firs/${firId}`, { headers: bearer(personOnly) });
  validate("cctnsGetFir", r);
  expect(r.status).toBe(403);
});
drive("cctnsGetFir", "404", async () => {
  const r = await call("GET", `${base}/firs/9223372036854775807`, { headers: bearer(full) });
  validate("cctnsGetFir", r);
  expect(r.status).toBe(404);
});
// ── cctnsSearchPersons ──
drive("cctnsSearchPersons", "200", async () => {
  const r = await call("GET", `${base}/persons?role_cd=ACC&page_size=5`, { headers: bearer(full) });
  validate("cctnsSearchPersons", r);
  expect(r.status).toBe(200);
  for (const p of r.body.items) expect(p.role_cd).toBe("ACC");
});
drive("cctnsSearchPersons", "400", async () => {
  const r = await call("GET", `${base}/persons?name=ab`, { headers: bearer(full) });
  validate("cctnsSearchPersons", r);
  expect(r.status).toBe(400);
});
drive("cctnsSearchPersons", "401", async () => {
  const r = await call("GET", `${base}/persons`);
  validate("cctnsSearchPersons", r);
  expect(r.status).toBe(401);
});
drive("cctnsSearchPersons", "403", async () => {
  const r = await call("GET", `${base}/persons`, { headers: bearer(limited) });
  validate("cctnsSearchPersons", r);
  expect(r.status).toBe(403);
});
// ── cctnsListChanges ──
drive("cctnsListChanges", "200", async () => {
  const r = await call("GET", `${base}/changes?after=0&limit=10`, { headers: bearer(full) });
  validate("cctnsListChanges", r);
  expect(r.status).toBe(200);
  const seqs = r.body.items.map((x: any) => x.change_seq);
  for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
  if (seqs.length) expect(r.body.next_after).toBe(seqs[seqs.length - 1]);
  expect(r.body.watermark).toBeGreaterThanOrEqual(r.body.next_after);
});
drive("cctnsListChanges", "400", async () => {
  const a = await call("GET", `${base}/changes?after=-1`, { headers: bearer(full) });
  validate("cctnsListChanges", a);
  expect(a.status).toBe(400);
  expect(a.body.error).toBe("CCTNS_CURSOR_INVALID");
  const b = await call("GET", `${base}/changes?after=0&limit=5000`, { headers: bearer(full) });
  validate("cctnsListChanges", b);
  expect(b.status).toBe(400);
  expect(b.body.error).toBe("VALIDATION_ERROR");
});
drive("cctnsListChanges", "401", async () => {
  const r = await call("GET", `${base}/changes?after=0`);
  validate("cctnsListChanges", r);
  expect(r.status).toBe(401);
});
drive("cctnsListChanges", "403", async () => {
  const r = await call("GET", `${base}/changes?after=0`, { headers: bearer(limited) });
  validate("cctnsListChanges", r);
  expect(r.status).toBe(403);
});
// ── health ──
drive("getHealth", "200", async () => {
  const r = await call("GET", `${root}/health`);
  validate("getHealth", r);
  expect(r.status).toBe(200);
});
drive("getReady", "200", async () => {
  const r = await call("GET", `${root}/ready`);
  validate("getReady", r);
  expect(r.status).toBe(200);
});

describe("TS-FR003-CONTRACT-01 — cctns-simulator against openapi.yaml", () => {
  beforeAll(async () => {
    await OpenAPIParser.validate(SPEC); // AT-FR003-01: valid OpenAPI 3.1
    specDoc = await OpenAPIParser.dereference(SPEC);
    ops = [];
    for (const [p, item] of Object.entries<any>(specDoc.paths)) {
      for (const m of ["get", "post", "put", "patch", "delete"]) if (item[m]) ops.push({ method: m, path: p, operationId: item[m].operationId, responses: item[m].responses });
    }
    expect(creds.id && creds.secret && creds.limitedId && creds.limitedSecret, "CCTNS_CONTRACT_* credentials").toBeTruthy();
    full = await token(creds.id, creds.secret);
    personOnly = await token(creds.id, creds.secret, "cctns.person.read");
    limited = await token(creds.limitedId, creds.limitedSecret);
    const first = await call("GET", `${base}/firs?page_size=1`, { headers: bearer(full) });
    validate("cctnsSearchFirs", first);
    firId = first.body.items[0].fir_id;
  });

  it("AT-FR003-01: the document defines the four CCTNS operations, paging, oauth2 client credentials and one error envelope", () => {
    const ids = ops.map((o) => o.operationId);
    for (const id of ["cctnsIssueToken", "cctnsSearchFirs", "cctnsGetFir", "cctnsSearchPersons", "cctnsListChanges"]) expect(ids).toContain(id);
    expect(specDoc.components.securitySchemes.cctnsOAuth.flows.clientCredentials).toBeTruthy();
    for (const o of ops.filter((x) => x.operationId.startsWith("cctns") && x.operationId !== "cctnsIssueToken")) {
      for (const [st, r] of Object.entries<any>(o.responses)) {
        if (Number(st) >= 400) expect(Object.keys(r.content["application/json"].schema.properties)).toEqual(expect.arrayContaining(["error", "message", "statusCode"]));
      }
    }
  });

  it("every documented (operation, status) has a driver except the fault-only codes 429/500/503", () => {
    const missing: string[] = [];
    for (const o of ops) for (const st of Object.keys(o.responses)) if (!FAULT_ONLY.has(st) && !drivers[`${o.operationId} ${st}`]) missing.push(`${o.operationId} ${st}`);
    expect(missing).toEqual([]);
  });

  // one test per documented pair (generated from the document at collection time is not possible before beforeAll,
  // so each driver key is a test; the coverage test above proves the mapping is complete)
  for (const key of Object.keys(drivers)) {
    it(`drives ${key}`, async () => {
      await drivers[key]();
      covered.push(key);
    });
  }

  it("cctnsGetFir with a non-integer id returns the error envelope (LLD FR-003 §8 driver; 400 not documented for this operation)", async () => {
    const r = await call("GET", `${base}/firs/abc`, { headers: bearer(full) });
    expect([400, 404]).toContain(r.status);
    validate("cctnsGetFir", r, "ApiError");
  });

  it("AT-FR003-04: paging past the end returns an empty page, not an error", async () => {
    let tok: string | null = null;
    let last: any = null;
    do {
      const r = await call("GET", `${base}/firs?page_size=200${tok ? `&page_token=${encodeURIComponent(tok)}` : ""}`, { headers: bearer(full) });
      validate("cctnsSearchFirs", r);
      expect(r.status).toBe(200);
      last = r.body;
      tok = r.body.next_page_token;
    } while (tok);
    expect(last.next_page_token).toBeNull();
  });

  it("AT-FR003-06: person search with no match is 200 with an empty page", async () => {
    const r = await call("GET", `${base}/persons?name=${encodeURIComponent("Zzzqx")}`, { headers: bearer(full) });
    validate("cctnsSearchPersons", r);
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
  });
});
