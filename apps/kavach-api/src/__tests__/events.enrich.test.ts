// FR-009 enrichment rules — pure unit tests: TC-009-24..28 (§0.6 geo/time rule; §5 row 5), TC-009-44 (job registry
// with a stub pool), D-9.5/LLD FR-010 D-5 accused facts, retry classification, envelope-consumer dead letters.
// (checkConnectorInProcess moved to case-fir with the poller: apps/case-fir-api/src/__tests__/health.test.ts.)
import { describe, expect, it } from "vitest";
import { memoryTransport } from "@puda/api-core";
import type { CctnsFirDetail } from "@puda/api-integrations";
import { CctnsHttpError } from "@puda/api-integrations";
import { accusedFacts, buildFirEventRow, istToUtc, resolveGeo } from "../events/enrich";
import { classify, EnrichmentError } from "../events/errors";
import { noopAlertHook } from "../events/alert-hook";
import { createFirEventConsumer } from "../events/fir-consumer";
import { createJobRegistry } from "../worker/job-registry";
import { overall } from "../health/readiness";
import { firEnvelopeOf } from "./helpers/events";

function detail(over: Partial<CctnsFirDetail["fir"]> = {}, station: Partial<CctnsFirDetail["station"]> = {}): CctnsFirDetail {
  return {
    fir: {
      fir_id: 104233,
      fir_reg_num: "28130001/2026/00001",
      ps_cd: "28130001",
      fir_reg_dt: "2026-11-30T15:45:00",
      occ_from_dt: null,
      occ_lat: null,
      occ_long: null,
      occ_geo_prec_cd: "S",
      record_version: 2,
      ...over,
    },
    station: { ps_cd: "28130001", ps_lat: 16.3, ps_long: 80.4, ...station },
    crime_details: { crime_head_cd: "BOD_MUR", weapon_used: null },
    persons: [],
  };
}

describe("geo rule (§0.6)", () => {
  it("TC-009-24: 'O' with occurrence coordinates in AP → OCCURRENCE, occurrence point", () => {
    const g = resolveGeo(detail({ occ_geo_prec_cd: "O", occ_lat: 16.5062, occ_long: 80.648 }).fir, detail().station);
    expect(g).toMatchObject({ geo_precision: "OCCURRENCE", lat: 16.5062, lon: 80.648 });
  });
  it("TC-009-25: 'S', no occurrence; station 16.3/80.4 → STATION, station point", () => {
    const d = detail({ occ_geo_prec_cd: "S" });
    expect(resolveGeo(d.fir, d.station)).toMatchObject({ geo_precision: "STATION", lat: 16.3, lon: 80.4, occurrenceFallback: false });
  });
  it("TC-009-26: no occurrence, station coordinates null → NONE, lon/lat null (stored, data-quality outcome)", () => {
    const d = detail({ occ_geo_prec_cd: "N" }, { ps_lat: null, ps_long: null });
    expect(resolveGeo(d.fir, d.station)).toMatchObject({ geo_precision: "NONE", lat: null, lon: null });
    const row = buildFirEventRow(d, { node_path: "ap.x" });
    expect(row.geo_precision).toBe("NONE");
  });
  it("TC-009-27: 'O' but 28.6/77.2 (outside AP) → STATION with the GEO_OCCURRENCE_FALLBACK flag", () => {
    const d = detail({ occ_geo_prec_cd: "O", occ_lat: 28.6, occ_long: 77.2 });
    expect(resolveGeo(d.fir, d.station)).toMatchObject({ geo_precision: "STATION", lat: 16.3, lon: 80.4, occurrenceFallback: true });
  });
});

describe("time rule", () => {
  it("TC-009-28: IST local → UTC; other shapes throw", () => {
    expect(istToUtc("2026-11-30T15:45:00").toISOString()).toBe("2026-11-30T10:15:00.000Z");
    expect(istToUtc("2026-01-01T00:10:00.250").toISOString()).toBe("2025-12-31T18:40:00.250Z");
    expect(() => istToUtc("2026-11-30 15:45")).toThrow();
    expect(() => istToUtc("2026-11-30T15:45:00+05:30")).toThrow();
    expect(() => istToUtc("2026-02-30T10:00:00")).toThrow();
  });
  it("buildFirEventRow uses the FETCHED record_version (D-9.5); crime details missing → retryable EVENT_ENRICHMENT_FAILED", () => {
    const row = buildFirEventRow(detail({ occ_from_dt: "2026-03-10T01:30:00" }), { node_path: "ap.a.b" });
    expect(row).toMatchObject({ fir_id: 104233, record_version: 2, crime_head_cd: "BOD_MUR", node_path: "ap.a.b" });
    expect(row.occurred_at_utc?.toISOString()).toBe("2026-03-09T20:00:00.000Z");
    const d = detail();
    d.crime_details = null;
    try {
      buildFirEventRow(d, { node_path: "ap" });
      throw new Error("expected");
    } catch (e) {
      expect(e).toBeInstanceOf(EnrichmentError);
      expect(e).toMatchObject({ code: "EVENT_ENRICHMENT_FAILED", reason: "CRIME_DETAILS_MISSING", retryable: true });
    }
  });
});

describe("accused facts (LLD FR-010 D-5)", () => {
  it("one fact per ACC person, co-accused count, weapon and night flags (IST 22..05)", () => {
    const d = detail({ occ_from_dt: "2026-11-29T23:30:00" });
    d.crime_details = { crime_head_cd: "BOD_MUR", weapon_used: " knife " };
    d.persons = [
      { person_id: 1, gender_cd: "M", age_yrs: 31, role_cd: "ACC" },
      { person_id: 2, gender_cd: null, age_yrs: null, role_cd: "ACC" },
      { person_id: 3, gender_cd: "F", age_yrs: 50, role_cd: "COMP" },
    ];
    const a = accusedFacts(d);
    expect(a.weaponFlag).toBe(true);
    expect(a.nightFlag).toBe(true);
    expect(a.persons).toEqual([
      { person_ref: "1", age_yrs: 31, gender_cd: "M", co_accused_count: 1 },
      { person_ref: "2", age_yrs: null, gender_cd: "U", co_accused_count: 1 },
    ]);
    expect(accusedFacts(detail({ fir_reg_dt: "2026-11-30T12:00:00" })).nightFlag).toBe(false);
    expect(accusedFacts(detail({ fir_reg_dt: "2026-11-30T05:59:00" })).nightFlag).toBe(true);
  });
});

describe("retry classification (§5.3 steps 5-6)", () => {
  it("404 non-retryable CCTNS_NOT_FOUND; 503 retryable CCTNS code; pg 08xxx / 40001 / 40P01 / 57P01 / 53300 retryable; others not", () => {
    expect(classify(new CctnsHttpError(404, "CCTNS_NOT_FOUND", "x"))).toMatchObject({ retryable: false, code: "CCTNS_NOT_FOUND" });
    expect(classify(new CctnsHttpError(503, "CCTNS_UNAVAILABLE", "x"))).toMatchObject({ retryable: true, code: "CCTNS_UNAVAILABLE" });
    expect(classify(new CctnsHttpError(500, "INTERNAL_ERROR", "x"))).toMatchObject({ retryable: true, code: "EVENT_ENRICHMENT_FAILED" });
    for (const code of ["08006", "40001", "40P01", "57P01", "53300"]) expect(classify(Object.assign(new Error("x"), { code })).retryable).toBe(true);
    expect(classify(Object.assign(new Error("x"), { code: "23505" })).retryable).toBe(false);
    expect(classify(new EnrichmentError("EVENT_ENRICHMENT_FAILED", "STATION_NOT_MAPPED", false))).toMatchObject({ retryable: false, message: "STATION_NOT_MAPPED" });
  });
});

describe("envelope consumer dead letters (ADR-006 D-P4-2; api-core consumer base)", () => {
  // stub database: the event is never consumed before, no stored version, the station is not mapped
  function stubPool(queries: string[]) {
    const client = {
      async query(text: string) {
        queries.push(text.trim().split(/\s+/).slice(0, 3).join(" "));
        if (/INSERT INTO "kavach"\.event_consumed/.test(text)) return { rows: [], rowCount: 1 };
        if (/max\(record_version\)/.test(text)) return { rows: [{ v: null }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    return { connect: async () => client } as never;
  }
  const envelope = () =>
    firEnvelopeOf({ change_seq: 1, fir_id: 4242, ps_cd: "28130001", fir_reg_num: null, record_version: 1, change_type: "INSERT", changed_at: "2026-12-03T10:00:00Z" });
  const detail4242 = () => detail({ ps_cd: "28130001", record_version: 1 } as Partial<CctnsFirDetail["fir"]>);

  it("non-retryable (STATION_NOT_MAPPED) → one attempt, DLQ error '<code>: <reason>', key fir_id; the transaction rolled back", async () => {
    const dlq = memoryTransport();
    const queries: string[] = [];
    const logs: Array<{ m: string; f?: Record<string, unknown> }> = [];
    const log = (m: string, f?: Record<string, unknown>) => void logs.push({ m, f });
    const c = createFirEventConsumer({ pool: stubPool(queries), connector: { getFir: async () => detail4242() }, dlq, alertHook: noopAlertHook, log: { info: log, warn: log, error: log }, retryDelay: () => 0 });
    const ev = envelope();
    expect(await c.process(JSON.stringify(ev))).toBe("DEAD_LETTERED");
    expect(dlq.published).toHaveLength(1);
    expect(dlq.published[0]).toMatchObject({ topic: "cctns.fir.v1.dlq", key: "4242", headers: { consumer: "kavach-fir", attempts: "1", error: "EVENT_ENRICHMENT_FAILED: STATION_NOT_MAPPED" } });
    expect(queries).toContain("ROLLBACK");
    expect(queries).not.toContain("COMMIT");
    expect(logs.some((l) => l.m === "EVENT_ENRICHMENT_FAILED" && l.f?.error_code === "EVENT_ENRICHMENT_FAILED" && l.f?.attempts === 1)).toBe(true);
    expect(logs.some((l) => l.m === "fir event retry")).toBe(false);
  });

  it("retryable (CCTNS 503) → maxAttempts attempts with the backoff, then DLQ with that attempt count", async () => {
    const dlq = memoryTransport();
    const delays: number[] = [];
    let calls = 0;
    const logs: string[] = [];
    const log = (m: string) => void logs.push(m);
    const c = createFirEventConsumer({
      pool: stubPool([]),
      connector: {
        getFir: async () => {
          calls++;
          throw new CctnsHttpError(503, "CCTNS_UNAVAILABLE", "down");
        },
      },
      dlq,
      alertHook: noopAlertHook,
      log: { info: log, warn: log, error: log },
      maxAttempts: 3,
      retryDelay: (i) => (delays.push(i), 0),
    });
    expect(await c.process(JSON.stringify(envelope()))).toBe("DEAD_LETTERED");
    expect(calls).toBe(3);
    expect(delays).toEqual([0, 1]);
    expect(dlq.published[0].headers).toMatchObject({ attempts: "3", error: "CCTNS_UNAVAILABLE: CCTNS HTTP 503 CCTNS_UNAVAILABLE" });
    expect(logs.filter((m) => m === "fir event retry")).toHaveLength(2);
  });
});

describe("readiness composition (§9)", () => {
  it("overall: db down is the only 503; any other down/degraded → degraded 200", () => {
    expect(overall({ db: "up", kafka: "up", fir_consumer: "up" })).toEqual({ status: "ok", http: 200 });
    expect(overall({ db: "up", kafka: "down", fir_consumer: "up" })).toEqual({ status: "degraded", http: 200 });
    expect(overall({ db: "down", kafka: "up", fir_consumer: "up" })).toEqual({ status: "down", http: 503 });
    expect(overall({ db: "up", kafka: "up", fir_consumer: "skipped" })).toEqual({ status: "ok", http: 200 });
  });
});

describe("job registry (D-S10)", () => {
  function stubPool(lockOk = () => true) {
    const client = {
      async query(text: string) {
        if (text.includes("pg_try_advisory_xact_lock")) return { rows: [{ ok: lockOk() }] };
        return { rows: [] };
      },
      release() {},
    };
    return { connect: async () => client } as never;
  }
  it("TC-009-44: a throwing job is logged and recorded, the other keeps running; overlapping tick skipped; duplicate name throws", async () => {
    const errors: string[] = [];
    const ac = new AbortController();
    const reg = createJobRegistry({ pool: stubPool(), log: { info: () => undefined, warn: () => undefined, error: (m, f) => void errors.push(`${m}:${f?.job}`) }, signal: ac.signal });
    let good = 0;
    let slowRuns = 0;
    reg.register({ name: "bad", intervalMs: 50, runOnStart: true, run: async () => Promise.reject(new Error("boom")) });
    reg.register({ name: "good", intervalMs: 50, runOnStart: true, run: async () => void good++ });
    reg.register({ name: "slow", intervalMs: 20, runOnStart: true, run: () => new Promise<void>((r) => setTimeout(() => (slowRuns++, r()), 120)) });
    expect(() => reg.register({ name: "good", intervalMs: 50, run: async () => undefined })).toThrow(/already registered/);
    reg.start();
    await new Promise((r) => setTimeout(r, 400));
    ac.abort();
    await reg.stop();
    const st = reg.status();
    expect(st.bad.lastError).toBe("boom");
    expect(errors).toContain("worker job failed:bad");
    expect(good).toBeGreaterThanOrEqual(4);
    expect(st.good.lastError).toBeNull();
    expect(st.slow.skipped).toBeGreaterThan(0); // ticks during a running run are skipped
    expect(slowRuns).toBeLessThanOrEqual(4);
  });
  it("lock not obtained → the run is skipped (another replica runs it)", async () => {
    const ac = new AbortController();
    const reg = createJobRegistry({ pool: stubPool(() => false), log: { info: () => undefined, warn: () => undefined, error: () => undefined }, signal: ac.signal });
    let n = 0;
    reg.register({ name: "j", intervalMs: 30, runOnStart: true, run: async () => void n++ });
    reg.start();
    await new Promise((r) => setTimeout(r, 150));
    await reg.stop();
    expect(n).toBe(0);
    expect(reg.status().j.skipped).toBeGreaterThan(0);
  });
});
