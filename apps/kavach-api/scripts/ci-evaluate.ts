/**
 * Deployed CI model gate (LLD FR-013 §9, D-10; AC-013-3; auth-matrix svc_ci).
 *   npx tsx apps/kavach-api/scripts/ci-evaluate.ts --base-url <kavach-api URL> [--model-version <uuid> ...] [--poll-ms 15000]
 * Credential: KAVACH_CI_TOKEN (env only; sent as `Authorization: Bearer`, never printed).
 * Versions: every --model-version given; otherwise GET /api/v1/evaluation/models (svc_ci allowed, AUTH-KAV-EVAL-001 v2 /
 * amendment A-5) → each CANDIDATE plus the serving (newest) APPROVED version per model_name, type ≠ LLM_ROUTE.
 * For each: POST /api/v1/evaluation/runs, then GET /api/v1/evaluation/runs/{id} every 15 s until not RUNNING (at most
 * EVALUATION_RUN_TIMEOUT_S, default 3600). Exit codes as LLD §5.1: 0 every run COMPLETED + passed; 1 at least one
 * COMPLETED with passed = false (none FAILED/ABORTED); 2 at least one FAILED / ABORTED / in progress / not finished;
 * 3 configuration or usage error, or nothing to evaluate. Each non-pass prints a GitHub `::error` line; the last line
 * is a JSON summary.
 */
import { evaluationRunTimeoutS } from "../src/evaluation/watchdog-job";

interface Run { evalRunId: string; status: string; passed: boolean | null; metrics?: Array<{ metric: string; seriesKey: string; value: number; threshold: number | null; passed: boolean | null }> }
interface Version { modelVersionId: string; modelName: string; version: string; modelType: string; status: string; createdAt: string }

function args(argv: string[]) {
  const versions: string[] = [];
  let baseUrl = "";
  let pollMs = 15_000;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base-url") baseUrl = argv[++i] ?? "";
    else if (argv[i] === "--model-version") versions.push(argv[++i] ?? "");
    else if (argv[i] === "--poll-ms") pollMs = Number(argv[++i]);
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), versions, pollMs };
}

export function exitCodeOf(results: Array<{ status: string; passed: boolean | null }>): number {
  if (results.length === 0) return 3;
  if (results.some((r) => r.status !== "COMPLETED")) return 2;
  if (results.some((r) => r.passed !== true)) return 1;
  return 0;
}

/** CANDIDATEs + the newest APPROVED of each model_name, LLM routes excluded. */
export function selectVersions(items: Version[]): Version[] {
  const out = items.filter((v) => v.modelType !== "LLM_ROUTE" && v.status === "CANDIDATE");
  const approved = new Map<string, Version>();
  for (const v of items.filter((x) => x.modelType !== "LLM_ROUTE" && x.status === "APPROVED")) {
    const cur = approved.get(v.modelName);
    if (!cur || Date.parse(v.createdAt) > Date.parse(cur.createdAt)) approved.set(v.modelName, v);
  }
  return [...out, ...approved.values()];
}

export async function runGate(opts: { baseUrl: string; token: string; versions: string[]; pollMs: number; timeoutS: number; fetchImpl?: typeof fetch; log?: (s: string) => void }): Promise<number> {
  const f = opts.fetchImpl ?? fetch;
  const log = opts.log ?? ((s: string) => console.log(s));
  const headers = { authorization: `Bearer ${opts.token}`, "content-type": "application/json" };
  let ids = opts.versions;
  const names = new Map<string, string>();
  if (ids.length === 0) {
    const r = await f(`${opts.baseUrl}/api/v1/evaluation/models`, { headers });
    if (!r.ok) {
      log(`::error title=EVALUATION_FAILED::cannot list model versions (HTTP ${r.status})`);
      return 3;
    }
    const sel = selectVersions(((await r.json()) as { items: Version[] }).items);
    for (const v of sel) names.set(v.modelVersionId, `${v.modelName} ${v.version}`);
    ids = sel.map((v) => v.modelVersionId);
  }
  if (ids.length === 0) {
    log("::error title=EVALUATION_FAILED::nothing to evaluate");
    return 3;
  }
  const results: Array<{ modelVersionId: string; evalRunId: string | null; status: string; passed: boolean | null }> = [];
  for (const id of ids) {
    const label = names.get(id) ?? id;
    const start = await f(`${opts.baseUrl}/api/v1/evaluation/runs`, { method: "POST", headers, body: JSON.stringify({ modelVersionId: id }) });
    if (start.status !== 202) {
      const e = (await start.json().catch(() => ({}))) as { error?: string };
      log(`::error title=EVALUATION_FAILED::${label} start refused: ${start.status} ${e.error ?? ""}`.trim());
      results.push({ modelVersionId: id, evalRunId: null, status: e.error === "EVALUATION_RUN_IN_PROGRESS" ? "SKIPPED_IN_PROGRESS" : "NOT_STARTED", passed: null });
      continue;
    }
    let run = (await start.json()) as Run;
    const deadline = Date.now() + opts.timeoutS * 1000;
    while (run.status === "RUNNING" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, opts.pollMs));
      const g = await f(`${opts.baseUrl}/api/v1/evaluation/runs/${run.evalRunId}`, { headers });
      if (g.ok) run = (await g.json()) as Run;
    }
    results.push({ modelVersionId: id, evalRunId: run.evalRunId, status: run.status, passed: run.passed });
    if (run.status === "COMPLETED" && run.passed === false) {
      for (const m of (run.metrics ?? []).filter((x) => x.passed === false)) {
        log(`::error title=MODEL_BELOW_THRESHOLD::${label} ${m.metric}${m.seriesKey !== "ALL" ? `[${m.seriesKey}]` : ""} ${m.value} vs ${m.threshold}`);
      }
      if (!(run.metrics ?? []).some((x) => x.passed === false)) log(`::error title=MODEL_BELOW_THRESHOLD::${label} run ${run.evalRunId} not passed`);
    } else if (run.status !== "COMPLETED") {
      log(`::error title=EVALUATION_FAILED::${label} run ${run.evalRunId} ${run.status}`);
    }
  }
  const exit = exitCodeOf(results);
  log(JSON.stringify({ runs: results, exit }));
  return exit;
}

async function main(): Promise<number> {
  const a = args(process.argv.slice(2));
  const token = process.env.KAVACH_CI_TOKEN;
  if (!a.baseUrl || !/^https?:\/\//.test(a.baseUrl) || !token || !(a.pollMs > 0) || a.versions.some((v) => !/^[0-9a-f-]{36}$/i.test(v))) {
    console.error("usage: ci-evaluate.ts --base-url <http(s) URL> [--model-version <uuid> ...]  (KAVACH_CI_TOKEN in the environment)");
    return 3;
  }
  let timeoutS: number;
  try {
    timeoutS = evaluationRunTimeoutS();
  } catch (e) {
    console.error((e as Error).message);
    return 3;
  }
  return runGate({ baseUrl: a.baseUrl, token, versions: a.versions, pollMs: a.pollMs, timeoutS });
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`[ci-evaluate] FAILED ${(e as Error).message}`);
      process.exit(3);
    },
  );
}
