-- ADR-006 D-P4-3: forensic findings published on forensic.finding.v1, consumed by dopams (consumer
-- dopams-forensic-finding) and served read-only at GET /api/v1/cases/:id/forensic-findings. One row per finding; a
-- later row_version of the same finding updates it. forensic owns the finding: ids, case references and classification
-- only (no titles, descriptions or entity values). dopams_case_id is the dopams case resolved by the case reference
-- when that case exists (no foreign key: the link outlives a case it could not resolve yet).
CREATE TABLE IF NOT EXISTS forensic_finding_link (
  finding_id        uuid PRIMARY KEY,
  forensic_case_id  uuid NOT NULL,
  case_number       varchar(64),
  dopams_case_ref   varchar(128),
  dopams_case_id    uuid,
  finding_type      varchar(64) NOT NULL,
  severity          varchar(16) NOT NULL,
  confidence        numeric(5,4),
  state             varchar(16) NOT NULL,
  row_version       integer NOT NULL,
  event_id          uuid NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_forensic_finding_link_case ON forensic_finding_link (dopams_case_id);
CREATE INDEX IF NOT EXISTS idx_forensic_finding_link_ref ON forensic_finding_link (dopams_case_ref) WHERE dopams_case_id IS NULL;
