// TS-FR012-INT-02 social-media clauses / TC-048 (`npm run test:social-media -- delegation`): createDelegationAuth on
// /api/v1/ai-outputs* only; the signer's rank / node come from the token claims, never the body; service principals
// can never sign (AMB-17).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import {
  GOOD_BASIS,
  GUNTUR_DIST,
  body,
  createLocalUser,
  delegationToken,
  gateRows,
  generateTestKeyPair,
  inject,
  newAlert,
  posting,
  smEnv,
  unlinkedAutoMapping,
  type SmEnv,
} from "./helpers/sm-signoff";

let env: SmEnv;

beforeAll(async () => {
  env = await smEnv();
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("delegation token as a credential (TC-048)", () => {
  it.skipIf(!DB_READY)("aud=social-media token on GET /api/v1/ai-outputs → 200 scoped by the token jurisdiction", async () => {
    const t = await delegationToken(env.pair, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
    const res = await inject(env.app, t, "GET", "/api/v1/ai-outputs?limit=200");
    expect(res.statusCode, res.body).toBe(200);
    for (const item of body(res).items as Array<{ nodePath: string }>) {
      expect(item.nodePath === GUNTUR_DIST || item.nodePath.startsWith(GUNTUR_DIST + ".")).toBe(true);
    }
  });

  it.skipIf(!DB_READY)("wrong audience → 403 DELEGATION_TOKEN_AUDIENCE; expired → 401 DELEGATION_TOKEN_EXPIRED; tampered → 401 DELEGATION_TOKEN_INVALID", async () => {
    const other = await delegationToken(env.pair, { aud: "forensic", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
    const r1 = await inject(env.app, other, "GET", "/api/v1/ai-outputs");
    expect(r1.statusCode, r1.body).toBe(403);
    expect(body(r1).error).toBe("DELEGATION_TOKEN_AUDIENCE");
    const expired = await delegationToken(env.pair, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)], ttlSeconds: 60, now: new Date(Date.now() - 10 * 60_000) });
    const r2 = await inject(env.app, expired, "GET", "/api/v1/ai-outputs");
    expect(r2.statusCode, r2.body).toBe(401);
    expect(body(r2).error).toBe("DELEGATION_TOKEN_EXPIRED");
    const good = await delegationToken(env.pair, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
    const [h, p, s] = good.split(".");
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url").toString()), jurisdiction: ["ap"] })).toString("base64url")}.${s}`;
    const r3 = await inject(env.app, tampered, "GET", "/api/v1/ai-outputs");
    expect(r3.statusCode, r3.body).toBe(401);
    expect(body(r3).error).toBe("DELEGATION_TOKEN_INVALID");
  });

  it.skipIf(!DB_READY)("a key outside the platform JWKS, HS256 and alg=none → 401 DELEGATION_TOKEN_INVALID", async () => {
    const stranger = await generateTestKeyPair();
    const foreign = await delegationToken(stranger, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
    const hs = await new SignJWT({ jurisdiction: [GUNTUR_DIST], postings: [], roles: [] })
      .setProtectedHeader({ alg: "HS256", typ: "dlg+jwt", kid: env.pair.kid })
      .setIssuer("platform-api").setSubject(env.signer.username).setAudience("social-media").setIssuedAt().setExpirationTime("5m").setJti("x")
      .sign(new TextEncoder().encode("a-former-shared-secret-of-32-bytes!!"));
    const none = `${Buffer.from(JSON.stringify({ alg: "none", typ: "dlg+jwt" })).toString("base64url")}.${Buffer.from(JSON.stringify({ iss: "platform-api", sub: env.signer.username, aud: "social-media" })).toString("base64url")}.`;
    for (const t of [foreign, hs, none]) {
      const r = await inject(env.app, t, "GET", "/api/v1/ai-outputs");
      expect(r.statusCode, r.body).toBe(401);
      expect(body(r).error).toBe("DELEGATION_TOKEN_INVALID");
    }
  });

  it.skipIf(!DB_READY)("a delegation token outside /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE (incl. the legacy wrappers)", async () => {
    const t = await delegationToken(env.pair, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
    for (const [m, u, p] of [
      ["GET", "/api/v1/alerts", undefined],
      ["PATCH", `/api/v1/legal/mappings/${await unlinkedAutoMapping(await newAlert())}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS }],
    ] as const) {
      const r = await inject(env.app, t, m, u, p);
      expect(r.statusCode, r.body).toBe(403);
      expect(body(r).error).toBe("DELEGATION_TOKEN_AUDIENCE");
    }
  });

  it.skipIf(!DB_READY)("unknown subject → 403 PLATFORM_SSO_NO_LOCAL_USER", async () => {
    const t = await delegationToken(env.pair, { aud: "social-media", username: "nobody-p12-not-a-user", postings: [posting(GUNTUR_DIST, 4)] });
    const r = await inject(env.app, t, "GET", "/api/v1/ai-outputs");
    expect(r.statusCode, r.body).toBe(403);
    expect(body(r).error).toBe("PLATFORM_SSO_NO_LOCAL_USER");
  });

  it.skipIf(!DB_READY)("sign-off via delegation records the signer rank / node from the claims; a body trying to supply them → 400, nothing written", async () => {
    const t = await delegationToken(env.pair, { aud: "social-media", username: env.signer2.username, postings: [posting("ap.rng_guntur", 5, "IGP", "Inspector General of Police")] });
    const id = await unlinkedAutoMapping(await newAlert());
    const url = `/api/v1/ai-outputs/subjects/${encodeURIComponent(`legal_mapping:${id}`)}/signoff`;
    const forged = await inject(env.app, t, "POST", url, { decision: "CONCUR", basis: GOOD_BASIS, signerRank: "DGP", signerNodePath: "ap", signedAt: "2020-01-01T00:00:00Z" });
    expect(forged.statusCode, forged.body).toBe(400);
    expect((await gateRows(query, `legal_mapping:${id}`)).signoffs).toHaveLength(0);
    const ok = await inject(env.app, t, "POST", url, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await gateRows(query, `legal_mapping:${id}`)).signoffs).toEqual([
      expect.objectContaining({ signer_user_id: env.signer2.username, signer_rank_level: 5, signer_node_path: "ap.rng_guntur" }),
    ]);
  });

  it.skipIf(!DB_READY)("a service / system principal can never create a sign-off (AMB-17) → 403, nothing written", async () => {
    const svc = await createLocalUser(query, { prefix: "svc_p12", roleKeys: ["SUPERVISOR"] });
    const t = await delegationToken(env.pair, { aud: "social-media", username: svc.username, postings: [posting(GUNTUR_DIST, 7, "DGP", "Director General of Police")] });
    const id = await unlinkedAutoMapping(await newAlert());
    const r = await inject(env.app, t, "POST", `/api/v1/ai-outputs/subjects/${encodeURIComponent(`legal_mapping:${id}`)}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(r.statusCode, r.body).toBe(403);
    expect(body(r).error).toBe("FORBIDDEN");
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toHaveLength(0);
    expect(g.signoffs).toHaveLength(0);
  });
});
