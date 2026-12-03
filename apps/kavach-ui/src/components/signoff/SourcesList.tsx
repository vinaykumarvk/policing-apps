// UX SCR-010 "Sources": source references (record ids, documents) as text. Links into the owning apps are not
// rendered from payload data (no untrusted hrefs).
import { useTranslation } from "react-i18next";
import { obj, text } from "./renderers/shared";

function labelOf(s: unknown): string {
  if (typeof s === "string" || typeof s === "number") return String(s);
  const o = obj(s);
  return [text(o.type ?? o.kind), text(o.label ?? o.title ?? o.ref ?? o.id)].filter(Boolean).join(": ");
}

export function SourcesList({ sources }: { sources: unknown[] }): JSX.Element {
  const { t } = useTranslation();
  const items = (Array.isArray(sources) ? sources : []).map(labelOf).filter(Boolean);
  if (items.length === 0) return <p className="signoff-muted">{t("detail.no_sources")}</p>;
  return (
    <ul className="signoff-list signoff-list--mono">
      {items.map((s, i) => (
        <li key={i}>{s}</li>
      ))}
    </ul>
  );
}
