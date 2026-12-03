// SCR-005 data (LLD FR-011 §5; API-KAV-MAP-001..006). Every crime layer comes from kavach-api, scoped per user (ADR-K11);
// the only tile sources the map uses are the bundled PMTiles basemap and the Martin boundaries (mapStyle.ts).
import { apiFetch, qs, type Provenance } from "./client";

export interface Feature {
  type: "Feature";
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown>;
}

export interface MapLayer {
  type: "FeatureCollection";
  features: Feature[];
  provenance: Provenance;
  attribution?: string;
}

export interface DataQuality {
  counts: { OCCURRENCE: number; STATION: number; NONE: number };
  consumerLagSeconds?: number | null;
  dlqSize?: number | null;
  provenance?: Provenance;
}

export type StoredLayerId = "heatmap" | "hotspots_dbscan" | "hotspots_kmeans" | "grid";
export type DataLayerId = "incidents" | StoredLayerId;
export type LayerId = DataLayerId | "boundaries";
export const LAYER_IDS: readonly LayerId[] = ["incidents", "heatmap", "hotspots_dbscan", "hotspots_kmeans", "grid", "boundaries"];

export function fetchIncidents(areaPath: string): Promise<MapLayer> {
  return apiFetch<MapLayer>(`/v1/map/incidents${qs({ areaPath })}`);
}

export function fetchLayer(layer: DataLayerId, areaPath: string, windowDays: number): Promise<MapLayer> {
  if (layer === "incidents") return fetchIncidents(areaPath);
  if (layer === "heatmap") return apiFetch<MapLayer>(`/v1/map/heatmap${qs({ areaPath, windowDays })}`);
  if (layer === "grid") return apiFetch<MapLayer>(`/v1/map/grid-counts${qs({ areaPath, windowDays, cell: "H3_8" })}`);
  const method = layer === "hotspots_kmeans" ? "KMEANS" : "DBSCAN";
  return apiFetch<MapLayer>(`/v1/map/hotspots${qs({ areaPath, windowDays, method })}`);
}

export function fetchDataQuality(areaPath: string, windowDays: number): Promise<DataQuality> {
  return apiFetch<DataQuality>(`/v1/map/data-quality${qs({ areaPath, windowDays })}`);
}

export function computeHotspots(body: { areaPath: string; windowDays: number; method: "DBSCAN" | "KMEANS" }): Promise<MapLayer> {
  return apiFetch<MapLayer>("/v1/map/hotspots/compute", { method: "POST", body: JSON.stringify(body) });
}
