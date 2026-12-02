import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../i18n";
import { fetchAuthConfig, platformLogin, type PlatformSessionUser } from "../platform-api";
import { GovBanner, OfficialsRow, StateEmblem } from "./GovBranding";

/** i18n keys of the integrated applications listed on the login screen. */
const MODULE_KEYS = [
  "login.module_dopams",
  "login.module_iqw",
  "login.module_forensic",
  "login.module_social_media",
  "login.module_knowledge",
];

/** Local-dev demo credentials shown only in `vite dev` (import.meta.env.DEV). */
const DEV_PASSWORD = "password123";
const DEV_TOTP = "000000";
const DEV_PERSONA_KEYS = [
  "login.test_persona_admin",
  "login.test_persona_forensic",
  "login.test_persona_intel",
  "login.test_persona_dopams",
];

export function LoginScreen({
  onSignedIn,
}: {
  onSignedIn: (user: PlatformSessionUser) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [passwordOnly, setPasswordOnly] = useState(false);

  useEffect(() => {
    fetchAuthConfig()
      .then((config) => setPasswordOnly(config.password_only_login))
      .catch(() => setPasswordOnly(false));
  }, []);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setSubmitting(true);
    setErrorCode(null);
    try {
      const user = await platformLogin({ username, password, totp });
      onSignedIn(user);
    } catch (cause) {
      setErrorCode(cause instanceof Error ? cause.message : "LOGIN_FAILED");
      setSubmitting(false);
    }
  };

  return (
    <main className="gov-login-page">
      <GovBanner />

      <div className="gov-login-body">
        <section className="gov-login-brand" aria-label={t("login.about")}>
          <div className="gov-login-brand-head">
            <h1>{t("login.title")}</h1>
            <p className="gov-login-title-ml" lang="ml">
              സംയോജിത പോലീസിംഗ് പ്ലാറ്റ്ഫോം
            </p>
            <p className="gov-login-tagline">{t("login.tagline")}</p>
          </div>

          <ul className="gov-login-modules" aria-label={t("login.integrated_apps")}>
            {MODULE_KEYS.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ul>

          <OfficialsRow />
        </section>

        <div className="gov-login-card-col">
          <form className="gov-login-card" onSubmit={handleSubmit} aria-label={t("login.form_label")}>
            <div className="gov-login-card-head">
              <StateEmblem size={56} />
              <h2>{t("login.sign_in")}</h2>
              <p>{t("login.authorised_only")}</p>
            </div>

            <label htmlFor="login-username">{t("login.username")}</label>
            <input
              id="login-username"
              name="username"
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
            />
            <label htmlFor="login-password">{t("login.password")}</label>
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
            {passwordOnly ? null : (
              <>
                <label htmlFor="login-totp">{t("login.totp")}</label>
                <input
                  id="login-totp"
                  name="totp"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  autoComplete="one-time-code"
                  value={totp}
                  onChange={(event) => setTotp(event.target.value)}
                  required
                />
              </>
            )}
            {errorCode ? (
              <p className="login-error" role="alert">
                {errorMessage(errorCode, "login.failed")}
              </p>
            ) : null}
            <button type="submit" disabled={submitting}>
              {submitting ? <span className="gov-login-spinner" aria-hidden="true" /> : null}
              {submitting ? t("login.signing_in") : t("login.sign_in")}
            </button>
            <p className="gov-login-restricted">{t("login.restricted")}</p>
            {import.meta.env.DEV ? (
              <div className="test-credentials">
                <p className="test-credentials__title">
                  {t("login.test_credentials")} — {t("login.test_password")} <code>{DEV_PASSWORD}</code>,{" "}
                  {t("login.test_code")} <code>{DEV_TOTP}</code>
                </p>
                {DEV_PERSONA_KEYS.map((key) => (
                  <p key={key}>{t(key)}</p>
                ))}
                <p className="test-credentials__note">{t("login.test_note")}</p>
              </div>
            ) : null}
            <p className="gov-login-help">{t("login.help")}</p>
          </form>
        </div>
      </div>

      <footer className="gov-login-footer">
        <span>{t("login.footer_copyright")}</span>
        <span>{t("login.footer_owner")}</span>
      </footer>
    </main>
  );
}
