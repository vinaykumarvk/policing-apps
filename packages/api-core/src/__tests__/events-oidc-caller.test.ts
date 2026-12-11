// R-P4-5: the push / internal routes accept only listed Google service accounts (any GCP account can mint an ID token
// for any audience, so signature + audience alone is not authentication).
import { describe, expect, it } from "vitest";
import { allowedOidcCallers, assertOidcCaller, googleOidcVerifier } from "../events";

const PUSH = "pubsub-push-invoker@policing-apps.iam.gserviceaccount.com";
const SCHED = "outbox-scheduler@policing-apps.iam.gserviceaccount.com";

describe("OIDC caller allowlist", () => {
  it("parses INTERNAL_OIDC_ALLOWED_EMAILS (trimmed, case-insensitive, empty entries dropped)", () => {
    expect([...allowedOidcCallers({ INTERNAL_OIDC_ALLOWED_EMAILS: ` ${PUSH.toUpperCase()} ,,${SCHED}` })]).toEqual([PUSH, SCHED]);
    expect(allowedOidcCallers({}).size).toBe(0);
  });
  it("accepts a listed, verified email", () => {
    expect(() => assertOidcCaller({ email: PUSH, email_verified: true }, new Set([PUSH, SCHED]))).not.toThrow();
  });
  it("rejects an unlisted account, an unverified email and a token without email", () => {
    const allowed = new Set([PUSH]);
    expect(() => assertOidcCaller({ email: "attacker@other-project.iam.gserviceaccount.com", email_verified: true }, allowed)).toThrow(/not allowed/);
    expect(() => assertOidcCaller({ email: PUSH, email_verified: false }, allowed)).toThrow(/not allowed/);
    expect(() => assertOidcCaller({ sub: "123" }, allowed)).toThrow(/not allowed/);
  });
  it("fails closed when no caller is configured", async () => {
    expect(() => assertOidcCaller({ email: PUSH, email_verified: true }, new Set())).toThrow(/not set/);
    const saved = process.env.INTERNAL_OIDC_ALLOWED_EMAILS;
    delete process.env.INTERNAL_OIDC_ALLOWED_EMAILS;
    try { await expect(googleOidcVerifier("x.y.z", "https://aud.example")).rejects.toThrow(/not set/); }
    finally { if (saved !== undefined) process.env.INTERNAL_OIDC_ALLOWED_EMAILS = saved; }
  });
});
