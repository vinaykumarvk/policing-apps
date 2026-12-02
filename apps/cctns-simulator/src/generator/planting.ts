/**
 * Hotspots (stream `hotspots`) and anomalous station-weeks (stream `anomalies`) — LLD FR-002 §5.3 steps 5–6.
 */
import { Alias } from "./alias";
import { DAY } from "./calendar";
import { Ctx, addFir, leafInTop, timeOfDay } from "./careers";
import { TOP_HEADS, kmToLat, kmToLong } from "./masters";
import { stream } from "./prng";

export interface HotspotPlan {
  n: number;
  distIdx: number;
  top: string;
  centreLat: number; // rounded to 6 dp (as stored)
  centreLong: number;
  radiusM: number;
  startWeek: number;
  durationWeeks: number;
  activeFromDay: number;
  activeToDay: number;
  station: number; // district station nearest to the centre (FIRs registered there)
  firOrders: number[];
}
export interface AnomalyPlan {
  st: number;
  top: string;
  week: number;
  weekStartDay: number;
  lambda: number;
  spike: number;
  firOrders: number[];
}

const HOT_HEADS = ["PRP", "BOD", "CAW"];
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Planar metres between two points (same conversion as §4.2). */
export function metresBetween(lat1: number, long1: number, lat2: number, long2: number): number {
  const dy = (lat2 - lat1) * 110.574;
  const dx = (long2 - long1) * 111.32 * Math.cos((lat1 * Math.PI) / 180);
  return Math.sqrt(dx * dx + dy * dy) * 1000;
}

export function plantHotspots(ctx: Ctx): HotspotPlan[] {
  const rng = stream(ctx.seed, ctx.profile, "hotspots");
  const p = ctx.params;
  const tops = TOP_HEADS as readonly string[];
  const out: HotspotPlan[] = [];
  const W = ctx.weeks.length;
  let n = 0;
  ctx.m.districts.forEach((_, di) => {
    const withCoords = ctx.m.stationsByDist[di].filter((i) => ctx.m.stations[i].lat !== null);
    const alias = new Alias(withCoords.map((i) => ctx.m.stations[i].weight));
    for (let h = 0; h < p.hotspots_per_district; h++) {
      const top = HOT_HEADS[h % HOT_HEADS.length];
      const s0 = ctx.m.stations[withCoords[alias.draw(rng)]];
      const cLat = r6((s0.lat as number) + kmToLat(rng.normal(0, 1)));
      const cLong = r6((s0.long as number) + kmToLong(rng.normal(0, 1), s0.lat as number));
      const radiusM = rng.int(p.hotspot_radius_m[0], p.hotspot_radius_m[1]);
      const dur = Math.min(W, rng.int(p.hotspot_duration_weeks[0], p.hotspot_duration_weeks[1]));
      const startWeek = rng.int(0, W - dur);
      let nearest = withCoords[0];
      let best = Infinity;
      for (const i of withCoords) {
        const s = ctx.m.stations[i];
        const dm = metresBetween(cLat, cLong, s.lat as number, s.long as number);
        if (dm < best) {
          best = dm;
          nearest = i;
        }
      }
      const hp: HotspotPlan = {
        n: n++,
        distIdx: di,
        top,
        centreLat: cLat,
        centreLong: cLong,
        radiusM,
        startWeek,
        durationWeeks: dur,
        activeFromDay: ctx.weeks[startWeek].startDay,
        activeToDay: ctx.weeks[startWeek + dur - 1].startDay + 6,
        station: nearest,
        firOrders: [],
      };
      const t = tops.indexOf(top);
      for (let w = startWeek; w < startWeek + dur; w++) {
        const wk = ctx.weeks[w];
        const k = rng.poisson(p.hotspot_intensity_per_week * ctx.volumeScale);
        for (let j = 0; j < k; j++) {
          const leaf = leafInTop(ctx, rng, t);
          const day = wk.startDay + rng.int(0, wk.days - 1);
          const ts = day * DAY + timeOfDay(ctx, rng, "profile");
          let dx = 0;
          let dy = 0;
          for (let tries = 0; tries < 1000; tries++) {
            dx = rng.normal(0, radiusM / 2);
            dy = rng.normal(0, radiusM / 2);
            if (Math.sqrt(dx * dx + dy * dy) <= radiusM) break;
          }
          const occ = { lat: cLat + kmToLat(dy / 1000), long: cLong + kmToLong(dx / 1000, cLat) };
          const f = addFir(ctx, { kind: "hotspot", ts, st: nearest, leaf, accused: [], occ, hotspot: hp.n });
          hp.firOrders.push(f.order);
        }
      }
      out.push(hp);
    }
  });
  return out;
}

/** λ(s,h,w) of §5.3 step 3 (uses N, not N_bg). */
export function lambdaOf(ctx: Ctx, st: number, top: number, week: number): number {
  const s = ctx.m.stations[st];
  return ctx.N * ctx.params.level_multiplier * s.p * ctx.topShareByDist[s.distIdx][top] * ctx.weekSeasonDays[week];
}

export function plantAnomalies(ctx: Ctx): AnomalyPlan[] {
  const rng = stream(ctx.seed, ctx.profile, "anomalies");
  const p = ctx.params;
  const tops = TOP_HEADS as readonly string[];
  const rate = p.anomaly_rate * ctx.volumeScale;
  const out: AnomalyPlan[] = [];
  for (let st = 0; st < ctx.m.stations.length; st++) {
    for (let t = 0; t < tops.length; t++) {
      for (let w = p.anomaly_min_week_index; w < ctx.weeks.length; w++) {
        // AM-002-6 (LLD FR-002 §12): cells per head in proportion to the calibrated head mix p(h|d); the mean
        // rate over the heads stays anomaly_rate (× the AM-002-3 small-N scale)
        const s = ctx.m.stations[st];
        if (!rng.bern(rate * tops.length * ctx.topShareByDist[s.distIdx][t])) continue;
        const lambda = lambdaOf(ctx, st, t, w);
        const spike = Math.max(p.anomaly_spike_min, Math.ceil(p.anomaly_spike_k * Math.sqrt(lambda)));
        const wk = ctx.weeks[w];
        const ap: AnomalyPlan = { st, top: tops[t], week: w, weekStartDay: wk.startDay, lambda, spike, firOrders: [] };
        for (let j = 0; j < spike; j++) {
          const leaf = leafInTop(ctx, rng, t);
          const day = wk.startDay + rng.int(0, wk.days - 1);
          const ts = day * DAY + timeOfDay(ctx, rng, "profile");
          ap.firOrders.push(addFir(ctx, { kind: "anomaly", ts, st, leaf, accused: [] }).order);
        }
        out.push(ap);
      }
    }
  }
  return out;
}
