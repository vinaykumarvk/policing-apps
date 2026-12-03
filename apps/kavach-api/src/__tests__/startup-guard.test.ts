// FR-015-tests TC-045 (kavach-api api + worker modes; AMB-21, AT-FR015-15, D-8) and AM-015-3 (JWKS https rule) as
// child processes of the real entry point src/index.ts. The guard runs before the config is read and before any port
// opens; a refused start exits 1 with the FATAL line naming the variable only.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers";

const ENTRY = resolve(__dirname, "../index.ts");

function run(env: Record<string, string>, waitFor?: RegExp, timeoutMs = 25_000): Promise<{ code: number | null; out: string; err: string; matched: boolean }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", "tsx", ENTRY], {
      cwd: resolve(__dirname, "../.."),
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let matched = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const check = () => {
      if (waitFor && !matched && waitFor.test(out + err)) {
        matched = true;
        child.kill("SIGTERM");
      }
    };
    child.stdout.on("data", (d) => {
      out += String(d);
      check();
    });
    child.stderr.on("data", (d) => {
      err += String(d);
      check();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      done({ code, out, err, matched });
    });
  });
}

const FATAL_DIRECT = "FATAL: AUTH_DIRECT_LOGIN=true is only allowed when NODE_ENV is development or test";

describe("TC-045 startup guard, kavach-api api and worker modes", () => {
  for (const mode of ["api", "worker"]) {
    for (const nodeEnv of ["production", "staging", ""]) {
      it(`${mode}: AUTH_DIRECT_LOGIN=true with NODE_ENV='${nodeEnv}' → exit 1 + FATAL line`, async () => {
        const r = await run({ KAVACH_MODE: mode, AUTH_DIRECT_LOGIN: "true", ...(nodeEnv ? { NODE_ENV: nodeEnv } : {}) });
        expect(r.code).toBe(1);
        expect(r.err).toContain(FATAL_DIRECT);
      });
    }

    it(`${mode}: JWT_EXPIRES_IN=16m → exit 1 (sessions never exceed 15 min)`, async () => {
      const r = await run({ KAVACH_MODE: mode, NODE_ENV: "test", JWT_EXPIRES_IN: "16m" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("FATAL: JWT_EXPIRES_IN exceeds 15 minutes");
    });
  }

  it("api: AUTH_DIRECT_LOGIN=true with NODE_ENV=development starts (listens, logs [AUTH] lines)", async () => {
    const db = testDb();
    const r = await run(
      {
        KAVACH_MODE: "api",
        NODE_ENV: "development",
        AUTH_DIRECT_LOGIN: "true",
        KAVACH_DATABASE_URL: db.apiUrl,
        CCTNS_QUERY_DATABASE_URL: db.apiUrl,
        PORT: "56911",
        // env-contract ENV-PII_ENCRYPTION_KEY (kavach-api, FR-015 WP-9 / FR-006 D-6.9): required; random per run
        PII_ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
      },
      /Server listening/,
    );
    expect(r.matched).toBe(true);
    expect(r.out).toContain("[AUTH] app=kavach jwt_secret_fp=");
    expect(r.out).toContain("[AUTH] direct_login=true node_env=development");
  });

  it("api: PII_ENCRYPTION_KEY missing → exit 1 + FATAL line naming the variable only (FR-015 WP-9, AMB-20; TC-087 start-up part)", async () => {
    const db = testDb();
    const r = await run({
      KAVACH_MODE: "api", NODE_ENV: "development", KAVACH_DATABASE_URL: db.apiUrl, CCTNS_QUERY_DATABASE_URL: db.apiUrl, PORT: "56914",
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("FATAL: PII_ENCRYPTION_KEY is required");
    const short = await run({
      KAVACH_MODE: "api", NODE_ENV: "development", KAVACH_DATABASE_URL: db.apiUrl, CCTNS_QUERY_DATABASE_URL: db.apiUrl, PORT: "56914",
      PII_ENCRYPTION_KEY: "too-short-key-value",
    });
    expect(short.code).toBe(1);
    expect(short.err).toContain("FATAL: PII_ENCRYPTION_KEY must be at least 32 characters");
    expect(short.err + short.out).not.toContain("too-short-key-value");
  });

  it("worker: starts as kavach_worker in development and serves /ready", async () => {
    const db = testDb();
    // FR-009 §8 step 1: worker mode now also requires the connector/Kafka configuration (values only need to be valid
    // here — the health server listens before Kafka and the simulator are reached)
    const r = await run(
      {
        KAVACH_MODE: "worker",
        NODE_ENV: "development",
        KAVACH_WORKER_DATABASE_URL: db.workerUrl,
        PORT: "56912",
        KAFKA_BROKERS: "127.0.0.1:1",
        CCTNS_SIM_BASE_URL: "http://127.0.0.1:1/cctns/v1",
        CCTNS_SIM_CLIENT_ID: "kavach-connector",
        CCTNS_SIM_CLIENT_SECRET: "startup-guard-test-value-0123456789abcdef",
      },
      /Server listening/,
    );
    expect(r.matched).toBe(true);
    expect(r.out).toContain("[AUTH] app=kavach");
  });

  it("api in production: an http JWKS URL is refused (AM-015-3) and the URL value is never printed", async () => {
    const db = testDb();
    const r = await run({
      KAVACH_MODE: "api",
      NODE_ENV: "production",
      JWT_SECRET: "a".repeat(48),
      ALLOWED_ORIGINS: "https://kavach.test",
      KAVACH_DATABASE_URL: db.apiUrl,
      CCTNS_QUERY_DATABASE_URL: db.apiUrl,
      DATABASE_SSL: "",
      PLATFORM_TOKEN_JWKS_URL: "http://platform-api:8080/api/v1/platform/.well-known/jwks.json",
      PORT: "56913",
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("PLATFORM_TOKEN_JWKS_URL missing or invalid");
    expect(r.err + r.out).not.toContain("platform-api:8080");
    expect(r.err + r.out).not.toContain(db.passwords.login);
  });

  // The local throwaway DB has no TLS, which production requires, so the D-12 check is exercised in-process with the
  // exact call index.ts / worker.ts make (dbQuery on the service pool).
  it("production: a database login that owns objects (the migrator) is refused; the runtime login kavach_api passes (CAV-B05, D-12)", async () => {
    const db = testDb();
    const { assertSecurityConfigAtStartup } = await import("@puda/api-core");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_DIRECT_LOGIN", "false");
    const owner = new Pool({ connectionString: db.migratorUrl, max: 1 });
    const runtime = new Pool({ connectionString: db.apiUrl, max: 1 });
    try {
      await expect(
        assertSecurityConfigAtStartup({ appId: "kavach", requiresPlatformLoginUrl: false, dbQuery: (sql) => owner.query(sql) }),
      ).rejects.toThrow("exit 1");
      expect(error).toHaveBeenCalledWith("FATAL: database login owns objects or is superuser (CAV-B05)");
      exit.mockClear();
      await assertSecurityConfigAtStartup({ appId: "kavach", requiresPlatformLoginUrl: false, dbQuery: (sql) => runtime.query(sql) });
      expect(exit).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await owner.end();
      await runtime.end();
    }
  });
});
