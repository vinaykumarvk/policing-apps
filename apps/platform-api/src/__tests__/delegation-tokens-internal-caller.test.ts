// ADR-006 D-P7-5 (p7-contract.md section 5): POST /api/v1/platform/delegation-tokens in exchange mode admits only
// kavach-api's Google ID token (X-Serverless-Authorization) when INTERNAL_CALLER_AUTH=required.
import { describe, expect, it } from "vitest";
import { createDelegationTokensCallerGuard, isDelegationExchangeRequest } from "../auth/internal-caller";

const URL_ = "http://platform-api.test/api/v1/platform/delegation-tokens";
const AUD = "https://platform-api.test";
const KAVACH = "kavach-run@test-project.iam.gserviceaccount.com";
const REQUIRED = {
  INTERNAL_CALLER_AUTH: "required",
  INTERNAL_CALLER_AUDIENCE: AUD,
  INTERNAL_CALLER_EMAILS: JSON.stringify({ "kavach-api": KAVACH }),
};
const verifyToken = async (token: string, audience: string) => {
  if (audience !== AUD) throw new Error("aud");
  if (token === "id-kavach") return { email: KAVACH, email_verified: true };
  if (token === "id-other") return { email: "x@other.iam.gserviceaccount.com", email_verified: true };
  throw new Error("bad");
};
const BASIC = `Basic ${Buffer.from("kavach-api:not-a-real-secret").toString("base64")}`;
const req = (headers: Record<string, string>, method = "POST", url = URL_) => new Request(url, { method, headers });
const code = async (r: Response | null) => ((await r?.json()) as { error?: { code?: string } } | undefined)?.error?.code;

describe("delegation-tokens internal caller guard", () => {
  it("only the exchange-mode POST (HTTP Basic) is an internal call", () => {
    expect(isDelegationExchangeRequest(req({ authorization: BASIC }))).toBe(true);
    expect(isDelegationExchangeRequest(req({ cookie: "pp_session=x" }))).toBe(false);
    expect(isDelegationExchangeRequest(req({ authorization: BASIC }, "GET"))).toBe(false);
    expect(isDelegationExchangeRequest(req({ authorization: BASIC }, "POST", "http://platform-api.test/api/v1/platform/other"))).toBe(false);
  });

  it("INTERNAL_CALLER_AUTH=required: exchange without an ID token → 401 INTERNAL_CALLER_TOKEN_MISSING", async () => {
    const g = createDelegationTokensCallerGuard({ env: REQUIRED, verifyToken });
    const r = await g(req({ authorization: BASIC }));
    expect(r?.status).toBe(401);
    expect(await code(r)).toBe("INTERNAL_CALLER_TOKEN_MISSING");
  });

  it("another service account → 403 INTERNAL_CALLER_FORBIDDEN; invalid token → 401", async () => {
    const g = createDelegationTokensCallerGuard({ env: REQUIRED, verifyToken });
    const r = await g(req({ authorization: BASIC, "x-serverless-authorization": "Bearer id-other" }));
    expect(r?.status).toBe(403);
    expect(await code(r)).toBe("INTERNAL_CALLER_FORBIDDEN");
    const bad = await g(req({ authorization: BASIC, "x-serverless-authorization": "Bearer nope" }));
    expect(bad?.status).toBe(401);
    expect(await code(bad)).toBe("INTERNAL_CALLER_TOKEN_INVALID");
  });

  it("kavach-api's ID token passes (the Basic credential is then checked by the route itself)", async () => {
    const g = createDelegationTokensCallerGuard({ env: REQUIRED, verifyToken });
    expect(await g(req({ authorization: BASIC, "x-serverless-authorization": "Bearer id-kavach" }))).toBeNull();
  });

  it("session mode (an officer's own request) and other routes are not guarded", async () => {
    const g = createDelegationTokensCallerGuard({ env: REQUIRED, verifyToken });
    expect(await g(req({ cookie: "pp_session=x" }))).toBeNull();
    expect(await g(req({ authorization: BASIC }, "POST", "http://platform-api.test/api/v1/platform/sessions"))).toBeNull();
  });

  it("not enforced unless INTERNAL_CALLER_AUTH=required (local, CI, one-URL stack)", async () => {
    const g = createDelegationTokensCallerGuard({ env: { INTERNAL_CALLER_EMAILS: REQUIRED.INTERNAL_CALLER_EMAILS }, verifyToken });
    expect(await g(req({ authorization: BASIC }))).toBeNull();
  });
});
