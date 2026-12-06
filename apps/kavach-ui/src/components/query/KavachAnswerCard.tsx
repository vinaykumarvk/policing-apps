// SCR-002 answer card (CMP-005; LLD FR-004 §12.2). Answered: route badge, answer (lang = response language, 65ch),
// rationale ("How this was worked out"), collapsed SQL, rows (table ≥ 48rem, cards with data-label < 48rem),
// truncation / no-rows lines, meta caption. Errors render inside the card with role=alert and NEVER show SQL, rows or a
// partial answer: LLM_UNAVAILABLE → Try again (same question); QUERY_REJECTED → reason + Rephrase; RATE_LIMITED,
// INTERNAL_ERROR (reference id), network failure (distinct wording), other contract codes via errors.<code>.
// FR-005 (LLD §8): NoticeBanner above the answer (RETRIEVAL_UNAVAILABLE), "[n]" markers as CitationButtons (only when n
// resolves to a citation of this response), "View sources and steps" opens the trace drawer (also on a rejected card,
// whose steps stop at VALIDATE).
// AM-NFR1-ROWSFIRST (proposed): a provisional body (outcome EXPLAINING) renders as "Results — explanation in progress":
// no answer, no rationale, the rows captioned as provisional, aria-busy; it is replaced by the final card when the
// explanation arrives. If the explanation then fails, the error card replaces it and says the earlier rows are withdrawn.
import { useTranslation } from "react-i18next";
import { isProvisional, type AskResult, type QueryResponse } from "../../api/query";
import { errorMessage } from "../../i18n";
import { AnswerWithCitations } from "./CitationButton";
import { NoticeBanner } from "./NoticeBanner";
import { RouteBadge } from "./RouteBadge";
import { SqlDisclosure } from "./SqlDisclosure";

export const ROW_CAP = 200;

function cell(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function RowsTable({ rows, caption }: { rows: Array<Record<string, unknown>>; caption: string }): JSX.Element {
  const columns = Object.keys(rows[0] ?? {});
  return (
    <div className="kv-q-table-wrap">
      <table className="kv-q-table">
        <caption className="kv-q-table__caption">{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, ROW_CAP).map((r, i) => (
            <tr key={i}>
              {columns.map((c) => (
                <td key={c} data-label={c}>
                  {cell(r[c])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Rows first, explanation pending (AT-FR004-20 amended): never shown as an answer. */
function Provisional({ body, onOpenTrace }: { body: QueryResponse; onOpenTrace: OpenTrace }): JSX.Element {
  const { t } = useTranslation();
  const rows = body.rows ?? [];
  return (
    <>
      <div className="kv-q-card__head">
        <h3 className="kv-q-card__heading">{t("query.provisional_heading")}</h3>
        <RouteBadge route={body.route} />
      </div>
      <div className="kv-q-alert kv-q-alert--info kv-q-pending" role="status">
        <span className="kv-q-pending__dot" aria-hidden="true" />
        <p>{t("query.explaining")}</p>
      </div>
      {body.sql ? <SqlDisclosure sql={body.sql} /> : null}
      {body.rowCount === 0 || rows.length === 0 ? (
        <p className="kv-q-card__note">{t("query.no_rows")}</p>
      ) : (
        <div className="kv-q-provisional-rows">
          <RowsTable rows={rows} caption={t("query.provisional_rows_caption", { count: Math.min(rows.length, ROW_CAP) })} />
          {body.truncated ? <p className="kv-q-card__note">{t("query.rows_truncated", { count: body.rowCount ?? rows.length })}</p> : null}
        </div>
      )}
      <div className="kv-q-card__actions">
        <button type="button" className="kv-btn kv-btn--secondary" onClick={(e) => onOpenTrace("button", null, e.currentTarget)}>
          {t("query.view_trace")}
        </button>
      </div>
      <p className="kv-q-card__meta">{t("query.rows_ready_meta", { seconds: ((body.rowsReadyMs ?? body.latencyMs) / 1000).toFixed(1) })}</p>
    </>
  );
}

/** Opens the trace drawer: from the "View sources and steps" button (n = null) or from citation [n]. */
export type OpenTrace = (from: "button" | "citation", n: number | null, opener: HTMLElement) => void;

function Answered({ body, onOpenTrace }: { body: QueryResponse; onOpenTrace: OpenTrace }): JSX.Element {
  const { t } = useTranslation();
  const rows = body.rows ?? [];
  return (
    <>
      <NoticeBanner notices={body.notices} />
      <div className="kv-q-card__head">
        <h3 className="kv-q-card__heading">{t("query.answer_heading")}</h3>
        <RouteBadge route={body.route} />
      </div>
      <p className="kv-q-card__answer" lang={body.language}>
        <AnswerWithCitations text={body.answer ?? ""} citations={body.citations ?? []} onOpen={(n, el) => onOpenTrace("citation", n, el)} />
      </p>
      {body.rationale ? (
        <>
          <h3 className="kv-q-card__heading">{t("query.rationale")}</h3>
          <p className="kv-q-card__rationale" lang={body.language}>
            {body.rationale}
          </p>
        </>
      ) : null}
      {body.sql ? <SqlDisclosure sql={body.sql} /> : null}
      {body.rowCount === 0 || rows.length === 0 ? (
        <p className="kv-q-card__note">{t("query.no_rows")}</p>
      ) : (
        <>
          <RowsTable rows={rows} caption={t("query.rows_heading", { count: Math.min(rows.length, ROW_CAP) })} />
          {body.truncated ? <p className="kv-q-card__note">{t("query.rows_truncated", { count: body.rowCount ?? rows.length })}</p> : null}
        </>
      )}
      <div className="kv-q-card__actions">
        <button type="button" className="kv-btn kv-btn--secondary" onClick={(e) => onOpenTrace("button", null, e.currentTarget)}>
          {t("query.view_trace")}
        </button>
      </div>
      <p className="kv-q-card__meta">
        {t("query.meta", { seconds: (body.latencyMs / 1000).toFixed(1), model: body.model, version: body.promptVersion })}
      </p>
    </>
  );
}

export interface AnswerCardProps {
  question: string;
  result: AskResult;
  onRetry: (question: string) => void;
  onRephrase: (question: string) => void;
  disabled?: boolean;
  /** trace drawer opener (FR-005); without it the card shows no trace controls */
  onOpenTrace?: OpenTrace;
  /** AM-NFR1-ROWSFIRST: provisional rows were shown for this question before it failed (the error says they are withdrawn) */
  withdrawn?: boolean;
}

const noop: OpenTrace = () => undefined;

export function KavachAnswerCard({ question, result, onRetry, onRephrase, disabled, onOpenTrace, withdrawn }: AnswerCardProps): JSX.Element {
  const { t } = useTranslation();
  if (result.ok && isProvisional(result.body)) {
    return (
      <article className="kv-q-card kv-q-card--provisional" aria-label={t("query.provisional_heading")} aria-busy="true">
        <Provisional body={result.body} onOpenTrace={onOpenTrace ?? noop} />
      </article>
    );
  }
  if (result.ok) {
    return (
      <article className="kv-q-card" aria-label={t("query.answer_heading")}>
        <Answered body={result.body} onOpenTrace={onOpenTrace ?? noop} />
      </article>
    );
  }
  const e = result.error;
  if (e.code === "LLM_UNAVAILABLE") {
    return (
      <article className="kv-q-card kv-q-card--error">
        <div role="alert" className="kv-q-alert kv-q-alert--danger">
          <p>{t("errors.llm_unavailable")}</p>
          {withdrawn ? <p className="kv-q-alert__reason">{t("query.rows_withdrawn")}</p> : null}
        </div>
        <button type="button" className="kv-btn kv-btn--primary" onClick={() => onRetry(question)} disabled={disabled}>
          {t("query.try_again")}
        </button>
      </article>
    );
  }
  if (e.code === "QUERY_REJECTED") {
    const reasonKey = `query.reject_reason.${e.reason ?? "PARSE_ERROR"}`;
    return (
      <article className="kv-q-card kv-q-card--warning">
        <div role="alert" className="kv-q-alert kv-q-alert--warning">
          <p>{t("errors.query_rejected")}</p>
          <p className="kv-q-alert__reason">{t(reasonKey, { defaultValue: t("query.reject_reason.PARSE_ERROR") })}</p>
        </div>
        <div className="kv-q-card__actions">
          <button type="button" className="kv-btn kv-btn--secondary" onClick={() => onRephrase(question)}>
            {t("query.rephrase")}
          </button>
          {e.queryId && onOpenTrace ? (
            <button type="button" className="kv-btn kv-btn--ghost" onClick={(ev) => onOpenTrace("button", null, ev.currentTarget)}>
              {t("query.view_trace")}
            </button>
          ) : null}
        </div>
      </article>
    );
  }
  let text: string;
  if (e.code === "NETWORK") text = t("common.network_error");
  else if (e.code === "RATE_LIMITED") text = t("errors.rate_limited", { seconds: e.retryAfterS ?? 60 });
  else if (e.code === "INTERNAL_ERROR") text = t("errors.internal_error", { requestId: e.requestId ?? "—" });
  else text = errorMessage(e.code, "errors.internal_error");
  return (
    <article className="kv-q-card kv-q-card--error">
      <div role="alert" className="kv-q-alert kv-q-alert--danger">
        <p>{text}</p>
        {withdrawn ? <p className="kv-q-alert__reason">{t("query.rows_withdrawn")}</p> : null}
        {e.requestId && e.code !== "INTERNAL_ERROR" ? <p className="kv-q-alert__reason">{t("query.request_id", { id: e.requestId })}</p> : null}
      </div>
      {e.code === "NETWORK" ? (
        <button type="button" className="kv-btn kv-btn--secondary" onClick={() => onRetry(question)} disabled={disabled}>
          {t("query.try_again")}
        </button>
      ) : null}
    </article>
  );
}
