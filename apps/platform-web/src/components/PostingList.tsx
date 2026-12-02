// CMP-039 PostingList (LLD FR-008 §11.1): posting cards — node name (active language, other language secondary),
// breadcrumb (ancestors, cached per node), role, dates, additional-charge badge, status badge, optional End button.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getHierarchyNode, type HierarchyNode, type Posting } from "../platform-api";
import { nodeName } from "./HierarchyNodePicker";

const ancestorCache = new Map<string, Promise<HierarchyNode[]>>();

function ancestorsOf(nodeId: string): Promise<HierarchyNode[]> {
  let cached = ancestorCache.get(nodeId);
  if (!cached) {
    cached = getHierarchyNode(nodeId)
      .then((response) => response.ancestors)
      .catch(() => {
        ancestorCache.delete(nodeId);
        return [];
      });
    ancestorCache.set(nodeId, cached);
  }
  return cached;
}

export function formatPostingDate(value: string, locale: string): string {
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return value;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(d);
}

function Breadcrumb({ posting }: { posting: Posting }): JSX.Element {
  const { i18n } = useTranslation();
  const [ancestors, setAncestors] = useState<HierarchyNode[] | null>(null);
  useEffect(() => {
    let live = true;
    void ancestorsOf(posting.nodeId).then((list) => {
      if (live) setAncestors(list);
    });
    return () => {
      live = false;
    };
  }, [posting.nodeId]);
  const text =
    ancestors && ancestors.length
      ? ancestors.map((a) => nodeName(a, i18n.language).primary).join(" › ")
      : posting.nodePath;
  return <p className="posting-card__crumb">{text}</p>;
}

export function PostingList({
  postings,
  variant,
  onEnd,
  endDisabled,
}: {
  postings: readonly Posting[];
  variant: "current" | "history";
  onEnd?: (posting: Posting, button: HTMLButtonElement) => void;
  endDisabled?: boolean;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const locale = i18n.language === "te" ? "te-IN" : "en-IN";
  return (
    <ul className={`posting-list posting-list--${variant}`}>
      {postings.map((posting) => {
        const name = nodeName({ nameEn: posting.nodeNameEn ?? posting.nodePath, nameTe: posting.nodeNameTe }, i18n.language);
        const to = posting.effectiveTo ? formatPostingDate(posting.effectiveTo, locale) : t("posting.open_ended");
        return (
          <li key={posting.postingId}>
            <article
              className="posting-card"
              id={`posting-card-${posting.postingId}`}
              tabIndex={-1}
              aria-labelledby={`posting-name-${posting.postingId}`}
            >
              <div className="posting-card__head">
                <h4 id={`posting-name-${posting.postingId}`} className="posting-card__name">
                  <span lang={name.primaryLang}>{name.primary}</span>
                  {name.secondary ? (
                    <span className="posting-card__secondary" lang={name.secondaryLang}>
                      {name.secondary}
                    </span>
                  ) : null}
                </h4>
                <span className={`posting-status posting-status--${posting.status.toLowerCase()}`}>
                  {t(`posting.status.${posting.status}`)}
                </span>
              </div>
              <Breadcrumb posting={posting} />
              <p className="posting-card__meta">
                <span>{t(`role.${posting.roleTemplate}`)}</span>
                <span>{t("posting.dates", { from: formatPostingDate(posting.effectiveFrom, locale), to })}</span>
                {posting.isAdditionalCharge ? <span className="posting-badge">{t("posting.additional_charge")}</span> : null}
              </p>
              {variant === "current" && onEnd ? (
                <button
                  type="button"
                  className="posting-card__end"
                  disabled={endDisabled}
                  onClick={(event) => onEnd(posting, event.currentTarget)}
                >
                  {t("posting.end")}
                </button>
              ) : null}
            </article>
          </li>
        );
      })}
    </ul>
  );
}
