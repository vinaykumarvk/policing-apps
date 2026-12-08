// Oracle-owned behavioural checks for ADR-006 Phase 1 (run by the DRIVER via `npx tsx`, never by the agent's tests).
// It mints its own tokens with its own Ed25519 key using jose directly, so it does not trust the agent's mint code.
//   npx tsx _tokens.ts verifier   -> packages/authz verifyAccessToken (P1-01)
//   npx tsx _tokens.ts middleware -> packages/api-core createPlatformTokenAuth (P1-04)
import { SignJWT, exportJWK, generateKeyPair } from "jose";

let fail = 0;
const ok = (m: string) => console.log(`  ok   ${m}`);
const red = (m: string) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond: boolean, m: string) => (cond ? ok(m) : red(m));

const now = Math.floor(Date.now() / 1000);
const KID = "oracle-k1";

async function setup() {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const pub = await exportJWK(publicKey);
  const publicKeysJson = JSON.stringify({ keys: [{ kty: "OKP", crv: "Ed25519", x: pub.x, kid: KID, alg: "EdDSA", use: "sig" }] });
  const other = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  return { privateKey, otherKey: other.privateKey, publicKeysJson };
}

function claims(over: Record<string, unknown> = {}) {
  return {
    iss: "platform-api", aud: "dopams", sub: "11111111-1111-4111-8111-111111111111", preferred_username: "oracle.user",
    roles: ["investigating_officer"], scope: { tenant: "ap", nodes: ["ap/guntur"] }, postings: [], sid: "22222222-2222-4222-8222-222222222222",
    auth_time: now - 60, iat: now - 5, exp: now + 295, jti: `j-${Math.random().toString(36).slice(2)}`, ...over,
  };
}
async function sign(key: unknown, c: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const { iat, exp, ...rest } = c as { iat: number; exp: number };
  return new SignJWT(rest as Record<string, unknown>)
    .setProtectedHeader({ alg: "EdDSA", kid: KID, typ: "at+jwt", ...header } as never)
    .setIssuedAt(iat).setExpirationTime(exp).sign(key as never);
}
function b64(o: unknown) { return Buffer.from(JSON.stringify(o)).toString("base64url"); }

async function hostileSet(privateKey: unknown, otherKey: unknown) {
  const good = await sign(privateKey, claims());
  const [h, p, s] = good.split(".");
  const tampered = `${h}.${b64({ ...claims(), roles: ["platform_administrator"] })}.${s}`;
  return {
    good,
    expired: await sign(privateKey, claims({ iat: now - 900, exp: now - 600 })),
    old: await sign(privateKey, claims({ iat: now - 1200, exp: now + 60 })),
    cases: {
      "alg none": `${b64({ alg: "none", typ: "at+jwt", kid: KID })}.${p}.`,
      "typ JWT": await sign(privateKey, claims(), { typ: "JWT" }),
      "typ launch+jwt": await sign(privateKey, claims(), { typ: "launch+jwt" }),
      "typ dlg+jwt": await sign(privateKey, claims(), { typ: "dlg+jwt" }),
      "wrong key": await sign(otherKey, claims()),
      "unknown kid": await sign(privateKey, claims(), { kid: "nope" }),
      "wrong iss": await sign(privateKey, claims({ iss: "dopams" })),
      "wrong aud": await sign(privateKey, claims({ aud: "forensic" })),
      "two audiences": await sign(privateKey, claims({ aud: ["dopams", "forensic"] })),
      "missing sid": await sign(privateKey, claims({ sid: undefined })),
      "missing roles": await sign(privateKey, claims({ roles: undefined })),
      "missing scope": await sign(privateKey, claims({ scope: undefined })),
      "tampered payload": tampered,
      "garbage": "not.a.jwt",
      "empty": "",
    } as Record<string, string>,
  };
}

async function verifier() {
  const authz: any = await import("../../../../packages/authz/src/index.ts");
  check(authz.ACCESS_TOKEN_TYP === "at+jwt", "ACCESS_TOKEN_TYP = at+jwt");
  check(authz.ACCESS_TOKEN_TTL_SECONDS === 300 && authz.ACCESS_TOKEN_MAX_AGE_SECONDS === 300, "TTL and max age 300 s");
  check(authz.ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS === 30, "clock tolerance 30 s");
  const auds = [...(authz.ACCESS_TOKEN_AUDIENCES ?? [])].sort().join(",");
  check(auds === "dopams,forensic,iqw,kavach,knowledge,social-media", `ACCESS_TOKEN_AUDIENCES = six ids (${auds})`);
  check(typeof authz.accessTokenCookieName === "function" && authz.accessTokenCookieName("social-media") === "pp_at_social-media", "accessTokenCookieName('social-media')");
  if (typeof authz.verifyAccessToken !== "function") { red("verifyAccessToken exported"); return; }
  const { privateKey, otherKey, publicKeysJson } = await setup();
  const jwks = authz.createJwksResolver({ publicKeysJson });
  const v = (t: string, audience = "dopams") => Promise.resolve(authz.verifyAccessToken(t, { audience, jwks })).catch((e: unknown) => ({ threw: String(e) }));
  const t = await hostileSet(privateKey, otherKey);
  const r = await v(t.good);
  check(r?.ok === true && r.claims?.sub === claims().sub && r.claims?.sid === claims().sid, "valid token accepted with claims");
  const e = await v(t.expired);
  check(e?.ok === false && e.code === "TOKEN_EXPIRED", `expired -> TOKEN_EXPIRED (${e?.code ?? JSON.stringify(e)})`);
  const o = await v(t.old);
  check(o?.ok === false, `iat older than max age refused (${o?.code})`);
  const allowed = ["TOKEN_INVALID", "TOKEN_EXPIRED", "TOKEN_AUDIENCE", "TOKEN_TYPE"];
  for (const [name, tok] of Object.entries(t.cases)) {
    const x: any = await v(tok);
    check(x?.ok === false && allowed.includes(x.code), `${name} refused without throwing (${x?.code ?? JSON.stringify(x).slice(0, 80)})`);
  }
  const typ: any = await v(t.cases["typ launch+jwt"]);
  check(typ?.code === "TOKEN_TYPE", "launch+jwt -> TOKEN_TYPE");
  const aud: any = await v(t.cases["wrong aud"]);
  check(aud?.code === "TOKEN_AUDIENCE", "wrong aud -> TOKEN_AUDIENCE");
}

async function middleware() {
  const core: any = await import("../../../../packages/api-core/src/index.ts");
  const authz: any = await import("../../../../packages/authz/src/index.ts");
  if (typeof core.createPlatformTokenAuth !== "function") { red("createPlatformTokenAuth exported from api-core"); return; }
  const Fastify = (await import("fastify")).default;
  const cookie = (await import("@fastify/cookie")).default;
  const { privateKey, otherKey, publicKeysJson } = await setup();
  const t = await hostileSet(privateKey, otherKey);
  let upserts = 0; let dbDown = false;
  const queryFn = async (sql: string) => {
    if (dbDown) throw new Error("db down");
    if (/user_account/i.test(sql)) { upserts += 1; check(!/password/i.test(sql), "actor upsert never writes a password column"); }
    return { rows: [], rowCount: 1 };
  };
  const build = async () => {
    const app = Fastify();
    await app.register(cookie);
    const auth = core.createPlatformTokenAuth({ audience: "dopams", jwks: authz.createJwksResolver({ publicKeysJson }), queryFn, publicRoutes: ["/health"] });
    auth.register(app);
    app.get("/health", async () => ({ ok: true }));
    app.get("/x", async (req: any) => ({ user: req.authUser }));
    await app.ready();
    return app;
  };
  const app = await build();
  const code = (res: any) => { try { return res.json()?.error?.code; } catch { return undefined; } };
  let res = await app.inject({ method: "GET", url: "/health" });
  check(res.statusCode === 200, "public route bypasses auth");
  res = await app.inject({ method: "GET", url: "/x" });
  check(res.statusCode === 401 && code(res) === "TOKEN_MISSING", `no token -> 401 TOKEN_MISSING (${res.statusCode} ${code(res)})`);
  res = await app.inject({ method: "GET", url: "/x", cookies: { "pp_at_dopams": t.good } });
  const u = res.statusCode === 200 ? res.json().user : null;
  check(!!u && u.userId === claims().sub && Array.isArray(u.roles) && u.roles.includes("investigating_officer"), `cookie pp_at_dopams -> 200 with authUser from token (${res.statusCode})`);
  check(!res.headers["set-cookie"], "verifier never sets a cookie");
  res = await app.inject({ method: "GET", url: "/x", headers: { authorization: `Bearer ${t.good}` } });
  check(res.statusCode === 200, "Bearer at+jwt accepted");
  res = await app.inject({ method: "GET", url: "/x", headers: { authorization: `Bearer ${t.good}` }, cookies: { "pp_at_dopams": "garbage" } });
  check(res.statusCode === 200, "Bearer wins over cookie");
  res = await app.inject({ method: "GET", url: "/x", cookies: { "pp_at_forensic": t.good } });
  check(res.statusCode === 401 && code(res) === "TOKEN_MISSING", "another audience's cookie ignored -> TOKEN_MISSING");
  res = await app.inject({ method: "GET", url: "/x", cookies: { "pp_at_dopams": t.expired } });
  check(res.statusCode === 401 && code(res) === "TOKEN_EXPIRED", `expired -> 401 TOKEN_EXPIRED (${code(res)})`);
  for (const name of ["typ launch+jwt", "typ dlg+jwt", "typ JWT", "wrong key", "alg none", "tampered payload", "wrong aud"]) {
    res = await app.inject({ method: "GET", url: "/x", cookies: { "pp_at_dopams": t.cases[name] } });
    check(res.statusCode === 401, `${name} -> 401 (${res.statusCode} ${code(res)})`);
  }
  const hs = await new SignJWT({ sub: "x", userId: "x", roles: ["admin"] }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("5m")
    .sign(new TextEncoder().encode("dopams-dev-secret-DO-NOT-USE-IN-PRODUCTION"));
  res = await app.inject({ method: "GET", url: "/x", cookies: { "pp_at_dopams": hs, "dopams_auth": hs }, headers: { authorization: `Bearer ${hs}` } });
  check(res.statusCode === 401, "old HS256 local session (dev secret) refused");
  const before = upserts;
  for (let i = 0; i < 3; i++) await app.inject({ method: "GET", url: "/x", cookies: { "pp_at_dopams": t.good } });
  check(upserts === before, `actor upsert cached per user (${upserts - before} extra upserts for 3 repeat requests)`);
  await app.close();
  dbDown = true;
  const app2 = await build();
  res = await app2.inject({ method: "GET", url: "/x", cookies: { "pp_at_dopams": await sign(privateKey, claims({ sub: "33333333-3333-4333-8333-333333333333" })) } });
  check(res.statusCode === 503 && code(res) === "AUTH_STATE_UNAVAILABLE", `upsert failure -> 503 AUTH_STATE_UNAVAILABLE (${res.statusCode} ${code(res)})`);
  await app2.close();
}

const mode = process.argv[2];
(mode === "verifier" ? verifier() : mode === "middleware" ? middleware() : Promise.reject(new Error(`unknown mode ${mode}`)))
  .catch((e) => red(`oracle crashed: ${String(e?.stack ?? e).split("\n").slice(0, 4).join(" | ")}`))
  .finally(() => process.exit(fail));
