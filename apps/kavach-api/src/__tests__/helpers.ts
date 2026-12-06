// Shared fixtures for the kavach-api suites (FR-015-tests Setup; FR-008-tests "Cross-service"). Launch and delegation
// tokens are minted with a per-run Ed25519 key exactly as platform-api does (FR-001 D-2 pattern); the public JWK is the
// only key material the app sees. Nothing is written to disk.
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { expect, inject } from "vitest";
import {
  createJwksResolver,
  mintDelegationToken,
  type Audience,
  type JwksResolver,
  type LaunchClaims,
  type PostingClaim,
} from "@policing-platform/authz";
import { generateTestKeyPair, launchClaims, publicKeysJson, signLaunch, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { buildKavachApp } from "../app";
import type { KavachConfig } from "../config";
import { createKavachSession } from "../auth/session";

export function requireDbReady(): void {
  expect(inject("DB_READY"), "DB_READY=false: the throwaway kavach test database could not be started (see [test-global-setup])").toBe(true);
}

export function testDb() {
  requireDbReady();
  return inject("kavachDb");
}

export function testConfig(over: Partial<KavachConfig> = {}): KavachConfig {
  const db = testDb();
  return {
    mode: "api",
    nodeEnv: "test",
    port: 0,
    kavachDatabaseUrl: db.apiUrl, // runtime login kavach_api (CAV-B05)
    queryDatabaseUrl: db.apiUrl,
    queryStatementTimeoutMs: 10000,
    dictionaryTtlSeconds: 600,
    imagePolicy: "testing",
    platformTokenJwksCacheSeconds: 300,
    ...over,
  };
}

export interface Platform {
  pair: TestKeyPair;
  jwks: JwksResolver;
}

export async function platformKeys(): Promise<Platform> {
  const pair = await generateTestKeyPair();
  return { pair, jwks: createJwksResolver({ publicKeysJson: publicKeysJson(pair) })! };
}

export const GUNTUR = "ap.rng_guntur.dst_2814";
export const KRISHNA = "ap.rng_eluru.dst_2812";

export function posting(path: string, rank = "SP", level: PostingClaim["rank_level"] = 4): PostingClaim {
  return { path, rank, rank_level: level, designation: `Superintendent of Police, ${path}` };
}

export interface LaunchInput {
  u?: string;
  p?: string;
  t?: string;
  a?: string;
  j?: string[];
  postings?: PostingClaim[];
  roles?: string[];
  dlgAud?: Audience;
  dlgSub?: string;
  dlgTtl?: number;
  now?: Date;
}

/** Launch token (aud kavach unless `a`) + aud=kavach delegation token, as /domains/kavach delivers them. */
export async function launchPair(platform: Platform, i: LaunchInput = {}): Promise<{ token: string; delegationToken: string; claims: LaunchClaims }> {
  const now = i.now ?? new Date();
  const u = i.u ?? `sp_${randomBytes(3).toString("hex")}`;
  const postings = i.postings ?? [posting(GUNTUR)];
  const claims = launchClaims(
    {
      a: i.a ?? "kavach",
      u,
      d: `Officer ${u}`,
      p: i.p ?? "ap_officer",
      t: i.t ?? "ap-police",
      j: i.j ?? postings.map((x) => x.path),
      postings,
      n: randomUUID(),
    },
    now,
  );
  const token = await signLaunch(claims, { key: platform.pair.privateKey, kid: platform.pair.kid });
  const dlg = await mintDelegationToken(
    { username: i.dlgSub ?? u, postings, roles: i.roles ?? ["ap_officer", "sp"] },
    i.dlgAud ?? "kavach",
    platform.pair.privateKey,
    platform.pair.kid,
    now,
    i.dlgTtl,
  );
  return { token, delegationToken: dlg.token, claims };
}

export async function buildTestApp(
  platform: Platform | null,
  opts: { now?: () => Date; secret?: Uint8Array; rateLimitNamespace?: string } = {},
): Promise<FastifyInstance> {
  const now = opts.now ?? (() => new Date());
  return buildKavachApp(testConfig(), {
    logger: false, rateLimitNamespace: opts.rateLimitNamespace ?? randomBytes(8).toString("hex"),
    now,
    jwks: platform ? platform.jwks : null,
    session: createKavachSession({ now, secret: opts.secret ?? randomBytes(32), secureCookies: false }),
  });
}

export async function exchange(app: FastifyInstance, body: Record<string, unknown>) {
  return app.inject({ method: "POST", url: "/api/v1/auth/platform-sso", payload: body });
}

/** `kavach_session=<token>` from a Set-Cookie header. */
export function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : [String(raw ?? "")];
  const c = list.find((x) => String(x).startsWith("kavach_session="));
  if (!c) throw new Error("no kavach_session cookie");
  return String(c).split(";")[0];
}
