// PPB-004 (AM-PPB004, API-LEG-019 / AUTH-LEG-019): POST /api/v1/reports/generate/pdf is gated — report roles only
// (403 FORBIDDEN before body validation), markdown size limit (400 VALIDATION_ERROR), per-user rate limit (429
// RATE_LIMITED), the bilingual DRAFT notice + requester + timestamp on every page (text extracted with pdfjs-dist)
// unless the markdown is a signed-off DRAFTED_DOCUMENT, and one REPORT_PDF_GENERATE audit_log row (content hash, never
// the text) per generated PDF.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { raiseOutput } from "@puda/ai-signoff";
import { DRAFT_NOTICE, DRAFT_NOTICE_EN } from "@puda/api-integrations";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { REPORT_PDF_MAX_MARKDOWN, REPORT_PDF_RATE_LIMIT } from "../services/report-pdf-gate";
import {
  GOOD_BASIS,
  GUNTUR_DIST,
  GUNTUR_DIST_ID,
  createLocalUser,
  delegationToken,
  inject,
  launchClaims,
  posting,
  signLaunch,
  smEnv,
  type Officer,
  type SmEnv,
} from "./helpers/sm-signoff";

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

/** Multi-page markdown with a unique marker that must never reach the audit tables. */
function markdownWith(marker: string, paragraphs = 120): string {
  const body = Array.from({ length: paragraphs }, (_, i) => `- finding ${i}: ${marker} observed on platform`).join("\n");
  return `# Case Summary\n\n## Overview\n${body}\n\n## Recommendations\nNone.`;
}

async function auditRow(generationId: string) {
  const r = await query(`SELECT * FROM audit_log WHERE entity_type = 'report_pdf' AND entity_id = $1::uuid`, [generationId]);
  return r.rows;
}

let env: SmEnv;
let ipSeq = 0;
/**
 * A local officer with the given roles and a platform-SSO session. Each sign-in comes from its own client address so
 * the per-IP sign-in limiter (not under test here) does not trip.
 */
const officer = async (prefix: string, roles: string[]): Promise<Officer> => {
  const u = await createLocalUser(query, { prefix, roleKeys: roles, unitId: GUNTUR_DIST_ID });
  const p = posting(GUNTUR_DIST, 4);
  const token = await signLaunch(launchClaims({ a: "social-media", u: u.username, j: [p.path], postings: [p] }), { key: env.pair.privateKey, kid: env.pair.kid });
  ipSeq += 1;
  const res = await env.app.inject({ method: "POST", url: "/api/v1/auth/platform-sso", payload: { token }, remoteAddress: `10.204.${ipSeq}.1` });
  if (res.statusCode !== 200) throw new Error(`platform-sso ${res.statusCode}: ${res.body}`);
  const cookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []).map((c) => /^sm_auth=([^;]+)/.exec(c)).find(Boolean);
  if (!cookie) throw new Error("no sm_auth cookie");
  return { ...u, session: decodeURIComponent(cookie[1]) };
};

beforeAll(async () => {
  if (!DB_READY) return;
  env = await smEnv();
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("PPB-004 social-media POST /api/v1/reports/generate/pdf", () => {
  it.skipIf(!DB_READY)("no session → 401", async () => {
    const res = await env.app.inject({ method: "POST", url: URL, payload: { markdown: "# x" } });
    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("roles outside the report roles → 403 FORBIDDEN (also with an oversize body), nothing rendered or audited as a generation", async () => {
    for (const roles of [["PLATFORM_ADMINISTRATOR"], ["EVIDENCE_CUSTODIAN"], ["CONTROL_ROOM_OPERATOR"]]) {
      const o = await officer("ppb004-deny", roles);
      for (const markdown of ["# ok", "x".repeat(REPORT_PDF_MAX_MARKDOWN + 1)]) {
        const res = await inject(env.app, o.session, "POST", URL, { markdown });
        expect(res.statusCode, `${roles} ${res.body}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe("FORBIDDEN");
      }
      const rows = await query(`SELECT 1 FROM audit_log WHERE entity_type = 'report_pdf' AND actor_id = $1::uuid`, [o.userId]);
      expect(rows.rows).toHaveLength(0);
    }
  });

  it.skipIf(!DB_READY)("each report role may generate (INTELLIGENCE_ANALYST, INVESTIGATOR, LEGAL_REVIEWER, SUPERVISOR)", async () => {
    for (const role of ["INTELLIGENCE_ANALYST", "INVESTIGATOR", "LEGAL_REVIEWER", "SUPERVISOR"]) {
      const o = await officer("ppb004-role", [role]);
      const res = await inject(env.app, o.session, "POST", URL, { markdown: `# ${role}\n\nshort` });
      expect(res.statusCode, `${role} ${res.body}`).toBe(200);
    }
  });

  it.skipIf(!DB_READY)("draft PDF: notice (EN + TE), requester and timestamp on every page; audit row with hash, never the text", async () => {
    const marker = `MARKER-${Date.now()}`;
    const markdown = markdownWith(marker);
    const res = await inject(env.app, env.analyst.session, "POST", URL, { markdown, reportType: "case_summary", caseRef: "SM-CASE-1" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["x-report-watermarked"]).toBe("true");
    expect(String(res.headers["content-disposition"])).toContain("_DRAFT.pdf");
    const generationId = String(res.headers["x-report-generation-id"]);

    const pages = await pageTexts(res.rawPayload);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const [i, text] of pages.entries()) {
      expect(text, `page ${i + 1}`).toContain(DRAFT_NOTICE_EN);
      expect(squash(text), `page ${i + 1}`).toContain(squash(DRAFT_NOTICE));
      expect(text, `page ${i + 1}`).toContain(env.analyst.username);
      expect(text, `page ${i + 1}`).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
      expect(text, `page ${i + 1}`).toContain(generationId);
    }

    const rows = await auditRow(generationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: "REPORT_PDF_GENERATE", actor_type: "OFFICER", actor_id: env.analyst.userId, response_status: 200 });
    expect(rows[0].payload_jsonb).toMatchObject({
      action: "report.pdf.generate",
      contentHash: sha256(markdown),
      markdownChars: markdown.length,
      watermarked: true,
      signedOffOutputId: null,
      reportType: "case_summary",
      caseRef: "SM-CASE-1",
    });
    expect(rows[0].payload_jsonb.requestedBy).toContain(env.analyst.username);
    expect(Date.parse(rows[0].payload_jsonb.requestedAt)).not.toBeNaN();

    // neither the dedicated row nor the generic request audit row carries the markdown
    let all: Array<{ payload_jsonb: unknown }> = [];
    for (let i = 0; i < 20; i++) {
      all = (await query(`SELECT payload_jsonb FROM audit_log WHERE request_id = $1`, [rows[0].request_id])).rows;
      if (all.length >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(all)).not.toContain(marker);
    expect(all.map((r) => r.payload_jsonb)).toContainEqual({ bodyOmitted: true });
  });

  it.skipIf(!DB_READY)("signed-off DRAFTED_DOCUMENT (same content hash) → no DRAFT notice, requester line kept; edited or pending content stays watermarked", async () => {
    const markdown = markdownWith(`SIGNED-${Date.now()}`, 60);
    const c = await pool.connect();
    let outputId: string;
    let pendingId: string;
    try {
      await c.query("BEGIN");
      const payload = { contentHash: sha256(markdown), title: "ppb004", reportType: "case_summary" };
      outputId = (await raiseOutput(c, { app: "social-media", outputType: "DRAFTED_DOCUMENT", subjectRef: null, nodePath: GUNTUR_DIST, payload, sources: [], modelRef: "test:ppb004", requestedBy: env.analyst.username })).outputId;
      pendingId = (await raiseOutput(c, { app: "social-media", outputType: "DRAFTED_DOCUMENT", subjectRef: null, nodePath: GUNTUR_DIST, payload, sources: [], modelRef: "test:ppb004", requestedBy: env.analyst.username })).outputId;
      await c.query("COMMIT");
    } finally {
      c.release();
    }

    const pending = await inject(env.app, env.analyst.session, "POST", URL, { markdown, outputId: pendingId });
    expect(pending.statusCode, pending.body).toBe(200);
    expect(pending.headers["x-report-watermarked"]).toBe("true");

    const dlg = await delegationToken(env.pair, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
    const signed = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/${outputId}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(signed.statusCode, signed.body).toBe(201);

    const res = await inject(env.app, env.analyst.session, "POST", URL, { markdown, outputId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["x-report-watermarked"]).toBe("false");
    const pages = await pageTexts(res.rawPayload);
    for (const text of pages) {
      expect(text).not.toContain(DRAFT_NOTICE_EN);
      expect(text).toContain(env.analyst.username);
    }
    const rows = await auditRow(String(res.headers["x-report-generation-id"]));
    expect(rows[0].payload_jsonb).toMatchObject({ watermarked: false, signedOffOutputId: outputId, contentHash: sha256(markdown) });

    const edited = await inject(env.app, env.analyst.session, "POST", URL, { markdown: `${markdown}\n\nadded after sign-off`, outputId });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.headers["x-report-watermarked"]).toBe("true");
    expect(squash((await pageTexts(edited.rawPayload))[0])).toContain(squash(DRAFT_NOTICE));
  });

  it.skipIf(!DB_READY)(`size limit: ${REPORT_PDF_MAX_MARKDOWN} chars accepted, one more → 400 VALIDATION_ERROR; empty → 400`, async () => {
    const o = await officer("ppb004-size", ["INTELLIGENCE_ANALYST"]);
    const unit = "lorem ipsum dolor sit amet ";
    const atLimit = unit.repeat(Math.ceil(REPORT_PDF_MAX_MARKDOWN / unit.length)).slice(0, REPORT_PDF_MAX_MARKDOWN);
    const ok = await inject(env.app, o.session, "POST", URL, { markdown: atLimit });
    expect(ok.statusCode, ok.body).toBe(200);
    const over = await inject(env.app, o.session, "POST", URL, { markdown: `${atLimit}x` });
    expect(over.statusCode).toBe(400);
    expect(JSON.parse(over.body).error).toBe("VALIDATION_ERROR");
    const empty = await inject(env.app, o.session, "POST", URL, { markdown: "" });
    expect(empty.statusCode).toBe(400);
    const extra = await inject(env.app, o.session, "POST", URL, { markdown: "# x", watermark: false });
    expect(extra.statusCode).toBe(400);
  }, 60_000);

  it.skipIf(!DB_READY)(`rate limit: ${REPORT_PDF_RATE_LIMIT.max} per user per minute, then 429 RATE_LIMITED; another user is unaffected`, async () => {
    const a = await officer("ppb004-rl", ["INTELLIGENCE_ANALYST"]);
    const b = await officer("ppb004-rl2", ["INTELLIGENCE_ANALYST"]);
    for (let i = 0; i < REPORT_PDF_RATE_LIMIT.max; i++) {
      const res = await inject(env.app, a.session, "POST", URL, { markdown: `# ${i}` });
      expect(res.statusCode, `request ${i + 1}: ${res.body}`).toBe(200);
    }
    const limited = await inject(env.app, a.session, "POST", URL, { markdown: "# over" });
    expect(limited.statusCode).toBe(429);
    expect(JSON.parse(limited.body)).toMatchObject({ error: "RATE_LIMITED", statusCode: 429 });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect((await inject(env.app, b.session, "POST", URL, { markdown: "# other user" })).statusCode).toBe(200);
  }, 60_000);
});
