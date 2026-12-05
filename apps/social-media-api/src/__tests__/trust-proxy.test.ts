// AM-P12-TRUSTPROXY (P19): Fastify trustProxy from TRUST_PROXY — shared behaviour suite (no database needed).
import { runTrustProxySuite } from "../../../../packages/api-core/src/__tests__/trust-proxy-suite";
import { buildApp } from "../app";

runTrustProxySuite({ appId: "social-media", buildApp });
