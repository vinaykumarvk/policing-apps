// SCR-002 "Show SQL" disclosure: collapsed by default (aria-expanded/aria-controls), keyboard-scrollable <pre>
// (tabIndex 0, aria-label), Copy SQL with a polite confirmation.
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

export function SqlDisclosure({ sql }: { sql: string }): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const id = useId();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sql);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 3000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="kv-q-sql">
      <div className="kv-q-sql__bar">
        <button type="button" className="kv-btn kv-btn--ghost kv-q-sql__toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
          {t(open ? "query.hide_sql" : "query.show_sql")}
        </button>
        {open ? (
          <button type="button" className="kv-btn kv-btn--ghost" onClick={() => void copy()}>
            {t("query.copy_sql")}
          </button>
        ) : null}
      </div>
      <div id={id} hidden={!open}>
        <pre className="kv-q-sql__code" tabIndex={0} aria-label={t("query.sql_aria")} lang="en">
          {sql}
        </pre>
      </div>
      <span className="kv-q-sr" role="status" aria-live="polite">
        {copied ? t("query.sql_copied") : ""}
      </span>
    </div>
  );
}
