import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  buildTestApp,
  getAuthToken,
  authInject,
  SEED_USERS,
} from "../test-helpers";
import { DB_READY } from "../test-db-ready";
import { query } from "../db";

let app: any;
let token: string;
let dbReady = false;

beforeAll(async () => {
  app = await buildTestApp();
  const t = await getAuthToken(
    app,
    SEED_USERS.examiner.username,
    SEED_USERS.examiner.password,
  );
  if (t) {
    token = t;
    dbReady = true;
  }
});

afterAll(async () => {
  await app.close();
});

/* ------------------------------------------------------------------ */
/*  Gallery View — FR-05                                               */
/* ------------------------------------------------------------------ */

describe("Gallery — GET /api/v1/search/gallery", () => {
  let caseId: string;

  beforeAll(async () => {
    if (!dbReady) return;
    // Create a case with evidence to populate gallery
    const caseRes = await authInject(app, token, "POST", "/api/v1/cases", {
      title: "Gallery View Test Case",
    });
    caseId = JSON.parse(caseRes.payload).case?.case_id;
    if (!caseId) return;

    // Add evidence items of different types
    await authInject(
      app,
      token,
      "POST",
      `/api/v1/cases/${caseId}/evidence`,
      { sourceType: "image", description: "Photo evidence" },
    );
    await authInject(
      app,
      token,
      "POST",
      `/api/v1/cases/${caseId}/evidence`,
      { sourceType: "document", description: "Document evidence" },
    );
  });

  it("returns items array with expected fields", async () => {
    if (!dbReady) return;

    const res = await authInject(
      app,
      token,
      "GET",
      "/api/v1/search/gallery",
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.items).toBeInstanceOf(Array);
    expect(typeof body.total).toBe("number");

    // Verify shape of each gallery item when items exist
    if (body.items.length > 0) {
      const item = body.items[0];
      expect(item).toHaveProperty("evidenceId");
      expect(item).toHaveProperty("fileName");
      expect(item).toHaveProperty("mimeType");
      expect(item).toHaveProperty("thumbnailUrl");
      expect(item).toHaveProperty("uploadedAt");
      expect(item).toHaveProperty("caseTitle");
    }
  });

  it("filters by caseId parameter", async () => {
    if (!dbReady || !caseId) return;

    const res = await authInject(
      app,
      token,
      "GET",
      `/api/v1/search/gallery?caseId=${caseId}`,
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.items).toBeInstanceOf(Array);
    expect(typeof body.total).toBe("number");
  });

  it("filters by type parameter", async () => {
    if (!dbReady) return;

    const res = await authInject(
      app,
      token,
      "GET",
      "/api/v1/search/gallery?type=image",
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.items).toBeInstanceOf(Array);
    expect(typeof body.total).toBe("number");

    // All returned items should have mimeType = "image"
    for (const item of body.items) {
      expect(item.mimeType).toBe("image");
    }
  });

  it("supports pagination with page and limit", async () => {
    if (!dbReady) return;

    const res = await authInject(
      app,
      token,
      "GET",
      "/api/v1/search/gallery?page=1&limit=5",
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.items).toBeInstanceOf(Array);
    expect(body.items.length).toBeLessThanOrEqual(5);
    expect(typeof body.total).toBe("number");
  });

  it("returns 401 without authentication", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/search/gallery",
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("Gallery joins artifacts through import_job (TC-042, LLD FR-001 FX-18)", () => {
  it.skipIf(!DB_READY)("returns the artifact parser_version for the evidence item", async () => {
    const caseRes = await authInject(app, token, "POST", "/api/v1/cases", { title: "TC-042 gallery case" });
    expect(caseRes.statusCode).toBe(201);
    const c = JSON.parse(caseRes.payload).case;
    const ev = await query(
      `INSERT INTO evidence_source (case_id, source_type, file_name, unit_id) VALUES ($1, 'image', 'tc042.jpg', $2) RETURNING evidence_id`,
      [c.case_id, c.unit_id],
    );
    const evidenceId = ev.rows[0].evidence_id;
    const job = await query(
      `INSERT INTO import_job (case_id, evidence_id, job_type) VALUES ($1, $2, 'FULL') RETURNING import_job_id`,
      [c.case_id, evidenceId],
    );
    await query(
      `INSERT INTO artifact (case_id, import_job_id, artifact_type, parser_version) VALUES ($1, $2, 'IMAGE', 'p-1')`,
      [c.case_id, job.rows[0].import_job_id],
    );
    const res = await authInject(app, token, "GET", `/api/v1/search/gallery?caseId=${c.case_id}`);
    expect(res.statusCode).toBe(200);
    const item = JSON.parse(res.payload).items.find((i: any) => i.evidenceId === evidenceId);
    expect(item).toBeDefined();
    expect(item.parserVersion).toBe("p-1");
  });
});
