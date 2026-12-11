import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppLauncher } from "./components/AppLauncher";
import { DecisionAuditPanel } from "./components/DecisionAuditPanel";
import { GovBanner, StateEmblem } from "./components/GovBranding";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import { LoginScreen } from "./components/LoginScreen";
import { ReverifyDialog, readReverifyRequest } from "./components/ReverifyDialog";
import { UsersPanel } from "./components/UsersPanel";
import { intlLocale } from "./i18n";
import { WorkspaceOutlet } from "./components/workspace/WorkspaceOutlet";
import { resetAudienceTokens, resolveWorkspaceAccess, type WorkspaceAccess } from "./entity-api";
import { RouteTable, parseWorkspaceHash, visibleShellRoutes } from "./routes";
import {
  canManageUsers,
  continueAfterReverify,
  continueToApp,
  fetchPlatformSession,
  fetchPlatformShellData,
  platformLogout,
  readReturnToRequest,
  resolveReturnTo,
  type PlatformSessionUser,
  type PlatformShellData,
  type ReturnToTarget,
} from "./platform-api";

/**
 * Sign-in hand-off for a domain app (ADR-006 Phase 1): `/login?return_to=<url>&audience=<id>`. checking: asking
 * platform-api whether return_to is allow-listed; ready: allowed, waiting for a signed-in session; signing-in: the
 * audience token is being requested before navigating back; failed: the token was refused (no navigation, no loop).
 */
type Handoff =
  | { status: "none" }
  | { status: "checking" }
  | { status: "ready"; target: ReturnToTarget }
  | { status: "signing-in"; target: ReturnToTarget }
  | { status: "failed"; reason: string };

function currentHash(): string {
  try {
    return window.location.hash;
  } catch {
    return ""; // no location (non-browser render)
  }
}

function initialHandoff(): Handoff {
  try {
    return readReturnToRequest(window.location.search) ? { status: "checking" } : { status: "none" };
  } catch {
    return { status: "none" }; // no location (non-browser render)
  }
}

type SessionState =
  | { status: "checking" }
  | { status: "signed-out" }
  | { status: "signed-in"; user: PlatformSessionUser };

type LoadState =
  | { status: "loading" }
  | { status: "ready"; data: PlatformShellData }
  | { status: "failed"; reason: string };

export default function App(): JSX.Element {
  const { t } = useTranslation();
  const [session, setSession] = useState<SessionState>({ status: "checking" });
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [handoff, setHandoff] = useState<Handoff>(initialHandoff);
  const [hash, setHash] = useState(currentHash);
  // D-P5-5: which workspace audiences the user holds a role on (null while the token exchanges run).
  const [access, setAccess] = useState<WorkspaceAccess | null>(null);

  useEffect(() => {
    const update = () => setHash(currentHash());
    try {
      window.addEventListener("hashchange", update);
    } catch {
      return; // no window (non-browser render)
    }
    return () => window.removeEventListener("hashchange", update);
  }, []);

  useEffect(() => {
    // Not while a domain hand-off is still navigating away (the shell is not shown then).
    if (session.status !== "signed-in" || (handoff.status !== "none" && handoff.status !== "failed")) {
      return;
    }
    let active = true;
    setAccess(null);
    resolveWorkspaceAccess().then((result) => {
      if (active) {
        setAccess(result);
      }
    });
    return () => {
      active = false;
    };
  }, [session.status, handoff.status]);

  // return_to is honoured only under D-P2-4 (a same-origin path, or an absolute URL platform-api's allowlist accepts);
  // otherwise it is ignored and the shell at "/" shows.
  useEffect(() => {
    if (handoff.status !== "checking") {
      return;
    }
    let active = true;
    resolveReturnTo(readReturnToRequest(window.location.search)).then((target) => {
      if (!active) {
        return;
      }
      setHandoff(target ? { status: "ready", target } : { status: "none" });
      if (!target) {
        try {
          window.history.replaceState(null, "", "/" + window.location.hash);
        } catch {
          /* history unavailable: the ignored return_to stays in the address bar */
        }
      }
    });
    return () => {
      active = false;
    };
  }, [handoff.status]);

  // Signed in with an allow-listed return_to: request the app's access token, then go back to the app.
  useEffect(() => {
    if (session.status !== "signed-in" || handoff.status !== "ready") {
      return;
    }
    const { target } = handoff;
    setHandoff({ status: "signing-in", target });
    continueToApp(target.target, target.audience).catch((error: unknown) => {
      setHandoff({ status: "failed", reason: error instanceof Error ? error.message : "PLATFORM_TOKEN_FAILED" });
    });
  }, [session.status, handoff]);

  useEffect(() => {
    let active = true;
    fetchPlatformSession()
      .then((response) => {
        if (!active) {
          return;
        }
        setSession(
          response.authenticated && response.user
            ? { status: "signed-in", user: response.user }
            : { status: "signed-out" },
        );
      })
      .catch(() => {
        if (active) {
          setSession({ status: "signed-out" });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (session.status !== "signed-in") {
      return;
    }
    let active = true;
    setLoadState({ status: "loading" });
    fetchPlatformShellData()
      .then((data) => {
        if (active) {
          setLoadState({ status: "ready", data });
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadState({
            status: "failed",
            reason: error instanceof Error ? error.message : "PLATFORM_API_UNAVAILABLE",
          });
        }
      });
    return () => {
      active = false;
    };
  }, [session.status]);

  // FR-015 WP-5: `/?reverify=1&next=…` (from a step-up launch with a stale TOTP) opens the ReverifyDialog.
  const [reverify, setReverify] = useState(() => {
    try {
      return readReverifyRequest(window.location.search);
    } catch {
      return null; // no location (non-browser render)
    }
  });

  const dismissReverify = useCallback(() => {
    setReverify(null);
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    } catch {
      /* history unavailable: the dialog is closed either way */
    }
  }, []);

  const handleSignedIn = useCallback(
    (user: PlatformSessionUser) => {
      // A sign-in just verified a TOTP, so a pending step-up continues straight away (the launch re-checks freshness).
      if (reverify && reverify.next !== "/") {
        void continueAfterReverify(reverify.next);
        return;
      }
      setSession({ status: "signed-in", user });
    },
    [reverify],
  );

  const handleSignOut = useCallback(() => {
    void platformLogout().finally(() => {
      resetAudienceTokens();
      setAccess(null);
      setSession({ status: "signed-out" });
      setLoadState({ status: "loading" });
    });
  }, []);

  if (session.status === "signed-out") {
    return <LoginScreen onSignedIn={handleSignedIn} />;
  }

  if (session.status === "signed-in" && (handoff.status === "ready" || handoff.status === "signing-in" || handoff.status === "checking")) {
    return (
      <div className="app-shell">
        <GovBanner />
        <StatusPanel title={t("handoff.signing_in")} />
      </div>
    );
  }

  const workspaceView = parseWorkspaceHash(hash);

  return (
    <div className="app-shell">
      {session.status === "signed-in" ? <ShellHeader user={session.user} onSignOut={handleSignOut} access={access} /> : <GovBanner />}

      {session.status === "checking" ? <StatusPanel title={t("shell.checking_session")} /> : null}
      {session.status === "signed-in" ? (
        <>
          {handoff.status === "failed" ? (
            <p className="handoff-error" role="alert">
              {t("handoff.failed", { reason: handoff.reason })}
            </p>
          ) : null}
          {workspaceView ? <WorkspaceOutlet view={workspaceView} access={access} /> : null}
          {!workspaceView && loadState.status === "loading" ? <StatusPanel title={t("shell.loading_registry")} /> : null}
          {!workspaceView && loadState.status === "failed" ? <FailureState reason={loadState.reason} /> : null}
          {!workspaceView && loadState.status === "ready" ? <ShellDashboard data={loadState.data} /> : null}
          {reverify ? <ReverifyDialog next={reverify.next} onCancel={dismissReverify} /> : null}
        </>
      ) : null}
    </div>
  );
}

export function ShellHeader({
  user,
  onSignOut,
  access = null,
}: {
  user: PlatformSessionUser;
  onSignOut: () => void;
  /** D-P5-5: workspace entries show only for audiences the user holds a role on. */
  access?: WorkspaceAccess | null;
}): JSX.Element {
  const { t } = useTranslation();
  const initials = user.display_name
    .split(/\s+/)
    .map((part) => part.charAt(0))
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <header className="app-bar">
      <div className="app-bar__brand">
        <StateEmblem size={40} />
        <div className="app-bar__brand-text">
          <strong>{t("shell.title")}</strong>
          <span>{t("shell.org")}</span>
        </div>
      </div>
      <nav className="app-bar__nav" aria-label={t("shell.nav_label")}>
        {visibleShellRoutes(access).map((route) => (
          <a key={route.id} href={route.path}>
            {t(route.labelKey)}
          </a>
        ))}
      </nav>
      <div className="app-bar__session">
        <LanguageSwitcher />
        <div className="session-chip">
          <span className="session-chip__avatar" aria-hidden="true">
            {initials}
          </span>
          <span className="session-chip__meta">
            <strong>{user.display_name}</strong>
            <span>{user.persona.replace(/[-_]/g, " ")}</span>
          </span>
        </div>
        <button type="button" className="sign-out" onClick={onSignOut}>
          {t("shell.sign_out")}
        </button>
      </div>
    </header>
  );
}

export function ShellDashboard({ data }: { data: PlatformShellData }): JSX.Element {
  const { t, i18n } = useTranslation();
  return (
    <main>
      <section className="hero-band" aria-labelledby="dashboard-heading">
        <div className="surface-inner hero-content">
          <div>
            <p className="eyebrow">{t("shell.signed_in")}</p>
            <h2 id="dashboard-heading">{t("shell.welcome", { name: data.me.subject.display_name })}</h2>
            <ul className="hero-meta">
              <li>{data.me.subject.org_id}</li>
              <li className={data.me.mfa_verified ? "hero-meta--verified" : undefined}>
                {data.me.mfa_verified ? t("shell.mfa_verified") : t("shell.mfa_not_verified")}
              </li>
              <li>{t("shell.claims_expire", { time: formatDateTime(data.me.expires_at, intlLocale(i18n.language)) })}</li>
            </ul>
          </div>
          <div className="hero-stat" aria-label={t("shell.registry_total_label")}>
            <span>{data.registry.pagination.total}</span>
            <strong>{t("shell.registry_modules")}</strong>
          </div>
        </div>
      </section>

      <AppLauncher apps={data.registry.apps} registryVersion={data.registry.registry_version} />
      {canManageUsers(data.me) ? <UsersPanel /> : null}
      <RouteTable apps={data.registry.apps} />
      <DecisionAuditPanel
        apps={data.registry.apps}
        me={data.me}
        registryVersion={data.registry.registry_version}
      />
    </main>
  );
}

function StatusPanel({ title }: { title: string }): JSX.Element {
  const { t } = useTranslation();
  return (
    <main className="status-page" aria-live="polite">
      <div className="status-panel">
        <span className="status-spinner" aria-hidden="true" />
        <p className="eyebrow">{t("shell.platform_api")}</p>
        <h2>{title}</h2>
      </div>
    </main>
  );
}

function FailureState({ reason }: { reason: string }): JSX.Element {
  const { t } = useTranslation();
  return (
    <main className="status-page" role="alert">
      <div className="status-panel status-panel--error">
        <span className="status-error-icon" aria-hidden="true">
          !
        </span>
        <p className="eyebrow">{t("shell.platform_api")}</p>
        <h2>{t("shell.registry_unavailable")}</h2>
        <p>{reason}</p>
      </div>
    </main>
  );
}

function formatDateTime(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(new Date(value));
}
