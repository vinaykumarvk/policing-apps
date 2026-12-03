-- AP KAVACH P12 (FR-012-legacy §5 D-1..D-3, D-11; LLD §11 decisions 1 and 3): additive prerequisites of the legacy
-- sign-off gate, shipped with migration ai-signoff/002 and the §5 wrappers. DDL copied from
-- docs/spec/ap-kavach/data-model/schema-amendments.sql (dopams DB: CAV-C03b, CAV-C03c). Idempotent; no data change.

-- CAV-C03(b): legal_mapping.mapping_source — strict superset of live {AUTO,MANUAL} adding RULE_ENGINE
-- (written by services/legal-rule-evaluator.ts; AI-originated, gated by ai-signoff/002).
ALTER TABLE legal_mapping DROP CONSTRAINT IF EXISTS legal_mapping_mapping_source_check;
ALTER TABLE legal_mapping ADD CONSTRAINT legal_mapping_mapping_source_check CHECK (mapping_source IN ('AUTO','MANUAL','RULE_ENGINE'));

-- CAV-C03(c): alert escalation-approval columns used by routes/escalation.routes.ts (absent live), modelled on
-- social_media migration 051_tiered_access.sql:28-36. Additive, nullable/defaulted.
ALTER TABLE alert ADD COLUMN IF NOT EXISTS escalated_from_unit_id uuid REFERENCES organization_unit (unit_id);
ALTER TABLE alert ADD COLUMN IF NOT EXISTS escalation_level integer DEFAULT 0;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS escalation_reason text;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS pending_approval boolean DEFAULT false;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approval_requested_by uuid REFERENCES user_account (user_id);
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approval_requested_at timestamptz;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES user_account (user_id);
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approved_at timestamptz;
