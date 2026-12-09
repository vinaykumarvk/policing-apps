/** vitest setupFiles: install the run-time platform test key (PLATFORM_TOKEN_PUBLIC_KEYS) before any app is built. */
import { beforeAll } from "vitest";
import { ensureTestPlatformKey } from "@puda/api-core";

beforeAll(async () => {
  await ensureTestPlatformKey();
});
