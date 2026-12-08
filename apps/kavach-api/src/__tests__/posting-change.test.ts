// TS-FR008-INT-02 (kavach-api part) — FR-008-tests TC-062, AT-FR008-10, THR-FR008-SCOPE-LATENCY with a fake clock.
// ADR-006 P1-06: kavach-api holds no session of its own, so a posting change reaches it within the platform access
// token lifetime: ACCESS_TOKEN_TTL_SECONDS (300 s) plus the ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS (30 s) verifier leeway.
// The platform side is simulated as FR-008-tests "Cross-service" prescribes: tokens are minted with a run-time Ed25519
// key and carry the scope.nodes / postings the platform derives from U's ACTIVE postings at that moment. A scope-bearing
// data probe route (requireScope + isWithinScope, the SU-SCOPE-BINDER helpers every kavach data route uses) shows which
// subtree the token can read.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS, ACCESS_TOKEN_TTL_SECONDS, isWithinScope } from "@policing-platform/authz";
import { requireScope } from "../auth/principal";
import { accessCookie, buildTestApp, GUNTUR, KRISHNA, posting } from "./helpers";

/** Synthetic records at both districts (what a data route would read from the kavach DB). */
const RECORDS = [
  { id: "g1", node_path: `${GUNTUR}.sdv_281401` },
  { id: "g2", node_path: GUNTUR },
  { id: "k1", node_path: `${KRISHNA}.sdv_281201` },
];

/** The bound a stale scope can live on kavach-api: token lifetime plus the verifier's clock tolerance (330 s). */
const BOUND_S = ACCESS_TOKEN_TTL_SECONDS + ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS;

const T0 = Date.parse("2026-12-02T04:30:00Z"); // 10:00 IST
let current = T0;
const now = () => new Date(current);
const at = (seconds: number) => {
  current = T0 + seconds * 1000;
};

/** U's postings as the platform sees them: Guntur until the admin change at t0+60 s, then Krishna (AT-FR008-10). */
function activePostingsAt(ms: number) {
  return ms < T0 + 60_000 ? [posting(GUNTUR)] : [posting(KRISHNA)];
}

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildTestApp(null, { now });
  app.get("/api/v1/test/scope-probe", async (request) => {
    const scope = requireScope(request);
    return { ids: RECORDS.filter((r) => isWithinScope(r.node_path, scope)).map((r) => r.id) };
  });
});
afterAll(async () => {
  await app?.close();
});

/** The platform token endpoint at the current fake time: claims from the postings active NOW. */
async function platformToken(): Promise<string> {
  const postings = activePostingsAt(current);
  return accessCookie({ user_id: "u_posting_change", roles: ["ap_officer", "sp"], scopePaths: postings.map((p) => p.path), postings }, now());
}

const probe = (cookie: string) => app.inject({ method: "GET", url: "/api/v1/test/scope-probe", headers: { cookie } });

describe("TC-062 posting change reaches kavach-api within the 300 s token lifetime (AT-FR008-10, THR-FR008-SCOPE-LATENCY)", () => {
  it("the old token keeps Guntur (bounded) until exp + tolerance (≤ 330 s); then 401 TOKEN_EXPIRED; the refreshed token carries Krishna only", async () => {
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(300);
    at(0);
    const first = await platformToken();
    const payload = JSON.parse(Buffer.from(first.split("=")[1].split(".")[1], "base64url").toString()) as { iat: number; exp: number };
    expect(payload.exp - payload.iat).toBe(ACCESS_TOKEN_TTL_SECONDS);
    expect((await probe(first)).json()).toEqual({ ids: ["g1", "g2"] });

    // t0+60 s: admin ends Guntur and adds Krishna on the platform — activePostingsAt flips
    at(60);
    at(BOUND_S - 1); // last second inside the bound
    const stale = await probe(first);
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toEqual({ ids: ["g1", "g2"] }); // expected and bounded: no service holds scope past its credential

    at(BOUND_S + 1);
    const expired = await probe(first);
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error.code).toBe("TOKEN_EXPIRED");

    // the UI's silent refresh (D-P1-3: one token request on TOKEN_EXPIRED): new claims from the postings NOW
    const second = await platformToken();
    expect((await probe(second)).json()).toEqual({ ids: ["k1"] });
    const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: second } });
    expect(me.json().scopePaths).toEqual([KRISHNA]);
  });

  it("the stale scope never outlives the bound: well past it the old token is refused at every probe", async () => {
    at(0);
    const first = await platformToken();
    for (const s of [BOUND_S + 1, BOUND_S + 60, 900, 3600]) {
      at(s);
      expect((await probe(first)).statusCode, `t0+${s}s`).toBe(401);
    }
  });

  it("a token without postings gets 403 SCOPE_NOT_RESOLVED from data routes (platform administrator)", async () => {
    at(2000);
    const cookie = await accessCookie({ user_id: "admin_pc", roles: ["platform_administrator"], scopePaths: [], postings: [] }, now());
    const denied = await probe(cookie);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("SCOPE_NOT_RESOLVED");
  });
});
