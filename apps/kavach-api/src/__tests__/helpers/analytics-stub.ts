// Stub services/analytics on 127.0.0.1:<ephemeral> (lld/FR-010-tests.md TC-039..TC-042 "stub analytics"; TS-AN-AUTH-01).
// Records every request (method, path, authorization header, JSON body); the answer is programmable per test.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubHit {
  method: string;
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown> | null;
}
export type StubAnswer = { status: number; body: unknown } | "hang" | "close";

export interface AnalyticsStub {
  url: string;
  hits: StubHit[];
  answer: (hit: StubHit) => StubAnswer;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

export async function startAnalyticsStub(): Promise<AnalyticsStub> {
  const stub = { hits: [] as StubHit[], answer: (() => ({ status: 200, body: {} })) as AnalyticsStub["answer"] } as AnalyticsStub;
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer(async (req, res) => {
    const hit: StubHit = { method: req.method ?? "", path: req.url ?? "", authorization: req.headers.authorization, body: await readBody(req) };
    stub.hits.push(hit);
    const a = stub.answer(hit);
    if (a === "hang") return; // never answers (timeout path)
    if (a === "close") {
      req.socket.destroy();
      return;
    }
    res.writeHead(a.status, { "content-type": "application/json" });
    res.end(JSON.stringify(a.body));
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stub.close = () =>
    new Promise<void>((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    });
  return stub;
}
