-- AP KAVACH P12 (FR-012-legacy §5 S-10 rules; LLD §11 decision 3): CAV-C03(b) for the social_media DB, copied from
-- docs/spec/ap-kavach/data-model/schema-amendments.sql. legal_mapping.mapping_source — strict superset of live
-- {AUTO,MANUAL} adding RULE_ENGINE (services/legal-rule-evaluator.ts; AI-originated, gated by ai-signoff/002).
ALTER TABLE legal_mapping DROP CONSTRAINT IF EXISTS legal_mapping_mapping_source_check;
ALTER TABLE legal_mapping ADD CONSTRAINT legal_mapping_mapping_source_check CHECK (mapping_source IN ('AUTO','MANUAL','RULE_ENGINE'));
