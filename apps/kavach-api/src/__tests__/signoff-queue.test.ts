// TS-FR012-INT-01 (kavach signoff-queue part) + the federation cases of LLD FR-012-tests: TC-037..TC-047, TC-049, TC-051
// (forward part), TC-044; acceptance AT-FR012-04, AT-FR012-07, AT-FR012-10 (delegation part), AT-FR012-14 (queue path),
// AT-FR012-31, AT-FR012-32, AT-FR012-33 (relay part), AT-FR012-35. kavach-api runs on the throwaway kavach DB as the
// runtime login kavach_api; dopams / forensic / social-media are stub apps built with @puda/ai-signoff on their own gate
// DBs; the platform exchange is a stub that checks the service credential and the aud=kavach subject token.
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { decodeJwt } from "jose";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { compareQueueItems } from "../signoff/queue-cursor";
import { buildKavachApp } from "../app";
import { createKavachSession } from "../auth/session";
import { platformKeys, testConfig, testDb, type Platform } from "./helpers";
import {
  BASIS,
  N,
  SERVICE_CLIENT_ID,
  SERVICE_CLIENT_SECRET,
  createGateDb,
  officer,
  posting,
  raiseIn,
  startStubApp,
  startStubPlatform,
  type DomainApp,
  type Officer,
  type StubApp,
  type StubPlatform,
} from "./helpers/signoff";

let platform: Platform;
let app: FastifyInstance;
let sp: StubPlatform;
const stubs = {} as Record<DomainApp, StubApp>;
let kpool: pg.Pool; // kavach DB as the owner/migrator for fixtures and audit reads
let clockMs = Date.now();
let ig: Officer;

async function buildApp(over: { timeoutMs?: number } = {}): Promise<FastifyInstance> {
  const a = await buildKavachApp(
    testConfig({ platformApiUrl: sp.url, kavachServiceClientId: SERVICE_CLIENT_ID, kavachServiceClientSecret: SERVICE_CLIENT_SECRET }),
    {
      logger: false, rateLimitNamespace: randomBytes(8).toString("hex"),
      jwks: platform.jwks,
      session: createKavachSession({ secret: randomBytes(32), secureCookies: false }),
      signoff: {
        appUrls: { dopams: stubs.dopams.url, forensic: stubs.forensic.url, "social-media": stubs["social-media"].url },
        nowMs: () => clockMs,
        ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}),
      },
    },
  );
  await a.ready();
  return a;
}

const q = (o: Officer, url: string) => app.inject({ method: "GET", url, headers: { cookie: o.cookie } });
const post = (o: Officer, url: string, payload: object) => app.inject({ method: "POST", url, headers: { cookie: o.cookie }, payload });

beforeAll(async () => {
  const db = testDb();
  platform = await platformKeys();
  sp = await startStubPlatform(platform);
  for (const a of ["dopams", "forensic", "social-media"] as const) {
    stubs[a] = await startStubApp(a, await createGateDb(db.adminBase, `p11_stub_${a.replace("-", "_")}`), platform);
  }
  kpool = new pg.Pool({ connectionString: db.migratorUrl, max: 3 });
  app = await buildApp();
  ig = await officer(app, platform, "ig_r1", [posting(N.RANGE, "IGP", 5, "Inspector General, Guntur Range")], ["range_ig"]);
});
afterAll(async () => {
  await app?.close();
  for (const s of Object.values(stubs)) await s?.close();
  await sp?.close();
  await kpool?.end();
});
beforeEach(() => {
  for (const s of Object.values(stubs)) {
    s.fault = { kind: "none" };
    s.hits.length = 0;
    s.audits.length = 0;
  }
  sp.down = false;
  sp.calls.length = 0;
  clockMs = Date.now();
});

/** kavach.audit_event rows of signoff.submit for an output (the audit hook writes onResponse, after inject resolves). */
async function auditRows(outputId: string, n: number, cols = "actor_user_id, outcome, scope_paths::text[] AS scope, request_id, detail") {
  for (let i = 0; i < 40; i++) {
    const r = await kpool.query(`SELECT ${cols} FROM kavach.audit_event WHERE action = 'signoff.submit' AND detail->>'outputId' = $1 ORDER BY audit_id`, [outputId]);
    if (r.rows.length >= n) return r.rows;
    await new Promise((res) => setTimeout(res, 50));
  }
  return (await kpool.query(`SELECT ${cols} FROM kavach.audit_event WHERE action = 'signoff.submit' AND detail->>'outputId' = $1 ORDER BY audit_id`, [outputId])).rows;
}

/** Collects every page of the queue for `o` (with `extra` query), checking D-10 order inside each page. */
async function allPages(o: Officer, extra = "", limit = 6) {
  const ids: string[] = [];
  let cursor: string | null = null;
  const pages: { items: { outputId: string; app: string; createdAt: string }[]; sources: unknown[] }[] = [];
  for (let i = 0; i < 50; i++) {
    const r = await q(o, `/api/v1/signoff/queue?limit=${limit}${extra}${cursor ? `&cursor=${cursor}` : ""}`);
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    pages.push(body);
    ids.push(...body.items.map((x: { outputId: string }) => x.outputId));
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  return { ids, pages };
}

describe("TC-037 federated merge across four apps (AT-FR012-31)", () => {
  it("7 kavach, 5 dopams, 3 forensic, 2 SM with interleaved created_at; limit 6 → D-10 order, every item exactly once, Krishna invisible", async () => {
    const plan: ("kavach" | DomainApp)[] = [];
    const counts = { kavach: 7, dopams: 5, forensic: 3, "social-media": 2 };
    while (Object.values(counts).some((n) => n > 0)) {
      for (const a of ["kavach", "dopams", "forensic", "social-media"] as const) if (counts[a]-- > 0) plan.push(a);
    }
    const expected: string[] = [];
    for (const a of plan) {
      const pool = a === "kavach" ? kpool : stubs[a].pool;
      expected.push(await raiseIn(pool, a, "RISK_FLAG", `${N.GNT}.t037`, "analyst_t037"));
    }
    // Krishna items in every app: never visible to a Guntur officer (scoped by the token's jurisdiction)
    for (const a of ["kavach", "dopams", "forensic", "social-media"] as const) {
      await raiseIn(a === "kavach" ? kpool : stubs[a].pool, a, "RISK_FLAG", `${N.KRS}.t037`, "analyst_krs");
    }
    const sp37 = await officer(app, platform, "sp_t037", [posting(`${N.GNT}.t037`, "SP", 4)], ["sp"]);
    const first = await q(sp37, "/api/v1/signoff/queue?limit=6");
    expect(first.statusCode).toBe(200);
    const body = first.json();
    expect(body.items).toHaveLength(6);
    expect(body.items.map((x: { outputId: string }) => x.outputId)).toEqual(expected.slice(0, 6));
    expect(body.sources.map((s: { app: string; available: boolean }) => [s.app, s.available])).toEqual([
      ["kavach", true],
      ["dopams", true],
      ["forensic", true],
      ["social-media", true],
    ]);
    expect(body.items.map((x: { app: string }) => x.app)).toEqual(plan.slice(0, 6));
    const { ids, pages } = await allPages(sp37);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(17);
    expect(pages[pages.length - 1]).toMatchObject({ nextCursor: null });
    for (const p of pages) {
      const sorted = [...p.items].sort((a, b) => compareQueueItems(a as never, b as never));
      expect(p.items.map((x) => x.outputId)).toEqual(sorted.map((x) => x.outputId));
    }
    // the per-app token carried the officer identity and the kavach jurisdiction only
    const auth = stubs.dopams.hits.find((h) => h.authorization)?.authorization ?? "";
    expect(decodeJwt(auth.slice(7))).toMatchObject({ aud: "dopams", sub: "sp_t037", jurisdiction: [`${N.GNT}.t037`] });
  });
});

describe("TC-038 one source unavailable (AT-FR012-32)", () => {
  it("dopams 500 → 200 with dopams available:false SIGNOFF_APP_UNAVAILABLE; its cursor kept; after recovery nothing is skipped", async () => {
    const scope = `${N.GNT}.t038`;
    const k1 = await raiseIn(kpool, "kavach", "RISK_FLAG", scope, "a38");
    const d1 = await raiseIn(stubs.dopams.pool, "dopams", "RISK_FLAG", scope, "a38");
    const d2 = await raiseIn(stubs.dopams.pool, "dopams", "RISK_FLAG", scope, "a38");
    const o = await officer(app, platform, "sp_t038", [posting(scope, "SP", 4)], ["sp"]);
    stubs.dopams.fault = { kind: "down" };
    const r = await q(o, "/api/v1/signoff/queue?limit=10");
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.items.map((x: { outputId: string }) => x.outputId)).toEqual([k1]);
    expect(b.sources.find((s: { app: string }) => s.app === "dopams")).toEqual({ app: "dopams", available: false, error: "SIGNOFF_APP_UNAVAILABLE", nextCursor: null });
    expect(b.sources.filter((s: { available: boolean }) => s.available).map((s: { app: string }) => s.app)).toEqual(["kavach", "forensic", "social-media"]);
    expect(b.nextCursor).not.toBeNull(); // dopams not exhausted
    stubs.dopams.fault = { kind: "none" };
    const r2 = await q(o, `/api/v1/signoff/queue?limit=10&cursor=${b.nextCursor}`);
    expect(r2.json().items.map((x: { outputId: string }) => x.outputId)).toEqual([d1, d2]);
    expect(r2.json().nextCursor).toBeNull();
  });

  it("dopams times out (4.5 s > 4 s budget) → available:false; the other sources still answer", async () => {
    const o = await officer(app, platform, "sp_t038b", [posting(`${N.GNT}.t038b`, "SP", 4)], ["sp"]);
    stubs.dopams.fault = { kind: "delay", ms: 4500 };
    const t0 = Date.now();
    const r = await q(o, "/api/v1/signoff/queue");
    expect(r.statusCode).toBe(200);
    expect(Date.now() - t0).toBeLessThan(4500);
    expect(r.json().sources.find((s: { app: string }) => s.app === "dopams")).toMatchObject({ available: false, error: "SIGNOFF_APP_UNAVAILABLE" });
  });
});

describe("TC-039 platform exchange down", () => {
  it("non-kavach sources DELEGATION_UNAVAILABLE; kavach items listed", async () => {
    const scope = `${N.GNT}.t039`;
    const k = await raiseIn(kpool, "kavach", "RISK_FLAG", scope, "a39");
    await raiseIn(stubs.forensic.pool, "forensic", "RISK_FLAG", scope, "a39");
    const o = await officer(app, platform, "sp_t039", [posting(scope, "SP", 4)], ["sp"]);
    sp.down = true;
    const r = await q(o, "/api/v1/signoff/queue");
    expect(r.statusCode).toBe(200);
    expect(r.json().items.map((x: { outputId: string }) => x.outputId)).toEqual([k]);
    expect(r.json().sources).toEqual([
      { app: "kavach", available: true, error: null, nextCursor: null },
      { app: "dopams", available: false, error: "DELEGATION_UNAVAILABLE", nextCursor: null },
      { app: "forensic", available: false, error: "DELEGATION_UNAVAILABLE", nextCursor: null },
      { app: "social-media", available: false, error: "DELEGATION_UNAVAILABLE", nextCursor: null },
    ]);
    // no aud=kavach token in the store (e.g. after a restart) → also DELEGATION_UNAVAILABLE, never a widened fallback
    sp.down = false;
    sp.calls.length = 0;
    const noDlg = await officer(app, platform, "sp_t039b", [posting(scope, "SP", 4)], ["sp"], { withDelegation: false });
    const r2 = await q(noDlg, "/api/v1/signoff/queue");
    expect(r2.json().sources.filter((s: { error: string | null }) => s.error === "DELEGATION_UNAVAILABLE")).toHaveLength(3);
    expect(sp.calls).toHaveLength(0);
  });
});

describe("TC-040 / TC-041 delegation token retry and cache (D-11)", () => {
  it("TC-040 dopams answers 401 DELEGATION_TOKEN_EXPIRED once → exactly one re-mint and one retry; success", async () => {
    const o = await officer(app, platform, "sp_t040", [posting(`${N.GNT}.t040`, "SP", 4)], ["sp"]);
    await q(o, "/api/v1/signoff/queue?app=dopams"); // warm the cache
    const mintsBefore = sp.calls.filter((c) => c.audience === "dopams").length;
    stubs.dopams.hits.length = 0;
    stubs.dopams.fault = { kind: "expireOnce" };
    const r = await q(o, "/api/v1/signoff/queue?app=dopams");
    expect(r.json().sources).toEqual([{ app: "dopams", available: true, error: null, nextCursor: null }]);
    expect(sp.calls.filter((c) => c.audience === "dopams").length - mintsBefore).toBe(1);
    expect(stubs.dopams.hits).toHaveLength(2);
  });

  it("TC-041 two queue calls → one exchange per app; at exp − 29 s a new exchange", async () => {
    const o = await officer(app, platform, "sp_t041", [posting(`${N.GNT}.t041`, "SP", 4)], ["sp"]);
    await q(o, "/api/v1/signoff/queue");
    await q(o, "/api/v1/signoff/queue");
    const per = (a: string) => sp.calls.filter((c) => c.audience === a && c.ok).length;
    expect([per("dopams"), per("forensic"), per("social-media")]).toEqual([1, 1, 1]);
    clockMs += (300 - 29) * 1000;
    await q(o, "/api/v1/signoff/queue");
    expect([per("dopams"), per("forensic"), per("social-media")]).toEqual([2, 2, 2]);
  });
});

describe("TC-042 / TC-043 forward relay (AT-FR012-33)", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  it("TC-042 relays 201, 403 AI_SIGNOFF_RANK, 409 AI_GATE_SIGNOFF_REQUIRED, 503 AI_SIGNOFF_WRITE_FAILED unchanged; timeout → 502; one call each, no retry", async () => {
    const cases: { status: number; body: Record<string, unknown> }[] = [
      { status: 201, body: { signoff: { signoffId: id, decision: "CONCUR" }, outputStatus: "SIGNED_CONCUR" } },
      { status: 403, body: { error: "AI_SIGNOFF_RANK", message: "rank", statusCode: 403 } },
      { status: 409, body: { error: "AI_GATE_SIGNOFF_REQUIRED", message: "gate", statusCode: 409 } },
      { status: 503, body: { error: "AI_SIGNOFF_WRITE_FAILED", message: "write", statusCode: 503 } },
    ];
    for (const c of cases) {
      stubs.dopams.fault = { kind: "canned", status: c.status, body: c.body };
      stubs.dopams.hits.length = 0;
      const r = await post(ig, `/api/v1/signoff/queue/dopams/${id}/signoff`, { decision: "CONCUR", basis: BASIS });
      expect([r.statusCode, r.json()]).toEqual([c.status, c.body]);
      expect(stubs.dopams.hits).toHaveLength(1);
    }
    stubs.dopams.fault = { kind: "delay", ms: 4500 };
    stubs.dopams.hits.length = 0;
    const t = await post(ig, `/api/v1/signoff/queue/dopams/${id}/signoff`, { decision: "CONCUR", basis: BASIS });
    expect([t.statusCode, t.json().error]).toEqual([502, "SIGNOFF_APP_UNAVAILABLE"]);
    expect(stubs.dopams.hits).toHaveLength(1);
  });

  it("TC-043 the forward carries the officer identity (Bearer aud=dopams, sub = officer), X-Request-Id = kavach request id, no rank/node/time in the body", async () => {
    const out = await raiseIn(stubs.dopams.pool, "dopams", "RISK_FLAG", N.GNT, "analyst_43");
    const r = await post(ig, `/api/v1/signoff/queue/dopams/${out}/signoff`, { decision: "CONCUR", basis: BASIS });
    expect(r.statusCode).toBe(201);
    const hit = stubs.dopams.hits.find((h) => h.method === "POST")!;
    const claims = decodeJwt(hit.authorization!.slice(7));
    expect(claims).toMatchObject({ aud: "dopams", sub: "ig_r1", iss: "platform-api" });
    expect(hit.body).toEqual({ decision: "CONCUR", basis: BASIS });
    const audit = await auditRows(out, 1);
    expect(audit).toHaveLength(1);
    expect(hit.requestId).toBe(audit[0].request_id);
    // the owning app recorded the signer from the token claims (AT-FR012-33): same signer, server time
    const s = await stubs.dopams.pool.query("SELECT signer_user_id, signer_rank_level, signer_node_path::text AS p FROM ai_signoff WHERE output_id = $1", [out]);
    expect(s.rows).toEqual([{ signer_user_id: "ig_r1", signer_rank_level: 5, p: N.RANGE }]);
  });

  it("AT-FR012-07 forged rank/node/time in the body → 400 VALIDATION_ERROR at kavach; nothing forwarded", async () => {
    for (const extra of [{ signedAt: "2026-01-01T00:00:00Z" }, { signerRank: "DGP" }, { signerNodePath: "ap" }]) {
      stubs.dopams.hits.length = 0;
      const r = await post(ig, `/api/v1/signoff/queue/dopams/${id}/signoff`, { decision: "CONCUR", basis: BASIS, ...extra });
      expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
      expect(stubs.dopams.hits).toHaveLength(0);
    }
  });

  it("AT-FR012-14 (queue path) the requester signing a DOPAMS output via KAVACH → AI_SIGNOFF_SELF relayed, no row", async () => {
    const sp14 = await officer(app, platform, "sp_gnt14", [posting(N.GNT, "SP", 4)], ["sp"]);
    const out = await raiseIn(stubs.dopams.pool, "dopams", "DRAFTED_DOCUMENT", N.GNT, "SP_GNT14 ");
    const r = await post(sp14, `/api/v1/signoff/queue/dopams/${out}/signoff`, { decision: "CONCUR", basis: BASIS });
    expect([r.statusCode, r.json().error]).toEqual([403, "AI_SIGNOFF_SELF"]);
    expect((await stubs.dopams.pool.query("SELECT count(*)::int AS n FROM ai_signoff WHERE output_id = $1", [out])).rows[0].n).toBe(0);
  });
});

describe("TC-044 kavach local sign via the queue (AT-FR012-04)", () => {
  it("patrol output; POST /signoff/queue/kavach/:id/signoff as ig_r1 → 201 with the IG posting and server time; exactly one audit row, no duplicate", async () => {
    const out = await raiseIn(kpool, "kavach", "PATROL_RECOMMENDATION", N.GNT, "p-an-gnt", { expiresAt: new Date(Date.now() + 6 * 3600_000) });
    const r = await post(ig, `/api/v1/signoff/queue/kavach/${out}/signoff`, { decision: "CONCUR", basis: BASIS });
    expect(r.statusCode).toBe(201);
    expect(r.json().signoff).toMatchObject({ signerUserId: "ig_r1", signerRank: "IGP", signerRankLevel: 5, signerDesignation: "Inspector General, Guntur Range", signerNodePath: N.RANGE, decision: "CONCUR", basis: BASIS });
    expect(r.json().outputStatus).toBe("SIGNED_CONCUR");
    const drift = await kpool.query("SELECT abs(extract(epoch FROM (signed_at - now())))::float AS d FROM ai_signoff WHERE output_id = $1", [out]);
    expect(drift.rows[0].d).toBeLessThan(5);
    const audit = await auditRows(out, 1);
    await new Promise((res) => setTimeout(res, 300)); // a duplicate would have landed by now
    expect(await auditRows(out, 2)).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: "ig_r1", outcome: "ALLOWED" });
    expect(audit[0].detail).toMatchObject({ app: "kavach", outputId: out, decision: "CONCUR", status: "SIGNED_CONCUR" });
    expect(JSON.stringify(audit[0].detail)).not.toContain(BASIS);
    const item = await q(ig, `/api/v1/signoff/queue/kavach/${out}`);
    expect(item.json()).toMatchObject({ outputId: out, status: "SIGNED_CONCUR", signoff: { signerUserId: "ig_r1" } });
  });
});

describe("TC-045 queue filters", () => {
  it("app=forensic fetches only forensic; nodePath outside scope → 403 OUT_OF_SCOPE; bad cursors → 400 VALIDATION_ERROR ×4", async () => {
    const r = await q(ig, "/api/v1/signoff/queue?app=forensic");
    expect(r.statusCode).toBe(200);
    expect(r.json().sources.map((s: { app: string }) => s.app)).toEqual(["forensic"]);
    expect(stubs.dopams.hits).toHaveLength(0);
    expect(stubs["social-media"].hits).toHaveLength(0);
    expect(stubs.forensic.hits.length).toBeGreaterThan(0);
    const out = await q(ig, `/api/v1/signoff/queue?nodePath=${N.KRS}`);
    expect([out.statusCode, out.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const cursor of ["%%%not-base64", b64({ v: 2, s: {} }), b64({ v: 1, s: { unknown: "x" } }), "a".repeat(2001)]) {
      const c = await q(ig, `/api/v1/signoff/queue?cursor=${encodeURIComponent(cursor)}`);
      expect([c.statusCode, c.json().error], cursor.slice(0, 20)).toEqual([400, "VALIDATION_ERROR"]);
    }
    const forged = await q(ig, `/api/v1/signoff/queue?cursor=${b64({ v: 1, s: { dopams: "not-a-d9-cursor" } })}`);
    expect([forged.statusCode, forged.json().error]).toEqual([400, "VALIDATION_ERROR"]);
  });
});

describe("TC-046 queue item detail", () => {
  it("relayed 200 / 404; owning app down → 502 SIGNOFF_APP_UNAVAILABLE; platform down → 502 DELEGATION_UNAVAILABLE", async () => {
    const out = await raiseIn(stubs.dopams.pool, "dopams", "SUSPECT_LINK", N.GNT, "analyst_46", { payload: { link: "synthetic" } });
    const ok = await q(ig, `/api/v1/signoff/queue/dopams/${out}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ outputId: out, app: "dopams", outputType: "SUSPECT_LINK", payload: { link: "synthetic" }, status: "PENDING_REVIEW" });
    const nf = await q(ig, "/api/v1/signoff/queue/dopams/99999999-2222-4333-8444-555555555555");
    expect([nf.statusCode, nf.json().error]).toEqual([404, "NOT_FOUND"]);
    stubs.dopams.fault = { kind: "down" };
    const down = await q(ig, `/api/v1/signoff/queue/dopams/${out}`);
    expect([down.statusCode, down.json().error]).toEqual([502, "SIGNOFF_APP_UNAVAILABLE"]);
    stubs.dopams.fault = { kind: "none" };
    const noDlg = await officer(app, platform, "ig_nodlg", ig.postings, ig.roles, { withDelegation: false });
    const pd = await q(noDlg, `/api/v1/signoff/queue/dopams/${out}`);
    expect([pd.statusCode, pd.json().error]).toEqual([502, "DELEGATION_UNAVAILABLE"]);
    const kv = await q(ig, "/api/v1/signoff/queue/kavach/99999999-2222-4333-8444-555555555555");
    expect([kv.statusCode, kv.json().error]).toEqual([404, "NOT_FOUND"]);
    const badApp = await q(ig, `/api/v1/signoff/queue/other/${out}`);
    expect(badApp.statusCode).toBe(400);
  });
});

describe("TC-047 / AT-FR012-10 a delegation token is never a kavach credential (Gate C F-005)", () => {
  it("bearer aud=kavach token on GET /api/v1/ai-outputs and on the queue → 403 DELEGATION_TOKEN_AUDIENCE", async () => {
    const { mintDelegationToken } = await import("@policing-platform/authz");
    const dlg = await mintDelegationToken({ username: "ig_r1", postings: ig.postings, roles: ig.roles }, "kavach", platform.pair.privateKey, platform.pair.kid, new Date());
    for (const url of ["/api/v1/ai-outputs", "/api/v1/signoff/queue"]) {
      const r = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${dlg.token}` } });
      expect([r.statusCode, r.json().error], url).toEqual([403, "DELEGATION_TOKEN_AUDIENCE"]);
    }
    const s = await app.inject({
      method: "POST",
      url: "/api/v1/signoff/queue/kavach/11111111-2222-4333-8444-555555555555/signoff",
      headers: { authorization: `Bearer ${dlg.token}` },
      payload: { decision: "CONCUR", basis: BASIS },
    });
    expect([s.statusCode, s.json().error]).toEqual([403, "DELEGATION_TOKEN_AUDIENCE"]);
  });

  it("analyst / administrator / officer without scope → 403 FORBIDDEN / SCOPE_NOT_RESOLVED on the queue", async () => {
    const an = await officer(app, platform, "analyst_q", [posting(N.GNT, null, null, null)], ["analyst"]);
    expect((await q(an, "/api/v1/signoff/queue")).json().error).toBe("FORBIDDEN");
    const adm = await officer(app, platform, "admin_q", [], ["platform_administrator"]);
    expect((await q(adm, "/api/v1/signoff/queue")).json().error).toBe("FORBIDDEN");
    const none = await officer(app, platform, "sp_none", [], ["sp"]);
    expect((await q(none, "/api/v1/signoff/queue")).json().error).toBe("SCOPE_NOT_RESOLVED");
    const unauth = await app.inject({ method: "GET", url: "/api/v1/signoff/queue" });
    expect([unauth.statusCode, unauth.json().error]).toEqual([401, "AUTHENTICATION_REQUIRED"]);
  });
});

describe("TC-049 countSignable (FR-011 PENDING_SIGNOFFS tile)", () => {
  it("3 signable, 1 own request, 1 above rank, forensic down → {count: 3, partial, unavailableApps: [forensic]}; second call cached", async () => {
    const scope = `${N.GNT}.t049`;
    const me = await officer(app, platform, "sdpo_t049", [posting(scope, "DSP", 3)], ["sdpo"]);
    await raiseIn(kpool, "kavach", "RISK_FLAG", scope, "a49", { expiresAt: new Date(Date.now() + 30 * 60_000) });
    await raiseIn(stubs.dopams.pool, "dopams", "RISK_FLAG", scope, "a49");
    await raiseIn(stubs["social-media"].pool, "social-media", "LEGAL_SECTION_SUGGESTION", scope, "a49");
    await raiseIn(kpool, "kavach", "RISK_FLAG", scope, "SDPO_T049"); // own request
    await raiseIn(stubs.dopams.pool, "dopams", "PATROL_RECOMMENDATION", scope, "a49", { expiresAt: new Date(Date.now() + 6 * 3600_000) }); // min rank 4
    stubs.forensic.fault = { kind: "down" };
    const ctx = { principal: { username: me.username, source: "session" as const, scopePaths: [scope], postings: me.postings, roles: me.roles }, session: { username: me.username, kavachDelegationToken: app.kavach.delegationStore.get(String(decodeJwt(me.cookie.split("=")[1]).jti))!.token }, requestId: "t049" };
    const c1 = await app.kavach.federation.countSignable(ctx);
    expect(c1).toEqual({ count: 3, expiringWithinHour: 1, partial: true, capped: false, unavailableApps: ["forensic"] });
    const hits = stubs.dopams.hits.length;
    const c2 = await app.kavach.federation.countSignable(ctx);
    expect(c2).toEqual(c1);
    expect(stubs.dopams.hits.length).toBe(hits);
  });
});

describe("TC-051 audit of the forwarded sign-off (AT-FR012-35, TS-AUDIT-01)", () => {
  it("kavach row (actor, signoff.submit, outputId, ALLOWED / DENIED errorCode, scope, request id); the owning app's row carries the delegation jti and kavach's X-Request-Id", async () => {
    const out = await raiseIn(stubs.forensic.pool, "forensic", "LEGAL_SECTION_SUGGESTION", N.GNT, "analyst_51");
    const r = await post(ig, `/api/v1/signoff/queue/forensic/${out}/signoff`, { decision: "REJECT", basis: BASIS });
    expect(r.statusCode).toBe(201);
    const k = { rows: await auditRows(out, 1) };
    expect(k.rows).toHaveLength(1);
    expect(k.rows[0]).toMatchObject({ actor_user_id: "ig_r1", outcome: "ALLOWED", scope: [N.RANGE] });
    expect(k.rows[0].detail).toMatchObject({ app: "forensic", decision: "REJECT", status: "REJECTED" });
    const d = stubs.forensic.audits.find((a) => a.resource === `ai_output:${out}`)!;
    const tokenJti = String(decodeJwt(stubs.forensic.hits.find((h) => h.method === "POST")!.authorization!.slice(7)).jti);
    expect(d).toMatchObject({ actorUserId: "ig_r1", action: "signoff.submit", outcome: "ALLOWED", requestId: k.rows[0].request_id });
    expect(d.detail).toMatchObject({ principalSource: "delegation", delegationJti: tokenJti, app: "forensic" });
    // a refusal is audited DENIED with its code
    const sdpo = await officer(app, platform, "sdpo_51", [posting(N.GNT1, "DSP", 3)], ["sdpo"]);
    const low = await raiseIn(kpool, "kavach", "PATROL_RECOMMENDATION", N.GNT1, "analyst_51", { expiresAt: new Date(Date.now() + 3600_000) });
    const denied = await post(sdpo, `/api/v1/signoff/queue/kavach/${low}/signoff`, { decision: "CONCUR", basis: BASIS });
    expect([denied.statusCode, denied.json().error]).toEqual([403, "AI_SIGNOFF_RANK"]);
    const kd = { rows: await auditRows(low, 1, "outcome, detail") };
    expect(kd.rows).toEqual([{ outcome: "DENIED", detail: { app: "kavach", outputId: low, decision: "CONCUR", status: null, errorCode: "AI_SIGNOFF_RANK" } }]);
  });
});

describe("generic kavach routes (API-SIGN-001..005 mounted by kavach-api)", () => {
  it("list / get / sign through /api/v1/ai-outputs on the kavach DB as the runtime login; MODIFY on kavach RISK_FLAG → 422", async () => {
    const out = await raiseIn(kpool, "kavach", "RISK_FLAG", `${N.GNT}.gen`, "analyst_gen");
    const l = await q(ig, `/api/v1/ai-outputs?status=PENDING_REVIEW&nodePath=${N.GNT}.gen`);
    expect(l.statusCode).toBe(200);
    expect(l.json()).toMatchObject({ app: "kavach", nextCursor: null });
    expect(l.json().items.map((x: { outputId: string }) => x.outputId)).toEqual([out]);
    const m = await post(ig, `/api/v1/ai-outputs/${out}/signoff`, { decision: "MODIFY", basis: BASIS, modifiedPayload: { x: 1 } });
    expect([m.statusCode, m.json().error]).toEqual([422, "AI_SIGNOFF_MODIFY_NOT_ALLOWED"]);
    const s = await post(ig, `/api/v1/ai-outputs/${out}/signoff`, { decision: "CONCUR", basis: BASIS });
    expect(s.statusCode).toBe(201);
    const audit = await kpool.query("SELECT count(*)::int AS n FROM kavach.audit_event WHERE action = 'signoff.submit' AND resource = $1", [`ai_output:${out}`]);
    expect(audit.rows[0].n).toBe(2); // the MODIFY refusal (DENIED) and the success — package audit, once each
    const types = await q(ig, "/api/v1/ai-output-types");
    expect(types.json().items.map((t: { outputType: string }) => t.outputType)).toContain("PATROL_RECOMMENDATION");
  });
});
