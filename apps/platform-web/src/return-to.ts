// ADR-006 D-P2-4 return_to rule, client side. The same rule as platform-api's sameOriginReturnPath
// (apps/platform-api/src/auth/token-routes.ts); kept here because the platform-web image builds from apps/platform-web
// only. A same-origin path is "/" alone or "/" followed by a character that is not "/"; a backslash or a control
// character anywhere is refused because browsers read "/\evil" and "/<TAB>/evil" as the protocol-relative "//evil".

/** The fallback for any refused return_to: the platform shell. */
export const RETURN_TO_FALLBACK = "/";

const MAX_RETURN_TO_LENGTH = 2048;

/** The path unchanged when it is a same-origin path under D-P2-4, else null. */
export function sameOriginReturnPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RETURN_TO_LENGTH) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  if (raw === "/") return raw;
  if (raw[0] !== "/" || raw[1] === "/") return null;
  return raw;
}

/**
 * How platform-web treats a return_to before anything else:
 * - "path": a same-origin path, accepted locally;
 * - "absolute": an http(s) URL without credentials, accepted only if platform-api's PLATFORM_APP_ORIGINS allowlist says so;
 * - null: refused outright (//evil, /\evil, javascript:, data:, bare host names, …) without asking platform-api.
 */
export function classifyReturnTo(raw: string | null | undefined): "path" | "absolute" | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RETURN_TO_LENGTH) return null;
  if (raw.startsWith("/")) return sameOriginReturnPath(raw) ? "path" : null;
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return "absolute";
}
