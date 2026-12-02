/**
 * Generator orchestration (LLD FR-002 §5): argument validation, pipeline order (§5.3), run identity (§5.2),
 * canonical TSV output + MANIFEST.sha256 (§5.11) and the plan sidecar used by TC-023/024/025.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { plantBackground } from "./background";
import { calibrationReport, renderCard, CalibrationReport } from "./card";
import { GenParams, Ctx, makeCtx, plantCareers } from "./careers";
import { fmtDate, fmtTs, Profile } from "./calendar";
import { plantAnomalies, plantHotspots, AnomalyPlan, HotspotPlan } from "./planting";
import { buildRecords, runIdOf, Table, RecordStats } from "./records";

export { PlanTooDenseError, PlantedExceedsReferenceError } from "./background";

export interface GenOptions {
  seed: number;
  firs: number;
  profile: Profile;
  overrides?: Partial<GenParams>;
}

export class ArgError extends Error {}

/** CLI validation (§5.1): exit 2 with `ERROR: <flag>: <rule>`. */
export function parseArgs(argv: string[]): GenOptions & { dryRun: boolean; out: string | null } {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const seedS = get("--seed");
  const firsS = get("--firs");
  const profile = get("--profile");
  if (seedS === undefined || !/^[0-9]+$/.test(seedS) || Number(seedS) > 2147483647) throw new ArgError("ERROR: --seed: integer 0..2147483647 required");
  if (firsS === undefined || !/^[0-9]+$/.test(firsS) || Number(firsS) < 1000 || Number(firsS) > 2000000) throw new ArgError("ERROR: --firs: integer 1000..2000000 required");
  if (profile !== "train" && profile !== "holdout") throw new ArgError("ERROR: --profile: train|holdout required");
  const dryRun = argv.includes("--dry-run");
  const out = get("--out") ?? null;
  if (dryRun && !out) throw new ArgError("ERROR: --out: required with --dry-run");
  return { seed: Number(seedS), firs: Number(firsS), profile, dryRun, out };
}

/** Serialise like PostgreSQL jsonb text output: keys by (length, bytes), ", " and ": " separators. */
export function pgJsonb(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "[" + v.map(pgJsonb).join(", ") + "]";
  if (typeof v === "object") {
    const keys = Object.keys(v as object).sort((a, b) => {
      const la = Buffer.byteLength(a);
      const lb = Buffer.byteLength(b);
      return la - lb || Buffer.compare(Buffer.from(a), Buffer.from(b));
    });
    return "{" + keys.map((k) => JSON.stringify(k) + ": " + pgJsonb((v as Record<string, unknown>)[k])).join(", ") + "}";
  }
  return JSON.stringify(v);
}

/** JSON with recursively sorted keys (the `params` value sent to the database). */
export function sortedJson(v: unknown): string {
  const norm = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(norm) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, norm((x as Record<string, unknown>)[k])])) : x;
  return JSON.stringify(norm(v));
}

export interface PlanExport {
  run_id: string;
  profile: Profile;
  seed: number;
  firs: number;
  params: Record<string, unknown>;
  period_firs: { min_non_prior_reg_dt: string; max_non_prior_reg_dt: string };
  hotspots: { n: number; crime_head_cd: string; centre_lat: number; centre_long: number; radius_m: number; active_from: string; active_to: string; ps_cd: string; fir_ids: number[] }[];
  anomalies: { ps_cd: string; crime_head_cd: string; week_start: string; lambda: number; spike: number; fir_ids: number[] }[];
  counts: Record<string, number>;
}

export interface GenResult {
  ctx: Ctx;
  runId: string;
  params: Record<string, unknown>;
  tables: Table[];
  stats: RecordStats;
  card: string;
  cal: CalibrationReport;
  hotspots: HotspotPlan[];
  anomalies: AnomalyPlan[];
  plan: PlanExport;
  summary: { repeat_offenders: number; hotspots: number; anomalies: number };
}

/** Pipeline §5.3 (order fixed). Throws PlanTooDenseError when N_bg < 0.2 N. */
export function generate(opts: GenOptions): GenResult {
  const ctx = makeCtx(opts.seed, opts.profile, opts.firs, opts.overrides ?? {});
  const careers = plantCareers(ctx);
  const hotspots = plantHotspots(ctx);
  const anomalies = plantAnomalies(ctx);
  const bg = plantBackground(ctx);
  const runId = runIdOf(opts.seed, opts.profile);
  const rec = buildRecords(ctx, runId, hotspots, anomalies, null);
  const params: Record<string, unknown> = {
    ...ctx.params,
    seed: opts.seed,
    firs: opts.firs,
    profile: opts.profile,
    node: process.versions.node.split(".")[0],
    generator_version: "1",
    planted_volume_scale: ctx.volumeScale,
    counts: {
      careers: careers.careers,
      repeat_offenders: rec.stats.repeatOffenders,
      co_accused: careers.coAccused,
      prior_before_period: careers.priorBeforePeriod,
      hotspots: hotspots.length,
      anomaly_cells: anomalies.length,
      planted_firs: bg.planted,
      background_firs: bg.background,
    },
  };
  const cal = calibrationReport(ctx, rec.stats);
  const card = renderCard({
    ctx,
    runId,
    stats: rec.stats,
    planted: { repeatOffenders: rec.stats.repeatOffenders, hotspots: hotspots.length, anomalies: anomalies.length, careers: careers.careers, coAccused: careers.coAccused, plantedFirs: bg.planted, backgroundFirs: bg.background, priorBeforePeriod: careers.priorBeforePeriod },
    cal,
  });
  const runTable = rec.tables.find((t) => t.schema === "cctns_truth" && t.name === "generator_run") as Table;
  runTable.rows = [[runId, String(opts.seed), opts.profile, pgJsonb(params), card]];
  const idOf = (o: number) => rec.stats.firIdByOrder.get(o) as number;
  const plan: PlanExport = {
    run_id: runId,
    profile: opts.profile,
    seed: opts.seed,
    firs: opts.firs,
    params,
    period_firs: { min_non_prior_reg_dt: fmtTs(rec.stats.minNonPriorTs), max_non_prior_reg_dt: fmtTs(rec.stats.maxNonPriorTs) },
    hotspots: hotspots.map((h) => ({ n: h.n, crime_head_cd: h.top, centre_lat: h.centreLat, centre_long: h.centreLong, radius_m: h.radiusM, active_from: fmtDate(h.activeFromDay), active_to: fmtDate(h.activeToDay), ps_cd: ctx.m.stations[h.station].ps_cd, fir_ids: h.firOrders.map(idOf) })),
    anomalies: anomalies.map((a) => ({ ps_cd: ctx.m.stations[a.st].ps_cd, crime_head_cd: a.top, week_start: fmtDate(a.weekStartDay), lambda: a.lambda, spike: a.spike, fir_ids: a.firOrders.map(idOf) })),
    counts: rec.stats.rowCounts,
  };
  return { ctx, runId, params, tables: rec.tables, stats: rec.stats, card, cal, hotspots, anomalies, plan, summary: { repeat_offenders: rec.stats.repeatOffenders, hotspots: hotspots.length, anomalies: anomalies.length } };
}

/** COPY text-format escaping. */
export function copyEscape(v: string | null): string {
  if (v === null) return "\\N";
  return v.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
}

export function tableTsv(t: Table): string {
  let s = "";
  for (const r of t.rows) s += r.map(copyEscape).join("\t") + "\n";
  return s;
}

export const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** Writes `<schema>.<table>.tsv` files + MANIFEST.sha256 (sorted by filename); returns the manifest text. */
export function writeCanonical(dir: string, files: { file: string; content: string }[]): string {
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (const f of [...files].sort((a, b) => (a.file < b.file ? -1 : 1))) {
    writeFileSync(path.join(dir, f.file), f.content);
    lines.push(`${sha256(f.content)}  ${f.file}`);
  }
  const manifest = lines.join("\n") + "\n";
  writeFileSync(path.join(dir, "MANIFEST.sha256"), manifest);
  return manifest;
}

export function canonicalFiles(tables: Table[]): { file: string; content: string }[] {
  return tables.map((t) => ({ file: `${t.schema}.${t.name}.tsv`, content: tableTsv(t) }));
}
