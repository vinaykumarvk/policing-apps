#!/usr/bin/env node
// FR-015 O-2: generate the platform Ed25519 launch/delegation signing key (PLATFORM_TOKEN_SIGNING_KEY).
//
//   node scripts/generate-platform-signing-key.mjs [--kid plat-YYYYMMDD]
//
// stdout: the PRIVATE JWK {kty, crv, x, d, kid} as one JSON line — pipe it straight into the secret store, e.g.
//   node scripts/generate-platform-signing-key.mjs | gcloud secrets versions add platform-token-signing-key --data-file=-
// stderr: the PUBLIC JWK only (for PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS during a rotation, or for static
//   PLATFORM_TOKEN_PUBLIC_KEYS in offline bundles).
// Never write the private JWK to a file in the repository, a log or a ticket. platform-api is the only holder.
import { exportJWK, generateKeyPair } from "jose";

function kidArg() {
  const i = process.argv.indexOf("--kid");
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `plat-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}

const kid = kidArg();
if (!/^[A-Za-z0-9._-]{1,64}$/.test(kid)) {
  console.error("kid must match ^[A-Za-z0-9._-]{1,64}$");
  process.exit(2);
}
const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
const priv = await exportJWK(privateKey);
const pub = await exportJWK(publicKey);
process.stdout.write(`${JSON.stringify({ kty: "OKP", crv: "Ed25519", x: priv.x, d: priv.d, kid })}\n`);
process.stderr.write(`public JWK: ${JSON.stringify({ kty: "OKP", crv: "Ed25519", x: pub.x, kid, alg: "EdDSA", use: "sig" })}\n`);
