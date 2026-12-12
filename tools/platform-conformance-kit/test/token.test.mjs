import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { decodeJws, Issuer, TOKEN_CASES } from "../lib/token.mjs";

const principal = { roles: ["SHO"], nodes: ["ap.d01.s011", "ap.d01.s012"], name: "case" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function verifyWith(jwk, token) {
  const [h, p, s] = token.split(".");
  const key = crypto.createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: "jwk" });
  return crypto.verify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"));
}

test("jwks publishes exactly one Ed25519 key with alg EdDSA and use sig", () => {
  const iss = new Issuer({ audience: "iqw", tenant: "ap" });
  const { keys } = iss.jwks();
  assert.equal(keys.length, 1);
  assert.deepEqual(Object.keys(keys[0]).sort(), ["alg", "crv", "kid", "kty", "use", "x"]);
  assert.equal(keys[0].kty, "OKP");
  assert.equal(keys[0].crv, "Ed25519");
  assert.equal(keys[0].alg, "EdDSA");
  assert.equal(keys[0].use, "sig");
  assert.notEqual(iss.unlisted.kid, iss.key.kid);
});

test("a minted token follows the platform at+jwt profile and verifies against the JWKS", () => {
  const now = 1_800_000_000_000;
  const iss = new Issuer({ audience: "iqw", tenant: "ap", now: () => now });
  const { token, claims } = iss.mint(principal);
  const { header, payload } = decodeJws(token);
  assert.deepEqual(header, { alg: "EdDSA", kid: iss.key.kid, typ: "at+jwt" });
  assert.deepEqual(payload, claims);
  assert.equal(payload.iss, "platform-api");
  assert.equal(payload.aud, "iqw");
  assert.match(payload.sub, UUID);
  assert.match(payload.sid, UUID);
  assert.match(payload.jti, UUID);
  assert.equal(payload.preferred_username, "kit.case");
  assert.deepEqual(payload.roles, ["SHO"]);
  assert.deepEqual(payload.scope, { tenant: "ap", nodes: ["ap.d01.s011", "ap.d01.s012"] });
  assert.deepEqual(payload.postings, [
    { path: "ap.d01.s011", rank: null, rank_level: null, designation: null },
    { path: "ap.d01.s012", rank: null, rank_level: null, designation: null },
  ]);
  assert.equal(payload.iat, now / 1000);
  assert.equal(payload.exp, payload.iat + 300);
  assert.equal(payload.auth_time, payload.iat);
  assert.deepEqual(Object.keys(payload), ["iss", "aud", "sub", "preferred_username", "roles", "scope", "postings", "sid", "auth_time", "iat", "exp", "jti"]);
  assert.ok(verifyWith(iss.jwks().keys[0], token));
});

test("every CF-TOKEN case token has its contract shape", () => {
  const now = 1_800_000_000_000;
  const t = now / 1000;
  const iss = new Issuer({ audience: "iqw", tenant: "ap", now: () => now });
  const jwk = iss.jwks().keys[0];
  const v = Object.fromEntries(TOKEN_CASES.map((n) => [n, iss.variant(n, principal)]));
  assert.equal(TOKEN_CASES.length, 14);

  assert.ok(verifyWith(jwk, v.valid.token));

  const none = v["alg-none"].token;
  assert.ok(none.endsWith("."), "alg none has an empty signature");
  assert.equal(decodeJws(none).header.alg, "none");

  const hs = v["hs256-jwks-key"].token;
  const [h, p, s] = hs.split(".");
  assert.equal(decodeJws(hs).header.alg, "HS256");
  const mac = crypto.createHmac("sha256", Buffer.from(jwk.x, "base64url")).update(`${h}.${p}`).digest("base64url");
  assert.equal(s, mac, "HMAC key is the base64url-decoded x of the published JWK");

  assert.equal(decodeJws(v["wrong-typ"].token).header.typ, "JWT");
  assert.ok(verifyWith(jwk, v["wrong-typ"].token));
  assert.notEqual(decodeJws(v["wrong-iss"].token).payload.iss, "platform-api");
  assert.ok(verifyWith(jwk, v["wrong-iss"].token));
  const wa = decodeJws(v["wrong-aud"].token).payload.aud;
  assert.equal(typeof wa, "string");
  assert.notEqual(wa, "iqw");
  assert.deepEqual(decodeJws(v["aud-array"].token).payload.aud, ["iqw"]);

  const ex = decodeJws(v.expired.token).payload;
  assert.equal(ex.iat, t - 900);
  assert.equal(ex.exp, t - 600);
  assert.ok(verifyWith(jwk, v.expired.token));
  assert.equal(decodeJws(v["nbf-future"].token).payload.nbf, t + 600);

  const uk = decodeJws(v["unknown-kid"].token).header;
  assert.equal(uk.kid, iss.unlisted.kid);
  assert.ok(!verifyWith(jwk, v["unknown-kid"].token));
  assert.equal(decodeJws(v["bad-signature"].token).header.kid, iss.key.kid);
  assert.ok(!verifyWith(jwk, v["bad-signature"].token));

  const tp = decodeJws(v["tampered-payload"].token).payload;
  assert.notDeepEqual(tp.roles, ["SHO"]);
  assert.ok(!verifyWith(jwk, v["tampered-payload"].token));

  const dlg = decodeJws(v["dlg-jwt"].token);
  assert.equal(dlg.header.typ, "dlg+jwt");
  assert.deepEqual(dlg.payload.act, { sub: "unlisted-service" });
  assert.ok(verifyWith(jwk, v["dlg-jwt"].token));

  assert.equal(v["no-token"].token, null);
});

test("wrong-aud picks another audience id when the audience is iqw's alternative", () => {
  const iss = new Issuer({ audience: "knowledge", tenant: "ap" });
  assert.equal(decodeJws(iss.variant("wrong-aud", principal).token).payload.aud, "iqw");
  const iss2 = new Issuer({ audience: "read-models", tenant: "ap" });
  assert.equal(decodeJws(iss2.variant("wrong-aud", principal).token).payload.aud, "iqw");
});

test("duplicate roles are collapsed (the claims schema requires unique items)", () => {
  const iss = new Issuer({ audience: "iqw", tenant: "ap" });
  assert.deepEqual(iss.mint({ roles: ["a", "a", "b"], nodes: ["ap"], name: "x" }).claims.roles, ["a", "b"]);
});
