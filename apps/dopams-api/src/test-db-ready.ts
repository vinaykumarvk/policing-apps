/**
 * Test-only: whether the test database is reachable and seeded.
 *
 * Probed once by src/test-global-setup.ts (vitest globalSetup) and read here with
 * inject(), so it is known when vitest *collects* tests. The old pattern
 * (`let dbReady` set in beforeAll + `it.skipIf(!dbReady)`) was evaluated before
 * beforeAll ran, so every DB-backed test always skipped.
 */
import { inject } from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    dbReady: boolean;
  }
}

export const DB_READY: boolean = inject("dbReady") ?? false;
