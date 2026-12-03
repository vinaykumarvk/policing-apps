// cctns.fir.v1 event builder, schema validation and partitioner (LLD FR-009 §4.3, D-9.3; INT-KAFKA-FIR, INT-KAFKA-FIR-DLQ).
// The two JSON schemas are verbatim copies of integration-map.yaml `json_schema` (asserted by cctns-event.test.ts).
// Validation: Ajv 2020-12, strict, ajv-formats (date-time, uuid) — DEP-NPM-AJV-RUNTIME (dependency-register A-3).
import { randomUUID } from "node:crypto";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { Partitioners, type ICustomPartitioner } from "kafkajs";
import firSchema from "./schemas/cctns.fir.v1.json";
import dlqSchema from "./schemas/cctns.fir.v1.dlq.json";
import type { CctnsChange } from "./cctns-connector";
import type { ConnectorMode } from "./types";

export const FIR_TOPIC = "cctns.fir.v1";
export const FIR_DLQ_TOPIC = "cctns.fir.v1.dlq";
export const FIR_EVENT_HEADERS = { "content-type": "application/json", schema: "cctns.fir.v1", producer: "cctns-connector" } as const;

export interface FirEventV1 {
  schema: "cctns.fir.v1";
  event_id: string;
  event_key: string;
  fir_id: number;
  record_version: number;
  change_seq: number;
  change_type: "INSERT" | "UPDATE";
  fir_reg_num?: string | null;
  ps_cd: string;
  changed_at: string;
  source: { connector: "cctns"; mode: ConnectorMode };
  produced_at: string;
  data_classification?: "synthetic";
}

export interface FirDlqRecord {
  original_topic: "cctns.fir.v1";
  original_partition: number;
  original_offset: string;
  original_key: string;
  original_value: string;
  error_code: string;
  error_message: string;
  attempts: number;
  failed_at: string;
}

const ajv = new Ajv2020({ allErrors: false, strict: true, allowUnionTypes: true });
addFormats(ajv, ["date-time", "uuid"]);
const validateFir = ajv.compile<FirEventV1>(firSchema);
const validateDlq = ajv.compile<FirDlqRecord>(dlqSchema);

export function eventKey(firId: number, recordVersion: number): string {
  return `${firId}:${recordVersion}`;
}

/** One thin event per committed FIR version (fields per LLD FR-009 §4.3). */
export function buildFirEvent(c: CctnsChange, mode: ConnectorMode, producedAt: Date): FirEventV1 {
  return {
    schema: "cctns.fir.v1",
    event_id: randomUUID(),
    event_key: eventKey(c.fir_id, c.record_version),
    fir_id: c.fir_id,
    record_version: c.record_version,
    change_seq: c.change_seq,
    change_type: c.change_type,
    fir_reg_num: c.fir_reg_num ?? null,
    ps_cd: c.ps_cd,
    changed_at: c.changed_at,
    source: { connector: "cctns", mode },
    produced_at: producedAt.toISOString(),
    data_classification: "synthetic",
  };
}

export function validateFirEvent(v: unknown): { ok: true; event: FirEventV1 } | { ok: false; errors: string } {
  if (validateFir(v)) {
    // the key must also be the event's own fir_id:record_version
    if (v.event_key !== eventKey(v.fir_id, v.record_version)) return { ok: false, errors: "/event_key must equal <fir_id>:<record_version>" };
    return { ok: true, event: v };
  }
  return { ok: false, errors: ajv.errorsText(validateFir.errors, { separator: "; " }) };
}

export function validateDlqRecord(v: unknown): boolean {
  return validateDlq(v) === true;
}

/** fir_id part of a `<fir_id>:<record_version>` key (the whole key when it has no colon). */
export function partitionKeyOf(key: Buffer | string | null | undefined): Buffer | string | null | undefined {
  if (key === null || key === undefined) return key;
  const s = typeof key === "string" ? key : key.toString("utf8");
  const i = s.indexOf(":");
  return i > 0 ? s.slice(0, i) : s;
}

/**
 * D-9.3: kafkajs DefaultPartitioner (murmur2, Java-compatible) applied to the fir_id only, so every version of a FIR
 * lands on the same partition (per-FIR ordering). An explicit `message.partition` still wins.
 */
export const firPartitioner: ICustomPartitioner = () => {
  const inner = Partitioners.DefaultPartitioner();
  return (args) => inner({ ...args, message: { ...args.message, key: partitionKeyOf(args.message.key) ?? null } });
};
