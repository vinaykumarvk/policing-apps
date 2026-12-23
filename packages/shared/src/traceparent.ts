// W3C trace context for browser actions (ADR-006 Phase 7, D-P7-3; p7-contract.md section 3).
//
// Every user action (one fetch from the shell or a domain UI) starts a fresh trace: newTraceparent() returns
// `00-<32 lowercase hex>-<16 lowercase hex>-01` with random, non-zero trace and parent ids. The edge (platform-web
// nginx) continues it with its own SERVER span; without a browser value the edge starts the trace itself.
// Browser-safe: only crypto.getRandomValues (Web Crypto, also global in Node >= 19), no Node-only APIs.

export const TRACEPARENT_HEADER = "traceparent";

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  // W3C: an all-zero trace id or parent id is invalid. 2^-64 odds, but never send one.
  do {
    globalThis.crypto.getRandomValues(buf);
  } while (buf.every((b) => b === 0));
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}

/** A fresh, sampled W3C traceparent: `00-<trace id>-<parent id>-01`. */
export function newTraceparent(): string {
  return `00-${randomHex(16)}-${randomHex(8)}-01`;
}

/**
 * `init` with a fresh `traceparent` header added when the caller did not set one (in `init.headers` or on a Request
 * `input`). The caller's own headers are kept as they are.
 */
export function withTraceparent(input: RequestInfo | URL, init?: RequestInit, traceparent: string = newTraceparent()): RequestInit {
  const headers = new Headers(init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
  if (headers.has(TRACEPARENT_HEADER)) return init ?? {};
  headers.set(TRACEPARENT_HEADER, traceparent);
  return { ...init, headers };
}
