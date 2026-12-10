/**
 * TS-FR012-INT-02 (forensic part, `npm run test:forensic -- delegation`) and LLD FR-012-tests TC-048 for forensic-api:
 * createDelegationAuth accepts an aud=forensic platform delegation token ONLY on /api/v1/ai-outputs*; the signer's
 * rank / node come from the verified claims even when the body tries to supply them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import {
  GOOD_BASIS,
  createLocalUser,
  delegationToken,
  gateRows,
  generateTestKeyPair,
  inject,
  posting,
} from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { getClient, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { raiseLegalMappingOutput } from "../ai-signoff-handlers";
import { GNT_DISTRICT, KRS_DISTRICT, expectError, json, newCase, newMapping, setupFr012, type Fr012Ctx } from "./fr012-helpers";

let ctx: Fr012Ctx;
let gntOutput: string;
let krsOutput: string;
let gntMapping: string;

async function raisedFor(mappingId: string): Promise<string> {
  const c = await getClient();
  try {
    await c.query("BEGIN");
    const id = await raiseLegalMappingOutput(c, mappingId, "system:forensic:legal-mapper");
    await c.query("COMMIT");
    return id;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  ctx = await setupFr012();
  gntMapping = await newMapping(await newCase(ctx.gntUnit.unitId));
  gntOutput = await raisedFor(gntMapping);
  krsOutput = await raisedFor(await newMapping(await newCase(ctx.krsUnit.unitId)));
}, 60_000);

afterAll(async () => {
  await ctx?.app.close();
  vi.unstubAllEnvs();
});

const gntToken = (o: { now?: Date; ttlSeconds?: number; username?: string; aud?: "forensic" | "dopams" | "social-media" | "kavach" } = {}) =>
  delegationToken(ctx.pair, {
    aud: o.aud ?? "forensic",
    username: o.username ?? ctx.supA.username,
    postings: [posting(GNT_DISTRICT)],
    ...(o.now ? { now: o.now } : {}),
    ...(o.ttlSeconds ? { ttlSeconds: o.ttlSeconds } : {}),
  });

describe("TC-048 forensic accepts a delegation token on /api/v1/ai-outputs* (SR-DELEGATED)", () => {
  it.skipIf(!DB_READY)("aud=forensic → 200 scoped by the token jurisdiction (Guntur sees Guntur, never Krishna)", async () => {
    const res = await inject(ctx.app, await gntToken(), "GET", "/api/v1/ai-outputs?limit=200&status=PENDING_REVIEW");
    expect(res.statusCode, res.body).toBe(200);
    const ids = json(res).items.map((i: { outputId: string }) => i.outputId);
    expect(ids).toContain(gntOutput);
    expect(ids).not.toContain(krsOutput);
    // a single out-of-scope output is invisible (404)
    expect((await inject(ctx.app, await gntToken(), "GET", `/api/v1/ai-outputs/${krsOutput}`)).statusCode).toBe(404);
  });

  it.skipIf(!DB_READY)("aud=dopams / aud=kavach → 403 DELEGATION_TOKEN_AUDIENCE; expired → 401 DELEGATION_TOKEN_EXPIRED; tampered → 401 DELEGATION_TOKEN_INVALID", async () => {
    expectError(await inject(ctx.app, await gntToken({ aud: "dopams" }), "GET", "/api/v1/ai-outputs"), 403, "DELEGATION_TOKEN_AUDIENCE");
    expectError(await inject(ctx.app, await gntToken({ aud: "kavach" }), "GET", "/api/v1/ai-outputs"), 403, "DELEGATION_TOKEN_AUDIENCE");
    const expired = await gntToken({ now: new Date(Date.now() - 3 * 3600_000), ttlSeconds: 300 });
    expectError(await inject(ctx.app, expired, "GET", "/api/v1/ai-outputs"), 401, "DELEGATION_TOKEN_EXPIRED");
    const good = await gntToken();
    const [h, p, s] = good.split(".");
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url").toString()), jurisdiction: ["ap"] })).toString("base64url")}.${s}`;
    expectError(await inject(ctx.app, tampered, "GET", "/api/v1/ai-outputs"), 401, "DELEGATION_TOKEN_INVALID");
  });

  it.skipIf(!DB_READY)("SIGNING (Gate C att. 2 F-001): HS256, alg=none, missing kid, unknown kid and a foreign EdDSA key are all refused (401 DELEGATION_TOKEN_INVALID)", async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { jurisdiction: [GNT_DISTRICT], postings: [posting(GNT_DISTRICT)], roles: ["sp"] };
    const base = (b: SignJWT) => b.setIssuer("platform-api").setSubject(ctx.supA.username).setAudience("forensic").setIssuedAt(now).setExpirationTime(now + 300).setJti(randomUUID());
    const hs = await base(new SignJWT(claims).setProtectedHeader({ alg: "HS256", typ: "dlg+jwt", kid: ctx.pair.kid })).sign(new TextEncoder().encode("any-former-shared-secret-0123456789"));
    const none = `${Buffer.from(JSON.stringify({ alg: "none", typ: "dlg+jwt", kid: ctx.pair.kid })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ ...claims, iss: "platform-api", sub: ctx.supA.username, aud: "forensic", iat: now, exp: now + 300, jti: randomUUID() }),
    ).toString("base64url")}.`;
    const noKid = await base(new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", typ: "dlg+jwt" })).sign(ctx.pair.privateKey);
    const unknownKid = await base(new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", typ: "dlg+jwt", kid: "unknown-kid" })).sign(ctx.pair.privateKey);
    const foreign = await generateTestKeyPair(ctx.pair.kid); // same kid, a key outside the platform JWKS
    const foreignSigned = await base(new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", typ: "dlg+jwt", kid: ctx.pair.kid })).sign(foreign.privateKey);
    for (const t of [hs, none, noKid, unknownKid, foreignSigned]) {
      expectError(await inject(ctx.app, t, "GET", "/api/v1/ai-outputs"), 401, "DELEGATION_TOKEN_INVALID");
    }
  });

  it.skipIf(!DB_READY)("a delegation token outside /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE (never a general credential)", async () => {
    const t = await gntToken();
    expectError(await inject(ctx.app, t, "GET", "/api/v1/cases"), 403, "DELEGATION_TOKEN_AUDIENCE");
    expectError(await inject(ctx.app, t, "POST", `/api/v1/legal/mappings/${gntMapping}/approve`, { decision: "CONCUR", basis: GOOD_BASIS }), 403, "DELEGATION_TOKEN_AUDIENCE");
  });

  it.skipIf(!DB_READY)("unknown sub (no local account by exact username) → 403 PLATFORM_SSO_NO_LOCAL_USER", async () => {
    expectError(await inject(ctx.app, await gntToken({ username: `nobody-${randomUUID().slice(0, 8)}` }), "GET", "/api/v1/ai-outputs"), 403, "PLATFORM_SSO_NO_LOCAL_USER");
  });

  it.skipIf(!DB_READY)("sign-off via delegation records signer rank / node from the claims; a body that supplies them → 400 VALIDATION_ERROR, nothing written", async () => {
    const officer = await createLocalUser(query, { prefix: "p12-dlg", roleKeys: [] });
    const t = await delegationToken(ctx.pair, { aud: "forensic", username: officer.username, postings: [posting(GNT_DISTRICT, 5, "DIG", "Deputy Inspector General")] });
    const mapping = await newMapping(await newCase(ctx.gntUnit.unitId));
    const outputId = await raisedFor(mapping);
    expectError(
      await inject(ctx.app, t, "POST", `/api/v1/ai-outputs/${outputId}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS, signerRank: "DGP", signerNodePath: "ap" }),
      400,
      "VALIDATION_ERROR",
    );
    expect((await gateRows(query, `legal_mapping:${mapping}`)).signoffs).toHaveLength(0);
    const res = await inject(ctx.app, t, "POST", `/api/v1/ai-outputs/${outputId}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(201);
    expect(json(res).signoff).toMatchObject({ signerUserId: officer.username, signerRank: "DIG", signerRankLevel: 5, signerNodePath: GNT_DISTRICT });
    // the legacy state is applied by the same registry handler (state CONFIRMED)
    expect((await query(`SELECT state_id FROM legal_mapping WHERE mapping_id = $1`, [mapping])).rows[0].state_id).toBe("CONFIRMED");
    // out-of-jurisdiction delegated signer: the Krishna output is invisible (404)
    const krsT = await delegationToken(ctx.pair, { aud: "forensic", username: ctx.krs.username, postings: [posting(KRS_DISTRICT)] });
    expect((await inject(ctx.app, krsT, "POST", `/api/v1/ai-outputs/${gntOutput}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS })).statusCode).toBe(404);
  });
});
