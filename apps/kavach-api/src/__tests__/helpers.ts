// Shared fixtures for the kavach-api suites (FR-015-tests Setup; FR-008-tests "Cross-service"; ADR-006 P1-06).
// Callers authenticate with platform access tokens (at+jwt, aud kavach) minted by api-core's test helper with a key
// generated at run time; the app verifies them against that key's public JWK only. Delegation tokens (dlg+jwt), which
// kavach-api must refuse, are minted with a separate per-run Ed25519 key exactly as platform-api does. Nothing is
// written to disk.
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
import { ensureTestPlatformKey, mintTestAccessToken, type TestAccessTokenInput } from "@puda/api-core";
import { generateTestKeyPair, launchClaims, publicKeysJson, signLaunch, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { buildKavachApp } from "../app";
import type { KavachConfig } from "../config";

/** Tenant of kavach test tokens (the AP tenant, as the platform mints for KAVACH officers). */
export const TEST_TENANT = "ap-police";
/** Cookie the platform sets for the kavach audience (D-P1-2). */
export const ACCESS_COOKIE = "pp_at_kavach";

/** JWKS holding the public half of the run-time test platform key (what PLATFORM_TOKEN_PUBLIC_KEYS carries). */
export async function testJwks(): Promise<JwksResolver> {
  const key = await ensureTestPlatformKey();
  return createJwksResolver({ publicKeysJson: key.publicKeysJson })!;
}

export interface TokenUser {
  /** platform username (the KAVACH user id) */
  user_id: string;
  roles: string[];
  /** scope.nodes: the posting paths */
  scopePaths?: string[];
  postings?: TestAccessTokenInput["postings"];
  tenant?: string;
  /** platform session id; random when absent */
  sid?: string;
  /** accepted for call-site symmetry; every platform principal is PLATFORM_USER on kavach-api */
  user_type?: string;
}

/** A platform access token for audience kavach (300 s, minted at `now`). */
export async function accessToken(user: TokenUser, now: Date = new Date()): Promise<string> {
  return mintTestAccessToken(
    {
      audience: "kavach",
      sub: `sub-${user.user_id}`,
      username: user.user_id,
      roles: user.roles,
      tenant: user.tenant ?? TEST_TENANT,
      nodes: user.scopePaths ?? [],
      postings: user.postings ?? [],
      ...(user.sid ? { sid: user.sid } : {}),
    },
    now,
  );
}

/** `pp_at_kavach=<at+jwt>` cookie header for `user`. */
export async function accessCookie(user: TokenUser, now?: Date): Promise<string> {
  return `${ACCESS_COOKIE}=${await accessToken(user, now)}`;
}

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

/**
 * kavach-api on the test DB, verifying access tokens against the run-time test platform key. `_platform` (the
 * launch/delegation key pair) is not given to the app: kavach-api accepts no launch or delegation token.
 */
export async function buildTestApp(
  _platform?: Platform | null,
  opts: { now?: () => Date; rateLimitNamespace?: string } = {},
): Promise<FastifyInstance> {
  const now = opts.now ?? (() => new Date());
  return buildKavachApp(testConfig(), {
    logger: false, rateLimitNamespace: opts.rateLimitNamespace ?? randomBytes(8).toString("hex"),
    now,
    jwks: await testJwks(),
  });
}
