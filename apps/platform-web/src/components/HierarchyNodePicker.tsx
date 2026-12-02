// CMP-016 HierarchyNodePicker (LLD FR-008 §11.1): ARIA 1.2 combobox over GET /api/v1/platform/hierarchy/nodes.
// ≥ 2 characters, 250 ms debounce, 20 results; each option shows the name (active language, the other language
// secondary with its lang attribute), a level badge and the path. The result count is announced politely.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { listHierarchyNodes, type HierarchyNode } from "../platform-api";

const MIN_CHARS = 2;
const DEBOUNCE_MS = 250;
const LIMIT = 20;

export function nodeName(node: { nameEn?: string; nameTe?: string }, language: string): { primary: string; secondary: string; primaryLang: string; secondaryLang: string } {
  const te = language === "te";
  const en = node.nameEn ?? "";
  const tel = node.nameTe ?? "";
  return te && tel
    ? { primary: tel, secondary: en, primaryLang: "te", secondaryLang: "en" }
    : { primary: en, secondary: tel, primaryLang: "en", secondaryLang: "te" };
}

export function HierarchyNodePicker({
  inputId,
  value,
  onChange,
  disabled,
  invalid,
  describedBy,
}: {
  inputId: string;
  value: HierarchyNode | null;
  onChange: (node: HierarchyNode | null) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const listboxId = useId();
  const statusId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<HierarchyNode[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    const q = query.trim().normalize("NFC");
    if (q.length < MIN_CHARS) {
      setResults([]);
      setSearched(false);
      return;
    }
    const mine = ++seq.current;
    setSearching(true);
    const timer = window.setTimeout(() => {
      listHierarchyNodes({ q, limit: LIMIT })
        .then((response) => {
          if (mine !== seq.current) return;
          setResults(response.nodes);
          setActive(response.nodes.length ? 0 : -1);
          setOpen(true);
        })
        .catch(() => {
          if (mine === seq.current) setResults([]);
        })
        .finally(() => {
          if (mine === seq.current) {
            setSearching(false);
            setSearched(true);
          }
        });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const choose = (node: HierarchyNode): void => {
    onChange(node);
    setQuery(nodeName(node, i18n.language).primary);
    setOpen(false);
    setActive(-1);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setActive((i) => (results.length ? Math.min(i + 1, results.length - 1) : -1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter") {
      if (open && active >= 0 && results[active]) {
        event.preventDefault();
        choose(results[active]);
      }
    } else if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    }
  };

  const expanded = open && results.length > 0;
  const announce = searching
    ? t("posting.searching")
    : searched
      ? results.length
        ? t("posting.results_count", { count: results.length })
        : t("posting.no_results")
      : "";

  return (
    <div className="node-picker">
      <input
        id={inputId}
        className="node-picker__input"
        type="text"
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={listboxId}
        aria-activedescendant={expanded && active >= 0 ? `${listboxId}-opt-${active}` : undefined}
        aria-describedby={[statusId, describedBy].filter(Boolean).join(" ")}
        aria-invalid={invalid || undefined}
        placeholder={t("posting.unit_search")}
        value={query}
        disabled={disabled}
        onChange={(event) => {
          setQuery(event.target.value);
          if (value) onChange(null);
        }}
        onKeyDown={onKeyDown}
        onFocus={() => {
          if (results.length) setOpen(true);
        }}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
      />
      <p id={statusId} className="node-picker__status" role="status" aria-live="polite">
        {announce}
      </p>
      {value ? (
        <p className="node-picker__selected">
          {t("posting.selected_unit", { name: nodeName(value, i18n.language).primary })}{" "}
          <span className="level-badge">{t(`posting.level.${value.level}`)}</span>
        </p>
      ) : null}
      <ul id={listboxId} className="node-picker__list" role="listbox" hidden={!expanded} aria-label={t("posting.unit")}>
        {results.map((node, index) => {
          const name = nodeName(node, i18n.language);
          return (
            <li
              key={node.nodeId}
              id={`${listboxId}-opt-${index}`}
              role="option"
              aria-selected={index === active}
              className={`node-picker__option${index === active ? " node-picker__option--active" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(node)}
            >
              <span className="node-picker__name">
                <span lang={name.primaryLang}>{name.primary}</span>
                {name.secondary ? (
                  <span className="node-picker__secondary" lang={name.secondaryLang}>
                    {name.secondary}
                  </span>
                ) : null}
              </span>
              <span className="level-badge">{t(`posting.level.${node.level}`)}</span>
              <span className="node-picker__path">{node.path}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
