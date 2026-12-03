// SCR-006 Alert rules (LLD FR-011 §10.2; UX handoff SCR-006; AC-011-2; SR-RULE-CONFIG). Route #/alert-rules — the
// route is only in the nav of sub-division officers and above (routes.tsx); a direct visit by others shows
// PermissionNotice rules.no_access (App.tsx). List = table ≥ 48rem / cards < 48rem (data-label cells). Non-editable rules
// (editable = false): switch disabled + rules.read_only, no Edit. Offline: cached list with its time; New, Edit and the
// switches disabled.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NetworkError, isSessionEnded, type SessionUser } from "../auth/session";
import { errorMessage } from "../i18n";
import { readCached, writeCached } from "../api/client";
import { createRule, fetchRules, updateRule, type AlertRule, type AlertRuleInput } from "../api/alerts";
import { crimeHeadName, fetchCrimeHeads, type CrimeHead } from "../api/crimeHeads";
import { homeNode, nodeName, resolveNode, type HierarchyNode } from "../api/hierarchy";
import { EmptyState, ErrorAlert, SkeletonBlock, StaleDataNotice, formatTime, useNodeNames, useToast, windowText } from "../components/fr011/common";
import { RuleForm } from "../components/fr011/RuleForm";
import "../styles/alerts.css";

export interface AlertRulesProps {
  user: SessionUser;
  online: boolean;
  onSessionEnded: () => void;
}

const CACHE_KEY = "alert-rules.list";

export default function AlertRules({ user, online, onSessionEnded }: AlertRulesProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const { toast, show } = useToast();
  const [rules, setRules] = useState<AlertRule[] | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [heads, setHeads] = useState<CrimeHead[]>([]);
  const [editing, setEditing] = useState<AlertRule | "new" | null>(null);
  const [homeNodeRef, setHomeNodeRef] = useState<HierarchyNode | null>(null);
  const newBtn = useRef<HTMLButtonElement>(null);
  const names = useNodeNames(useMemo(() => (rules ?? []).map((r) => r.areaPath ?? r.nodePath), [rules]));

  const load = useCallback(async () => {
    setStatus((s) => (s === "ready" ? s : "loading"));
    try {
      const page = await fetchRules();
      setRules(page.items ?? []);
      setCachedAt(null);
      setStatus("ready");
      writeCached(user.username, CACHE_KEY, page.items);
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      const cached = readCached<AlertRule[]>(user.username, CACHE_KEY);
      if (err instanceof NetworkError && cached) {
        setRules(cached.data);
        setCachedAt(cached.at);
        setStatus("ready");
        return;
      }
      setStatus("error");
    }
  }, [user.username, onSessionEnded]);

  useEffect(() => {
    void load();
    fetchCrimeHeads().then(setHeads, () => undefined);
    const h = homeNode(user);
    if (h) resolveNode(h).then(setHomeNodeRef, () => undefined);
  }, [load, user]);

  const headsText = (codes: string[]) => {
    const shown = codes.slice(0, 3).map((c) => crimeHeadName(c, heads, i18n.language));
    return codes.length > 3 ? `${shown.join(", ")} ${t("rules.more_heads", { count: codes.length - 3 })}` : shown.join(", ");
  };

  const toggle = async (rule: AlertRule) => {
    const next = !rule.enabled;
    setRules((rs) => (rs ?? []).map((r) => (r.ruleId === rule.ruleId ? { ...r, enabled: next } : r)));
    try {
      const saved = await updateRule(rule.ruleId, { enabled: next });
      setRules((rs) => (rs ?? []).map((r) => (r.ruleId === rule.ruleId ? { ...saved, editable: saved.editable ?? r.editable } : r)));
      show(t(next ? "rules.turned_on" : "rules.turned_off"));
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      setRules((rs) => (rs ?? []).map((r) => (r.ruleId === rule.ruleId ? { ...r, enabled: rule.enabled } : r)));
      show(err instanceof NetworkError ? t("common.network_error") : errorMessage((err as { code?: string }).code, "errors.internal_error"), "error");
    }
  };

  const save = async (input: AlertRuleInput) => {
    try {
      if (editing === "new") {
        await createRule(input);
      } else if (editing) {
        await updateRule(editing.ruleId, { name: input.name, crimeHeads: input.crimeHeads, windowMinutes: input.windowMinutes, threshold: input.threshold, enabled: input.enabled });
      }
    } catch (err) {
      if (isSessionEnded(err)) {
        onSessionEnded();
        return;
      }
      if ((err as { code?: string }).code === "NOT_FOUND") {
        show(t("common.not_found_or_no_access"), "error");
        setEditing(null);
        void load();
        return;
      }
      throw err;
    }
    setEditing(null);
    show(t("rules.saved"));
    await load();
    window.setTimeout(() => newBtn.current?.focus(), 0);
  };

  const editingRuleNode = editing && editing !== "new" ? names.get(editing.areaPath ?? editing.nodePath) ?? { nodePath: editing.areaPath ?? editing.nodePath, level: "STATE" as const, code: "", nameEn: editing.areaPath ?? editing.nodePath, nameTe: editing.areaPath ?? editing.nodePath } : null;

  return (
    <div className="alert-rules">
      <div className="fr-toolbar">
        <button ref={newBtn} type="button" className="kv-btn kv-btn--primary fr-btn fr-btn--primary" onClick={() => setEditing("new")} disabled={!online}>
          {t("rules.new")}
        </button>
      </div>
      {cachedAt ? <StaleDataNotice kind="offline" time={formatTime(cachedAt, i18n.language)} /> : null}
      {status === "loading" ? <SkeletonBlock lines={4} /> : null}
      {status === "error" ? <ErrorAlert message={t("rules.load_error")} onRetry={() => void load()} /> : null}
      {status === "ready" && rules && rules.length === 0 ? (
        <EmptyState
          title={t("rules.empty_title")}
          body={t("rules.empty_body")}
          action={
            <button type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={() => setEditing("new")} disabled={!online}>
              {t("rules.new")}
            </button>
          }
        />
      ) : null}
      {status === "ready" && rules && rules.length > 0 ? (
        <table className="fr-table rules-table">
          <thead>
            <tr>
              <th scope="col">{t("rules.name")}</th>
              <th scope="col">{t("rules.area")}</th>
              <th scope="col">{t("rules.crime_heads")}</th>
              <th scope="col">{t("rules.col_condition")}</th>
              <th scope="col">{t("rules.owner")}</th>
              <th scope="col">{t("rules.enabled")}</th>
              <th scope="col">{t("rules.col_actions")}</th>
            </tr>
          </thead>
          <tbody>
            {rules.map((r) => {
              const editable = r.editable !== false;
              const area = r.areaPath ?? r.nodePath;
              return (
                <tr key={r.ruleId} className={r.enabled ? "" : "rules-table__row--off"}>
                  <td data-label={t("rules.name")}>
                    <span className="rules-table__name">{r.name}</span>
                  </td>
                  <td data-label={t("rules.area")}>{nodeName(names.get(area), i18n.language, area)}</td>
                  <td data-label={t("rules.crime_heads")}>{headsText(r.crimeHeads)}</td>
                  <td data-label={t("rules.col_condition")}>{t("rules.condition", { threshold: r.threshold, window: windowText(r.windowMinutes, t) })}</td>
                  <td data-label={t("rules.owner")}>{r.ownerUserId}</td>
                  <td data-label={t("rules.enabled")}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={r.enabled}
                      aria-label={t("rules.enabled_for", { name: r.name })}
                      className="fr-switch"
                      disabled={!editable || !online}
                      onClick={() => void toggle(r)}
                    >
                      <span className={`fr-switch__track${r.enabled ? " fr-switch__track--on" : ""}`} aria-hidden="true" />
                      <span>{t(r.enabled ? "rules.on" : "rules.off")}</span>
                    </button>
                    {!editable ? <span className="fr-muted rules-table__ro">{t("rules.read_only")}</span> : null}
                  </td>
                  <td data-label={t("rules.col_actions")}>
                    {editable ? (
                      <button type="button" className="kv-btn kv-btn--secondary fr-btn rule-card__edit" onClick={() => setEditing(r)} disabled={!online} aria-label={t("rules.edit_named", { name: r.name })}>
                        {t("rules.edit")}
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      {editing ? (
        <RuleForm
          rule={editing === "new" ? null : editing}
          heads={heads}
          defaultNode={homeNodeRef}
          ruleNode={editingRuleNode}
          online={online}
          onCancel={() => setEditing(null)}
          onSave={save}
        />
      ) : null}
      {toast}
    </div>
  );
}
