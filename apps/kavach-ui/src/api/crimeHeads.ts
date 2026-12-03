// Crime-head master (LLD FR-011 §8.1, API-KAV-CFG-002; UX Q-008): code, en/te names, parent. Cached per page load.
import { apiFetch } from "./client";

export interface CrimeHead {
  code: string;
  nameEn: string;
  nameTe: string;
  parentCode?: string | null;
}

let cache: Promise<CrimeHead[]> | null = null;

export function fetchCrimeHeads(): Promise<CrimeHead[]> {
  if (!cache) {
    cache = apiFetch<{ items: CrimeHead[] }>("/v1/kavach/crime-heads").then(
      (r) => (Array.isArray(r.items) ? r.items : []),
      (e) => {
        cache = null;
        throw e;
      },
    );
  }
  return cache;
}

export function crimeHeadName(code: string | null | undefined, heads: readonly CrimeHead[], lang: string): string {
  if (!code) return "";
  const h = heads.find((x) => x.code === code);
  if (!h) return code;
  return lang === "te" ? h.nameTe || h.nameEn : h.nameEn;
}
