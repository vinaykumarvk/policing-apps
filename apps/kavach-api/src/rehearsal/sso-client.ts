// Rehearsal sign-in through the REAL platform SSO path (LLD FR-007 §8.3 step 3, D-7.6; AC-015-2 no MFA bypass):
//   POST {platform}/api/v1/platform/auth/login {username, password, totp}  → platform session cookie
//   GET  {platform}/domains/kavach (cookie, redirect: manual)              → 302 Location …#sso=<token>&dlg=<delegation>
//   POST {base}/api/v1/auth/platform-sso {token, delegationToken}         → kavach session (httpOnly cookie kavach_session)
// The kavach session is then sent as `Authorization: Bearer` (API clients may; LLD FR-015 D-6). The CLI never holds
// token-signing material. A 401 mid-run signs in again once and retries the item (§8.3 step 4).
// TOTP: a time-step is accepted once per user (platform replay protection), so a re-sign-in in the same 30 s window
// waits for the next window; a 401 on a code generated in the last 5 s of its window is retried once in the next window.
import { secondsIntoWindow, totp, totpStep, TOTP_STEP_SECONDS } from "./totp";

export interface Credentials { username: string; password: string; totpSecret: string }

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface SsoClientOptions {
  platformUrl: string;
  baseUrl: string;
  credentials: Credentials;
  fetchFn?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  log?: (s: string) => void;
}

/** Sign-in failure → rehearsal exit 3 (LLD FR-007 §8.2). The message carries the step and the HTTP status only. */
export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

export interface ApiResult { status: number; body: unknown; reauthenticated: boolean; latencyMs: number; error?: string }

/** `name=value` pairs of every Set-Cookie header (attributes dropped). */
export function cookiePairs(res: Response): Map<string, string> {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const raw = typeof h.getSetCookie === "function" ? h.getSetCookie() : (res.headers.get("set-cookie") ?? "").split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
  const out = new Map<string, string>();
  for (const c of raw) {
    const first = c.split(";")[0]?.trim();
    if (!first) continue;
    const i = first.indexOf("=");
    if (i > 0) out.set(first.slice(0, i), first.slice(i + 1));
  }
  return out;
}

/** sso + dlg from a launch Location `…#sso=…&dlg=…`. */
export function parseLaunchFragment(location: string): { token: string; delegationToken: string } | null {
  const hash = location.includes("#") ? location.slice(location.indexOf("#") + 1) : "";
  const p = new URLSearchParams(hash);
  const token = p.get("sso");
  const delegationToken = p.get("dlg");
  return token && delegationToken ? { token, delegationToken } : null;
}

export class SsoClient {
  private session: string | null = null;
  private lastStep: number | null = null;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  signIns = 0;

  constructor(private readonly o: SsoClientOptions) {
    this.fetchFn = o.fetchFn ?? ((u, i) => fetch(u, i));
    this.now = o.now ?? (() => Date.now());
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = o.timeoutMs ?? 60_000;
  }

  get token(): string | null {
    return this.session;
  }

  private async waitNextWindow(): Promise<void> {
    const t = this.now();
    const ms = (TOTP_STEP_SECONDS - secondsIntoWindow(t)) * 1000 - (t % 1000) + 50;
    await this.sleep(ms);
  }

  private async platformLogin(): Promise<Map<string, string>> {
    const { username, password, totpSecret } = this.o.credentials;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.lastStep !== null && totpStep(this.now()) <= this.lastStep) await this.waitNextWindow();
      const at = this.now();
      const code = totp(totpSecret, at);
      const res = await this.fetchFn(`${this.o.platformUrl}/api/v1/platform/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, totp: code }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.ok) {
        this.lastStep = totpStep(at);
        const cookies = cookiePairs(res);
        if (cookies.size === 0) throw new SignInError("platform login: no session cookie");
        return cookies;
      }
      if (res.status === 401 && attempt === 0 && secondsIntoWindow(at) >= TOTP_STEP_SECONDS - 5) {
        this.lastStep = totpStep(at);
        continue; // code generated in the last 5 s of its window: retry once in the next window
      }
      throw new SignInError(`platform login: HTTP ${res.status}`);
    }
    throw new SignInError("platform login: HTTP 401 after the next-window retry");
  }

  /** Full sign-in; throws SignInError. */
  async signIn(): Promise<string> {
    this.session = null;
    const cookies = await this.platformLogin();
    const cookieHeader = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const launch = await this.fetchFn(`${this.o.platformUrl}/domains/kavach`, {
      method: "GET",
      headers: { cookie: cookieHeader },
      redirect: "manual",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const location = launch.headers.get("location") ?? "";
    const frag = launch.status >= 300 && launch.status < 400 ? parseLaunchFragment(location) : null;
    if (!frag) throw new SignInError(`launch /domains/kavach: HTTP ${launch.status} without #sso/#dlg`);
    const ex = await this.fetchFn(`${this.o.baseUrl}/api/v1/auth/platform-sso`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: frag.token, delegationToken: frag.delegationToken }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!ex.ok) throw new SignInError(`platform-sso exchange: HTTP ${ex.status}`);
    const session = cookiePairs(ex).get("kavach_session")
      ?? ((await ex.json().catch(() => ({}))) as { token?: string }).token;
    if (!session) throw new SignInError("platform-sso exchange: no kavach session");
    this.session = session;
    this.signIns += 1;
    return session;
  }

  /** Authenticated request with one re-sign-in on 401 (§8.3 step 4). Network errors/timeouts → status 0. */
  async call(path: string, init: { method: string; json?: unknown; form?: () => FormData }): Promise<ApiResult> {
    let reauthenticated = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.session) await this.signIn();
      const t0 = this.now();
      let res: Response;
      try {
        res = await this.fetchFn(`${this.o.baseUrl}${path}`, {
          method: init.method,
          headers: { authorization: `Bearer ${this.session}`, ...(init.json !== undefined ? { "content-type": "application/json" } : {}) },
          body: init.json !== undefined ? JSON.stringify(init.json) : init.form ? init.form() : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        return { status: 0, body: null, reauthenticated, latencyMs: this.now() - t0, error: (e as Error).name };
      }
      const latencyMs = this.now() - t0;
      const text = await res.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      if (res.status === 401 && attempt === 0) {
        this.o.log?.(`[rehearsal] 401 on ${path}: signing in again once`);
        reauthenticated = true;
        await this.signIn();
        continue;
      }
      return { status: res.status, body, reauthenticated, latencyMs };
    }
    /* c8 ignore next */
    return { status: 401, body: null, reauthenticated, latencyMs: 0 };
  }
}

/**
 * AM-NFR1-ROWSFIRST (adopted 2026-12-07; the kavach-demo bundle runs KAVACH_ROWS_FIRST=true): a 202 from
 * POST /api/v1/query is a provisional body (outcome EXPLAINING, answer / rationale null) and never the answer. Long-poll
 * its resultPath (GET /api/v1/query/{queryId}/result?waitMs=20000) until the final outcome: 200 ANSWERED or the error the
 * POST would have returned. Anything that is not a 202 with a resultPath is returned unchanged. latencyMs and
 * reauthenticated cover the POST and every poll; after maxRounds polls still at 202 the last 202 is returned (not a
 * completed flow, D-7.9).
 */
export async function followRowsFirst(client: Pick<SsoClient, "call">, first: ApiResult, maxRounds = 6): Promise<ApiResult> {
  let r = first;
  let latencyMs = first.latencyMs;
  let reauthenticated = first.reauthenticated;
  for (let round = 0; round < maxRounds; round++) {
    const b = r.body as { resultPath?: unknown } | null;
    if (r.status !== 202 || !b || typeof b.resultPath !== "string" || !b.resultPath.startsWith("/api/v1/query/")) break;
    r = await client.call(`${b.resultPath}?waitMs=20000`, { method: "GET" });
    latencyMs += r.latencyMs;
    reauthenticated = reauthenticated || r.reauthenticated;
  }
  return { ...r, latencyMs, reauthenticated };
}
