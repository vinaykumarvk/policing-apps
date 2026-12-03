// Kafka for the FR-009 suites (TS-FR009-INT-01/02/03). KAFKA_BROKERS (the test compose broker, KRaft, auto-create off)
// when exported; otherwise a fresh throwaway broker `kv-kafka-test-<worktree hash>` on a per-worktree 127.0.0.1 port with the compose settings.
// Safety: local docker engine and loopback brokers only.
import { execFileSync, spawnSync } from "node:child_process";
import { Kafka, logLevel } from "kafkajs";
import { TEST_KAFKA_CONTAINER, TEST_KAFKA_PORT } from "../test-slot";

// AM-004-4: per-worktree name and port (test-slot.ts), no environment variable.
export const OWN_KAFKA = { name: TEST_KAFKA_CONTAINER, port: TEST_KAFKA_PORT, image: "apache/kafka:3.8.1" } as const;
let ownStarted = false;

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function isLoopback(broker: string): boolean {
  const host = broker.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export async function brokerReachable(brokers: string, timeoutMs = 3000): Promise<boolean> {
  const kafka = new Kafka({ clientId: "kavach-test-probe", brokers: brokers.split(","), connectionTimeout: 2000, retry: { retries: 0 }, logLevel: logLevel.NOTHING });
  const admin = kafka.admin();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      (async () => {
        await admin.connect();
        await admin.describeCluster();
        return true;
      })().catch(() => false),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    await admin.disconnect().catch(() => undefined);
  }
}

/** Container that publishes the broker's host port (for pause/unpause in TC-009-41), or null. */
export function containerForBroker(brokers: string): string | null {
  const port = brokers.split(",")[0].match(/:(\d+)$/)?.[1];
  if (!port) return null;
  try {
    const lines = docker(["ps", "--format", "{{.Names}}\t{{.Ports}}"]).split("\n");
    const hit = lines.find((l) => new RegExp(`(^|[\\s,])(127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::\\]|::):${port}->`).test(l.split("\t")[1] ?? ""));
    return hit ? hit.split("\t")[0] : null;
  } catch {
    return null;
  }
}

async function waitReachable(brokers: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await brokerReachable(brokers)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Kafka at ${brokers} not reachable`);
}

export async function ensureKafka(exported: string | undefined): Promise<{ brokers: string; container: string | null }> {
  if (exported && exported.trim()) {
    const brokers = exported.trim();
    if (!brokers.split(",").every(isLoopback)) throw new Error("KAFKA_BROKERS must be a local (loopback) test broker");
    await waitReachable(brokers, 60_000);
    return { brokers, container: containerForBroker(brokers) };
  }
  if (spawnSync("docker", ["version"], { stdio: "ignore" }).status !== 0) throw new Error("no docker engine");
  removeOwnKafka(true);
  docker([
    "run", "-d", "--name", OWN_KAFKA.name, "-p", `127.0.0.1:${OWN_KAFKA.port}:9092`,
    "-e", "KAFKA_NODE_ID=1", "-e", "KAFKA_PROCESS_ROLES=broker,controller",
    "-e", "KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093",
    "-e", `KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://localhost:${OWN_KAFKA.port}`,
    "-e", "KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER",
    "-e", "KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT",
    "-e", "KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093",
    "-e", "KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1", "-e", "KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1",
    "-e", "KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1", "-e", "KAFKA_AUTO_CREATE_TOPICS_ENABLE=false",
    OWN_KAFKA.image,
  ]);
  ownStarted = true;
  const brokers = `localhost:${OWN_KAFKA.port}`;
  await waitReachable(brokers, 120_000);
  return { brokers, container: OWN_KAFKA.name };
}

export function removeOwnKafka(force = false): void {
  if (!ownStarted && !force) return;
  try {
    if (docker(["ps", "-a", "--format", "{{.Names}}"]).split("\n").includes(OWN_KAFKA.name)) docker(["rm", "-f", "-v", OWN_KAFKA.name]);
  } catch {
    // already gone
  }
  ownStarted = false;
}
