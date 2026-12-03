// SCR-009 list (CMP-024 EntityTable as cards): one QueueCard link per item, 'Load more' while nextCursor ≠ null.
import { useTranslation } from "react-i18next";
import type { AiOutput } from "../../api/signoff";
import type { IneligibleReason } from "@puda/ai-signoff/eligibility";
import { QueueCard } from "./QueueCard";

export interface QueueListProps {
  items: AiOutput[];
  reasonOf: (item: AiOutput) => IneligibleReason | null;
  now: Date;
  selectedId: string | null;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}

export function QueueList(p: QueueListProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="queue-list">
      <ul className="queue-list__items" aria-label={t("queue.list_label")}>
        {p.items.map((item) => (
          <li key={`${item.app}:${item.outputId}`}>
            <QueueCard item={item} reason={p.reasonOf(item)} now={p.now} selected={p.selectedId === item.outputId} />
          </li>
        ))}
      </ul>
      {p.hasMore ? (
        <button type="button" className="kv-btn kv-btn--secondary kv-btn--block" onClick={p.onLoadMore} disabled={p.loadingMore}>
          {p.loadingMore ? t("common.loading") : t("common.load_more")}
        </button>
      ) : null}
    </div>
  );
}
