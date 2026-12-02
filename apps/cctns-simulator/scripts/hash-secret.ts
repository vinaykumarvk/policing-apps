/**
 * Prints the scrypt hash of a client secret for CCTNS_SIM_CLIENTS (LLD FR-003 D-3).
 *   npx tsx apps/cctns-simulator/scripts/hash-secret.ts            # reads the secret from stdin (preferred)
 *   npx tsx apps/cctns-simulator/scripts/hash-secret.ts <secret>   # argv (visible in shell history; avoid)
 * Prints only the hash, never the secret.
 */
import { hashSecret } from "../src/oauth/client-store";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

(async () => {
  const secret = process.argv[2] ?? (await readStdin());
  if (!secret) {
    console.error("ERROR: secret: provide it on stdin or as the first argument");
    process.exit(2);
  }
  console.log(await hashSecret(secret));
})();
