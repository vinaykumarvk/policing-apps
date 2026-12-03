// SCR-002 Recent questions (GET /api/v1/query/history, cached for offline reading with its timestamp). Each item
// re-opens its stored answer (GET /api/v1/query/{id}).
import { useTranslation } from "react-i18next";
import type { HistoryItem } from "../../api/query";
import { intlLocale } from "../../i18n";

export function QueryHistoryList({ items, savedAt, onOpen, headingId }: { items: HistoryItem[]; savedAt: string | null; onOpen: (item: HistoryItem) => void; headingId: string }): JSX.Element {
  const { t, i18n } = useTranslation();
  const fmt = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: "medium", timeStyle: "short" });
  return (
    <div className="kv-q-history">
      <h2 id={headingId} className="kv-q-history__title">
        {t("query.history")}
      </h2>
      {savedAt ? <p className="kv-q-history__saved">{t("query.history_saved_at", { time: fmt.format(new Date(savedAt)) })}</p> : null}
      {items.length === 0 ? (
        <p className="kv-q-history__empty">{t("query.history_empty")}</p>
      ) : (
        <ul className="kv-q-history__list" aria-labelledby={headingId}>
          {items.map((it) => (
            <li key={it.queryId}>
              <button type="button" className="kv-q-history__item" onClick={() => onOpen(it)}>
                <span className="kv-q-history__question">{it.question}</span>
                <time className="kv-q-history__time" dateTime={it.createdAt}>
                  {fmt.format(new Date(it.createdAt))}
                </time>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
