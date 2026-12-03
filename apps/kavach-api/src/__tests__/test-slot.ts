// LLD FR-004 AM-004-4: throwaway test containers are named and port-mapped from a hash of this checkout's path (no
// environment variable), so parallel git worktrees never clobber each other's test containers. Same path → same
// names and ports (a re-run replaces its own containers); containers are always removed with their volumes.
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../../../..");
const digest = createHash("sha256").update(REPO_ROOT).digest();

/** 8 hex chars identifying this worktree. */
export const WORKTREE_ID = digest.subarray(0, 4).toString("hex");
/** 0..899, spreads the host ports of different worktrees. */
const SLOT = digest.readUInt32BE(4) % 900;

export const TEST_DB_CONTAINER = `kv-kavach-api-test-${WORKTREE_ID}`;
export const TEST_DB_PORT = 58000 + SLOT; // 58000..58899
export const TEST_KAFKA_CONTAINER = `kv-kafka-test-${WORKTREE_ID}`;
export const TEST_KAFKA_PORT = 59000 + SLOT; // 59000..59899
