// CMP-001 AppShell (UX handoff SCR-001): sticky app bar (brand, LanguageSwitcher, avatar menu) with safe-area top;
// ≥ 48rem a 16rem sidebar grouped Monitor / Decide / Analyse; < 48rem a fixed bottom nav (≤ 5 tabs, safe-area bottom)
// whose "More" opens a Drawer with the remaining items. Skip link first in the focus order; nav items are links
// (navigation) with aria-current; icon-only controls carry aria-label; every target ≥ 2.75rem.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { NAV_GROUPS, hashOf, type Navigation, type RouteDef, type RouteId } from "../routes";
import type { SessionUser } from "../auth/session";
import { AllAppsLink } from "./AllAppsLink";

function Icon({ d }: { d: string }): JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function NavLink({ route, active, variant, onNavigate }: { route: RouteDef; active: boolean; variant: "sidebar" | "bottom" | "drawer"; onNavigate: (id: RouteId) => void }): JSX.Element {
  const { t } = useTranslation();
  const label = t(route.navKey);
  return (
    <a
      href={hashOf(route.id)}
      className={`kv-nav__link kv-nav__link--${variant}${active ? " kv-nav__link--active" : ""}`}
      aria-current={active ? "page" : undefined}
      {...(variant === "bottom" ? { "aria-label": label } : {})}
      onClick={(e) => {
        e.preventDefault();
        onNavigate(route.id);
      }}
    >
      <Icon d={route.icon} />
      <span className={variant === "bottom" ? "kv-nav__label kv-nav__label--clamp" : "kv-nav__label"}>{label}</span>
    </a>
  );
}

function Drawer({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }): JSX.Element | null {
  const { t } = useTranslation();
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <>
      <div className="kv-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <div className="kv-drawer" role="dialog" aria-modal="true" id="kv-more-drawer" aria-label={t("nav.more")}>
        <div className="kv-drawer__header">
          <span className="kv-drawer__title">{t("nav.more")}</span>
          <button ref={closeRef} type="button" className="kv-icon-btn" aria-label={t("nav.menu_close")} onClick={onClose}>
            <Icon d="M6 6l12 12M18 6 6 18" />
          </button>
        </div>
        <nav className="kv-drawer__nav" aria-label={t("nav.more")}>
          {children}
        </nav>
      </div>
    </>
  );
}

export interface AppShellProps {
  user: SessionUser;
  nav: Navigation;
  current: RouteId;
  onNavigate: (id: RouteId) => void;
  onSignOut: () => void;
  children: ReactNode;
}

export function AppShell({ user, nav, current, onNavigate, onSignOut, children }: AppShellProps): JSX.Element {
  const { t } = useTranslation();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const name = user.displayName || user.username;
  const initial = name.trim().charAt(0).toUpperCase() || "?";

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const go = (id: RouteId) => {
    setDrawerOpen(false);
    onNavigate(id);
  };
  const closeDrawer = () => {
    setDrawerOpen(false);
    moreRef.current?.focus();
  };

  return (
    <div className="kv-shell">
      <a href="#kv-main" className="skip-link">
        {t("app.skip_to_main")}
      </a>
      <header className="app-bar kv-appbar">
        <div className="kv-appbar__inner">
          <a
            href={hashOf(nav.home)}
            className="kv-appbar__brand"
            onClick={(e) => {
              e.preventDefault();
              go(nav.home);
            }}
          >
            {t("app.brand")}
          </a>
          <div className="kv-appbar__actions">
            <AllAppsLink />
            <LanguageSwitcher />
            <div className="kv-avatar" ref={menuRef}>
              {/* disclosure pattern (button + panel), not an ARIA menu: the panel holds text and one action */}
              <button
                type="button"
                className="kv-avatar__button"
                aria-expanded={menuOpen}
                aria-controls="kv-avatar-panel"
                aria-label={t("nav.account", { name })}
                onClick={() => setMenuOpen((o) => !o)}
              >
                <span aria-hidden="true">{initial}</span>
              </button>
              {menuOpen ? (
                <div className="kv-avatar__menu" id="kv-avatar-panel">
                  <p className="kv-avatar__who">{t("shell.signed_in_as", { name })}</p>
                  <button type="button" className="kv-avatar__item" onClick={onSignOut}>
                    {t("common.sign_out")}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </header>

      <nav className="kv-sidebar" aria-label={t("nav.primary")}>
        {NAV_GROUPS.map((group) => {
          const items = nav.allowed.filter((r) => r.group === group.id);
          if (items.length === 0) return null;
          return (
            <div className="kv-sidebar__group" key={group.id}>
              <p className="kv-sidebar__heading">{t(group.labelKey)}</p>
              {items.map((r) => (
                <NavLink key={r.id} route={r} active={r.id === current} variant="sidebar" onNavigate={go} />
              ))}
            </div>
          );
        })}
      </nav>

      <div className="kv-layout">{children}</div>

      {nav.bottom.length > 0 ? (
        <nav className="kv-bottomnav" aria-label={t("nav.primary")}>
          {nav.bottom.map((r) => (
            <NavLink key={r.id} route={r} active={r.id === current} variant="bottom" onNavigate={go} />
          ))}
          {nav.more.length > 0 ? (
            <button
              ref={moreRef}
              type="button"
              className={`kv-nav__link kv-nav__link--bottom${nav.more.some((r) => r.id === current) ? " kv-nav__link--active" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={drawerOpen}
              aria-controls="kv-more-drawer"
              aria-label={t("nav.menu_open")}
              onClick={() => setDrawerOpen(true)}
            >
              <Icon d="M4 6h16M4 12h16M4 18h16" />
              <span className="kv-nav__label kv-nav__label--clamp">{t("nav.more")}</span>
            </button>
          ) : null}
        </nav>
      ) : null}

      <Drawer open={drawerOpen} onClose={closeDrawer}>
        {nav.more.map((r) => (
          <NavLink key={r.id} route={r} active={r.id === current} variant="drawer" onNavigate={go} />
        ))}
      </Drawer>
    </div>
  );
}
