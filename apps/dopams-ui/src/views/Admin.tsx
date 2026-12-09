import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Alert } from "@puda/shared";
import { apiBaseUrl, UserAccount } from "../types";

type Props = {
  authHeaders: () => Record<string, string>;
  isOffline: boolean;
};

export default function Admin({ authHeaders, isOffline }: Props) {
  const { t } = useTranslation();
  const [users, setUsers] = useState<UserAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadUsers = () => {
    fetch(`${apiBaseUrl}/api/v1/users`, authHeaders())
      .then((r) => { if (!r.ok) throw new Error(`API ${r.status}`); return r.json(); })
      .then((data) => setUsers(data.users || data || []))
      .catch((err) => setError(err instanceof Error ? err.message : "Failed to load users"))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (isOffline) { setLoading(false); return; }
    loadUsers();
  }, [authHeaders, isOffline]);

  return (
    <>
      <div className="page__header">
        <h1>{t("admin.title")}</h1>
      </div>

      {error && <Alert variant="error">{error}</Alert>}

      <div className="admin-section">
        <div className="admin-section__header">
          <h2>{t("admin.users")}</h2>
        </div>

        {/* ADR-006 D-P1-4: accounts and roles live on the platform; this list is the app's actor directory. */}
        <Alert variant="info">{t("admin.users_on_platform")}</Alert>

        {loading ? (
          <div className="loading-center">{t("common.loading")}</div>
        ) : users.length === 0 ? (
          <div className="empty-state"><h3>{t("admin.no_users")}</h3></div>
        ) : (
          <table className="entity-table">
            <thead>
              <tr>
                <th>{t("admin.username")}</th>
                <th>{t("admin.full_name")}</th>
                <th>{t("admin.email")}</th>
                <th>{t("admin.active")}</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.user_id}>
                  <td data-label={t("admin.username")}>{u.username}</td>
                  <td data-label={t("admin.full_name")}>{u.full_name}</td>
                  <td data-label={t("admin.email")}>{u.email || "—"}</td>
                  <td data-label={t("admin.active")}><span className={`badge badge--${u.is_active ? "success" : "default"}`}>{u.is_active ? t("common.yes") : t("common.no")}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
