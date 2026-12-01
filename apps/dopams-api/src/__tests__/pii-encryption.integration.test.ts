/**
 * End-to-end check of field-level PII encryption against a real database.
 * Runs only when the DB is reachable and PII_ENCRYPTION_KEY is set; the readiness
 * check happens at run time (ctx.skip), not at test-definition time.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FastifyInstance } from "fastify";
import { authInject, buildTestApp, getAuthToken, isDatabaseReady } from "../test-helpers";
import { query } from "../db";
import { isPiiEncryptionEnabled } from "../services/pii-field";

let app: FastifyInstance;
let ready = false;
let adminToken = "";

const AADHAAR = "4321 8765 2109";
const PAN = "QWERT9876Z";
const ACCOUNT = "50100123459876";

beforeAll(async () => {
  app = await buildTestApp();
  ready = (await isDatabaseReady(app)) && isPiiEncryptionEnabled();
  if (ready) adminToken = await getAuthToken(app, "admin", "password");
});

afterAll(async () => {
  await app?.close();
});

describe("PII field encryption (integration)", () => {
  let subjectId = "";

  it("stores Aadhaar, PAN and bank account numbers encrypted and returns them decrypted", async (ctx) => {
    if (!ready) return ctx.skip();
    const create = await authInject(app, adminToken, {
      method: "POST",
      url: "/api/v1/subjects",
      payload: {
        fullName: "Encryption Test Subject",
        identifiers: { aadhaarHash: AADHAAR, panNumber: PAN, voterId: "VOT1234567" },
        bankAccountDetails: [{ bank: "HDFC", account: ACCOUNT, ifsc: "HDFC0001234" }],
      },
    });
    expect(create.statusCode).toBe(201);
    subjectId = JSON.parse(create.body).subject.subject_id;
    expect(JSON.parse(create.body).subject.identifiers.aadhaarHash).toBe(AADHAAR);

    const raw = (await query(
      `SELECT identifiers::text AS ids, bank_account_details::text AS bank FROM subject_profile WHERE subject_id = $1`,
      [subjectId],
    )).rows[0];
    expect(raw.ids).not.toContain("8765");
    expect(raw.ids).not.toContain(PAN);
    expect(raw.ids).toContain("VOT1234567"); // non-sensitive identifiers stay in clear
    expect(raw.bank).not.toContain(ACCOUNT);

    const docs = (await query(
      `SELECT id.document_type, id.document_value, id.normalized_value, id.value_last4
         FROM subject_identity_link sil JOIN identity_document id ON id.document_pk = sil.document_pk
        WHERE sil.subject_id = $1 AND id.document_type IN ('AADHAAR', 'PAN')`,
      [subjectId],
    )).rows;
    expect(docs).toHaveLength(2);
    for (const d of docs) {
      expect(d.document_value.startsWith("enc:v1:")).toBe(true);
      expect(d.normalized_value.startsWith("bi:")).toBe(true);
    }

    const detail = await authInject(app, adminToken, { method: "GET", url: `/api/v1/subjects/${subjectId}?include=entities` });
    expect(detail.statusCode).toBe(200);
    const body = JSON.parse(detail.body);
    expect(body.subject.identifiers.aadhaarHash).toBe(AADHAAR);
    expect(body.subject.bank_account_details[0].account).toBe(ACCOUNT);
    const docValues = (body.entities.identities as Array<{ document_value: string }>).map((d) => d.document_value);
    expect(docValues).toContain(AADHAAR);
  });

  it("finds the subject by Aadhaar through the blind index", async (ctx) => {
    if (!ready || !subjectId) return ctx.skip();
    const res = await authInject(app, adminToken, {
      method: "GET",
      url: `/api/v1/entities/search?type=IDENTITY&doc_type=AADHAAR&value=${encodeURIComponent("432187652109")}`,
    });
    expect(res.statusCode).toBe(200);
    const subjects = JSON.parse(res.body).subjects as Array<{ subject_id: string; document_value: string }>;
    const hit = subjects.find((s) => s.subject_id === subjectId);
    expect(hit?.document_value).toBe(AADHAAR);
  });

  it("masks the identifiers for a role without PII privileges", async (ctx) => {
    if (!ready || !subjectId) return ctx.skip();
    const supervisorToken = await getAuthToken(app, "supervisor1", "password");
    const res = await authInject(app, supervisorToken, { method: "GET", url: `/api/v1/subjects/${subjectId}?include=entities` });
    if (res.statusCode === 404) return ctx.skip(); // unit scoping hid the subject
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.subject.identifiers).toBe("[REDACTED]");
    expect(JSON.stringify(body.entities.identities)).not.toContain("8765");
    expect((body.entities.identities as Array<{ document_value: string }>).map((d) => d.document_value)).toContain("XXXX2109");
  });
});
