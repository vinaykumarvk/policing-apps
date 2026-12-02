import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../i18n";
import {
  createPlatformUser,
  listPlatformUsers,
  listRoleTemplates,
  resetPlatformUserPassword,
  resetPlatformUserTotp,
  setPlatformUserStatus,
  type CreatedUserSecrets,
  type PlatformUserSummary,
  type PostingRoleSummary,
  type RoleTemplateSummary,
} from "../platform-api";
import { PostingEditor } from "./PostingEditor";

/** A shown error: a platform error code (errors.<code>) or, failing that, a fallback message key. */
interface PanelError {
  code: string;
  fallbackKey: string;
}

interface SecretReveal {
  username: string;
  totpSecret: string;
  otpauthUri: string;
}

export function UsersPanel(): JSX.Element {
  const { t } = useTranslation();
  const [users, setUsers] = useState<PlatformUserSummary[]>([]);
  const [templates, setTemplates] = useState<RoleTemplateSummary[]>([]);
  const [error, setError] = useState<PanelError | null>(null);
  const [reveal, setReveal] = useState<SecretReveal | null>(null);
  const [postingRoles, setPostingRoles] = useState<PostingRoleSummary[]>([]);
  const [editing, setEditing] = useState<PlatformUserSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  const closeEditor = useCallback((message?: string) => {
    setEditing(null);
    setNotice(message ?? null);
    const button = opener.current;
    window.setTimeout(() => button?.focus(), 0);
  }, []);

  const refresh = useCallback(() => {
    listPlatformUsers()
      .then((response) => setUsers(response.users))
      .catch(() => setError({ code: "", fallbackKey: "users.load_failed" }));
  }, []);

  useEffect(() => {
    refresh();
    listRoleTemplates()
      .then((response) => {
        setTemplates(response.templates);
        setPostingRoles(response.posting_roles ?? []);
      })
      .catch(() => undefined);
  }, [refresh]);

  const act = useCallback(
    (action: () => Promise<unknown>) => {
      setError(null);
      action()
        .then(refresh)
        .catch((cause: unknown) => {
          const code = cause instanceof Error ? cause.message : "";
          setError({ code, fallbackKey: "users.action_failed" });
        });
    },
    [refresh],
  );

  return (
    <section className="users-panel surface-inner" aria-labelledby="users-heading">
      <div className="section-heading">
        <h3 id="users-heading">{t("users.heading")}</h3>
        <p>{t("users.intro")}</p>
      </div>

      {error ? (
        <p className="login-error" role="alert">
          {errorMessage(error.code, error.fallbackKey)}
        </p>
      ) : null}

      {notice ? (
        <p className="login-error" role="alert">
          {notice}
        </p>
      ) : null}

      {reveal ? <SecretRevealPanel reveal={reveal} onDismiss={() => setReveal(null)} /> : null}

      <CreateUserForm
        templates={templates}
        onCreated={(created) => {
          setReveal({
            username: created.user.username,
            totpSecret: created.totp_secret,
            otpauthUri: created.otpauth_uri,
          });
          refresh();
        }}
        onError={(code) => setError({ code, fallbackKey: "users.create_failed" })}
      />

      <table className="users-table">
        <thead>
          <tr>
            <th scope="col">{t("users.col_username")}</th>
            <th scope="col">{t("users.col_name")}</th>
            <th scope="col">{t("users.col_role")}</th>
            <th scope="col">{t("users.col_org")}</th>
            <th scope="col">{t("users.col_status")}</th>
            <th scope="col">{t("users.col_actions")}</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.userId}>
              <td data-label={t("users.col_username")}>{user.username}</td>
              <td data-label={t("users.col_name")}>{user.displayName}</td>
              <td data-label={t("users.col_role")}>{user.persona}</td>
              <td data-label={t("users.col_org")}>{user.orgId}</td>
              <td data-label={t("users.col_status")}>
                <span className={`status-chip status-chip--${user.status}`}>
                  {user.status === "active"
                    ? t("users.status_active")
                    : user.status === "disabled"
                      ? t("users.status_disabled")
                      : user.status}
                </span>
              </td>
              <td className="users-actions" data-label={t("users.col_actions")}>
                <button
                  type="button"
                  className="users-actions__postings"
                  aria-label={t("posting.open_for", { name: user.displayName })}
                  onClick={(event) => {
                    opener.current = event.currentTarget;
                    setNotice(null);
                    setEditing(user);
                  }}
                >
                  {t("posting.open")}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    act(() =>
                      setPlatformUserStatus(
                        user.userId,
                        user.status === "active" ? "disabled" : "active",
                      ),
                    )
                  }
                >
                  {user.status === "active" ? t("users.disable") : t("users.enable")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    resetPlatformUserTotp(user.userId)
                      .then((response) =>
                        setReveal({
                          username: user.username,
                          totpSecret: response.totp_secret,
                          otpauthUri: response.otpauth_uri,
                        }),
                      )
                      .catch(() => setError({ code: "", fallbackKey: "users.reset_totp_failed" }));
                  }}
                >
                  {t("users.reset_authenticator")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const password = window.prompt(
                      t("users.new_password_prompt", { username: user.username }),
                    );
                    if (password) {
                      act(() => resetPlatformUserPassword(user.userId, password));
                    }
                  }}
                >
                  {t("users.reset_password")}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {editing ? (
        <PostingEditor
          user={{ userId: editing.userId, username: editing.username, displayName: editing.displayName }}
          postingRoles={postingRoles}
          onClose={closeEditor}
        />
      ) : null}
    </section>
  );
}

function CreateUserForm({
  templates,
  onCreated,
  onError,
}: {
  templates: RoleTemplateSummary[];
  onCreated: (created: CreatedUserSecrets) => void;
  onError: (code: string) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [template, setTemplate] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    setSubmitting(true);
    createPlatformUser({
      username,
      display_name: displayName,
      password,
      role_template: template,
    })
      .then((created) => {
        setUsername("");
        setDisplayName("");
        setPassword("");
        setTemplate("");
        onCreated(created);
      })
      .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : ""))
      .finally(() => setSubmitting(false));
  };

  return (
    <form className="create-user-form" onSubmit={handleSubmit} aria-label={t("users.create_form")}>
      <input
        aria-label={t("users.username")}
        placeholder={t("users.username")}
        value={username}
        onChange={(event) => setUsername(event.target.value)}
        required
      />
      <input
        aria-label={t("users.display_name")}
        placeholder={t("users.display_name")}
        value={displayName}
        onChange={(event) => setDisplayName(event.target.value)}
        required
      />
      <input
        aria-label={t("users.initial_password")}
        placeholder={t("users.initial_password_hint")}
        type="password"
        autoComplete="new-password"
        minLength={12}
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        required
      />
      <select
        aria-label={t("users.role_template")}
        value={template}
        onChange={(event) => setTemplate(event.target.value)}
        required
      >
        <option value="" disabled>
          {t("users.role_template_choose")}
        </option>
        {templates.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.label}
          </option>
        ))}
      </select>
      <button type="submit" disabled={submitting}>
        {submitting ? t("users.creating") : t("users.create")}
      </button>
    </form>
  );
}

function SecretRevealPanel({
  reveal,
  onDismiss,
}: {
  reveal: SecretReveal;
  onDismiss: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="secret-reveal" role="alert">
      <h4>{t("users.totp_reveal_title", { username: reveal.username })}</h4>
      <p>{t("users.totp_reveal_body")}</p>
      <code>{reveal.totpSecret}</code>
      <code>{reveal.otpauthUri}</code>
      <button type="button" onClick={onDismiss}>
        {t("users.totp_reveal_dismiss")}
      </button>
    </div>
  );
}
