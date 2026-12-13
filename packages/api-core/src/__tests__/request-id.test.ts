// ADR-006 D-P2-7: the edge's X-Request-Id becomes request.id when it matches ^[A-Za-z0-9-]{8,64}$, otherwise a fresh id
// is generated; every reply (404s and errors included) carries X-Request-Id = request.id; logs carry it as reqId.
import Fastify from "fastify";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createApp } from "../app-builder";
import { correlateNodeRequest, genRequestId, isValidRequestId, registerRequestIdEcho, requestIdOptions } from "../request-id";

const VALID = "0123456789abcdef0123456789abcdef";
const INVALID = ["short", "has space in it 123", "x".repeat(65), "<script>alert(1)</script>", "a;b=c-1234567", "abc_defgh1", ""];
const ID_SHAPE = /^[A-Za-z0-9-]{8,64}$/;

function bareApp(logger: boolean | { stream: Writable } = false) {
  const app = Fastify({ logger, ...requestIdOptions });
  registerRequestIdEcho(app);
  app.get("/id", async (request) => ({ id: request.id }));
  app.get("/boom", async () => {
    throw new Error("boom");
  });
  return app;
}

const base = {
  apiTitle: "t",
  apiDescription: "t",
  authMiddleware: { register: () => {} } as any,
  auditLogger: { register: () => {} } as any,
  dbQueryFn: async () => ({ rows: [] }),
  logWarnFn: () => {},
  compression: false,
  swaggerUi: false,
  domainRoutes: async (app: any) => {
    app.get("/api/v1/id", async (request: any) => ({ id: request.id }));
  },
};

describe("request id helpers", () => {
  it("isValidRequestId follows ^[A-Za-z0-9-]{8,64}$", () => {
    expect(isValidRequestId(VALID)).toBe(true);
    expect(isValidRequestId("a".repeat(8))).toBe(true);
    expect(isValidRequestId("a".repeat(64))).toBe(true);
    for (const bad of [...INVALID, "a".repeat(7), undefined, 42]) expect(isValidRequestId(bad), String(bad)).toBe(false);
  });

  it("genRequestId adopts a valid header (first of a repeated header) and otherwise generates", () => {
    expect(genRequestId({ headers: { "x-request-id": VALID } })).toBe(VALID);
    expect(genRequestId({ headers: { "x-request-id": [VALID, "other-12345"] } as any })).toBe(VALID);
    const fresh = genRequestId({ headers: {} });
    expect(fresh).toMatch(ID_SHAPE);
    expect(genRequestId({ headers: {} })).not.toBe(fresh);
  });

  it("requestIdOptions never lets Fastify adopt a raw header unchecked", () => {
    expect(requestIdOptions.requestIdHeader).toBe(false);
    expect(requestIdOptions.requestIdLogLabel).toBe("reqId");
    expect(requestIdOptions.genReqId).toBe(genRequestId);
  });
});

describe("requestIdOptions + registerRequestIdEcho on a Fastify app", () => {
  it("a valid inbound X-Request-Id becomes request.id and is echoed", async () => {
    const app = bareApp();
    const r = await app.inject({ method: "GET", url: "/id", headers: { "x-request-id": VALID } });
    expect(r.json().id).toBe(VALID);
    expect(r.headers["x-request-id"]).toBe(VALID);
    await app.close();
  });

  it("an invalid inbound id is replaced and the replacement is echoed", async () => {
    const app = bareApp();
    for (const bad of INVALID) {
      const r = await app.inject({ method: "GET", url: "/id", headers: { "x-request-id": bad } });
      expect(r.json().id, bad).not.toBe(bad);
      expect(r.json().id, bad).toMatch(ID_SHAPE);
      expect(r.headers["x-request-id"], bad).toBe(r.json().id);
    }
    await app.close();
  });

  it("an absent id gets a fresh id per request", async () => {
    const app = bareApp();
    const a = (await app.inject({ method: "GET", url: "/id" })).json().id;
    const b = (await app.inject({ method: "GET", url: "/id" })).json().id;
    expect(a).toMatch(ID_SHAPE);
    expect(b).toMatch(ID_SHAPE);
    expect(a).not.toBe(b);
    await app.close();
  });

  it("404 and 500 replies carry X-Request-Id too", async () => {
    const app = bareApp();
    const notFound = await app.inject({ method: "GET", url: "/nope", headers: { "x-request-id": VALID } });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.headers["x-request-id"]).toBe(VALID);
    const boom = await app.inject({ method: "GET", url: "/boom" });
    expect(boom.statusCode).toBe(500);
    expect(boom.headers["x-request-id"]).toMatch(ID_SHAPE);
    await app.close();
  });

  it("request logs carry the id as reqId", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const app = bareApp({ stream });
    await app.inject({ method: "GET", url: "/id", headers: { "x-request-id": VALID } });
    await app.close();
    const logged = lines.map((l) => JSON.parse(l) as { reqId?: string });
    expect(logged.some((l) => l.reqId === VALID)).toBe(true);
  });
});

describe("X-Correlation-Id (ADR-006 D-P7-1)", () => {
  const CORR = "kitcorr-0123456789abcdef01234567";

  it("genRequestId: X-Request-Id first, then a valid X-Correlation-Id, then a fresh id", () => {
    expect(genRequestId({ headers: { "x-correlation-id": CORR } })).toBe(CORR);
    expect(genRequestId({ headers: { "x-request-id": VALID, "x-correlation-id": CORR } })).toBe(VALID);
    expect(genRequestId({ headers: { "x-request-id": "bad id", "x-correlation-id": CORR } })).toBe(CORR);
    for (const bad of INVALID) {
      const id = genRequestId({ headers: { "x-correlation-id": bad } });
      expect(id, bad).not.toBe(bad);
      expect(id, bad).toMatch(ID_SHAPE);
    }
  });

  it("a valid inbound X-Correlation-Id becomes request.id; replies echo X-Correlation-Id and X-Request-Id", async () => {
    const app = bareApp();
    const r = await app.inject({ method: "GET", url: "/id", headers: { "x-correlation-id": CORR } });
    expect(r.json().id).toBe(CORR);
    expect(r.headers["x-correlation-id"]).toBe(CORR);
    expect(r.headers["x-request-id"]).toBe(CORR);
    await app.close();
  });

  it("404, 500 and generated ids echo X-Correlation-Id = X-Request-Id", async () => {
    const app = bareApp();
    for (const [url, status] of [["/nope", 404], ["/boom", 500], ["/id", 200]] as const) {
      const r = await app.inject({ method: "GET", url });
      expect(r.statusCode).toBe(status);
      expect(r.headers["x-correlation-id"]).toMatch(ID_SHAPE);
      expect(r.headers["x-correlation-id"]).toBe(r.headers["x-request-id"]);
    }
    await app.close();
  });

  it("createApp echoes X-Correlation-Id on routes, /health and 404s", async () => {
    const app = await createApp(base, false);
    for (const url of ["/api/v1/id", "/health", "/api/v1/missing"]) {
      const r = await app.inject({ method: "GET", url, headers: { "x-correlation-id": CORR } });
      expect(r.headers["x-correlation-id"], url).toBe(CORR);
      expect(r.headers["x-request-id"], url).toBe(CORR);
    }
    await app.close();
  });

  it("correlateNodeRequest applies the same contract on node:http (platform-api)", () => {
    const set: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => { set[k] = v; } } as any;
    expect(correlateNodeRequest({ headers: { "x-correlation-id": CORR } }, res)).toBe(CORR);
    expect(set).toEqual({ "X-Request-Id": CORR, "X-Correlation-Id": CORR });
  });
});

describe("api-core createApp applies the request id contract (kavach-api uses createApp)", () => {
  it("adopts a valid id, replaces an invalid one, and echoes on routes, /health and 404s", async () => {
    const app = await createApp(base, false);
    let r = await app.inject({ method: "GET", url: "/api/v1/id", headers: { "x-request-id": VALID } });
    expect(r.json().id).toBe(VALID);
    expect(r.headers["x-request-id"]).toBe(VALID);
    r = await app.inject({ method: "GET", url: "/api/v1/id", headers: { "x-request-id": "<script>alert(1)</script>" } });
    expect(r.json().id).toMatch(ID_SHAPE);
    expect(r.headers["x-request-id"]).toBe(r.json().id);
    r = await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": VALID } });
    expect(r.headers["x-request-id"]).toBe(VALID);
    r = await app.inject({ method: "GET", url: "/api/v1/missing" });
    expect(r.statusCode).toBe(404);
    expect(r.headers["x-request-id"]).toMatch(ID_SHAPE);
    await app.close();
  });

  it("fastifyOptions (e.g. trustProxy, ajv) still pass through next to the request id options", async () => {
    const app = await createApp(
      {
        ...base,
        domainRoutes: async (a: any) => {
          a.get("/api/v1/ip", async (request: any) => ({ id: request.id, ip: request.ip }));
        },
        fastifyOptions: { trustProxy: true, ajv: { customOptions: { removeAdditional: false } } },
      },
      false,
    );
    const r = await app.inject({ method: "GET", url: "/api/v1/ip", headers: { "x-request-id": VALID, "x-forwarded-for": "203.0.113.7" } });
    expect(r.headers["x-request-id"]).toBe(VALID);
    expect(r.json()).toEqual({ id: VALID, ip: "203.0.113.7" });
    await app.close();
  });
});
