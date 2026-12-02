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
import { RouteTable, SHELL_ROUTES } from "./routes";
import {
  canManageUsers,
  fetchPlatformSession,
  fetchPlatformShellData,
  platformLogout,
  type PlatformSessionUser,
  type PlatformShellData,
} from "./platform-api";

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
        window.location.assign(reverify.next);
        return;
      }
      setSession({ status: "signed-in", user });
    },
    [reverify],
  );

  const handleSignOut = useCallback(() => {
    void platformLogout().finally(() => {
      setSession({ status: "signed-out" });
      setLoadState({ status: "loading" });
    });
  }, []);

  if (session.status === "signed-out") {
    return <LoginScreen onSignedIn={handleSignedIn} />;
  }

  return (
    <div className="app-shell">
      {session.status === "signed-in" ? <ShellHeader user={session.user} onSignOut={handleSignOut} /> : <GovBanner />}

      {session.status === "checking" ? <StatusPanel title={t("shell.checking_session")} /> : null}
      {session.status === "signed-in" ? (
        <>
          {loadState.status === "loading" ? <StatusPanel title={t("shell.loading_registry")} /> : null}
          {loadState.status === "failed" ? <FailureState reason={loadState.reason} /> : null}
          {loadState.status === "ready" ? <ShellDashboard data={loadState.data} /> : null}
          {reverify ? <ReverifyDialog next={reverify.next} onCancel={dismissReverify} /> : null}
        </>
      ) : null}
    </div>
  );
}

export function ShellHeader({
  user,
  onSignOut,
}: {
  user: PlatformSessionUser;
  onSignOut: () => void;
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
          <strong>{t("shell.brand")}</strong>
          <span>{t("shell.brand_sub")}</span>
        </div>
      </div>
      <nav className="app-bar__nav" aria-label={t("shell.nav_label")}>
        {SHELL_ROUTES.map((route) => (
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
