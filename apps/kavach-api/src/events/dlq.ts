// cctns.fir.v1.dlq records (LLD FR-009 §5.3 step 6, T-EV-07; INT-KAFKA-FIR-DLQ; AC-009-4).
import type { Producer } from "kafkajs";
import { FIR_DLQ_TOPIC, FIR_TOPIC, validateDlqRecord, type FirDlqRecord } from "@puda/api-integrations";

export interface DlqInput {
  partition: number;
  offset: string;
  key: string;
  rawValue: string;
  errorCode: string;
  errorMessage: string;
  attempts: number;
  failedAt?: Date;
}

export function buildDlqRecord(i: DlqInput): FirDlqRecord {
  return {
    original_topic: FIR_TOPIC,
    original_partition: i.partition,
    original_offset: i.offset,
    original_key: i.key,
    original_value: i.rawValue,
    error_code: i.errorCode,
    error_message: i.errorMessage.slice(0, 2000),
    attempts: Math.max(1, i.attempts),
    failed_at: (i.failedAt ?? new Date()).toISOString(),
  };
}

/** Validates, then publishes with acks=-1. A failing send throws: the offset is not committed (redelivery, no loss). */
export async function sendToDlq(producer: Pick<Producer, "send">, rec: FirDlqRecord): Promise<void> {
  if (!validateDlqRecord(rec)) throw new Error("DLQ record failed cctns.fir.v1.dlq schema validation");
  await producer.send({ topic: FIR_DLQ_TOPIC, acks: -1, messages: [{ key: rec.original_key, value: JSON.stringify(rec) }] });
}
