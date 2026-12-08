import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Button, ConfirmDialog, Field, Input, Select, Tabs, Textarea, useToast } from "@puda/shared";
import { goToPlatformStepUp } from "../platformAuth";
import { apiBaseUrl, Report } from "../types";
import SignoffDecisionForm, { responseNeedsDecision, transitionDecisions, type SignoffBody } from "../components/SignoffDecisionForm";

type Props = { id: string; authHeaders: () => RequestInit; isOffline: boolean; onBack: () => void };

export default function ReportDetail({ id, authHeaders, isOffline, onBack }: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedTransition, setSelectedTransition] = useState("");
  const [availableTransitions, setAvailableTransitions] = useState<Array<{ transitionId: string; toStateId: string; label: string }>>([]);
  const [remarks, setRemarks] = useState("");
  const [transitioning, setTransitioning] = useState(false);
  /** FR-012-legacy §5: a gated transition waiting for the officer's decision + basis. */
  const [gatedTransition, setGatedTransition] = useState<string | null>(null);
  const [notes, setNotes] = useState<Array<{ note_id: string; note_text: string; created_by: string; created_at: string }>>([]);
  const [activity, setActivity] = useState<Array<{ event_id: string; event_type: string; actor_id: string; created_at: string; payload_jsonb?: any }>>([]);
  const [newNote, setNewNote] = useState("");
  const [submittingNote, setSubmittingNote] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);

  const fetchTransitions = () => {
    fetch(`${apiBaseUrl}/api/v1/reports/${id}/transitions`, authHeaders())
      .then((r) => r.ok ? r.json() : { transitions: [] })
      .then((data) => setAvailableTransitions(data.transitions || []))
      .catch(() => setAvailableTransitions([]));
  };

  const fetchNotes = () => {
    fetch(`${apiBaseUrl}/api/v1/reports/${id}/notes`, authHeaders())
      .then((r) => r.ok ? r.json() : { notes: [] })
      .then((data) => setNotes(data.notes || []))
      .catch(() => setNotes([]));
  };

  const fetchActivity = () => {
    fetch(`${apiBaseUrl}/api/v1/reports/${id}/activity`, authHeaders())
      .then((r) => r.ok ? r.json() : { events: [] })
      .then((data) => setActivity(data.events || data.activity || []))
      .catch(() => setActivity([]));
  };

  const handleAddNote = async () => {
    if (!newNote.trim() || isOffline) return;
    setSubmittingNote(true);
    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/reports/${id}/notes`, {
        ...authHeaders(), method: "POST",
        body: JSON.stringify({ note_text: newNote }),
      });
      if (!res.ok) throw new Error(`Failed: ${res.status}`);
      setNewNote("");
      fetchNotes();
      showToast("success", t("notes.added"));
    } catch { showToast("error", t("common.error")); }
    finally { setSubmittingNote(false); }
  };

  const handleExportPdf = async () => {
    setExporting(true);
    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/reports/${id}/export`, { ...authHeaders(), method: "POST" });
      if (!res.ok) throw new Error(`Failed: ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = `report-${id}.pdf`; a.click();
      URL.revokeObjectURL(url);
    } catch { showToast("error", t("common.error")); }
    finally { setExporting(false); }
  };

  useEffect(() => {
    fetch(`${apiBaseUrl}/api/v1/reports/${id}`, authHeaders())
      .then((r) => { if (!r.ok) throw new Error(`API ${r.status}`); return r.json(); })
      .then((data) => { setReport(data.report || data); fetchTransitions(); fetchNotes(); fetchActivity(); })
      .catch((err) => setError(err instanceof Error ? err.message : "Failed to load report"))
      .finally(() => setLoading(false));
  }, [id, authHeaders]);

  const postTransition = (signoff?: SignoffBody) =>
    fetch(`${apiBaseUrl}/api/v1/reports/${id}/transition`, {
      ...authHeaders(), method: "POST",
      body: JSON.stringify({ transitionId: selectedTransition, remarks, ...(signoff ?? {}) }),
    });

  const afterTransition = async () => {
    const entityRes = await fetch(`${apiBaseUrl}/api/v1/reports/${id}`, authHeaders());
    if (entityRes.ok) { const d = await entityRes.json(); setReport(d.report || d); }
    setSelectedTransition(""); setRemarks("");
    fetchTransitions();
  };

  const handleTransition = async () => {
    if (!selectedTransition || isOffline) return;
    if (Boolean((report as { ai_assisted?: boolean } | null)?.ai_assisted) && ["APPROVE", "REJECT"].includes(selectedTransition)) { setGatedTransition(selectedTransition); return; }
    setTransitioning(true);
    try {
      const res = await postTransition();
      if (await responseNeedsDecision(res)) { setGatedTransition(selectedTransition); return; }
      if (res.status === 403) {
        // FR-015 WP-5: PUBLISH needs a fresh platform authenticator check (step-up); explain, then go to the platform.
        const body = await res.json().catch(() => ({}));
        // D-P1-5: 403 {error: {code: STEP_UP_REQUIRED, action}} when the token has no fresh stepup_at.
        if (body?.error?.code === "STEP_UP_REQUIRED" || (body?.error === "MFA_REQUIRED" && body?.details?.action === "report_publish")) {
          setStepUpOpen(true);
          return;
        }
      }
      if (!res.ok) throw new Error(`Failed: ${res.status}`);
      await afterTransition();
      showToast("success", t("transition.success"));
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : t("transition.error"));
    } finally { setTransitioning(false); }
  };

  if (loading) return <div className="loading-center">{t("common.loading")}</div>;
  if (error) return <Alert variant="error">{error}</Alert>;
  if (!report) return null;

  return (
    <>
      <div className="detail-header">
        <button className="detail-header__back" onClick={onBack} aria-label={t("detail.back")} type="button">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <h1>{report.title}</h1>
        <span className="badge badge--default">{report.state_id}</span>
      </div>
      <Tabs tabs={[
        { key: "details", label: t("detail.tab_details"), content: (
          <div className="detail-section">
            <h2 className="detail-section__title">{t("reports.title")}</h2>
            <div className="detail-grid">
              <div className="detail-field"><span className="detail-field__label">{t("detail.id")}</span><span className="detail-field__value">{report.report_id}</span></div>
              <div className="detail-field"><span className="detail-field__label">{t("reports.type")}</span><span className="detail-field__value">{report.report_type}</span></div>
              <div className="detail-field"><span className="detail-field__label">{t("reports.version")}</span><span className="detail-field__value">{report.version_number}</span></div>
              <div className="detail-field"><span className="detail-field__label">{t("reports.created_by")}</span><span className="detail-field__value">{report.created_by}</span></div>
              <div className="detail-field"><span className="detail-field__label">{t("reports.approved_by")}</span><span className="detail-field__value">{report.approved_by || "—"}</span></div>
              <div className="detail-field"><span className="detail-field__label">{t("detail.created_at")}</span><span className="detail-field__value">{report.created_at ? new Date(report.created_at).toLocaleString() : "—"}</span></div>
            </div>
          </div>
        )},
        { key: "notes", label: t("detail.tab_notes"), content: (
          <div className="detail-section">
            <div className="notes-form" style={{ marginBottom: "var(--space-4)" }}>
              <Textarea value={newNote} onChange={(e) => setNewNote(e.target.value)} placeholder={t("notes.placeholder")} disabled={isOffline} />
              <Button size="sm" onClick={handleAddNote} disabled={!newNote.trim() || submittingNote || isOffline} style={{ marginTop: "var(--space-2)" }}>
                {t("notes.add")}
              </Button>
            </div>
            {notes.length === 0 ? <p style={{ color: "var(--color-text-muted)" }}>{t("notes.empty")}</p> : (
              <ul className="notes-list">
                {notes.map((n) => (
                  <li key={n.note_id} className="notes-list__item">
                    <p>{n.note_text}</p>
                    <small style={{ color: "var(--color-text-muted)" }}>{n.created_by} — {new Date(n.created_at).toLocaleString()}</small>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )},
        { key: "activity", label: t("detail.tab_activity"), content: (
          <div className="detail-section">
            {activity.length === 0 ? <p style={{ color: "var(--color-text-muted)" }}>{t("activity.empty")}</p> : (
              <ul className="activity-list">
                {activity.map((e) => (
                  <li key={e.event_id} className="activity-list__item">
                    <span className="activity-list__type">{e.event_type}</span>
                    <small style={{ color: "var(--color-text-muted)" }}>{e.actor_id} — {new Date(e.created_at).toLocaleString()}</small>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )},
      ]} />
      <div style={{ marginTop: "var(--space-3)" }}>
        <Button variant="secondary" onClick={handleExportPdf} disabled={isOffline || exporting}>
          {t("report.export_pdf")}
        </Button>
      </div>
      <SignoffDecisionForm
        open={gatedTransition !== null}
        titleKey="signoff.title_transition"
        titleValues={{ action: availableTransitions.find((tr) => tr.transitionId === gatedTransition)?.label ?? gatedTransition ?? "" }}
        summary={<span>{t("signoff.needs_decision")}</span>}
        decisions={transitionDecisions(gatedTransition ?? "")}
        initialDecision={transitionDecisions(gatedTransition ?? "")[0]}
        isOffline={isOffline}
        onClose={() => setGatedTransition(null)}
        onSubmit={(b) => postTransition(b)}
        onRecorded={() => {
          setGatedTransition(null);
          showToast("success", t("signoff.recorded"));
          void afterTransition();
        }}
      />
      {availableTransitions.length > 0 && (
        <div className="transition-bar">
          <h2 className="detail-section__title">{t("transition.title")}</h2>
          <Field label={t("transition.select_action")} htmlFor="transition-select">
            <Select id="transition-select" value={selectedTransition} onChange={(e) => setSelectedTransition(e.target.value)} disabled={isOffline}>
              <option value="">{t("transition.select_placeholder")}</option>
              {availableTransitions.map((tr) => (
                <option key={tr.transitionId} value={tr.transitionId}>{tr.label} → {tr.toStateId}</option>
              ))}
            </Select>
          </Field>
          <Field label={t("transition.remarks")} htmlFor="transition-remarks">
            <Input id="transition-remarks" value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder={t("transition.remarks_placeholder")} disabled={isOffline} />
          </Field>
          <div className="transition-bar__actions">
            <Button onClick={handleTransition} disabled={!selectedTransition || transitioning || isOffline}>{t(transitioning ? "transition.submitting" : "transition.submit")}</Button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={stepUpOpen}
        title={t("stepup.title")}
        message={t("stepup.body")}
        confirmLabel={t("stepup.continue")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => { setStepUpOpen(false); goToPlatformStepUp(); }}
        onCancel={() => setStepUpOpen(false)}
      />
    </>
  );
}
