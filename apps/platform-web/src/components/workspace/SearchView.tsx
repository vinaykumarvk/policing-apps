// Search (#search, D-P5-5): GET /api/read-models/v1/search?q=&kind= (D-P5-4). Hits are FIRs, findings and entities
// within the officer's scope; each opens Case360, the entity detail or the finding in forensic.
import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  SEARCH_KINDS,
  SEARCH_QUERY_MAX,
  searchRecords,
  searchResultLink,
  type SearchKind,
  type SearchResult,
} from "../../entity-api";
import { WorkspaceEmpty, WorkspaceError, WorkspaceLoading, WorkspacePage, errorCodeOf, type LoadState } from "./WorkspaceCommon";

export type SearchState = { status: "idle" } | LoadState<SearchResult[]>;

const KIND_KEYS: Record<SearchKind, string> = {
  fir: "search.kind_fir",
  finding: "search.kind_finding",
  entity: "search.kind_entity",
};

export function SearchResults({ state, onRetry }: { state: SearchState; onRetry?: () => void }): JSX.Element | null {
  const { t } = useTranslation();
  if (state.status === "idle") return <WorkspaceEmpty title={t("search.idle_title")} body={t("search.idle_body")} />;
  if (state.status === "loading") return <WorkspaceLoading label={t("search.loading")} />;
  if (state.status === "error") return <WorkspaceError code={state.code} onRetry={onRetry} />;
  if (state.data.length === 0) return <WorkspaceEmpty title={t("search.empty_title")} body={t("search.empty_body")} />;
  return (
    <div className="ws-table-wrap">
      <table className="ws-table">
        <caption className="visually-hidden">{t("search.results_caption", { n: state.data.length })}</caption>
        <thead>
          <tr>
            <th scope="col">{t("search.col_kind")}</th>
            <th scope="col">{t("search.col_title")}</th>
            <th scope="col">{t("search.col_id")}</th>
            <th scope="col">{t("search.col_open")}</th>
          </tr>
        </thead>
        <tbody>
          {state.data.map((r) => (
            <tr key={`${r.kind}:${r.id}`}>
              <td data-label={t("search.col_kind")}>
                <span className="ws-chip" data-kind={r.kind}>
                  {t(KIND_KEYS[r.kind] ?? "search.kind_fir")}
                </span>
              </td>
              <th scope="row" data-label={t("search.col_title")}>
                {r.title}
              </th>
              <td data-label={t("search.col_id")}>
                <code>{r.id}</code>
              </td>
              <td data-label={t("search.col_open")}>
                <a className="ws-link-button" href={searchResultLink(r)}>
                  {t(r.kind === "entity" ? "search.open_entity" : r.case_id || r.kind === "fir" ? "search.open_case" : "search.open_finding")}
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SearchView(): JSX.Element {
  const { t } = useTranslation();
  const headingId = useId();
  const inputId = useId();
  const kindId = useId();
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<SearchKind | "">("");
  const [state, setState] = useState<SearchState>({ status: "idle" });
  const [lastQuery, setLastQuery] = useState<{ q: string; kind: SearchKind | "" } | null>(null);

  const run = async (query: { q: string; kind: SearchKind | "" }): Promise<void> => {
    setLastQuery(query);
    setState({ status: "loading" });
    try {
      const { results } = await searchRecords({ q: query.q, ...(query.kind ? { kind: query.kind } : {}) });
      setState({ status: "ready", data: results });
    } catch (error) {
      setState({ status: "error", code: errorCodeOf(error) });
    }
  };

  const valid = q.trim().length >= 1 && q.length <= SEARCH_QUERY_MAX;

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (valid) void run({ q: q.trim(), kind });
  };

  return (
    <WorkspacePage headingId={headingId} eyebrow={t("search.eyebrow")} title={t("search.heading")}>
      <form className="ws-search" role="search" onSubmit={handleSubmit} noValidate>
        <div className="ws-field ws-field--grow">
          <label htmlFor={inputId}>{t("search.query_label")}</label>
          <input
            id={inputId}
            name="q"
            type="search"
            className="ws-input"
            maxLength={SEARCH_QUERY_MAX}
            placeholder={t("search.query_placeholder")}
            value={q}
            onChange={(event) => setQ(event.target.value)}
            autoComplete="off"
          />
        </div>
        <div className="ws-field">
          <label htmlFor={kindId}>{t("search.kind_label")}</label>
          <select id={kindId} name="kind" className="ws-input" value={kind} onChange={(event) => setKind(event.target.value as SearchKind | "")}>
            <option value="">{t("search.kind_all")}</option>
            {SEARCH_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(KIND_KEYS[k])}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="ws-button ws-button--primary" disabled={!valid || state.status === "loading"}>
          {t("search.submit")}
        </button>
      </form>
      <SearchResults state={state} onRetry={lastQuery ? () => void run(lastQuery) : undefined} />
    </WorkspacePage>
  );
}
