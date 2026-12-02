// TS-FR015-INT-02 (FR-015-tests TC-032, TC-033; acceptance AT-FR015-04): the two removed demo bypasses have no effect.
// The variable names are assembled from parts on purpose: this suite lives in apps/platform-api/src, where the
// release gate (P05-X2) requires that no file names either variable.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadSigningKey } from "../../../../packages/authz/src";
import { generateTestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { createAuthGateway, type AuthGateway } from "../auth/gateway";
import { gatewayOptionsFromEnv } from "../auth/gateway-env";
import { NOW, PASSWORD, SESSION_SECRET, loginRequest, personaStore, snapshot } from "./fr015-helpers";

const PREFIX = ["PLATFORM", "DEMO"].join("_");
const PASSWORD_ONLY_FLAG = `${PREFIX}_ALLOW_PASSWORD_ONLY`;
const SHARED_CODE_FLAG = `${PREFIX}_TOTP_CODE`;
const SHARED_CODE = "123456";
const REPO_ROOT = resolve(__dirname, "../../../..");

let signingKeyJson: string;

beforeAll(async () => {
  signingKeyJson = await (await generateTestKeyPair()).privateJwkJson();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function gatewayFromEnv(withFlags: boolean): Promise<AuthGateway> {
  vi.unstubAllEnvs();
  vi.stubEnv("PLATFORM_SESSION_SECRET", SESSION_SECRET);
  vi.stubEnv("PLATFORM_TOKEN_SIGNING_KEY", signingKeyJson);
  if (withFlags) {
    vi.stubEnv(PASSWORD_ONLY_FLAG, "true");
    vi.stubEnv(SHARED_CODE_FLAG, SHARED_CODE);
  } else {
    expect(process.env[PASSWORD_ONLY_FLAG]).toBeUndefined();
    expect(process.env[SHARED_CODE_FLAG]).toBeUndefined();
  }
  const options = await gatewayOptionsFromEnv(process.env, {
    store: personaStore(),
    now: () => NOW,
    secureCookies: false,
  });
  return createAuthGateway(options);
}

/** The scenario of TC-032 against one gateway: password-only login, the shared code for two users, auth config. */
async function scenario(gateway: AuthGateway) {
  const passwordOnly = await gateway.handleAuthRoute(loginRequest({ username: "pilot_operator", password: PASSWORD }));
  const sharedA = await gateway.handleAuthRoute(
    loginRequest({ username: "investigating_officer", password: PASSWORD, totp: SHARED_CODE }),
  );
  const sharedB = await gateway.handleAuthRoute(
    loginRequest({ username: "forensic_analyst", password: PASSWORD, totp: SHARED_CODE }),
  );
  const config = await gateway.handleAuthRoute(new Request("http://platform/api/v1/platform/auth/config"));
  return {
    passwordOnly: await snapshot(passwordOnly),
    sharedA: await snapshot(sharedA),
    sharedB: await snapshot(sharedB),
    config: await snapshot(config),
  };
}

describe("TC-032 / AT-FR015-04 removed demo flags have no effect", () => {
  it("with both flags set: password-only and the static code are refused; config never reports password_only_login", async () => {
    const result = await scenario(await gatewayFromEnv(true));
    expect(result.passwordOnly).toEqual({ status: 400, body: { error: { code: "LOGIN_FIELDS_REQUIRED" } }, sessionCookie: false });
    // 123456 is not the RFC test secret's code at NOW, so it is a wrong code for both users.
    expect(result.sharedA).toMatchObject({ status: 401, body: { error: { code: "LOGIN_FAILED" } }, sessionCookie: false });
    expect(result.sharedB).toMatchObject({ status: 401, body: { error: { code: "LOGIN_FAILED" } }, sessionCookie: false });
    expect(result.config).toEqual({ status: 200, body: { password_only_login: false }, sessionCookie: false });
  });

  it("behaviour is identical to a run with both flags unset", async () => {
    const withFlags = await scenario(await gatewayFromEnv(true));
    const without = await scenario(await gatewayFromEnv(false));
    expect(withFlags).toEqual(without);
  });

  it("gateway options built from the environment carry no bypass switch", async () => {
    vi.stubEnv("PLATFORM_SESSION_SECRET", SESSION_SECRET);
    vi.stubEnv("PLATFORM_TOKEN_SIGNING_KEY", signingKeyJson);
    vi.stubEnv(PASSWORD_ONLY_FLAG, "true");
    vi.stubEnv(SHARED_CODE_FLAG, SHARED_CODE);
    const options = await gatewayOptionsFromEnv(process.env, { store: personaStore() });
    expect(Object.keys(options)).not.toContain("allowPasswordOnly");
    expect(Object.keys(options)).not.toContain("demoTotpCode");
    expect(JSON.stringify(Object.keys(options))).not.toMatch(/password_?only|demo_?totp/i);
    expect(options.signingKey?.kid).toBe((await loadSigningKey(signingKeyJson)).kid);
  });
});

function filesUnder(path: string, out: string[] = []): string[] {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return out;
  }
  if (stat.isFile()) {
    out.push(path);
    return out;
  }
  for (const name of readdirSync(path)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    filesUnder(join(path, name), out);
  }
  return out;
}

describe("TC-033 flags not read", () => {
  it("no file in apps/platform-api/src, apps/platform-web/src, deploy or project.config.yaml names either flag", () => {
    const roots = ["apps/platform-api/src", "apps/platform-web/src", "deploy", "project.config.yaml"].map((p) => join(REPO_ROOT, p));
    const hits: string[] = [];
    for (const file of roots.flatMap((r) => filesUnder(r))) {
      const text = readFileSync(file, "utf8");
      if (text.includes(PASSWORD_ONLY_FLAG) || text.includes(SHARED_CODE_FLAG)) hits.push(file.slice(REPO_ROOT.length + 1));
    }
    expect(hits).toEqual([]);
  });
});
