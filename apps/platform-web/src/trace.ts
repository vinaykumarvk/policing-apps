// ADR-006 D-P7-3: every shell API call starts a fresh trace. installShellTraceparent() routes the global fetch so a
// same-origin /api/ request without a `traceparent` gets one from newTraceparent(); the edge continues it with its own
// SERVER span. Cross-origin requests are left alone (no extra CORS preflight header).
import { withTraceparent } from "@puda/shared/traceparent";

export function isShellApiRequest(url: URL, origin: string | null): boolean {
  return origin !== null && url.origin === origin && url.pathname.startsWith("/api/");
}

function originOf(): string | null {
  try {
    return globalThis.location?.origin ?? null;
  } catch {
    return null;
  }
}

/** Wraps globalThis.fetch; returns a function that restores the original. */
export function installShellTraceparent(): () => void {
  const original = globalThis.fetch;
  const patched: typeof fetch = (input, init) => {
    let url: URL | null = null;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      url = new URL(raw, globalThis.location?.href ?? "http://localhost/");
    } catch {
      url = null;
    }
    return url && isShellApiRequest(url, originOf()) ? original(input, withTraceparent(input, init)) : original(input, init);
  };
  globalThis.fetch = patched;
  return () => {
    if (globalThis.fetch === patched) globalThis.fetch = original;
  };
}
