// SCR-001 KAVACH shell and SSO entry (UX handoff; LLD FR-015 §2.3a/WP-4, FR-008 §9.4/D-10, FR-016 D-1/D-4).
// States: exchanging (SsoGate) → ready (AppShell around the role's screens) | sso failed (SsoGate, return link only) |
// session_expired (full page, no credential form) | network (retry). Route changes re-check the session (a revoked or
// expired session shows the session-ended notice on the next navigation, AT-FR015-E04), move focus to the page <h1> and
// set the document title. The silent re-launch fires at exp − 60 s (FR-008 D-10).
import { Component, Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import SsoGate from "./SsoGate";
import { AppShell } from "./components/AppShell";
import { NetworkProblem, OfflineBanner, PermissionNotice, SessionExpired } from "./components/Notices";
import {
  ApiError,
  PLATFORM_LAUNCH_URL,
  RETURN_ROUTE_KEY,
  exchangeSso,
  fetchSession,
  isSessionEnded,
  sessionExpMs,
  signOut,
  type SessionUser,
} from "./auth/session";
import { takeCapturedSso } from "./auth/sso";
import { scheduleRelaunch, takeReturnRoute, trackActivity } from "./auth/relaunch";
import { applySessionLanguage, intlLocale, setPageTitle } from "./i18n";
import { ROUTES, hashOf, navigationFor, routeFromHash, type RouteId } from "./routes";
import QueryConsole from "./views/QueryConsole";
import ImageAnalysis from "./views/ImageAnalysis";
import { clearQueryCache } from "./api/query";
import SignOffQueue from "./views/SignOffQueue";
import ModelEvaluation from "./views/ModelEvaluation";
import AlertRules from "./views/AlertRules";
import Alerts from "./views/Alerts";
import Recommendations from "./views/Recommendations";
// FR-011: the map (MapLibre) and the dashboard (recharts) load on demand, keeping the first bundle small on low-end phones
const loadCrimeMap = () => import("./views/CrimeMap");
const loadRoleDashboard = () => import("./views/RoleDashboard");
const CrimeMap = lazy(loadCrimeMap);
const RoleDashboard = lazy(loadRoleDashboard);

/** A lazily loaded screen that cannot be fetched (e.g. first opened while offline) shows a retry, never a blank app. */
class ScreenBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  render(): ReactNode {
    return this.state.failed ? <ScreenLoadFailed /> : this.props.children;
  }
}

function ScreenLoadFailed(): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="kv-notice" role="alert">
      <p className="kv-notice__body">{t("common.network_error")}</p>
      <button type="button" className="kv-btn kv-btn--secondary" onClick={() => window.location.reload()}>
        {t("common.retry")}
      </button>
    </div>
  );
}

type Phase =
  | { kind: "exchanging" }
  | { kind: "loading" }
  | { kind: "sso_failed"; code: string; requestId?: string }
  | { kind: "session_expired" }
  | { kind: "network" }
  | { kind: "ready"; user: SessionUser };

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

let routeChanges = 0;

interface PageProps {
  routeId: RouteId;
  allowed: boolean;
  needsScope: boolean;
  onGoHome: () => void;
  scopePaths: string[];
  /** FR-012 SCR-009/010: the sign-off queue needs the session user, the hash and the connection state */
  user: SessionUser;
  hash: string;
  online: boolean;
  onSessionEnded: () => void;
}

function Page({ routeId, allowed, needsScope, onGoHome, scopePaths, user, hash, online, onSessionEnded }: PageProps): JSX.Element {
  const { t } = useTranslation();
  const route = ROUTES.find((r) => r.id === routeId)!;
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    setPageTitle(allowed ? route.navKey : null);
    // a route CHANGE moves focus to the page h1; the first page after load leaves focus at the top (skip link first)
    if (routeChanges++ > 0) headingRef.current?.focus();
  }, [routeId, allowed, route.navKey]);

  if (!allowed) {
    return (
      <div className="kv-page">
        <h1 ref={headingRef} tabIndex={-1} className="kv-page__title">
          {t("common.no_access_title")}
        </h1>
        <PermissionNotice
          kind="no_access"
          onGoHome={onGoHome}
          {...(routeId === "alert-rules" ? { bodyKey: "rules.no_access" } : routeId === "recommendations" ? { bodyKey: "reco.no_access" } : {})}
        />
      </div>
    );
  }
  if (routeId === "signoff" && !needsScope) {
    return <SignOffQueue user={user} online={online} hash={hash} headingRef={headingRef} onSessionEnded={onSessionEnded} />;
  }
  if (routeId === "evaluation") {
    // FR-013 SCR-012: viewable by every role without a data scope; Run / Cancel for platform administrators only
    return <ModelEvaluation user={user} online={online} hash={hash} headingRef={headingRef} onSessionEnded={onSessionEnded} />;
  }
  return (
    <div className="kv-page">
      <h1 ref={headingRef} tabIndex={-1} className="kv-page__title">
        {t(route.navKey)}
      </h1>
      {needsScope ? (
        <PermissionNotice kind="no_posting" />
      ) : routeId === "query" ? (
        <QueryConsole userId={user.userId} online={online} onSessionEnded={onSessionEnded} />
      ) : routeId === "map" ? (
        <ScreenBoundary>
          <Suspense fallback={<p className="kv-card__body">{t("common.loading")}</p>}>
            <CrimeMap user={user} online={online} hash={hash} onSessionEnded={onSessionEnded} />
          </Suspense>
        </ScreenBoundary>
      ) : routeId === "alert-rules" ? (
        <AlertRules user={user} online={online} onSessionEnded={onSessionEnded} />
      ) : routeId === "alerts" ? (
        <Alerts user={user} online={online} hash={hash} onSessionEnded={onSessionEnded} />
      ) : routeId === "dashboard" ? (
        <ScreenBoundary>
          <Suspense fallback={<p className="kv-card__body">{t("common.loading")}</p>}>
            <RoleDashboard user={user} online={online} hash={hash} onSessionEnded={onSessionEnded} />
          </Suspense>
        </ScreenBoundary>
      ) : routeId === "recommendations" ? (
        <Recommendations user={user} online={online} hash={hash} onSessionEnded={onSessionEnded} />
      ) : routeId === "images" ? (
        <ImageAnalysis userId={user.userId} online={online} onSessionEnded={onSessionEnded} />
      ) : (
        <section className="kv-card" aria-labelledby="kv-scope-heading">
          <p className="kv-card__body">{t("shell.screen_pending")}</p>
          <h2 id="kv-scope-heading" className="kv-card__heading">
            {t("shell.jurisdiction")}
          </h2>
          {scopePaths.length > 0 ? (
            <ul className="kv-chips">
              {scopePaths.map((p) => (
                <li key={p} className="kv-chip" lang="en">
                  {p}
                </li>
              ))}
            </ul>
          ) : (
            <p className="kv-card__body">{t("shell.jurisdiction_none")}</p>
          )}
        </section>
      )}
    </div>
  );
}

export default function App(): JSX.Element {
  const { i18n } = useTranslation();
  const [phase, setPhase] = useState<Phase>(() => ({ kind: "loading" }));
  const [hash, setHash] = useState(() => window.location.hash);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const online = useOnline();
  const started = useRef(false);

  const enter = useCallback((user: SessionUser) => {
    applySessionLanguage(user.language);
    setLoadedAt(new Date());
    setPhase({ kind: "ready", user });
  }, []);

  const failSession = useCallback((err: unknown) => {
    if (isSessionEnded(err)) setPhase({ kind: "session_expired" });
    else setPhase({ kind: "network" });
  }, []);

  const loadSession = useCallback(() => {
    setPhase({ kind: "loading" });
    fetchSession().then(enter, failSession);
  }, [enter, failSession]);

  // boot: exchange a captured launch token once, else resume the cookie session
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const captured = takeCapturedSso();
    if (!captured.sso) {
      loadSession();
      return;
    }
    setPhase({ kind: "exchanging" });
    exchangeSso(captured.sso, captured.dlg).then(
      (user) => {
        const back = takeReturnRoute(RETURN_ROUTE_KEY);
        if (back) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${back}`);
        setHash(window.location.hash);
        enter(user);
      },
      (err) => {
        if (err instanceof ApiError) setPhase({ kind: "sso_failed", code: err.code, requestId: err.requestId });
        else setPhase({ kind: "network" });
      },
    );
  }, [enter, loadSession]);

  // hash routing; every navigation re-checks the session (revoked / expired → session-ended notice)
  useEffect(() => {
    const onHash = () => {
      setHash(window.location.hash);
      fetchSession().then(
        (user) => setPhase((p) => (p.kind === "ready" ? { kind: "ready", user } : p)),
        (err) => {
          if (isSessionEnded(err)) setPhase({ kind: "session_expired" });
        },
      );
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // FR-011: fetch the lazily loaded map and dashboard code while online, so both still open after the connection drops
  useEffect(() => {
    if (phase.kind !== "ready") return undefined;
    const id = window.setTimeout(() => {
      loadCrimeMap().catch(() => undefined);
      loadRoleDashboard().catch(() => undefined);
    }, 1500);
    return () => window.clearTimeout(id);
  }, [phase.kind]);

  // stable: the FR-011 views keep it in their load callbacks
  const endSession = useCallback(() => {
    clearQueryCache();
    setPhase({ kind: "session_expired" });
  }, []);

  // silent re-launch at exp − 60 s (visible tab, recent activity, online)
  const ready = phase.kind === "ready";
  useEffect(() => {
    if (!ready) return undefined;
    const removeActivity = trackActivity();
    const exp = sessionExpMs();
    const cancel = exp ? scheduleRelaunch(exp, PLATFORM_LAUNCH_URL, RETURN_ROUTE_KEY) : () => undefined;
    return () => {
      cancel();
      removeActivity();
    };
  }, [ready]);

  if (phase.kind === "exchanging") return <SsoGate status="exchanging" />;
  if (phase.kind === "sso_failed") return <SsoGate status="failed" errorCode={phase.code} requestId={phase.requestId} />;
  if (phase.kind === "session_expired") {
    clearQueryCache();
    return <SessionExpired />;
  }
  if (phase.kind === "network") return <NetworkProblem onRetry={loadSession} />;
  if (phase.kind === "loading") {
    return (
      <div className="kv-gate" aria-busy="true">
        <div className="kv-gate__spinner" aria-hidden="true" />
      </div>
    );
  }

  const user = phase.user;
  const nav = navigationFor(user);
  const requested = routeFromHash(hash);
  const current = requested ?? nav.home;
  const allowed = nav.allowed.some((r) => r.id === current);
  const route = ROUTES.find((r) => r.id === current)!;
  const navigate = (id: RouteId) => {
    if (window.location.hash !== hashOf(id)) window.location.hash = hashOf(id);
  };
  if (!requested && hash !== hashOf(nav.home)) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hashOf(nav.home)}`);
  }
  const since = loadedAt ? new Intl.DateTimeFormat(intlLocale(i18n.language), { timeStyle: "short" }).format(loadedAt) : "";

  return (
    <AppShell
      user={user}
      nav={nav}
      current={current}
      onNavigate={navigate}
      onSignOut={() => {
        clearQueryCache();
        void signOut();
      }}
    >
      {!online ? <OfflineBanner since={since} /> : null}
      <main id="kv-main" className={`kv-main kv-main--${current}`} tabIndex={-1}>
        <Page
          key={current}
          routeId={current}
          allowed={allowed}
          needsScope={allowed && route.dataScoped && !nav.hasScope}
          onGoHome={() => navigate(nav.home)}
          scopePaths={user.scopePaths}
          user={user}
          hash={hash}
          online={online}
          onSessionEnded={endSession}
        />
      </main>
    </AppShell>
  );
}
