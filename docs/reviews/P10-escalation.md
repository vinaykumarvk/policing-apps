# AP KAVACH P10 — escalation (oracle conflict, amendment requested; non-blocking for checks/p10.sh)

Raised by the P10 phase executor, 2026-12-03. No oracle was edited. The phase work is complete and the check is
run as recorded in `docs/reviews/ap-kavach-P10-evidence.md`; this file records the one oracle contradiction found
(escalate_when: "An oracle ... contradicts another — request an amendment, do not edit it").

## E-1 AT-FR009-06 vs LLD FR-009 §4.4 step 4 (malformed change record at the connector)

| Oracle | Says |
|---|---|
| `acceptance/acceptance-cases.yaml` AT-FR009-06 (fixture `changes-page-bad.json`, FX-009-09) | A page with one record without `fir_id` among valid records: **valid records published; the bad record is on the dead-letter TOPIC with the error text** (batch continues). |
| `lld/FR-009.md` §4.4 step 4 | A change that fails `validateFirEvent` is a defect: log `error` and skip the item **without advancing past it** (treat as publish failure → step 8: `connector_dead_letter` row, `source='cctns-publish'`, cursor not advanced, DEGRADED). |
| `lld/FR-009-tests.md` TC-009-34 / FX-009-09 | Tests the **consumer** side (raw invalid value on `cctns.fir.v1` → `cctns.fir.v1.dlq`, `VALIDATION_ERROR`). |
| `contracts/integration-map.yaml` INT-KAFKA-FIR-DLQ | DLQ producer = "kavach-api consumer (T-EV-07)"; the DLQ record schema requires `original_topic = cctns.fir.v1`, `original_partition`, `original_offset` — fields a connector-side record (never on the topic) cannot carry. |

The connector cannot satisfy AT-FR009-06 as written without contradicting the LLD (cursor must not pass an
unpublished change) and the DLQ record contract.

**Implemented (LLD):** `packages/api-integrations/src/connectors/cctns-poller.ts` (`onePage`, validation branch):
no event of the page is sent, cursor unchanged, `connector_dead_letter` (`cctns-publish`, `VALIDATION_ERROR: …`),
state DEGRADED. Test: `packages/api-integrations/src/__tests__/cctns-poller.test.ts` "schema-invalid change
(AT-FR009-06 fixture)". The consumer-side half (DLQ topic, error text, later messages processed) is TC-009-34
(`apps/kavach-api/src/__tests__/events.consumer.test.ts`).

**Amendment requested (one of):**
1. Re-word AT-FR009-06 to the consumer side (a schema-invalid message on `cctns.fir.v1` → `cctns.fir.v1.dlq` with
   the parse error; following messages processed) — matches TC-009-34 and the DLQ contract; or
2. Amend LLD §4.4 step 4 + INT-KAFKA-FIR-DLQ to let the connector skip a malformed change past the cursor and
   publish a connector-side DLQ record (new record shape without partition/offset), accepting that the change is
   then only recoverable by replay.

Recommendation: option 1 (the simulator never emits a change without `fir_id`; `/changes` items come from a join
on `cctns.t_fir_registration`).

## Not escalated (recorded for the reviewer)
- AT-FR009-15 ("SIGKILL at ~50 %, restart after 30 s, 500 FIRs + 100 updates") and R-1 (3 × SIGKILL at 15/30/45 s,
  restart within 1 s, 2000 writes) differ in scale and timing, not in the expected outcome; R-1 (the test spec)
  is implemented.
- AT-FR009-16 asks to observe the connector for 2 minutes of Kafka outage; TC-009-41 (the test spec) pauses the
  broker for ~20 s with 50 FIRs. Gap recorded in the evidence §verification gaps.
