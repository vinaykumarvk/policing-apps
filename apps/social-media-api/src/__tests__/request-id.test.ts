// ADR-006 D-P2-7: the app adopts the edge's X-Request-Id (^[A-Za-z0-9-]{8,64}$, else a generated id) and echoes
// X-Request-Id = request.id on every reply, 404s and 401s included (api-core requestIdOptions + registerRequestIdEcho).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestApp } from "../test-helpers";

const VALID = "0123456789abcdef0123456789abcdef";
const ID_SHAPE = /^[A-Za-z0-9-]{8,64}$/;
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildTestApp();
});
afterAll(async () => {
  await app.close();
});

describe("D-P2-7 correlation id", () => {
  it("a valid inbound X-Request-Id is echoed (health, 401 and 404 replies)", async () => {
    for (const url of ["/health", "/api/v1/alerts", "/api/v1/no-such-route"]) {
      const r = await app.inject({ method: "GET", url, headers: { "x-request-id": VALID } });
      expect(r.headers["x-request-id"], url).toBe(VALID);
    }
  });

  it("an invalid or absent id is replaced by a generated one, fresh per request", async () => {
    const bad = await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": "<script>x</script>" } });
    expect(bad.headers["x-request-id"]).toMatch(ID_SHAPE);
    const a = (await app.inject({ method: "GET", url: "/health" })).headers["x-request-id"];
    const b = (await app.inject({ method: "GET", url: "/health" })).headers["x-request-id"];
    expect(a).toMatch(ID_SHAPE);
    expect(a).not.toBe(b);
  });
});
