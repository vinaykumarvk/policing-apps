// Launch-token capture (LLD FR-015 §2.5; INT-PLATFORM-SSO fragment hygiene; TC-UI-008). The inline script at the top
// of index.html moves `sso` (launch token) and `dlg` (aud=kavach delegation token) out of the URL fragment into
// window.__kavachSso and history.replaceState()s them away BEFORE any bundle script runs. This module takes them
// (once) and deletes the global; the hash read is only a fallback if the inline script could not run.
// Neither value is ever written to storage, logged, or put in a URL; both go to kavach-api once, in a POST body.

/** Fragment parameters that carry tokens and must never stay in the address bar or history. */
const TOKEN_PARAMS = ["sso", "dlg"];

export interface CapturedSso {
  sso: string | null;
  dlg: string | null;
}

type SsoWindow = Window & { __kavachSso?: { sso?: unknown; dlg?: unknown } };

const asToken = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** Removes `sso` and `dlg` from the fragment (other fragment params and the query are kept). */
export function scrubSsoFragment(): void {
  try {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    if (!TOKEN_PARAMS.some((p) => hash.has(p))) return;
    for (const p of TOKEN_PARAMS) hash.delete(p);
    const h = hash.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${h ? `#${h}` : ""}`);
  } catch {
    // history unavailable: nothing else to scrub
  }
}

/** Takes the captured tokens (or, as a fallback, reads them from `#sso=…&dlg=…`), then clears every copy. */
export function takeCapturedSso(): CapturedSso {
  const w = window as SsoWindow;
  let result: CapturedSso = { sso: null, dlg: null };
  try {
    if (w.__kavachSso) {
      result = { sso: asToken(w.__kavachSso.sso), dlg: asToken(w.__kavachSso.dlg) };
    } else {
      const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
      result = { sso: asToken(hash.get("sso")), dlg: asToken(hash.get("dlg")) };
    }
  } catch {
    // fall through with nothing captured
  }
  try {
    delete w.__kavachSso;
  } catch {
    w.__kavachSso = undefined;
  }
  scrubSsoFragment();
  return result;
}
