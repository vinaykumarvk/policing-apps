// FR-012 federation fixtures (LLD FR-012-tests TC-037..TC-051: "kavach + 3 stub apps on random ports implementing
// API-SIGN-001 with the package"). Everything runs on 127.0.0.1 with random ports:
//   - stub domain apps: Fastify + @puda/ai-signoff registerAiSignoffRoutes on their own gate DBs (001 + 003) created in the
//     throwaway kavach test container; the caller is the delegation-token principal verified against the per-run platform
//     JWKS (SR-DELEGATED); a fault switch simulates down / timeout / token-expiry / canned answers;
//   - a stub platform-api exchange (API-PLAT-009 exchange mode) that checks the service credential and the aud=kavach
//     subject token and mints with the real authz exchange minter; counts calls; can be switched down.
// Officers get a kavach session token + an aud=kavach delegation token in the app's delegation store, exactly what the
// SSO exchange leaves behind. No secret is written to disk.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import pg from "pg";
import {
  PlatformTokenError,
  mintDelegationToken,
  mintExchangedDelegationToken,
  verifyDelegationToken,
  verifyPlatformToken,
  type PostingClaim,
  type VerifiedPrincipal,
} from "@policing-platform/authz";
import { aiSignoffMigrations, raiseOutput, registerAiSignoffRoutes, type SignoffAuditEntry } from "@puda/ai-signoff";
import { readFileSync } from "node:fs";
import { accessCookie, type Platform } from "../helpers";

export type DomainApp = "dopams" | "forensic" | "social-media";
export const SERVICE_CLIENT_ID = "kavach-api-test";
export const SERVICE_CLIENT_SECRET = randomBytes(32).toString("hex");

export const N = {
  RANGE: "ap.rng_guntur",
  GNT: "ap.rng_guntur.dst_2814",
  GNT1: "ap.rng_guntur.dst_2814.sdv_01",
  PS1: "ap.rng_guntur.dst_2814.sdv_01.cir_01.ps_01",
  KRS: "ap.rng_eluru.dst_2812",
} as const;

export function posting(path: string, rank: string | null, level: PostingClaim["rank_level"], designation?: string): PostingClaim {
  return { path, rank, rank_level: level, designation: designation ?? (rank ? `${rank} ${path}` : null) };
}

// ── gate DBs for the stub apps ──
export async function createGateDb(adminBase: string, name: string): Promise<pg.Pool> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("bad db name");
  const admin = new pg.Client({ connectionString: `${adminBase}/postgres` });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const c = new pg.Client({ connectionString: `${adminBase}/${name}` });
  await c.connect();
  try {
    await c.query("CREATE EXTENSION IF NOT EXISTS ltree");
    for (const f of aiSignoffMigrations("kavach")) await c.query(readFileSync(f, "utf8")); // 001 + 003 (no legacy gate before P12)
  } finally {
    await c.end();
  }
  return new pg.Pool({ connectionString: `${adminBase}/${name}`, max: 4 });
}

export async function raiseIn(
  pool: pg.Pool,
  app: "kavach" | DomainApp,
  type: string,
  nodePath: string,
  requestedBy: string,
  opts: { expiresAt?: Date | null; payload?: object } = {},
): Promise<string> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await raiseOutput(c, {
      app,
      outputType: type,
      nodePath,
      payload: opts.payload ?? { summary: `${type} ${nodePath}` },
      modelRef: "stub@1",
      requestedBy,
      ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
    });
    await c.query("COMMIT");
    return r.outputId;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

// ── stub domain app ──
export type Fault =
  | { kind: "none" }
  | { kind: "down" }
  | { kind: "delay"; ms: number }
  | { kind: "expireOnce" }
  | { kind: "canned"; status: number; body: unknown };

export interface StubApp {
  app: DomainApp;
  url: string;
  pool: pg.Pool;
  fault: Fault;
  hits: { method: string; url: string; authorization: string | null; requestId: string | null; body: unknown }[];
  audits: SignoffAuditEntry[];
  close(): Promise<void>;
}

declare module "fastify" {
  interface FastifyRequest {
    stubPrincipal?: VerifiedPrincipal | null;
  }
}

const DLG_STATUS: Record<string, number> = { DELEGATION_TOKEN_EXPIRED: 401, DELEGATION_TOKEN_INVALID: 401, DELEGATION_TOKEN_AUDIENCE: 403, PLATFORM_SSO_NOT_CONFIGURED: 503 };

export async function startStubApp(app: DomainApp, pool: pg.Pool, platform: Platform): Promise<StubApp> {
  const stub: StubApp = { app, url: "", pool, fault: { kind: "none" }, hits: [], audits: [], close: async () => undefined };
  const f: FastifyInstance = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  await f.register(rateLimit, { global: false });
  f.setErrorHandler((error, _req, reply) => {
    const err = error as Error & { statusCode?: number; code?: string };
    const statusCode = err.statusCode || 500;
    if (statusCode >= 500) return reply.code(500).send({ error: "INTERNAL_ERROR", message: "An unexpected error occurred", statusCode: 500 });
    const code = err.code === "FST_ERR_VALIDATION" ? "VALIDATION_ERROR" : err.code || "ERROR";
    return reply.code(statusCode).send({ error: code, message: err.message, statusCode });
  });
  f.addHook("onRequest", async (req: FastifyRequest, reply) => {
    stub.hits.push({
      method: req.method,
      url: req.url,
      authorization: (req.headers.authorization as string | undefined) ?? null,
      requestId: (req.headers["x-request-id"] as string | undefined) ?? null,
      body: null,
    });
    const fault = stub.fault;
    if (fault.kind === "down") return reply.code(500).send("upstream exploded");
    if (fault.kind === "delay") await new Promise((r) => setTimeout(r, fault.ms));
    if (fault.kind === "expireOnce") {
      stub.fault = { kind: "none" };
      return reply.code(401).send({ error: "DELEGATION_TOKEN_EXPIRED", message: "expired", statusCode: 401 });
    }
    if (fault.kind === "canned") return reply.code(fault.status).send(fault.body);
    // SR-DELEGATED: Bearer delegation token, aud = this app (createDelegationAuth stand-in)
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Bearer ")) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED", message: "missing", statusCode: 401 });
    try {
      req.stubPrincipal = await verifyDelegationToken(h.slice(7), app, platform.jwks, new Date());
    } catch (e) {
      const code = e instanceof PlatformTokenError ? e.code : "DELEGATION_TOKEN_INVALID";
      return reply.code(DLG_STATUS[code] ?? 401).send({ error: code, message: code, statusCode: DLG_STATUS[code] ?? 401 });
    }
  });
  f.addHook("preHandler", async (req) => {
    const last = stub.hits[stub.hits.length - 1];
    if (last) last.body = req.body ?? null;
  });
  await registerAiSignoffRoutes(f, {
    app,
    pool,
    legacyStateRegistry: {},
    audit: async (e) => void stub.audits.push(e),
    principalOf: (req) => req.stubPrincipal ?? null,
  });
  await f.listen({ host: "127.0.0.1", port: 0 });
  stub.url = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
  stub.close = async () => {
    await f.close();
    await pool.end();
  };
  return stub;
}

// ── stub platform-api exchange ──
export interface StubPlatform {
  url: string;
  down: boolean;
  calls: { audience: string; ok: boolean }[];
  close(): Promise<void>;
}

export async function startStubPlatform(platform: Platform): Promise<StubPlatform> {
  const sp: StubPlatform = { url: "", down: false, calls: [], close: async () => undefined };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
      };
      let audience = "";
      try {
        if (req.method !== "POST" || req.url !== "/api/v1/platform/delegation-tokens") return send(404, { error: { code: "NOT_FOUND" } });
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { audience: string; subjectToken?: string };
        audience = body.audience;
        if (sp.down) {
          sp.calls.push({ audience, ok: false });
          return send(503, { error: { code: "INTERNAL_ERROR" } });
        }
        const expected = `Basic ${Buffer.from(`${SERVICE_CLIENT_ID}:${SERVICE_CLIENT_SECRET}`).toString("base64")}`;
        if (req.headers.authorization !== expected) {
          sp.calls.push({ audience, ok: false });
          return send(401, { error: { code: "DELEGATION_EXCHANGE_UNAUTHENTICATED" } });
        }
        const subject = await verifyPlatformToken(body.subjectToken ?? "", { kind: "delegation", expectedAud: "kavach", jwks: platform.jwks, now: new Date() });
        const minted = await mintExchangedDelegationToken(subject, audience as DomainApp, platform.pair.privateKey, platform.pair.kid, new Date());
        sp.calls.push({ audience, ok: true });
        return send(201, { token: minted.token, tokenType: "Bearer", expiresIn: minted.expiresIn, audience });
      } catch (e) {
        sp.calls.push({ audience, ok: false });
        return send(401, { error: { code: e instanceof PlatformTokenError ? e.code : "DELEGATION_TOKEN_INVALID" } });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  sp.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sp.close = () => new Promise<void>((r) => server.close(() => r()));
  return sp;
}

// ── officer sessions on the kavach app ──
export interface Officer {
  username: string;
  postings: PostingClaim[];
  roles: string[];
  cookie: string;
  /** platform session id of the officer's tokens (delegation store key) */
  sid: string;
  dlgJti: string;
}

export async function officer(
  app: FastifyInstance,
  platform: Platform,
  username: string,
  postings: PostingClaim[],
  roles: string[],
  opts: { withDelegation?: boolean } = {},
): Promise<Officer> {
  // the platform session id the officer's access tokens carry; the aud=kavach delegation token is held under it
  const sid = randomUUID();
  const cookie = await accessCookie({ user_id: username, user_type: "PLATFORM_USER", roles, scopePaths: postings.map((p) => p.path), postings, sid });
  const dlg = await mintDelegationToken({ username, postings, roles }, "kavach", platform.pair.privateKey, platform.pair.kid, new Date());
  if (opts.withDelegation !== false) {
    app.kavach.delegationStore.put(sid, { username, token: dlg.token, expMs: Date.now() + 900_000 });
  }
  return { username, postings, roles, cookie, sid, dlgJti: dlg.jti };
}

export const BASIS = "Checked against last week's theft FIRs; allocation is proportionate.";
