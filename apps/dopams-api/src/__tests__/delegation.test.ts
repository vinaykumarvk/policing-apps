// TS-FR012-INT-02 (dopams part; `npm run test:dopams -- delegation`): createDelegationAuth (SU-DELEGATION-TOKEN,
// Gate C att. 2 F-001 / att. 3 F-005). A platform delegation token is a credential ONLY on /api/v1/ai-outputs*, only
// with aud = dopams, only EdDSA-signed by a published platform key; the signer's rank and node come from its claims.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { generateTestKeyPair, gateRows } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { unsignedToken } from "../../../../packages/authz/src/__tests__/helpers";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { DISTRICT, body, concur, delegationToken, inject, newAlert, newMapping, posting, setupFr012, type Fr012Env, type Officer } from "./fr012-fixtures";

let env: Fr012Env;
let officer: Officer;

beforeAll(async () => {
  if (!DB_READY) return;
  env = await setupFr012();
  officer = await env.officer("dlg-sig", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

const LIST = "/api/v1/ai-outputs?limit=5";

function dlgClaims(over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { iss: "platform-api", sub: officer.username, aud: "dopams", iat: now, exp: now + 300, jti: randomUUID(), jurisdiction: [DISTRICT], postings: [posting(DISTRICT, 4)], roles: ["sp"], ...over };
}

describe("TS-FR012-INT-02 dopams delegation verifier", () => {
  it.skipIf(!DB_READY)("a valid aud=dopams token authenticates /api/v1/ai-outputs (200)", async () => {
    const t = await delegationToken(env.pair, { aud: "dopams", username: officer.username, postings: officer.postings });
    const res = await inject(env.app, t, "GET", LIST);
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).app).toBe("dopams");
  });

  it.skipIf(!DB_READY)("tampered → 401 DELEGATION_TOKEN_INVALID; expired → 401 DELEGATION_TOKEN_EXPIRED; aud forensic / kavach → 403 DELEGATION_TOKEN_AUDIENCE", async () => {
    const good = await delegationToken(env.pair, { aud: "dopams", username: officer.username, postings: officer.postings });
    const [h, p, s] = good.split(".");
    const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    payload.postings[0].rank_level = 7; // widen the claims
    const tampered = `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`;
    let res = await inject(env.app, tampered, "GET", LIST);
    expect(res.statusCode).toBe(401);
    expect(body(res).error).toBe("DELEGATION_TOKEN_INVALID");

    const expired = await delegationToken(env.pair, { aud: "dopams", username: officer.username, postings: officer.postings, now: new Date(Date.now() - 20 * 60_000), ttlSeconds: 300 });
    res = await inject(env.app, expired, "GET", LIST);
    expect(res.statusCode).toBe(401);
    expect(body(res).error).toBe("DELEGATION_TOKEN_EXPIRED");

    for (const aud of ["forensic", "kavach"] as const) {
      res = await inject(env.app, await delegationToken(env.pair, { aud, username: officer.username, postings: officer.postings }), "GET", LIST);
      expect(res.statusCode, aud).toBe(403);
      expect(body(res).error).toBe("DELEGATION_TOKEN_AUDIENCE");
    }
  });

  it.skipIf(!DB_READY)("HS256 (any shared secret), alg=none, missing kid, unknown kid and a foreign Ed25519 key → 401 DELEGATION_TOKEN_INVALID", async () => {
    const hs = await new SignJWT(dlgClaims()).setProtectedHeader({ alg: "HS256", typ: "dlg+jwt", kid: env.pair.kid }).sign(new TextEncoder().encode("former-shared-secret-value-xyz"));
    const none = unsignedToken(dlgClaims(), { alg: "none", typ: "dlg+jwt", kid: env.pair.kid });
    const noKid = await new SignJWT(dlgClaims()).setProtectedHeader({ alg: "EdDSA", typ: "dlg+jwt" }).sign(env.pair.privateKey);
    const unknownKid = await new SignJWT(dlgClaims()).setProtectedHeader({ alg: "EdDSA", typ: "dlg+jwt", kid: "not-published" }).sign(env.pair.privateKey);
    const foreign = await generateTestKeyPair(env.pair.kid);
    const foreignKey = await new SignJWT(dlgClaims()).setProtectedHeader({ alg: "EdDSA", typ: "dlg+jwt", kid: env.pair.kid }).sign(foreign.privateKey);
    for (const [name, t] of Object.entries({ hs, none, noKid, unknownKid, foreignKey })) {
      const res = await inject(env.app, t, "GET", LIST);
      expect(res.statusCode, name).toBe(401);
      expect(body(res).error, name).toBe("DELEGATION_TOKEN_INVALID");
    }
  });

  it.skipIf(!DB_READY)("a delegation token outside /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE (never a general credential)", async () => {
    const t = await delegationToken(env.pair, { aud: "dopams", username: officer.username, postings: officer.postings });
    for (const url of ["/api/v1/alerts?limit=1", "/api/v1/legal/sections", "/api/v1/ai-output-types"]) {
      const res = await inject(env.app, t, "GET", url);
      expect(res.statusCode, url).toBe(403);
      expect(body(res).error).toBe("DELEGATION_TOKEN_AUDIENCE");
    }
  });

  it.skipIf(!DB_READY)("unknown sub (no local account by exact username) → 403 PLATFORM_SSO_NO_LOCAL_USER", async () => {
    const t = await delegationToken(env.pair, { aud: "dopams", username: `nobody-${randomUUID().slice(0, 6)}`, postings: officer.postings });
    const res = await inject(env.app, t, "GET", LIST);
    expect(res.statusCode).toBe(403);
    expect(body(res).error).toBe("PLATFORM_SSO_NO_LOCAL_USER");
  });

  it.skipIf(!DB_READY)("sign-off via delegation records signer rank / node from the claims; a body trying to supply them → 400", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const t = await delegationToken(env.pair, { aud: "dopams", username: officer.username, postings: [posting(DISTRICT, 5, "DIG", "Deputy Inspector General")] });
    const url = `/api/v1/ai-outputs/subjects/${encodeURIComponent(`legal_mapping:${mappingId}`)}/signoff`;
    const bad = await inject(env.app, t, "POST", url, { ...concur(), signerRank: "DGP", signerNodePath: "ap" });
    expect(bad.statusCode).toBe(400);
    const res = await inject(env.app, t, "POST", url, concur());
    expect(res.statusCode, res.body).toBe(200);
    const g = await gateRows(query, `legal_mapping:${mappingId}`);
    expect(g.signoffs).toEqual([expect.objectContaining({ signer_user_id: officer.username, signer_rank_level: 5, signer_node_path: DISTRICT })]);
  });
});
