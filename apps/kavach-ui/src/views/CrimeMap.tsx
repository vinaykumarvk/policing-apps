// SCR-005 Crime map (LLD FR-011 §10.1; UX handoff SCR-005; AC-011-1, AC-011-5). Route #/map?area&window&layers[&dq=1].
//   - area = posting with the longest path by default; a URL area outside the caller's scope resets to it + toast
//     errors.out_of_scope (VAL-005). Layers: live incidents (poll 30 s while visible and online), heatmap, hotspots
//     (DBSCAN / K-means), grid counts, boundaries; per-layer Loading / error + Retry; results cached per area + window.
//   - provenance.stale → StaleDataNotice with the computed time; Recompute (sub-division and above) disabled offline or
//     when stale. Offline: cached layers + offline notice, live polling paused.
//   - Map is not the only way in: List view renders incidents and hotspots as a table / cards (data-label cells).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NetworkError, isSessionEnded, type SessionUser } from "../auth/session";
import { errorMessage } from "../i18n";
import { readCached, writeCached } from "../api/client";
import { LAYER_IDS, computeHotspots, fetchDataQuality, fetchLayer, type DataLayerId, type Feature, type LayerId, type MapLayer } from "../api/map";
import { homeNode, nodeName, resolveNode, withinScope, type HierarchyNode } from "../api/hierarchy";
import { crimeHeadName, fetchCrimeHeads, type CrimeHead } from "../api/crimeHeads";
import {
  CONFIGURER_ROLES,
  HierarchyNodePicker,
  Sheet,
  StaleDataNotice,
  SyntheticDataBadge,
  TimeWindowSelect,
  WINDOWS,
  formatTime,
  hashParams,
  replaceHashParams,
  useReducedMotion,
  useToast,
  useWide,
} from "../components/fr011/common";
import { MapCanvas, type PickedFeature } from "../components/map/MapCanvas";
import { LayerToggleGroup, type LayerState } from "../components/map/LayerToggleGroup";
import { MapLegend } from "../components/map/MapLegend";
import { DataQualityPanel } from "../components/map/DataQualityPanel";
import { FeatureSheet } from "../components/map/FeatureSheet";
import { MapListView } from "../components/map/MapListView";
import "../styles/map.css";

const POLL_MS = 30000;
const DEFAULT_LAYERS: LayerId[] = ["incidents", "hotspots_dbscan", "boundaries"];
const DATA_LAYERS: DataLayerId[] = ["incidents", "heatmap", "hotspots_dbscan", "hotspots_kmeans", "grid"];

interface Loaded {
  layer: MapLayer;
  /** served from the offline cache (time it was saved) */
  cachedAt: number | null;
}

export interface CrimeMapProps {
  user: SessionUser;
  online: boolean;
  hash: string;
  onSessionEnded: () => void;
}

export default function CrimeMap({ user, online, hash, onSessionEnded }: CrimeMapProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const wide = useWide();
  const reducedMotion = useReducedMotion();
  const { toast, show } = useToast();
  const home = useMemo(() => homeNode(user) ?? "ap", [user]);

  const initial = useMemo(() => {
    const p = hashParams(hash);
    const a = p.get("area");
    const w = Number(p.get("window"));
    const ls = (p.get("layers") ?? "").split(",").filter((x): x is LayerId => (LAYER_IDS as readonly string[]).includes(x));
    return {
      area: a && withinScope(a, user.scopePaths) ? a : home,
      outOfScope: !!a && !withinScope(a, user.scopePaths),
      window: (WINDOWS as readonly number[]).includes(w) ? w : 30,
      layers: ls.length > 0 ? [...new Set([...ls, "boundaries" as LayerId])] : DEFAULT_LAYERS,
      dq: p.get("dq") === "1",
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [area, setArea] = useState(initial.area);
  const [areaNode, setAreaNode] = useState<HierarchyNode | null>(null);
  const [windowDays, setWindowDays] = useState(initial.window);
  const [active, setActive] = useState<Set<LayerId>>(() => new Set(initial.layers));
  const [loaded, setLoaded] = useState<Partial<Record<DataLayerId, Loaded>>>({});
  const [states, setStates] = useState<Partial<Record<LayerId, LayerState>>>({});
  const [panelOpen, setPanelOpen] = useState(false);
  const [listView, setListView] = useState(false);
  const [picked, setPicked] = useState<PickedFeature | null>(null);
  const [heads, setHeads] = useState<CrimeHead[]>([]);
  const [recomputing, setRecomputing] = useState(false);
  const [announce, setAnnounce] = useState("");
  const lastAnnounce = useRef(0);
  const knownIncidents = useRef<Set<string> | null>(null);
  const seq = useRef<Record<string, number>>({});

  useEffect(() => {
    if (initial.outOfScope) show(t("errors.out_of_scope"), "error");
    fetchCrimeHeads().then(setHeads, () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let live = true;
    setAreaNode(null);
    resolveNode(area).then(
      (n) => live && setAreaNode(n),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [area]);

  // the URL carries the view only once it differs from the defaults or came with parameters
  const firstUrl = useRef(true);
  useEffect(() => {
    const untouched = firstUrl.current && !hashParams(window.location.hash).toString();
    firstUrl.current = false;
    if (!untouched) replaceHashParams("map", { area, window: String(windowDays), layers: [...active].join(",") });
  }, [area, windowDays, active]);

  const load = useCallback(
    async (layer: DataLayerId, quiet = false) => {
      const key = `map.${layer}.${area}.${windowDays}`;
      const mine = (seq.current[layer] = (seq.current[layer] ?? 0) + 1);
      if (!quiet) setStates((s) => ({ ...s, [layer]: "loading" }));
      try {
        const got = await fetchLayer(layer, area, windowDays);
        const layerData: MapLayer = { ...got, features: Array.isArray(got.features) ? got.features : [], provenance: got.provenance ?? { datasetProvenance: "synthetic" } };
        if (seq.current[layer] !== mine) return;
        writeCached(user.username, key, layerData);
        setLoaded((l) => ({ ...l, [layer]: { layer: layerData, cachedAt: null } }));
        setStates((s) => ({ ...s, [layer]: "ready" }));
        if (layer === "incidents") {
          const ids = new Set(layerData.features.map((f) => String(f.properties.fir_id)));
          const before = knownIncidents.current;
          knownIncidents.current = ids;
          if (before && quiet) {
            const fresh = [...ids].filter((i) => !before.has(i)).length;
            if (fresh > 0 && Date.now() - lastAnnounce.current >= 60000) {
              lastAnnounce.current = Date.now();
              setAnnounce(t("map.new_incidents", { count: fresh }));
            }
          }
        }
      } catch (err) {
        if (seq.current[layer] !== mine) return;
        if (isSessionEnded(err)) {
          onSessionEnded();
          return;
        }
        const cached = readCached<MapLayer>(user.username, key);
        if (err instanceof NetworkError && cached) {
          setLoaded((l) => ({ ...l, [layer]: { layer: cached.data, cachedAt: cached.at } }));
          setStates((s) => ({ ...s, [layer]: "ready" }));
          return;
        }
        if (!quiet) setStates((s) => ({ ...s, [layer]: "error" }));
      }
    },
    [area, windowDays, user.username, onSessionEnded, t],
  );

  // (re)load every active data layer when the area / window / layer set changes
  useEffect(() => {
    knownIncidents.current = null;
    setLoaded({});
    for (const l of DATA_LAYERS) if (active.has(l)) void load(l);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area, windowDays]);

  const toggle = (id: LayerId) => {
    setActive((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else {
        next.add(id);
        if (id !== "boundaries" && !loaded[id as DataLayerId]) void load(id as DataLayerId);
      }
      return next;
    });
  };

  // live incidents: poll while visible and online
  useEffect(() => {
    if (!online || !active.has("incidents")) return undefined;
    const h = window.setInterval(() => {
      if (document.visibilityState === "visible") void load("incidents", true);
    }, POLL_MS);
    return () => window.clearInterval(h);
  }, [online, active, load]);

  const headName = useCallback((code: string) => crimeHeadName(code, heads, i18n.language), [heads, i18n.language]);

  const featuresOf = (l: DataLayerId): Feature[] => (active.has(l) ? loaded[l]?.layer.features ?? [] : []);
  const hotspots = [...featuresOf("hotspots_dbscan"), ...featuresOf("hotspots_kmeans")];
  const data = useMemo(
    () => ({ incidents: featuresOf("incidents"), heat: featuresOf("heatmap"), hotspots, grid: featuresOf("grid") }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loaded, active],
  );

  const stored: DataLayerId[] = ["heatmap", "hotspots_dbscan", "hotspots_kmeans", "grid"];
  const staleLayers = stored.filter((l) => active.has(l) && loaded[l]?.layer.provenance?.stale);
  const staleAt = staleLayers
    .map((l) => loaded[l]?.layer.provenance?.computedAt)
    .filter((x): x is string => !!x)
    .sort()[0];
  const cachedAts = DATA_LAYERS.filter((l) => active.has(l)).map((l) => loaded[l]?.cachedAt).filter((x): x is number => !!x);
  const computed: Partial<Record<LayerId, string>> = {};
  for (const l of stored) {
    const at = loaded[l]?.layer.provenance?.computedAt;
    if (at) computed[l] = formatTime(at, i18n.language);
  }
  const canRecompute = user.roles.some((r) => CONFIGURER_ROLES.includes(r));
  const recomputeBlocked = !online ? t("common.offline_action_disabled") : staleLayers.length > 0 ? t("map.recompute_unavailable") : null;
  const areaLabel = nodeName(areaNode, i18n.language, area);

  const recompute = async () => {
    const method = active.has("hotspots_kmeans") && !active.has("hotspots_dbscan") ? "KMEANS" : "DBSCAN";
    const layer: DataLayerId = method === "KMEANS" ? "hotspots_kmeans" : "hotspots_dbscan";
    setRecomputing(true);
    show(t("map.recompute_started"));
    try {
      const res = await computeHotspots({ areaPath: area, windowDays, method });
      setLoaded((l) => ({ ...l, [layer]: { layer: res, cachedAt: null } }));
      setActive((a) => new Set([...a, layer]));
      setStates((s) => ({ ...s, [layer]: "ready" }));
      show(t("map.recompute_done"));
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      show(err instanceof NetworkError ? t("common.network_error") : errorMessage((err as { code?: string }).code, "errors.internal_error"), "error");
    } finally {
      setRecomputing(false);
    }
  };

  const panel = (
    <div className="crime-map-panel__inner">
      <LayerToggleGroup active={active} states={states} onToggle={toggle} onRetry={(id) => id !== "boundaries" && void load(id as DataLayerId)} />
      <DataQualityPanel load={() => fetchDataQuality(area, windowDays)} initiallyOpen={initial.dq} />
      {canRecompute ? (
        <div className="crime-map-panel__recompute">
          <button type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={() => void recompute()} disabled={!!recomputeBlocked || recomputing} aria-describedby={recomputeBlocked ? "map-recompute-why" : undefined}>
            {t("map.recompute")}
          </button>
          {recomputeBlocked ? (
            <span id="map-recompute-why" className="fr-muted">
              {recomputeBlocked}
            </span>
          ) : null}
        </div>
      ) : null}
      <button type="button" className="kv-btn kv-btn--ghost fr-btn" aria-pressed={listView} onClick={() => setListView((v) => !v)}>
        {t("common.view_list")}
      </button>
      {wide ? <MapLegend active={active} computed={computed} /> : null}
    </div>
  );

  const incidentsLoaded = active.has("incidents") && states.incidents === "ready";
  const hotspotsLoaded = (active.has("hotspots_dbscan") && states.hotspots_dbscan === "ready") || (active.has("hotspots_kmeans") && states.hotspots_kmeans === "ready");

  return (
    <div className="crime-map-page">
      <div className="map-control-row">
        <SyntheticDataBadge />
        <HierarchyNodePicker
          label={t("map.area")}
          value={areaNode ?? { nodePath: area, level: "STATE", code: "", nameEn: area, nameTe: area }}
          under={null}
          onChange={(n) => {
            if (withinScope(n.nodePath, user.scopePaths)) setArea(n.nodePath);
            else show(t("errors.out_of_scope"), "error");
          }}
        />
        <TimeWindowSelect value={windowDays} onChange={setWindowDays} />
        {!wide ? (
          <button type="button" className="kv-btn kv-btn--secondary fr-btn" aria-expanded={panelOpen} aria-haspopup="dialog" onClick={() => setPanelOpen(true)}>
            {t("map.layers")}
          </button>
        ) : null}
      </div>
      {staleLayers.length > 0 && staleAt ? <StaleDataNotice kind="stale" time={formatTime(staleAt, i18n.language)} /> : null}
      {staleLayers.length > 0 && !staleAt ? <StaleDataNotice kind="stale" time={t("map.never_computed")} /> : null}
      {cachedAts.length > 0 ? <StaleDataNotice kind="offline" time={formatTime(Math.min(...cachedAts), i18n.language)} /> : null}
      {!online ? <p className="fr-muted map-live-paused">{t("map.live_paused")}</p> : null}
      <p className="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
      <div className="crime-map-layout">
        {wide ? <aside className="crime-map-panel">{panel}</aside> : null}
        <div className="crime-map">
          <MapCanvas regionLabel={t("map.region_label", { area: areaLabel })} data={data} visible={active} bbox={areaNode?.bbox ?? null} reducedMotion={reducedMotion} onPick={setPicked} />
          <div className="map-overlay-chips">
            {incidentsLoaded && data.incidents.length === 0 ? <span className="map-overlay-chip">{t("map.no_incidents")}</span> : null}
            {hotspotsLoaded && hotspots.length === 0 ? <span className="map-overlay-chip">{t("map.no_hotspots")}</span> : null}
          </div>
          {!wide ? (
            <div className="map-legend-overlay">
              <MapLegend active={active} computed={computed} defaultOpen={false} />
            </div>
          ) : null}
          <p className="map-attribution">{t("map.attribution")}</p>
        </div>
      </div>
      {listView ? <MapListView heading={t("map.list_heading", { area: areaLabel })} incidents={data.incidents} hotspots={hotspots} headName={headName} onOpen={setPicked} /> : null}
      {!wide && panelOpen ? (
        <Sheet title={t("map.layers")} onClose={() => setPanelOpen(false)}>
          {panel}
        </Sheet>
      ) : null}
      {picked ? <FeatureSheet feature={picked} headName={headName} onClose={() => setPicked(null)} /> : null}
      {toast}
    </div>
  );
}
