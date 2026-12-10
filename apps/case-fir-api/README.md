# case-fir-api (ADR-006 Phase 4)

Case / FIR core service: the single CCTNS ingestion point. It owns the CCTNS change-feed cursor and publishes
`cctns.fir.v1` (platform envelope) through its transactional outbox. Registered in the platform catalogue
(`packages/api-integrations/src/platform-catalogue/services.json`, service `case-fir`, amendment 1.3.0).

Built in ADR-006 Phase 4, phase P4-02 (`docs/spec/adr006-p4/phased-plan.yaml`). Until then this directory holds only
this file.
