import { useState, useRef, useEffect, type ReactNode } from "react";
import type { AssistantConfig, QueryMessage as QueryMessageType } from "../types";
import { useNlQuery, type NlAskHandler } from "../hooks/useNlQuery";
import { QueryMessage } from "./QueryMessage";

interface Props {
  config: AssistantConfig;
  t: (key: string, opts?: Record<string, unknown>) => string;
  onCitationClick?: (type: string, id: string) => void;
  // ── KAVACH extensions (LLD FR-004 §12.1) — all optional; PUDA renders exactly as before without them ──
  /** replaces the built-in fetch */
  onAsk?: NlAskHandler;
  /** route passed to onAsk (default "AUTO") */
  route?: string;
  /** custom renderer for a message (e.g. KAVACH answer card) */
  renderMessage?: (m: QueryMessageType) => ReactNode;
  /** "textarea": auto-grows to 5 lines, Enter submits, Shift+Enter inserts a newline */
  inputMode?: "input" | "textarea";
  maxLength?: number;
  /** when set, input and send are disabled and this (already localised) text is shown */
  disabledReason?: string;
  /** extra controls rendered above the input bar (e.g. "More options") */
  extraControls?: ReactNode;
}

const TEXTAREA_MAX_LINES = 5;

export function NlQueryPanel({
  config, t, onCitationClick, onAsk, route, renderMessage, inputMode = "input", maxLength, disabledReason, extraControls,
}: Props) {
  const { messages, loading, sendQuery } = useNlQuery(config, onAsk, route);
  const [input, setInput] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isDisabled = Boolean(disabledReason) || config.isOffline;

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [messages, loading]);

  // Focus input on mount
  useEffect(() => { (inputMode === "textarea" ? textareaRef.current : inputRef.current)?.focus(); }, [inputMode]);

  // Textarea auto-grow up to TEXTAREA_MAX_LINES
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 24;
    el.style.height = `${Math.min(el.scrollHeight, lineHeight * TEXTAREA_MAX_LINES + 16)}px`;
  }, [input, inputMode]);

  const handleSubmit = () => {
    if (!input.trim() || loading || isDisabled) return;
    sendQuery(input);
    setInput("");
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  return (
    <>
      <div className="assistant-body" ref={bodyRef}>
        {messages.length === 0 && !loading && (
          <div className="assistant-empty">{t("assistant.query_empty")}</div>
        )}
        {messages.map((msg) => (
          renderMessage
            ? <div key={msg.id}>{renderMessage(msg)}</div>
            : <QueryMessage key={msg.id} message={msg} t={t} onCitationClick={onCitationClick} />
        ))}
        {loading && (
          <div className="assistant-loading" aria-live="polite">
            <span className="assistant-loading__dot" />
            <span className="assistant-loading__dot" />
            <span className="assistant-loading__dot" />
            <span>{t("assistant.query_loading")}</span>
          </div>
        )}
      </div>

      {disabledReason && (
        <div className="assistant-disabled-reason" role="status">{disabledReason}</div>
      )}
      {extraControls}

      <div className="assistant-input-bar">
        {inputMode === "textarea" ? (
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            maxLength={maxLength}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("assistant.query_placeholder")}
            disabled={loading || isDisabled}
            aria-label={t("assistant.query_placeholder")}
          />
        ) : (
          <input
            ref={inputRef}
            type="text"
            value={input}
            maxLength={maxLength}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("assistant.query_placeholder")}
            disabled={loading || isDisabled}
            aria-label={t("assistant.query_placeholder")}
          />
        )}
        <button
          type="button"
          onClick={handleSubmit}
          disabled={!input.trim() || loading || isDisabled}
          aria-label={t("assistant.query_send")}
        >
          {t("assistant.query_send")}
        </button>
      </div>
    </>
  );
}
