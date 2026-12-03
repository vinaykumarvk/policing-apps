// Test-only worker entry for TC-009-40: the real startWorker (src/worker.ts) with an alert hook that announces itself
// and then sleeps inside the store transaction, so the test can SIGKILL the process while the DB transaction is open
// and before the Kafka offset is committed. Never used outside the test suite.
import { loadConfig } from "../../config";
import { startWorker } from "../../worker";

const sleepMs = Number(process.env.TEST_HOOK_SLEEP_MS || "10000");

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  await startWorker(config, {
    httpLogger: false,
    alertHook: {
      async onFirEvent(_client, row) {
        process.stdout.write(`HOOK_ENTERED ${row.fir_id}:${row.record_version}\n`);
        await new Promise((r) => setTimeout(r, sleepMs));
      },
    },
  });
}

main().catch((e) => {
  console.error(`FATAL: ${(e as Error).message}`);
  process.exit(1);
});
