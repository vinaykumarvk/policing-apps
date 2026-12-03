/**
 * TC-028 helper (lld/FR-010-tests.md "2 000 FIRs ingested through FR-009 into the analytics store"): drives the REAL
 * FR-009 path without Kafka — the cctns-simulator REST server (buildServer, in-process on 127.0.0.1:<ephemeral>, login
 * cctns_sim_api), the CCTNS connector (OAuth client credentials, getFir) and the kavach-api event processor
 * (createEventProcessor: enrich + fir_event + fir_accused_event + consumed_event in one transaction, login
 * kavach_worker). One synthetic cctns.fir.v1 message per FIR (the lowest N fir_ids).
 *
 *   CCTNS_SIM_DATABASE_URL=<cctns_sim_api url> KAVACH_WORKER_DATABASE_URL=<kavach_worker url> \
 *     npx tsx services/analytics/tests/helpers/fr009_ingest.ts <count>
 * stdout: one JSON line {stored, deadLettered, duplicates, firIds:[...]}. The OAuth secret is generated per run.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type net from "node:net";
import pg from "pg";
import { CctnsConnector } from "@puda/api-integrations";
import { buildServer } from "../../../../apps/cctns-simulator/src/server";
import { hashSecret } from "../../../../apps/cctns-simulator/src/oauth/client-store";
import { parseFaultConfig } from "../../../../apps/cctns-simulator/src/faults";
import { createEventProcessor } from "../../../../apps/kavach-api/src/events/fir-consumer";
import { noopAlertHook } from "../../../../apps/kavach-api/src/events/alert-hook";

async function main(): Promise<void> {
  const count = Number(process.argv[2] ?? "2000");
  const simUrl = process.env.CCTNS_SIM_DATABASE_URL;
  const workerUrl = process.env.KAVACH_WORKER_DATABASE_URL;
  if (!simUrl || !workerUrl) throw new Error("CCTNS_SIM_DATABASE_URL and KAVACH_WORKER_DATABASE_URL are required");
  const secret = randomBytes(24).toString("hex");
  const app = await buildServer({
    config: {
      databaseUrl: simUrl,
      tokenSecret: randomBytes(32).toString("hex"),
      tokenTtlSeconds: 900,
      clients: [{ client_id: "kavach-connector", client_secret_hash: await hashSecret(secret), scopes: ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"] }],
      faults: parseFaultConfig({}),
      port: 0,
      shutdownTimeoutMs: 1000,
    },
    logger: false,
    activeCacheTtlMs: 0,
    rateLimitMax: 1_000_000,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as net.AddressInfo).port;
  const connector = new CctnsConnector({ baseUrl: `http://127.0.0.1:${port}/cctns/v1`, clientId: "kavach-connector", clientSecret: secret, mode: "simulator" });
  const sim = new pg.Client({ connectionString: simUrl });
  await sim.connect();
  const firs = (await sim.query("SELECT fir_id, record_version, ps_cd, fir_reg_num FROM cctns.t_fir_registration ORDER BY fir_id LIMIT $1", [count])).rows;
  await sim.end();
  const pool = new pg.Pool({ connectionString: workerUrl, max: 4 });
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const processor = createEventProcessor({ pool, connector, dlqProducer: { send: async () => [] } as never, alertHook: noopAlertHook, log: silent, maxAttempts: 2, retryDelay: () => 10 });
  const out = { stored: 0, deadLettered: 0, duplicates: 0, firIds: [] as number[] };
  let seq = 1;
  for (const f of firs) {
    const now = new Date().toISOString();
    const event = {
      schema: "cctns.fir.v1", event_id: randomUUID(), event_key: `${f.fir_id}:${f.record_version}`, fir_id: Number(f.fir_id),
      record_version: Number(f.record_version), change_seq: seq++, change_type: "INSERT", fir_reg_num: f.fir_reg_num, ps_cd: f.ps_cd,
      changed_at: now, source: { connector: "cctns", mode: "simulator" }, produced_at: now,
    };
    const r = await processor.process({ partition: 0, offset: String(seq), key: event.event_key, value: JSON.stringify(event) });
    if (r === "STORED") {
      out.stored++;
      out.firIds.push(Number(f.fir_id));
    } else if (r === "DEAD_LETTERED") out.deadLettered++;
    else out.duplicates++;
  }
  await pool.end();
  await app.close();
  process.stdout.write(JSON.stringify(out) + "\n");
}

main().then(
  () => process.exit(0),
  (e) => {
    process.stderr.write(`fr009_ingest failed: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
