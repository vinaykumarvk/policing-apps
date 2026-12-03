// SCR-004 Image analysis (UX handoff SCR-004; LLD FR-006 §7; AC-UX-009..011; AT-FR006-E01..E05). Route #/images for the
// data roles (platform_administrator: nav hidden, PermissionNotice from the shell). Mobile-first single column:
// ExternalApiNotice FIRST (before any upload control), picker + preview, question, provenance note, sticky Analyse bar;
// ≥ 48rem two columns (image + form left, results right). The client pre-check (type + extension, 0 < size ≤ 10 MB)
// runs on select and sends nothing when it fails. Upload via XMLHttpRequest with a progress bar, then "Analysing"
// (announced once). Errors keep the user's input except a server-rejected file (IMAGE_REJECTED), which is cleared.
// Results live in component state only (never browser storage); offline disables upload and Analyse but keeps them.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { track } from "../analytics";
import { setCacheOwner } from "../api/query";
import {
  ACCEPTED_MIME,
  MAX_IMAGE_BYTES,
  analyseImage,
  cachedKavachConfig,
  fetchKavachConfig,
  precheckImage,
  sizeBucket,
  type ClientRejectReason,
  type ImageAnalysis as ImageAnalysisBody,
  type ImageError,
  type KavachClientConfig,
} from "../api/images";
import { ExternalApiNotice, uploadsAllowed } from "../components/image/ExternalApiNotice";
import { ImagePicker } from "../components/image/ImagePicker";
import { ImageResults } from "../components/image/ImageResults";
import "./ImageAnalysis.css";

const MAX_TEXT = 1000;

type Phase = { kind: "idle" } | { kind: "uploading"; percent: number } | { kind: "analysing" };

export interface ImageAnalysisProps {
  userId: string;
  online: boolean;
  onSessionEnded: () => void;
}

export default function ImageAnalysis({ userId, online, onSessionEnded }: ImageAnalysisProps): JSX.Element {
  const { t, i18n } = useTranslation();
  setCacheOwner(userId);
  const [config, setConfig] = useState<KavachClientConfig | null>(() => cachedKavachConfig());
  const [configState, setConfigState] = useState<"loading" | "ready" | "failed">("loading");
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [clientError, setClientError] = useState<ClientRejectReason | null>(null);
  const [question, setQuestion] = useState("");
  const [note, setNote] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [result, setResult] = useState<{ body: ImageAnalysisBody; language: string } | null>(null);
  const [error, setError] = useState<ImageError | null>(null);
  const [rateLimitedUntil, setRateLimitedUntil] = useState(0);
  const [, setTick] = useState(0);
  const [announce, setAnnounce] = useState("");
  const chooseRef = useRef<HTMLButtonElement>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const focusResults = useRef(false);
  const ids = { question: useId(), note: useId(), noteHint: useId(), qCount: useId() };

  const loadConfig = useCallback(async () => {
    setConfigState("loading");
    const r = await fetchKavachConfig();
    if (r.ok) {
      setConfig(r.config);
      setConfigState("ready");
    } else if (r.status === 401) {
      onSessionEnded();
    } else {
      setConfigState("failed");
    }
  }, [onSessionEnded]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  // preview object URL for the selected file (revoked when it changes)
  useEffect(() => {
    if (!file) {
      setPreviewUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // rate-limit countdown: Analyse re-enables when Retry-After has passed
  useEffect(() => {
    if (rateLimitedUntil <= Date.now()) return undefined;
    const h = window.setInterval(() => {
      setTick((n) => n + 1);
      if (Date.now() >= rateLimitedUntil) window.clearInterval(h);
    }, 1000);
    return () => window.clearInterval(h);
  }, [rateLimitedUntil]);

  useEffect(() => {
    if (result && focusResults.current) {
      focusResults.current = false;
      resultsHeading.current?.focus();
    }
  }, [result]);

  const allowed = uploadsAllowed(config);
  const busy = phase.kind !== "idle";
  const rateLimited = rateLimitedUntil > Date.now();
  const controlsDisabled = !online || !allowed || busy;
  const analyseDisabled = controlsDisabled || !file || rateLimited;
  const disabledReason = !online ? t("common.offline_action_disabled") : null;
  const accepted = config?.acceptedMimeTypes?.length ? config.acceptedMimeTypes : ACCEPTED_MIME;
  const maxBytes = config?.maxImageBytes ?? MAX_IMAGE_BYTES;

  const select = (f: File) => {
    setError(null);
    const reason = precheckImage(f, accepted, maxBytes);
    if (reason) {
      setClientError(reason);
      setFile(null);
      return;
    }
    setClientError(null);
    setFile(f);
  };

  const reset = () => {
    setFile(null);
    setClientError(null);
    setQuestion("");
    setNote("");
    setResult(null);
    setError(null);
    setAnnounce("");
    window.setTimeout(() => chooseRef.current?.focus(), 0);
  };

  const submit = async () => {
    if (!file || analyseDisabled) return;
    const started = Date.now();
    const language = i18n.language === "te" ? "te" : "en";
    setError(null);
    setPhase({ kind: "uploading", percent: 0 });
    const r = await analyseImage(
      { file, question: question.slice(0, MAX_TEXT), provenanceNote: note.slice(0, MAX_TEXT), language },
      (percent) => setPhase((p) => (p.kind === "uploading" ? { kind: "uploading", percent } : p)),
      () => {
        setPhase({ kind: "analysing" });
        setAnnounce(t("image.analysing"));
      },
    );
    setPhase({ kind: "idle" });
    setAnnounce("");
    track({
      name: "image_analysed",
      mime: file.type,
      size_bucket: sizeBucket(file.size),
      outcome: r.ok ? "ANALYSED" : r.error.code,
      reject_reason: r.ok ? null : r.error.reason ?? null,
      latency_ms: Date.now() - started,
    });
    if (r.ok) {
      focusResults.current = true;
      setResult({ body: r.body, language });
      return;
    }
    const e = r.error;
    if (e.status === 401) {
      onSessionEnded();
      return;
    }
    setError(e);
    if (e.code === "IMAGE_REJECTED") {
      // the file itself is bad: nothing was stored and the preview goes; focus back to the upload control
      setFile(null);
      window.setTimeout(() => chooseRef.current?.focus(), 0);
    } else if (e.code === "IMAGE_POLICY_RESTRICTED") {
      void loadConfig();
    } else if (e.code === "RATE_LIMITED") {
      setRateLimitedUntil(Date.now() + (e.retryAfterS ?? 60) * 1000);
    }
  };

  const errorText = (e: ImageError): string => {
    switch (e.code) {
      case "IMAGE_REJECTED":
        return t("errors.image_rejected");
      case "IMAGE_POLICY_RESTRICTED":
        return t("errors.image_policy_restricted");
      case "LLM_UNAVAILABLE":
        return t("errors.llm_unavailable");
      case "RATE_LIMITED":
        return t("errors.rate_limited", { seconds: e.retryAfterS ?? 60 });
      case "NETWORK":
        return t("common.network_error");
      case "VALIDATION_ERROR":
        return t("errors.validation_error");
      case "FORBIDDEN":
        return t("errors.forbidden");
      default:
        return t("errors.internal_error", { requestId: e.requestId ?? "—" });
    }
  };

  const knownReason = (reason?: string) =>
    reason === "UNSUPPORTED_TYPE" || reason === "TOO_LARGE" || reason === "EMPTY_FILE" || reason === "CONTENT_MISMATCH";

  return (
    <div className="kv-img">
      <ExternalApiNotice config={config} loading={configState === "loading"} />
      {configState === "failed" && !config ? (
        <div className="kv-q-alert kv-q-alert--danger kv-img-config-error" role="alert">
          <p>{t("common.network_error")}</p>
          <button type="button" className="kv-btn kv-btn--secondary" onClick={() => void loadConfig()} disabled={!online}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      <div className="kv-img__layout">
        <form
          className="kv-img__form"
          noValidate
          aria-busy={busy}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <ImagePicker
            ref={chooseRef}
            file={file}
            previewUrl={previewUrl}
            disabled={controlsDisabled}
            disabledReason={disabledReason}
            clientError={clientError}
            onSelect={select}
            onRemove={() => {
              setFile(null);
              setError(null);
              chooseRef.current?.focus();
            }}
          />
          {!file && !result && !clientError ? <p className="kv-img__empty">{t("image.empty_body")}</p> : null}

          <div className="kv-img-field">
            <label className="kv-img-field__label" htmlFor={ids.question}>
              {t("image.question_label")}
            </label>
            <textarea
              id={ids.question}
              className="kv-img-field__input"
              rows={2}
              maxLength={MAX_TEXT}
              value={question}
              disabled={busy}
              placeholder={t("image.question_placeholder")}
              aria-describedby={ids.qCount}
              onChange={(e) => setQuestion(e.target.value)}
            />
            <span id={ids.qCount} className="kv-img-field__hint">
              {t("query.char_count", { count: question.length })}
            </span>
          </div>

          <div className="kv-img-field">
            <label className="kv-img-field__label" htmlFor={ids.note}>
              {t("image.provenance_label")}
            </label>
            <textarea
              id={ids.note}
              className="kv-img-field__input"
              rows={2}
              maxLength={MAX_TEXT}
              value={note}
              disabled={busy}
              aria-describedby={ids.noteHint}
              onChange={(e) => setNote(e.target.value)}
            />
            <span id={ids.noteHint} className="kv-img-field__hint">
              {t("image.provenance_hint_testing")}
            </span>
          </div>

          {error ? (
            <div className="kv-q-alert kv-q-alert--danger kv-img-error" role="alert">
              <p>{errorText(error)}</p>
              {error.code === "IMAGE_REJECTED" ? (
                <>
                  {knownReason(error.reason) ? <p className="kv-q-alert__reason">{t(`image.reason.${error.reason}`)}</p> : null}
                  <p>{t("image.nothing_stored")}</p>
                </>
              ) : null}
              {error.code === "LLM_UNAVAILABLE" || error.code === "NETWORK" ? (
                <button type="button" className="kv-btn kv-btn--secondary" disabled={analyseDisabled} onClick={() => void submit()}>
                  {t("image.try_again")}
                </button>
              ) : null}
            </div>
          ) : null}

          {phase.kind === "uploading" ? (
            <div className="kv-img-progress">
              <span className="kv-img-progress__label" id="kv-img-progress-label">
                {t("image.uploading", { percent: phase.percent })}
              </span>
              <div
                className="kv-img-progress__track"
                role="progressbar"
                aria-labelledby="kv-img-progress-label"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={phase.percent}
              >
                <div className="kv-img-progress__bar" style={{ width: `${phase.percent}%` }} />
              </div>
            </div>
          ) : null}
          {phase.kind === "analysing" ? <p className="kv-img-progress__label">{t("image.analysing")}</p> : null}

          <div className="kv-img-actions">
            <button type="submit" className="kv-btn kv-btn--primary kv-img-actions__analyse" disabled={analyseDisabled}>
              {t("image.analyse")}
            </button>
            {disabledReason ? <span className="kv-img-actions__disabled">{disabledReason}</span> : null}
          </div>
        </form>

        <div className="kv-img__results">
          {phase.kind === "analysing" ? (
            <div className="kv-img-skeleton" aria-hidden="true">
              <div className="kv-q-skeleton" />
              <div className="kv-q-skeleton" />
              <div className="kv-q-skeleton kv-q-skeleton--short" />
              <div className="kv-q-skeleton" />
              <div className="kv-q-skeleton kv-q-skeleton--short" />
            </div>
          ) : result ? (
            <ImageResults ref={resultsHeading} analysis={result.body} language={result.language} onNew={reset} />
          ) : null}
        </div>
      </div>

      <p className="kv-q-sr" role="status" aria-live="polite">
        {announce}
      </p>
    </div>
  );
}
