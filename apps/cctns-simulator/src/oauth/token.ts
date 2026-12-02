/**
 * Access tokens (LLD FR-003 D-2): HS256 JWT {iss:"cctns-simulator", aud:"cctns-api", sub, scope, iat, exp, jti}.
 */
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";

export const ISSUER = "cctns-simulator";
export const AUDIENCE = "cctns-api";

export interface TokenClaims {
  sub: string;
  scope: string;
  iat: number;
  exp: number;
  jti: string;
}

export function issueToken(secret: string, clientId: string, scopes: string[], ttlSeconds: number, nowS = Math.floor(Date.now() / 1000)): string {
  return jwt.sign({ iss: ISSUER, aud: AUDIENCE, sub: clientId, scope: scopes.join(" "), iat: nowS, exp: nowS + ttlSeconds, jti: randomUUID() }, secret, {
    algorithm: "HS256",
    noTimestamp: true,
  });
}

/** Throws on bad signature, wrong alg/iss/aud, expiry or malformed token. */
export function verifyToken(secret: string, token: string): TokenClaims {
  const c = jwt.verify(token, secret, { algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE }) as jwt.JwtPayload;
  if (typeof c.sub !== "string" || typeof c.scope !== "string") throw new Error("token claims invalid");
  return c as unknown as TokenClaims;
}
