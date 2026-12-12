import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { decodeTraces, OtlpError, protoFields, traceIdsFromProtobuf } from "../lib/otlp.mjs";
import { startOtlpReceiver } from "../lib/servers.mjs";

// A hand-rolled protobuf writer (same wire format an OTLP exporter produces).
function varint(n) {
  const out = [];
  let v = BigInt(n);
  while (v > 127n) {
    out.push(Number((v & 127n) | 128n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}
const tag = (f, w) => varint((f << 3) | w);
const ld = (f, buf) => Buffer.concat([tag(f, 2), varint(buf.length), buf]);
const fx64 = (f, big) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(big);
  return Buffer.concat([tag(f, 1), b]);
};
const fx32 = (f, n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return Buffer.concat([tag(f, 5), b]);
};

function span(traceHex) {
  return Buffer.concat([
    ld(1, Buffer.from(traceHex, "hex")),
    ld(2, Buffer.from("0102030405060708", "hex")),
    ld(5, Buffer.from("GET /x")),
    tag(6, 0), varint(2),
    fx64(7, 1_800_000_000_000_000_000n),
    fx64(8, 1_800_000_000_100_000_000n),
    fx32(12, 7),
  ]);
}
function request(traceHexes) {
  const resource = ld(1, ld(1, Buffer.concat([ld(1, Buffer.from("service.name")), ld(2, ld(1, Buffer.from("svc")))])));
  const scope = ld(1, ld(1, Buffer.from("scope")));
  const scopeSpans = ld(2, Buffer.concat([scope, ...traceHexes.map((t) => ld(2, span(t)))]));
  return ld(1, Buffer.concat([resource, scopeSpans, tag(3, 2), varint(0)]));
}

const T1 = "4bf92f3577b34da6a3ce929d0e0e4736";
const T2 = "00f067aa0ba902b700f067aa0ba902b7";

test("protobuf ExportTraceServiceRequest -> trace ids", () => {
  assert.deepEqual(traceIdsFromProtobuf(request([T1, T2])), [T1, T2]);
  assert.deepEqual(decodeTraces(request([T1]), "application/x-protobuf"), [T1]);
  assert.deepEqual(decodeTraces(Buffer.concat([request([T1]), request([T2])]), "application/x-protobuf"), [T1, T2]);
  assert.deepEqual(decodeTraces(Buffer.alloc(0), "application/x-protobuf"), []);
});

test("gzip-encoded bodies are accepted for both encodings", () => {
  assert.deepEqual(decodeTraces(gzipSync(request([T1])), "application/x-protobuf", "gzip"), [T1]);
  const json = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: T2 }] }] }] });
  assert.deepEqual(decodeTraces(gzipSync(Buffer.from(json)), "application/json; charset=utf-8", "gzip"), [T2]);
});

test("JSON: hex traceId, upper case normalised, base64 form tolerated", () => {
  const doc = {
    resourceSpans: [
      { resource: {}, scopeSpans: [{ scope: { name: "s" }, spans: [{ traceId: T1.toUpperCase(), spanId: "0102030405060708" }] }] },
      { scopeSpans: [{ spans: [{ traceId: Buffer.from(T2, "hex").toString("base64") }, { traceId: "nonsense" }] }] },
    ],
  };
  assert.deepEqual(decodeTraces(Buffer.from(JSON.stringify(doc)), "application/json"), [T1, T2]);
});

test("malformed bodies throw OtlpError", () => {
  assert.throws(() => decodeTraces(Buffer.from([0x0a, 0x05, 0x01]), "application/x-protobuf"), OtlpError);
  assert.throws(() => decodeTraces(Buffer.from("{"), "application/json"), OtlpError);
  assert.throws(() => decodeTraces(Buffer.from("x"), "text/plain"), OtlpError);
  assert.throws(() => decodeTraces(Buffer.from("x"), "application/json", "gzip"), OtlpError);
  assert.throws(() => [...protoFields(Buffer.from([0x0b]))], OtlpError, "group wire types are unsupported");
});

test("the receiver records trace ids from POST /v1/traces", async () => {
  const r = await startOtlpReceiver("127.0.0.1");
  try {
    const base = `http://127.0.0.1:${r.port}`;
    let res = await fetch(`${base}/v1/traces`, { method: "POST", headers: { "content-type": "application/x-protobuf" }, body: request([T1]) });
    assert.equal(res.status, 200);
    res = await fetch(`${base}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: T2 }] }] }] }) });
    assert.equal(res.status, 200);
    res = await fetch(`${base}/v1/traces`, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" });
    assert.equal(res.status, 400);
    assert.equal(await r.waitFor(T1, 1000), true);
    assert.equal(await r.waitFor(T2, 1000), true);
    assert.equal(await r.waitFor("ff".repeat(16), 300), false);
  } finally {
    await r.close();
  }
});
