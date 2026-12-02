// FR-016 LLD §4 / UX SCR-014, CMP-002: header language switcher (English / తెలుగు). kavach-ui copy of the platform-web
// component (FR-016 D-6); storage key kavach_lang via ../i18n.
// Full-UI switch without reload; persisted to localStorage when allowed (blocked storage = session only).
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { LANGUAGES, isLanguage, storeLanguage, type LanguageCode } from "../i18n";

export function LanguageSwitcher({ tone = "light" }: { tone?: "light" | "dark" }): JSX.Element {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLLIElement | null>>([]);
  const menuId = `lang-menu-${useId().replace(/:/g, "")}`;

  const currentCode: LanguageCode = isLanguage(i18n.language) ? i18n.language : "en";
  const current = LANGUAGES.find((language) => language.code === currentCode) ?? LANGUAGES[0];
  const checkedIndex = LANGUAGES.findIndex((language) => language.code === currentCode);

  const openMenu = useCallback((index: number) => {
    setFocusIndex(index);
    setOpen(true);
  }, []);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) {
      buttonRef.current?.focus();
    }
  }, []);

  const choose = useCallback(
    (code: LanguageCode) => {
      void i18n.changeLanguage(code);
      storeLanguage(code);
      close(true);
    },
    [i18n, close],
  );

  useEffect(() => {
    if (open) {
      itemRefs.current[focusIndex]?.focus();
    }
  }, [open, focusIndex]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const onButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openMenu(checkedIndex);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openMenu(LANGUAGES.length - 1);
    }
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const last = LANGUAGES.length - 1;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setFocusIndex((index) => (index >= last ? 0 : index + 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setFocusIndex((index) => (index <= 0 ? last : index - 1));
        break;
      case "Home":
        event.preventDefault();
        setFocusIndex(0);
        break;
      case "End":
        event.preventDefault();
        setFocusIndex(last);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        choose(LANGUAGES[focusIndex].code);
        break;
      case "Escape":
        event.preventDefault();
        close(true);
        break;
      case "Tab":
        setOpen(false);
        break;
      default:
        break;
    }
  };

  return (
    <div className={`lang-switcher lang-switcher--${tone}`} ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="lang-switcher__button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={t("common.language_current", { name: t(current.nameKey) })}
        onClick={() => (open ? close(false) : openMenu(checkedIndex))}
        onKeyDown={onButtonKeyDown}
      >
        <svg
          className="lang-switcher__icon"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" />
        </svg>
        <span className="lang-switcher__short" lang={current.code}>
          {current.short}
        </span>
        <span className="lang-switcher__full" lang={current.code}>
          {t(current.nameKey)}
        </span>
      </button>
      {open ? (
        <ul id={menuId} role="menu" aria-label={t("common.language")} className="lang-switcher__menu" onKeyDown={onMenuKeyDown}>
          {LANGUAGES.map((language, index) => {
            const checked = language.code === currentCode;
            return (
              <li
                key={language.code}
                ref={(element) => {
                  itemRefs.current[index] = element;
                }}
                role="menuitemradio"
                aria-checked={checked}
                tabIndex={-1}
                lang={language.code}
                className="lang-switcher__item"
                onClick={() => choose(language.code)}
              >
                <span>{t(language.nameKey)}</span>
                {checked ? (
                  <svg
                    className="lang-switcher__check"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M5 12.5l4.5 4.5L19 7.5" />
                  </svg>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
