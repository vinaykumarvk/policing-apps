import { logError, logInfo, logWarn } from "@puda/api-core";
import { buildRaiseApp } from "./app";
import { canRewriteAudit } from "./audit";
import { loadConfig } from "./config";
import { pollFeed, repeat } from "./intake/intake";
import { makePacks } from "./investigation/pack";
import { askPending, rescoreOutdated } from "./risk/store";
import { applyRetention } from "./retention";
import { readRoads } from "./routing/roads";
import { createRaiseLlm, startReading } from "./understanding/ai";
import { createRaisePool, plaintextInProduction } from "./db";
import { endSilent, listen, newListening } from "./speech/listen";
import { createTranscriber } from "./speech/transcribe";
import { startWatches } from "./vehicle/watch";

async function main(): Promise<void> {
  const config = loadConfig();
  if (plaintextInProduction(config.databaseUrl)) logWarn("DATABASE_SSL=false: the raise112 database connection does not use TLS");
  const pool = createRaisePool(config.databaseUrl);
  pool.on("error", (e) => logError("database pool error", { error: e.message }));
  if (process.env.NODE_ENV === "production" && (await canRewriteAudit(pool))) {
    throw new Error("RAISE112_DATABASE_URL can rewrite the audit trail; serve with a login that is only a member of raise112_runtime, and migrate with RAISE112_MIGRATOR_DATABASE_URL");
  }
  const roads = readRoads(config.roadsFile); // without its map the service does not start: routes and units would silently be missing
  logInfo("road map read", { as_of: roads.asOf });
  // real callers are never sent to the speech service: only the simulator's
  const speechKey = config.intake?.demo ? (process.env.GEMINI_API_KEY ?? "").trim() : "";
  const app = await buildRaiseApp({ pool, speech: !!speechKey, sources: config.sources, demo: config.intake?.demo ? config.intake.feed : undefined, roads, live: true });
  if (Object.keys(config.sources).length === 0) logWarn("RAISE112_SOURCES_BASE_URL is not set: nearby crime is not known");
  await app.listen({ port: config.port, host: "0.0.0.0" });
  logInfo("raise112-api started", { port: config.port });
  const stops: (() => Promise<void>)[] = [];
  const reading = new Set<Promise<void>>();
  const listening = newListening();
  if (config.intake) {
    const llm = createRaiseLlm(pool);
    const ai = await llm.isLlmAvailable();
    const intake = { ...config.intake, ai };
    logInfo("112 feed reader started", { mode: intake.feed.mode, area: intake.area, ai });
    stops.push(repeat("112 feed", async () => {
      const r = await pollFeed(pool, intake);
      return { status: r.status, more: r.taken > 0 };
    }, 500, 5000)); // with the AI's 1 s or so, a reading is on screen within 3 s (AC-03-1)
    if (ai) stops.push(repeat("call understanding", async () => ({ status: "ok", more: (await startReading(pool, llm, reading)) > 0 }), 200, 5000));
    if (speechKey) {
      const o = { ...intake, transcribe: createTranscriber({ key: speechKey, model: process.env.GEMINI_SPEECH_MODEL, pool }) };
      stops.push(repeat("spoken calls", async () => ({ status: await listen(pool, o, listening), more: false }), 300, 2000));
    }
    if (config.intake.demo) stops.push(repeat("spoken calls gone silent", async () => (await endSilent(pool), { status: "ok", more: false }), 5000, 5000));
  } else logWarn("RAISE112_FEED_BASE_URL is not set: no calls will arrive");
  stops.push(repeat("asking the sources", async () => ({ status: "ok", more: (await askPending(pool, config.sources)) > 0 }), 200, 5000));
  stops.push(repeat("investigation packs", async () => ({ status: "ok", more: (await makePacks(pool, config.sources, roads)) > 0 }), 1000, 5000));
  const watching = new Set<Promise<void>>();
  stops.push(repeat("watched vehicles", async () => (await startWatches(pool, config.sources, watching), { status: "ok", more: false }), 300, 1000));
  stops.push(repeat("new score rules", async () => ({ status: "ok", more: (await rescoreOutdated(pool)) > 0 }), 5000, 5000));
  stops.push(repeat("retention", async () => ({ status: "ok", more: (await applyRetention(pool)) > 0 }), 3_600_000, 60_000));
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await app.close().catch(() => undefined);
    await Promise.all(stops.map((s) => s())).catch(() => undefined);
    await Promise.all([...watching, ...reading, ...listening.now.values()]);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((e) => {
  console.error(`FATAL: raise112-api failed to start: ${(e as Error).message}`);
  process.exit(1);
});
