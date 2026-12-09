import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ensureLocaleLoaded } from "./i18n";
import { platformSession } from "./platformAuth";
import type { SignInStatus } from "./useAuth";
import "./signin-gate.css";

// Shown until GET /api/v1/auth/me answers: "Signing you in…" while the platform access token is checked (or the
// browser is on its way to platform sign-in); a refusal that sign-in cannot fix offers "Return to the platform".

const PRE_AUTH_LANGS = ["te", "hi", "pa"];

/** Language before sign-in: the first browser language this app ships (te, hi, pa), else en. */
export function preAuthLanguage(): string {
  try {
    const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const l of langs) {
      const base = String(l || "").toLowerCase().split("-")[0];
      if (base === "en") return "en";
      if (PRE_AUTH_LANGS.includes(base)) return base;
    }
  } catch {
    // fall through
  }
  return "en";
}

function usePreAuthT(): { t: (key: string) => string; lang: string } {
  const { t: baseT } = useTranslation();
  const [lang] = useState(preAuthLanguage);
  const [, setLoaded] = useState(lang === "en");
  useEffect(() => {
    if (lang === "en") return;
    ensureLocaleLoaded(lang).then(() => setLoaded(true)).catch(() => setLoaded(true));
  }, [lang]);
  const t = useCallback((key: string) => baseT(key, { lng: lang }) as string, [baseT, lang]);
  return { t, lang };
}

function platformHome(): string {
  return `${platformSession.platformWebUrl.replace(/\/+$/, "")}/`;
}

export default function SignInGate({ status }: { status: Exclude<SignInStatus, "signed-in"> }): JSX.Element {
  const { t, lang } = usePreAuthT();
  const pending = status === "checking" || status === "redirecting";

  return (
    <main className="signin-gate" lang={lang}>
      <div className="signin-gate__card" role={pending ? "status" : "alert"} aria-live="polite">
        {pending ? (
          <>
            <div className="signin-gate__spinner" aria-hidden="true" />
            <h1>{t("sso.exchanging_title")}</h1>
            <p>{t("auth.signing_in_body")}</p>
          </>
        ) : (
          <>
            <div className="signin-gate__error-icon" aria-hidden="true">
              !
            </div>
            <h1>{t("sso.failed_title")}</h1>
            <p data-status={status}>{t(status === "no-access" ? "auth.no_access" : "auth.unavailable")}</p>
            {status === "unavailable" ? (
              <button type="button" className="signin-gate__action" onClick={() => window.location.reload()}>
                {t("common.retry")}
              </button>
            ) : null}
          </>
        )}
        <a className="signin-gate__action signin-gate__action--secondary" href={platformHome()}>
          {t("common.return_to_platform")}
        </a>
      </div>
    </main>
  );
}
