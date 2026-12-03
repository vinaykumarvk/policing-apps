// TS-FR008-INT-02 (kavach-api part) — FR-008-tests TC-062, AT-FR008-10, THR-FR008-SCOPE-LATENCY (≤ 15 min) with a
// fake clock. The platform side is simulated exactly as FR-008-tests "Cross-service" prescribes: launch tokens are
// minted with per-run Ed25519 keys and the j / postings the platform would derive from U's ACTIVE postings at that
// moment. A scope-bearing data probe route (requireScope + isWithinScope, the SU-SCOPE-BINDER helpers every kavach data
// route uses) shows which subtree the session can read.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isWithinScope } from "@policing-platform/authz";
import { requireScope } from "../auth/principal";
import { buildTestApp, exchange, GUNTUR, KRISHNA, launchPair, platformKeys, posting, sessionCookie, type Platform } from "./helpers";

/** Synthetic records at both districts (what a data route would read from the kavach DB). */
const RECORDS = [
  { id: "g1", node_path: `${GUNTUR}.sdv_281401` },
  { id: "g2", node_path: GUNTUR },
  { id: "k1", node_path: `${KRISHNA}.sdv_281201` },
];

const T0 = Date.parse("2026-12-02T04:30:00Z"); // 10:00 IST
let current = T0;
const now = () => new Date(current);
const at = (minutes: number, seconds = 0) => {
  current = T0 + minutes * 60_000 + seconds * 1000;
};

/** U's postings as the platform sees them: Guntur until the admin change at t0+1 min, then Krishna (AT-FR008-10). */
function activePostingsAt(ms: number) {
  return ms < T0 + 60_000 ? [posting(GUNTUR)] : [posting(KRISHNA)];
}

let platform: Platform;
let app: FastifyInstance;

beforeAll(async () => {
  platform = await platformKeys();
  app = await buildTestApp(platform, { now });
  app.get("/api/v1/test/scope-probe", async (request) => {
    const scope = requireScope(request);
    return { ids: RECORDS.filter((r) => isWithinScope(r.node_path, scope)).map((r) => r.id) };
  });
});
afterAll(async () => {
  await app?.close();
});

async function launch(): Promise<string> {
  const postings = activePostingsAt(current);
  const l = await launchPair(platform, { u: "u_posting_change", postings, now: now() });
  const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
  expect(res.statusCode).toBe(200);
  return sessionCookie(res);
}

const probe = (cookie: string) => app.inject({ method: "GET", url: "/api/v1/test/scope-probe", headers: { cookie } });

describe("TC-062 posting change reaches kavach-api within 15 minutes (AT-FR008-10)", () => {
  it("old session keeps Guntur (bounded) until its exp ≤ 900 s; then it is rejected; the re-launch carries Krishna only", async () => {
    at(0);
    const first = await launch();
    const token = first.slice("kavach_session=".length);
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { iat: number; exp: number };
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(900);
    expect((await probe(first)).json()).toEqual({ ids: ["g1", "g2"] });

    // t0+1 min: admin ends Guntur (to = yesterday) and adds Krishna (from today) on the platform — activePostingsAt flips
    at(1);
    at(14);
    const stale = await probe(first);
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toEqual({ ids: ["g1", "g2"] }); // expected and bounded: no service holds scope past its credential

    at(15, 1);
    const expired = await probe(first);
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error).toBe("INVALID_TOKEN");

    // the UI's silent re-launch (FR-008 §9.4) at exp − 60 s / on the next request: new claims from the postings NOW
    at(15, 1);
    const second = await launch();
    expect((await probe(second)).json()).toEqual({ ids: ["k1"] });
    const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: second } });
    expect(me.json().scopePaths).toEqual([KRISHNA]);
  });

  it("a session without postings gets 403 SCOPE_NOT_RESOLVED from data routes (platform administrator)", async () => {
    at(20);
    const l = await launchPair(platform, { u: "admin_pc", p: "platform_admin", j: [], postings: [], roles: ["platform_administrator"], now: now() });
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(200);
    const denied = await probe(sessionCookie(res));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("SCOPE_NOT_RESOLVED");
  });
});
