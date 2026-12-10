// Synthetic cctns.fir.v1 envelope inputs for the event-chassis tests (catalogue amendment 1.3.0 payload).
import { randomBytes } from "node:crypto";
import type { BuildEnvelopeInput } from "../events";

export function firData(firId: number, ver = 1, seq = 1): Record<string, unknown> {
  return {
    fir_id: firId,
    record_version: ver,
    change_seq: seq,
    change_type: ver === 1 ? "INSERT" : "UPDATE",
    fir_reg_num: `0412/2026/${String(firId).slice(-4)}`,
    ps_cd: "PS0412",
    changed_at: new Date().toISOString(),
    source: { connector: "cctns", mode: "simulator" },
  };
}

export function firArgs(firId: number, ver = 1, seq = ver): BuildEnvelopeInput {
  return {
    topic: "cctns.fir.v1",
    producer: "case-fir",
    eventKey: `${firId}:${ver}`,
    data: firData(firId, ver, seq),
    actor: { sub: "case-fir", kind: "service" },
    scope: { tenant: "ap-police", nodes: ["ps:PS0412"] },
    correlationId: randomBytes(16).toString("hex"),
    dataClassification: "synthetic",
  };
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
