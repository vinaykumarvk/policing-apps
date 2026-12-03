// LLD FR-009 tests TC-009-10..13 (cctns.fir.v1 schema, contract copy, partitioner D-9.3); AT-FR009-04 (unit part).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { buildFirEvent, eventKey, firPartitioner, validateDlqRecord, validateFirEvent } from "../connectors/cctns-event";
import type { CctnsChange } from "../connectors/cctns-connector";
import firSchema from "../connectors/schemas/cctns.fir.v1.json";
import dlqSchema from "../connectors/schemas/cctns.fir.v1.dlq.json";

const REPO = path.resolve(__dirname, "../../../..");
const change: CctnsChange = {
  change_seq: 880131,
  fir_id: 104233,
  ps_cd: "PS0412",
  fir_reg_num: "PS0412/2026/00311",
  record_version: 2,
  change_type: "UPDATE",
  changed_at: "2026-11-30T10:15:02.000Z",
};

describe("cctns.fir.v1 event", () => {
  it("TC-009-10: buildFirEvent validates; key, classification and source per contract", () => {
    const e = buildFirEvent(change, "simulator", new Date("2026-11-30T10:15:04Z"));
    const v = validateFirEvent(e);
    expect(v.ok).toBe(true);
    expect(e.event_key).toBe("104233:2");
    expect(eventKey(104233, 2)).toBe("104233:2");
    expect(e.data_classification).toBe("synthetic");
    expect(e.source).toEqual({ connector: "cctns", mode: "simulator" });
    expect(e.schema).toBe("cctns.fir.v1");
    expect(e.produced_at).toBe("2026-11-30T10:15:04.000Z");
    expect(validateFirEvent(buildFirEvent({ ...change, fir_reg_num: null }, "real", new Date())).ok).toBe(true);
  });

  it("TC-009-11: schema files equal integration-map.yaml json_schema (deep-equal)", () => {
    const map = parse(readFileSync(path.join(REPO, "docs/spec/ap-kavach/contracts/integration-map.yaml"), "utf8")) as {
      integrations: Array<{ id: string; json_schema?: unknown }>;
    };
    const byId = (id: string) => map.integrations.find((i) => i.id === id)?.json_schema;
    expect(firSchema).toEqual(byId("INT-KAFKA-FIR"));
    expect(dlqSchema).toEqual(byId("INT-KAFKA-FIR-DLQ"));
  });

  it("TC-009-12: invalid events rejected (missing ps_cd, extra property, bad key, key not matching ids)", () => {
    const good = buildFirEvent(change, "simulator", new Date());
    const { ps_cd: _drop, ...noPs } = good;
    expect(validateFirEvent(noPs).ok).toBe(false);
    expect(validateFirEvent({ ...good, extra: 1 }).ok).toBe(false);
    expect(validateFirEvent({ ...good, event_key: "abc" }).ok).toBe(false);
    expect(validateFirEvent({ ...good, event_key: "104233:3" }).ok).toBe(false);
    expect(validateFirEvent({ fir_id: "x" }).ok).toBe(false);
    const bad = validateFirEvent({ ...good, change_type: "DELETE" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors).toMatch(/change_type/);
  });

  it("DLQ record schema", () => {
    const rec = {
      original_topic: "cctns.fir.v1",
      original_partition: 0,
      original_offset: "12",
      original_key: "",
      original_value: '{"fir_id": "x"}',
      error_code: "VALIDATION_ERROR",
      error_message: "schema",
      attempts: 1,
      failed_at: new Date().toISOString(),
    };
    expect(validateDlqRecord(rec)).toBe(true);
    expect(validateDlqRecord({ ...rec, attempts: 0 })).toBe(false);
    expect(validateDlqRecord({ ...rec, error_message: "x".repeat(2001) })).toBe(false);
  });

  it("TC-009-13: partitioner keeps all versions of a FIR on one partition and spreads fir_ids over all 3", () => {
    const partitionMetadata = [0, 1, 2].map((partitionId) => ({ partitionId, leader: 1, replicas: [1], isr: [1], partitionErrorCode: 0 }));
    const p = firPartitioner();
    const part = (key: string) => p({ topic: "cctns.fir.v1", partitionMetadata, message: { key, value: "x" } });
    const a = part("104233:1");
    expect(part("104233:2")).toBe(a);
    expect(part("104233:7")).toBe(a);
    expect(p({ topic: "cctns.fir.v1", partitionMetadata, message: { key: Buffer.from("104233:9"), value: "x" } })).toBe(a);
    const used = new Set<number>();
    for (let id = 1; id <= 1000; id++) used.add(part(`${id}:1`));
    expect([...used].sort()).toEqual([0, 1, 2]);
    // an explicit partition still wins (TC-009-31 relies on it)
    expect(p({ topic: "cctns.fir.v1", partitionMetadata, message: { key: "104233:1", value: "x", partition: (a + 1) % 3 } })).toBe((a + 1) % 3);
  });
});
