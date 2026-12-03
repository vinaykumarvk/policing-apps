// verifyDelegationForExchange — the kavach SSO exchange's delegation-token check (LLD FR-015 §2.3a step 2, FR-015-tests
// TC-030b at unit level; TS-FR012-INT-02 "exchange sub mismatch" relies on its principal.username). Per-run keys only.
import { beforeAll, describe, expect, it } from "vitest";
import {
  PlatformTokenError,
  createJwksResolver,
  mintDelegationToken,
  mintLaunchToken,
  loadSigningKey,
  verifyDelegationForExchange,
  type JwksResolver,
} from "../delegation";
import { generateTestKeyPair, publicKeysJson, type TestKeyPair } from "./helpers";

const NOW = new Date("2026-12-02T10:00:00Z");
const subject = {
  username: "sp_guntur",
  postings: [{ path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4 as const, designation: "Superintendent of Police, Guntur" }],
  roles: ["ap_officer", "sp"],
};

let pair: TestKeyPair;
let jwks: JwksResolver;

beforeAll(async () => {
  pair = await generateTestKeyPair();
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!;
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof PlatformTokenError ? e.code : `other:${(e as Error).message}`;
  }
}

describe("verifyDelegationForExchange (kavach exchange)", () => {
  it("returns the principal and the token expiry (exp * 1000, 900 s after iat)", async () => {
    const { token, jti } = await mintDelegationToken(subject, "kavach", pair.privateKey, pair.kid, NOW);
    const r = await verifyDelegationForExchange(token, "kavach", jwks, NOW);
    expect(r.principal).toEqual({
      username: "sp_guntur",
      source: "delegation",
      scopePaths: ["ap.rng_guntur.dst_2814"],
      postings: subject.postings,
      roles: ["ap_officer", "sp"],
      jti,
    });
    expect(r.expMs).toBe(NOW.getTime() + 900_000);
  });

  it("expired → DELEGATION_TOKEN_EXPIRED; aud=dopams → DELEGATION_TOKEN_AUDIENCE", async () => {
    const short = await mintDelegationToken(subject, "kavach", pair.privateKey, pair.kid, NOW, 60);
    expect(await code(verifyDelegationForExchange(short.token, "kavach", jwks, new Date(NOW.getTime() + 120_000)))).toBe(
      "DELEGATION_TOKEN_EXPIRED",
    );
    const dopams = await mintDelegationToken(subject, "dopams", pair.privateKey, pair.kid, NOW);
    expect(await code(verifyDelegationForExchange(dopams.token, "kavach", jwks, NOW))).toBe("DELEGATION_TOKEN_AUDIENCE");
  });

  it("a launch token (typ launch+jwt) is never accepted as a delegation token", async () => {
    const sk = await loadSigningKey(await pair.privateJwkJson());
    const launch = await mintLaunchToken({ u: "sp_guntur", d: "SP", p: "ap_officer", t: "ap-police", a: "kavach", j: [], postings: [] }, sk, NOW);
    expect(await code(verifyDelegationForExchange(launch.token, "kavach", jwks, NOW))).toBe("DELEGATION_TOKEN_INVALID");
  });
});
