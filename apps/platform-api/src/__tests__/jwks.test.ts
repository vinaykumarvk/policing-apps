// API-PLAT-010 platformGetJwks (FR-015-tests TC-003) and the platform-api startup guard for the signing key
// (LLD FR-015 §2.2: missing/invalid PLATFORM_TOKEN_SIGNING_KEY → FATAL line, exit 1).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createJwksResolver, verifyPlatformToken } from "../../../../packages/authz/src";
import { generateTestKeyPair, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { createAuthGateway } from "../auth/gateway";
import { gatewayOptionsFromEnv } from "../auth/gateway-env";
import { NOW, PASSWORD, SESSION_SECRET, cookieOf, currentCode, loginRequest, personaStore } from "./fr015-helpers";

const JWKS_URL = "http://platform/api/v1/platform/.well-known/jwks.json";
const REPO_ROOT = resolve(__dirname, "../../../..");

let current: TestKeyPair;
let previous: TestKeyPair;

beforeAll(async () => {
  current = await generateTestKeyPair();
  previous = await generateTestKeyPair();
});

async function gateway(previousKeys?: string) {
  const options = await gatewayOptionsFromEnv(
    {
      PLATFORM_SESSION_SECRET: SESSION_SECRET,
      PLATFORM_TOKEN_SIGNING_KEY: await current.privateJwkJson(),
      PLATFORM_DEMO_ALLOW_ALL_LAUNCHES: "true",
      ...(previousKeys ? { PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS: previousKeys } : {}),
    },
    { store: personaStore(), now: () => NOW, secureCookies: false },
  );
  return createAuthGateway(options);
}

describe("TC-003 GET /api/v1/platform/.well-known/jwks.json", () => {
  it("is public, cacheable for 300 s and carries public key members only", async () => {
    const response = await (await gateway()).handleAuthRoute(new Request(JWKS_URL));
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("application/json");
    expect(response?.headers.get("cache-control")).toBe("public, max-age=300");
    const body = (await response!.json()) as { keys: Array<Record<string, unknown>> };
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).toEqual({ kty: "OKP", crv: "Ed25519", x: current.publicJwk.x, kid: current.kid, alg: "EdDSA", use: "sig" });
    expect(JSON.stringify(body)).not.toMatch(/"d"\s*:/);
  });

  it("publishes the previous key during rotation (2 keys, still no private member)", async () => {
    const response = await (await gateway(JSON.stringify([previous.publicJwk]))).handleAuthRoute(new Request(JWKS_URL));
    const body = (await response!.json()) as { keys: Array<Record<string, unknown>> };
    expect(body.keys.map((k) => k.kid)).toEqual([current.kid, previous.kid]);
    for (const key of body.keys) expect(Object.keys(key).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x"]);
  });

  it("the served JWKS verifies a token minted by the same gateway (session-mode aud=kavach delegation token)", async () => {
    const gw = await gateway();
    const jwksBody = await (await gw.handleAuthRoute(new Request(JWKS_URL)))!.text();
    const login = await gw.handleAuthRoute(
      loginRequest({ username: "investigating_officer", password: PASSWORD, totp: await currentCode() }),
    );
    const minted = await gw.handleAuthRoute(
      new Request("http://platform/api/v1/platform/delegation-tokens", {
        method: "POST",
        headers: { cookie: cookieOf(login), "content-type": "application/json" },
        body: JSON.stringify({ audience: "kavach" }),
      }),
    );
    expect(minted?.status).toBe(201);
    const { token } = (await minted!.json()) as { token: string };
    const claims = await verifyPlatformToken(token, {
      kind: "delegation",
      expectedAud: "kavach",
      jwks: createJwksResolver({ publicKeysJson: jwksBody })!,
      now: NOW,
    });
    expect(claims.sub).toBe("investigating_officer");
  });

  it("only GET/HEAD", async () => {
    const response = await (await gateway()).handleAuthRoute(new Request(JWKS_URL, { method: "POST", body: "{}" }));
    expect(response?.status).toBe(405);
  });
});

describe("platform-api startup without a valid signing key", () => {
  const tsx = join(REPO_ROOT, "node_modules/.bin/tsx");

  it.skipIf(!existsSync(tsx))("missing or invalid PLATFORM_TOKEN_SIGNING_KEY → FATAL line naming the variable, exit 1, key never printed", async () => {
    const invalidKey = JSON.stringify({ ...JSON.parse(await previous.privateJwkJson()), x: current.publicJwk.x });
    for (const signingKey of [undefined, "not-json", invalidKey]) {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        PORT: "0",
        // Never connected: the guard runs before the server listens or queries.
        DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
        PLATFORM_SESSION_SECRET: SESSION_SECRET,
      };
      if (signingKey !== undefined) env.PLATFORM_TOKEN_SIGNING_KEY = signingKey;
      const run = spawnSync(tsx, [join(REPO_ROOT, "apps/platform-api/src/server.ts")], {
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("FATAL: PLATFORM_TOKEN_SIGNING_KEY missing or invalid");
      if (signingKey) {
        expect(run.stderr).not.toContain(signingKey);
        expect(run.stdout).not.toContain(signingKey);
      }
    }
  }, 120_000);
});
