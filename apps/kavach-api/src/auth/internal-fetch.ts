// ADR-006 D-P7-5 (p7-contract.md section 5): kavach-api's service-to-service calls — the FR-012 delegated commands
// (DOPAMS_API_URL, FORENSIC_API_URL, SOCIAL_MEDIA_API_URL), the identity exchange (PLATFORM_API_URL) and analytics
// (ANALYTICS_URL) — go through api-core tracedFetch (traceparent + X-Correlation-Id = the kavach request id). When
// INTERNAL_CALLER_AUTH=required (the cloud overlay) each call also carries
// `X-Serverless-Authorization: Bearer <Google ID token>` minted for the target's origin (its Cloud Run URL) from the
// metadata server (api-core createGoogleIdTokenProvider, google-auth-library getIdTokenClient). Authorization — the
// officer's on-behalf-of token, the Basic service credential or the analytics service token — is never changed.
// Locally, in CI and on the one-URL stack nothing is added and no Google credential is needed. Tests inject an
// idTokenProvider double and a fetch stub (no network).
import {
  createGoogleIdTokenProvider,
  getLogContext,
  internalCallerAuthRequired,
  internalCallerHeaders,
  tracedFetch,
  type IdTokenProvider,
} from "@puda/api-core";

export type InternalFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface InternalFetchOptions {
  /** Default process.env (read per call). */
  env?: NodeJS.ProcessEnv;
  /** ID token source; default the metadata-server provider (created on first use). */
  idTokenProvider?: IdTokenProvider;
  /** The transport under the ID token step; default api-core tracedFetch with the request's correlation id. */
  fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

let metadataProvider: IdTokenProvider | undefined;
/** The process-wide metadata-server ID token provider (one ID token client per audience, cached tokens). */
export function defaultIdTokenProvider(): IdTokenProvider {
  metadataProvider ??= createGoogleIdTokenProvider();
  return metadataProvider;
}

/** tracedFetch with the correlation id of the current request (D-P7-1). */
export const correlatedTracedFetch = (input: string | URL, init?: RequestInit): Promise<Response> =>
  tracedFetch(input, init, { correlationId: getLogContext()?.requestId });

/**
 * fetch for kavach's internal callers: adds X-Serverless-Authorization when INTERNAL_CALLER_AUTH=required. A token
 * that cannot be minted rejects the call like a network error (the callers turn it into *_UNAVAILABLE).
 */
export function createInternalFetch(opts: InternalFetchOptions = {}): InternalFetch {
  const base = opts.fetchImpl ?? correlatedTracedFetch;
  return async (input, init = {}) => {
    const env = opts.env ?? process.env;
    if (!internalCallerAuthRequired(env)) return base(input, init);
    const extra = await internalCallerHeaders(input, opts.idTokenProvider ?? defaultIdTokenProvider(), env);
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(extra)) headers.set(k, v);
    return base(input, { ...init, headers });
  };
}
