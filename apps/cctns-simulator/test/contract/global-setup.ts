/**
 * Contract-suite setup (TS-FR003-CONTRACT-01). Credentials come from CCTNS_CONTRACT_CLIENT_ID/SECRET and
 * CCTNS_CONTRACT_LIMITED_CLIENT_ID/SECRET. Only when those are unset, the base URL is a loopback address and
 * NODE_ENV is not production, they are derived from the local throwaway container that `npm run start` used
 * (scripts/start-local.ts) — the suite itself never assumes anything about the simulator's internals.
 */
import type { GlobalSetupContext } from "vitest/node";

export default async function setup({ provide }: GlobalSetupContext): Promise<void> {
  const base = process.env.CCTNS_SIM_BASE_URL ?? "http://localhost:8090/cctns/v1";
  const creds = {
    id: process.env.CCTNS_CONTRACT_CLIENT_ID ?? "",
    secret: process.env.CCTNS_CONTRACT_CLIENT_SECRET ?? "",
    limitedId: process.env.CCTNS_CONTRACT_LIMITED_CLIENT_ID ?? "",
    limitedSecret: process.env.CCTNS_CONTRACT_LIMITED_CLIENT_SECRET ?? "",
  };
  const host = new URL(base).hostname;
  if ((!creds.secret || !creds.limitedSecret) && ["localhost", "127.0.0.1", "::1"].includes(host) && process.env.NODE_ENV !== "production") {
    const { urlsFor } = await import("../../scripts/local-env");
    const u = urlsFor("dev");
    creds.id ||= "contract-test";
    creds.limitedId ||= "contract-test-limited";
    creds.secret ||= u.secret(`client:${creds.id}`);
    creds.limitedSecret ||= u.secret(`client:${creds.limitedId}`);
    console.log("[contract] CCTNS_CONTRACT_* not set: using the local simulator's derived contract clients");
  }
  provide("contractBase", base);
  provide("contractCreds", creds);
}

declare module "vitest" {
  export interface ProvidedContext {
    contractBase: string;
    contractCreds: { id: string; secret: string; limitedId: string; limitedSecret: string };
  }
}
