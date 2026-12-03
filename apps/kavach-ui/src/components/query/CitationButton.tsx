// CMP-007 CitationLink (UX handoff; LLD FR-005 §8): an answer's "[n]" marker becomes a <button> only when n resolves to
// a citation of the same response; any other "[n]" stays plain text. The answer is model output built from document
// content, so it is split and rendered as React text nodes only (never HTML). Accessible name: query.citation_aria
// (document title + page); tap area ≥ 2.75rem via padding.
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import type { Citation } from "../../api/query";

export interface CitationButtonProps {
  citation: Citation;
  onOpen: (n: number, opener: HTMLButtonElement) => void;
}

export function CitationButton({ citation, onOpen }: CitationButtonProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="kv-q-cite"
      aria-label={t("query.citation_aria", { n: citation.n, title: citation.title, page: citation.page ?? "—" })}
      onClick={(e) => onOpen(citation.n, e.currentTarget)}
    >
      {`[${citation.n}]`}
    </button>
  );
}

const MARKER = /\[(\d{1,3})\]/g;

/** Answer text with resolvable [n] markers as CitationButtons (text only, no HTML). */
export function AnswerWithCitations({ text, citations, onOpen }: { text: string; citations: readonly Citation[]; onOpen: CitationButtonProps["onOpen"] }): JSX.Element {
  const byN = new Map(citations.map((c) => [c.n, c]));
  const parts: JSX.Element[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(MARKER)) {
    const start = m.index ?? 0;
    const c = byN.get(Number(m[1]));
    if (!c) continue;
    if (start > last) parts.push(<Fragment key={key++}>{text.slice(last, start)}</Fragment>);
    parts.push(<CitationButton key={key++} citation={c} onOpen={onOpen} />);
    last = start + m[0].length;
  }
  if (last < text.length) parts.push(<Fragment key={key++}>{text.slice(last)}</Fragment>);
  return <>{parts}</>;
}
