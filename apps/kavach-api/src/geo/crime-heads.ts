// Crime-head master (LLD FR-011 §4 "crime-heads.ts", §8.1, Q-008; API-KAV-CFG-002). cctns.m_crime_head is read through
// the read-only query login (CCTNS_QUERY_DATABASE_URL) under SET LOCAL ROLE kavach_query in a READ ONLY transaction
// (masters carry no RLS, so no bind_scope), cached KAVACH_DICTIONARY_TTL_SECONDS. A DB error with a cached copy serves
// the stale copy; without one → CctnsDbUnavailable (503 CCTNS_DB_UNAVAILABLE).
import type { Pool } from "pg";

export const HEAD_FORMAT = /^[A-Z]{3}(_[A-Z0-9]{1,4})?$/;

export interface CrimeHead {
  code: string;
  nameEn: string;
  nameTe: string;
  parentCode: string | null;
}

export class CctnsDbUnavailable extends Error {
  constructor() {
    super("CCTNS database unavailable");
    this.name = "CctnsDbUnavailable";
  }
}

export type CrimeHeadSource = () => Promise<CrimeHead[]>;

/** The production source: the CCTNS query pool, read-only, as kavach_query. */
export function cctnsCrimeHeadSource(queryPool: Pool): CrimeHeadSource {
  return async () => {
    const c = await queryPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET TRANSACTION READ ONLY");
      await c.query("SET LOCAL ROLE kavach_query");
      const r = await c.query("SELECT crime_head_cd, crime_head_en, crime_head_te, parent_cd FROM cctns.m_crime_head ORDER BY crime_head_cd");
      await c.query("COMMIT");
      return r.rows.map((x: { crime_head_cd: string; crime_head_en: string; crime_head_te: string; parent_cd: string | null }) => ({
        code: x.crime_head_cd,
        nameEn: x.crime_head_en,
        nameTe: x.crime_head_te,
        parentCode: x.parent_cd ?? null,
      }));
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  };
}

export interface CrimeHeadService {
  /** throws CctnsDbUnavailable when the source fails and nothing is cached */
  list(): Promise<{ items: CrimeHead[]; stale: boolean }>;
  /** known code (cache available) → true/false; no cache and source down → null (format check only) */
  isKnown(code: string): Promise<boolean | null>;
}

export function createCrimeHeadService(source: CrimeHeadSource, ttlSeconds: number, now: () => number = Date.now): CrimeHeadService {
  let cache: { at: number; items: CrimeHead[]; codes: Set<string> } | null = null;
  let inflight: Promise<CrimeHead[]> | null = null;

  async function list(): Promise<{ items: CrimeHead[]; stale: boolean }> {
    if (cache && now() - cache.at < ttlSeconds * 1000) return { items: cache.items, stale: false };
    try {
      inflight ??= source().finally(() => {
        inflight = null;
      });
      const items = await inflight;
      cache = { at: now(), items, codes: new Set(items.map((i) => i.code)) };
      return { items, stale: false };
    } catch {
      if (cache) return { items: cache.items, stale: true };
      throw new CctnsDbUnavailable();
    }
  }

  return {
    list,
    async isKnown(code) {
      try {
        await list();
      } catch {
        return null;
      }
      return cache ? cache.codes.has(code) : null;
    },
  };
}

/** D-8 SQL predicate: a code matches an FIR when it equals the head or its top-level head. */
export function headMatchSql(col: string, param: string): string {
  return `(${col} = ${param} OR split_part(${col}, '_', 1) = ${param})`;
}
