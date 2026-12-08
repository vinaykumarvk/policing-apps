// Server-side holder of the aud=kavach delegation token (LLD FR-015 §2.3a step 4; OI-01a; Gate C F-005).
// The raw token is kept in this api-mode process only, keyed by the platform session id (the access token `sid`, so an
// entry survives the 300 s access-token refresh; ADR-006 P1-06), and is NEVER returned to the browser. An entry is
// removed at its expiry (≤ 900 s, the delegation token's own exp) or when the store is full (at most 5 000 entries,
// oldest evicted). A process restart empties it: FR-012 then reports DelegationUnavailable for the federated apps.
// Since P1-06 kavach-api has no launch exchange, so nothing in this service fills the store; FR-012 federation to
// dopams / forensic / social-media answers DelegationUnavailable until a platform-side source exists.

export const DELEGATION_STORE_MAX_ENTRIES = 5000;
export const DELEGATION_MAX_LIFETIME_MS = 900_000;

export interface DelegationEntry {
  username: string;
  /** raw aud=kavach delegation token (FR-012 session.kavachDelegationToken reads it) */
  token: string;
  /** epoch ms; the entry is gone from this moment on */
  expMs: number;
  /** launch-token display name (`d`), for GET /api/v1/auth/me */
  displayName?: string;
}

export interface DelegationStore {
  put(sessionJti: string, entry: DelegationEntry): void;
  get(sessionJti: string): DelegationEntry | null;
  delete(sessionJti: string): boolean;
  size(): number;
}

export function createDelegationStore(
  opts: { now?: () => number; maxEntries?: number } = {},
): DelegationStore {
  const now = opts.now ?? (() => Date.now());
  const max = opts.maxEntries ?? DELEGATION_STORE_MAX_ENTRIES;
  // Map keeps insertion order: the first key is the oldest entry.
  const entries = new Map<string, DelegationEntry>();

  const sweep = () => {
    const t = now();
    for (const [k, e] of entries) if (e.expMs <= t) entries.delete(k);
  };

  return {
    put(sessionJti, entry) {
      if (!sessionJti) return;
      sweep();
      const expMs = Math.min(entry.expMs, now() + DELEGATION_MAX_LIFETIME_MS);
      if (expMs <= now()) return;
      entries.delete(sessionJti);
      while (entries.size >= max) {
        const oldest = entries.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(sessionJti, { ...entry, expMs });
    },
    get(sessionJti) {
      const e = entries.get(sessionJti);
      if (!e) return null;
      if (e.expMs <= now()) {
        entries.delete(sessionJti);
        return null;
      }
      return e;
    },
    delete(sessionJti) {
      return entries.delete(sessionJti);
    },
    size() {
      sweep();
      return entries.size;
    },
  };
}
