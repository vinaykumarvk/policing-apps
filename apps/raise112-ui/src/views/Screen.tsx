// Which parts an officer sees first (T-22: not the same screen for everybody). What they may see at all is decided by the
// server; here it is only put in order. An officer with several roles gets the screen of the first one below.
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { IncidentView, PanelName } from "../api";

export type ScreenName = "dispatcher" | "call_taker" | "workspace" | "responder";
export function screenOf(via: string[] | undefined): ScreenName {
  const is = (...r: string[]) => r.some((x) => via?.includes(x));
  return is("dispatcher") ? "dispatcher" : is("investigating_officer", "supervisor", "command_centre") ? "workspace" : is("first_responder") && !is("call_taker") ? "responder" : "call_taker";
}

export type Parts = Partial<Record<PanelName | "head" | "cards" | "team" | "routes" | "call" | "responder" | "investigation", ReactNode>>;
export type Tab = "call" | "investigation" | "nearby" | "leads" | "cameras" | "vehicles" | "patrol";
const TABS: [Tab, (keyof Parts)[]][] = [["call", ["call", "team"]], ["investigation", ["investigation"]], ["nearby", ["nearby"]], ["leads", ["leads"]], ["cameras", ["cameras"]], ["vehicles", ["vehicles"]], ["patrol", ["patrol", "routes"]]];
const ORDER: Record<Exclude<ScreenName, "workspace">, (keyof Parts)[]> = {
  responder: ["responder"],
  call_taker: ["head", "call", "team", "patrol", "routes", "vehicles", "cameras", "leads", "nearby", "investigation"],
  dispatcher: ["head", "cards", "patrol", "team", "routes", "vehicles", "cameras", "leads", "call", "nearby", "investigation"],
};
export const panelId = (name: string) => `panel-${name}`;
/** The panel's own heading gets the focus, so that a screen reader says where the officer has come to. */
export function goTo(name: PanelName): void {
  const h = document.getElementById(panelId(name))?.querySelector<HTMLElement>("h2");
  if (!h) return;
  h.tabIndex = -1;
  h.focus({ preventScroll: true });
  h.scrollIntoView({ block: "start" });
}

const Part = ({ name, children }: { name: string; children: ReactNode }) => <div id={panelId(name)} className="r-part">{children}</div>;

export function Screen({ name, parts, open, onTab }: { name: ScreenName; parts: Parts; open: Tab; onTab: (t: Tab) => void }) {
  const { t } = useTranslation();
  if (name !== "workspace") return <>{ORDER[name].map((p) => parts[p] && <Part key={p} name={p}>{parts[p]}</Part>)}</>;
  const tabs = TABS.filter(([, inside]) => inside.some((p) => parts[p]));
  const at = tabs.some(([x]) => x === open) ? open : tabs[0][0];
  const move = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return; // the browser's own keys
    const n = tabs.findIndex(([x]) => x === at);
    const to = e.key === "ArrowRight" ? n + 1 : e.key === "ArrowLeft" ? n - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const [next] = tabs[(to + tabs.length) % tabs.length];
    onTab(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
  return (
    <>
      {(["head", "cards"] as const).map((p) => parts[p] && <Part key={p} name={p}>{parts[p]}</Part>)}
      <div role="tablist" aria-label={t("tab.title")} className="r-tabs" onKeyDown={move}>
        {tabs.map(([x]) => <button key={x} type="button" role="tab" id={`tab-${x}`} aria-selected={x === at} aria-controls={`tabpanel-${x}`} tabIndex={x === at ? 0 : -1} className="r-btn" onClick={() => onTab(x)}>{t(`tab.${x}`)}</button>)}
      </div>
      {/* the others stay in the page, so that what was searched and typed there is not lost */}
      {tabs.map(([x, inside]) => <div key={x} role="tabpanel" id={`tabpanel-${x}`} aria-labelledby={`tab-${x}`} hidden={x !== at} className="r-tabpanel">{inside.map((p) => parts[p] && <Part key={p} name={p}>{parts[p]}</Part>)}</div>)}
    </>
  );
}

export type PanelsOf = (v: IncidentView) => Parts;
