import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildTestApp, getAuthToken, isDatabaseReady, authInject } from "../test-helpers";
import { DB_READY } from "../test-db-ready";

let app: FastifyInstance;
let token: string;
let dbReady = false;

beforeAll(async () => {
  app = await buildTestApp();
  dbReady = await isDatabaseReady(app);
  if (dbReady) {
    token = await getAuthToken(app, "officer1", "password");
  }
});

afterAll(async () => {
  await app.close();
});

describe("Unocross Drafts — FR-07 AC-03/04/05", () => {
  let templateId: string;
  let draftId: string;

  it.skipIf(!DB_READY)("creates a template for draft generation", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/unocross/templates",
      payload: {
        templateName: "Test Hawala Template",
        templateType: "HAWALA",
        queryTemplate: "SELECT * FROM financial_transaction WHERE subject_id = :subjectId",
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.template.template_id).toBeDefined();
    templateId = body.template.template_id;
  });

  it.skipIf(!DB_READY)("POST /api/v1/unocross/drafts creates draft from template", async () => {
    if (!templateId) return;

    // Use a dummy subject ID — the endpoint handles missing subjects gracefully
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/unocross/drafts",
      payload: {
        templateId,
        subjectIds: ["00000000-0000-0000-0000-000000000001"],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.draft).toBeDefined();
    expect(body.draft.state_id).toBe("DRAFT");
    expect(body.draft.template_id).toBe(templateId);
    draftId = body.draft.draft_id;
  });

  it.skipIf(!DB_READY)("GET /api/v1/unocross/drafts lists drafts", async () => {
    const res = await authInject(app, token, {
      method: "GET",
      url: "/api/v1/unocross/drafts?limit=5",
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.drafts).toBeInstanceOf(Array);
    expect(typeof body.total).toBe("number");
  });

  it.skipIf(!DB_READY)("POST /api/v1/unocross/drafts/:id/submit transitions to PENDING_APPROVAL", async () => {
    if (!draftId) return;
    const res = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/unocross/drafts/${draftId}/submit`,
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body.newState).toBe("PENDING_APPROVAL");
  });

  it.skipIf(!DB_READY)("POST /api/v1/unocross/drafts/:id/submit rejects non-DRAFT", async () => {
    if (!draftId) return;
    // Already in PENDING_APPROVAL, cannot submit again
    const res = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/unocross/drafts/${draftId}/submit`,
    });

    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("INVALID_STATE");
  });

  it.skipIf(!DB_READY)("POST /api/v1/unocross/drafts/:id/approve blocks self-approval", async () => {
    if (!draftId) return;
    // officer1 created the draft, so they can't approve their own
    const res = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/unocross/drafts/${draftId}/approve`,
      // FR-012-legacy §5 (API-LEG-015): approval is a sign-off (decision + basis)
      payload: { decision: "CONCUR", basis: "Checked the drafted request against the linked subject records" },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("SELF_APPROVAL_DENIED");
  });

  it.skipIf(!DB_READY)("GET /api/v1/unocross/drafts/:id/pdf generates PDF", async () => {
    if (!draftId) return;
    const res = await authInject(app, token, {
      method: "GET",
      url: `/api/v1/unocross/drafts/${draftId}/pdf`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.headers["content-disposition"]).toContain("unocross-draft");
  });

  it.skipIf(!DB_READY)("POST /api/v1/unocross/drafts returns 404 for invalid template", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/unocross/drafts",
      payload: {
        templateId: "00000000-0000-0000-0000-000000000000",
        subjectIds: ["00000000-0000-0000-0000-000000000001"],
      },
    });

    expect(res.statusCode).toBe(404);
  });

  it.skipIf(!DB_READY)("GET /api/v1/unocross/drafts filters by state", async () => {
    const res = await authInject(app, token, {
      method: "GET",
      url: "/api/v1/unocross/drafts?state_id=PENDING_APPROVAL",
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.drafts).toBeInstanceOf(Array);
    for (const d of body.drafts) {
      expect(d.state_id).toBe("PENDING_APPROVAL");
    }
  });
});

describe("Unocross draft does not copy identifiers (TC-035, LLD FR-001 FX-10)", () => {
  it.skipIf(!DB_READY)("stores subject_ref and no identifiers in the draft content", async () => {
    const analystToken = await getAuthToken(app, "analyst1", "password");
    const subj = await authInject(app, analystToken, {
      method: "POST",
      url: "/api/v1/subjects",
      payload: { fullName: "TC-035 Subject", identifiers: { aadhaar: "999988887777", pan: "ABCDE1234F" } },
    });
    expect(subj.statusCode).toBe(201);
    const subject = JSON.parse(subj.body).subject;
    const tmpl = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/unocross/templates",
      payload: { templateName: `TC-035 Template ${Date.now()}`, templateType: "HAWALA", queryTemplate: "SELECT 1" },
    });
    expect(tmpl.statusCode).toBe(201);
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/unocross/drafts",
      payload: { templateId: JSON.parse(tmpl.body).template.template_id, subjectIds: [subject.subject_id] },
    });
    expect(res.statusCode).toBe(201);
    const draft = JSON.parse(res.body).draft;
    const content = typeof draft.content_jsonb === "string" ? JSON.parse(draft.content_jsonb) : draft.content_jsonb;
    const first = content.subjects[0];
    expect(first.subject_ref).toBe(subject.subject_ref);
    expect(first).not.toHaveProperty("identifiers");
    expect(first).not.toHaveProperty("aadhaar");
    expect(JSON.stringify(content)).not.toContain("999988887777");
  });
});
