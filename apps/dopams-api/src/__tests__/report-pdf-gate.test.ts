// PPB-004 (AM-PPB004, API-LEG-019 / AUTH-LEG-019): POST /api/v1/reports/generate/pdf is gated — the report roles of
// POST /reports/generate only (403 FORBIDDEN before body validation), markdown size limit (400 VALIDATION_ERROR),
// per-user rate limit (429 RATE_LIMITED), the bilingual DRAFT notice + requester + timestamp on every page (text
// extracted with pdfjs-dist) unless the markdown is a signed-off DRAFTED_DOCUMENT, and one REPORT_PDF_GENERATE
// audit_event row (content hash, never the text) per generated PDF.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { raiseOutput } from "@puda/ai-signoff";
import { DRAFT_NOTICE, DRAFT_NOTICE_EN } from "@puda/api-integrations";
import { createLocalUser, launchClaims, signLaunch } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { REPORT_PDF_MAX_MARKDOWN, REPORT_PDF_RATE_LIMIT } from "../services/report-pdf-gate";
import { DISTRICT, GOOD_BASIS, delegationToken, inject, posting, setupFr012, type Fr012Env } from "./fr012-fixtures";

const URL = "/api/v1/reports/generate/pdf";
const squash = (s: string) => s.replace(/\s+/g, "");
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

async function pageTexts(buf: Buffer): Promise<string[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), disableFontFace: true, verbosity: 0 }).promise;
  const out: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent();
    out.push(tc.items.map((i) => ("str" in i ? i.str : "")).join(" "));
  }
  await doc.destroy();
  return out;
}

function markdownWith(marker: string, paragraphs = 120): string {
  const body = Array.from({ length: paragraphs }, (_, i) => `- seizure note ${i}: ${marker} recorded`).join("\n");
  return `# Case Summary\n\n## Overview\n${body}\n\n## Recommendations\nNone.`;
}

async function auditRow(generationId: string) {
  return (await query(`SELECT * FROM audit_event WHERE entity_type = 'report_pdf' AND entity_id = $1::uuid`, [generationId])).rows;
}

interface User { userId: string; username: string; token: string }

let env: Fr012Env;
let analyst: User;
let ipSeq = 0;
/** Local officer + platform-SSO session; each sign-in from its own client address (the sign-in limiter is not under test). */
async function officer(prefix: string, roles: string[]): Promise<User> {
  const u = await createLocalUser(query, { prefix, roleKeys: roles, unitId: env.unit.unitId });
  const p = posting(DISTRICT, 4);
  const launch = await signLaunch(launchClaims({ a: "dopams", u: u.username, j: [p.path], postings: [p] }), { key: env.pair.privateKey, kid: env.pair.kid });
  ipSeq += 1;
  const res = await env.app.inject({ method: "POST", url: "/api/v1/auth/platform-sso", payload: { token: launch }, remoteAddress: `10.205.${ipSeq}.1` });
  if (res.statusCode !== 200) throw new Error(`platform-sso ${res.statusCode}: ${res.body}`);
  const cookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []).map((c) => /^dopams_auth=([^;]+)/.exec(c)).find(Boolean);
  if (!cookie) throw new Error("no dopams_auth cookie");
  return { ...u, token: decodeURIComponent(cookie[1]) };
}

beforeAll(async () => {
  if (!DB_READY) return;
  env = await setupFr012();
  analyst = await officer("ppb004-an", ["INTELLIGENCE_ANALYST"]);
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("PPB-004 dopams POST /api/v1/reports/generate/pdf", () => {
  it.skipIf(!DB_READY)("no session → 401", async () => {
    const res = await env.app.inject({ method: "POST", url: URL, payload: { markdown: "# x" } });
    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("roles outside the report roles → 403 FORBIDDEN (also with an oversize body); no generation audited", async () => {
    for (const roles of [["INVESTIGATING_OFFICER"], ["DISTRICT_OPERATOR"]]) {
      const o = await officer("ppb004-deny", roles);
      for (const markdown of ["# ok", "x".repeat(REPORT_PDF_MAX_MARKDOWN + 1)]) {
        const res = await inject(env.app, o.token, "POST", URL, { markdown });
        expect(res.statusCode, `${roles} ${res.body}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe("FORBIDDEN");
      }
      expect((await query(`SELECT 1 FROM audit_event WHERE entity_type = 'report_pdf' AND actor_id = $1::uuid`, [o.userId])).rows).toHaveLength(0);
    }
  });

  it.skipIf(!DB_READY)("each report role may generate (INTELLIGENCE_ANALYST, SUPERVISORY_OFFICER, ADMINISTRATOR)", async () => {
    for (const role of ["INTELLIGENCE_ANALYST", "SUPERVISORY_OFFICER", "ADMINISTRATOR"]) {
      const o = await officer("ppb004-role", [role]);
      const res = await inject(env.app, o.token, "POST", URL, { markdown: `# ${role}\n\nshort` });
      expect(res.statusCode, `${role} ${res.body}`).toBe(200);
    }
  });

  it.skipIf(!DB_READY)("draft PDF: notice (EN + TE), requester and timestamp on every page; audit row with hash, never the text", async () => {
    const marker = `MARKER-${Date.now()}`;
    const markdown = markdownWith(marker);
    const res = await inject(env.app, analyst.token, "POST", URL, { markdown, reportType: "case_summary", caseRef: "DP-CASE-1" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["x-report-watermarked"]).toBe("true");
    const generationId = String(res.headers["x-report-generation-id"]);

    const pages = await pageTexts(res.rawPayload);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const [i, text] of pages.entries()) {
      expect(text, `page ${i + 1}`).toContain(DRAFT_NOTICE_EN);
      expect(squash(text), `page ${i + 1}`).toContain(squash(DRAFT_NOTICE));
      expect(text, `page ${i + 1}`).toContain(analyst.username);
      expect(text, `page ${i + 1}`).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    }

    const rows = await auditRow(generationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: "REPORT_PDF_GENERATE", actor_type: "OFFICER", actor_id: analyst.userId, response_status: 200 });
    expect(rows[0].payload_jsonb).toMatchObject({ action: "report.pdf.generate", contentHash: sha256(markdown), watermarked: true, signedOffOutputId: null, caseRef: "DP-CASE-1" });

    let all: Array<{ payload_jsonb: unknown }> = [];
    for (let i = 0; i < 20; i++) {
      all = (await query(`SELECT payload_jsonb FROM audit_event WHERE request_id = $1`, [rows[0].request_id])).rows;
      if (all.length >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(all)).not.toContain(marker);
    expect(all.map((r) => r.payload_jsonb)).toContainEqual({ bodyOmitted: true });
  });

  it.skipIf(!DB_READY)("signed-off DRAFTED_DOCUMENT (same content hash) → no DRAFT notice; pending or edited content stays watermarked", async () => {
    const markdown = markdownWith(`SIGNED-${Date.now()}`, 60);
    const payload = { contentHash: sha256(markdown), title: "ppb004" };
    const c = await pool.connect();
    let outputId: string;
    let pendingId: string;
    try {
      await c.query("BEGIN");
      const raise = () => raiseOutput(c, { app: "dopams", outputType: "DRAFTED_DOCUMENT", subjectRef: null, nodePath: DISTRICT, payload, sources: [], modelRef: "test:ppb004", requestedBy: analyst.username });
      outputId = (await raise()).outputId;
      pendingId = (await raise()).outputId;
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    expect((await inject(env.app, analyst.token, "POST", URL, { markdown, outputId: pendingId })).headers["x-report-watermarked"]).toBe("true");

    const signer = await officer("ppb004-sig", ["SUPERVISORY_OFFICER"]);
    const dlg = await delegationToken(env.pair, { aud: "dopams", username: signer.username, postings: [posting(DISTRICT, 4)] });
    const signed = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/${outputId}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(signed.statusCode, signed.body).toBe(201);

    const res = await inject(env.app, analyst.token, "POST", URL, { markdown, outputId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["x-report-watermarked"]).toBe("false");
    for (const text of await pageTexts(res.rawPayload)) {
      expect(text).not.toContain(DRAFT_NOTICE_EN);
      expect(text).toContain(analyst.username);
    }
    expect((await auditRow(String(res.headers["x-report-generation-id"])))[0].payload_jsonb).toMatchObject({ watermarked: false, signedOffOutputId: outputId });

    const edited = await inject(env.app, analyst.token, "POST", URL, { markdown: `${markdown}\nedited`, outputId });
    expect(edited.headers["x-report-watermarked"]).toBe("true");
  });

  it.skipIf(!DB_READY)(`size limit: ${REPORT_PDF_MAX_MARKDOWN} chars accepted, one more → 400 VALIDATION_ERROR`, async () => {
    const o = await officer("ppb004-size", ["INTELLIGENCE_ANALYST"]);
    const unit = "lorem ipsum dolor sit amet ";
    const atLimit = unit.repeat(Math.ceil(REPORT_PDF_MAX_MARKDOWN / unit.length)).slice(0, REPORT_PDF_MAX_MARKDOWN);
    expect((await inject(env.app, o.token, "POST", URL, { markdown: atLimit })).statusCode).toBe(200);
    const over = await inject(env.app, o.token, "POST", URL, { markdown: `${atLimit}x` });
    expect(over.statusCode).toBe(400);
    expect(JSON.parse(over.body).error).toBe("VALIDATION_ERROR");
  }, 60_000);

  it.skipIf(!DB_READY)(`rate limit: ${REPORT_PDF_RATE_LIMIT.max} per user per minute, then 429 RATE_LIMITED; another user is unaffected`, async () => {
    const a = await officer("ppb004-rl", ["INTELLIGENCE_ANALYST"]);
    const b = await officer("ppb004-rl2", ["INTELLIGENCE_ANALYST"]);
    for (let i = 0; i < REPORT_PDF_RATE_LIMIT.max; i++) {
      const res = await inject(env.app, a.token, "POST", URL, { markdown: `# ${i}` });
      expect(res.statusCode, `request ${i + 1}: ${res.body}`).toBe(200);
    }
    const limited = await inject(env.app, a.token, "POST", URL, { markdown: "# over" });
    expect(limited.statusCode).toBe(429);
    expect(JSON.parse(limited.body)).toMatchObject({ error: "RATE_LIMITED", statusCode: 429 });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect((await inject(env.app, b.token, "POST", URL, { markdown: "# other" })).statusCode).toBe(200);
  }, 60_000);
});
