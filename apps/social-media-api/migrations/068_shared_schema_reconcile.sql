-- FR-001: let packages/api-core/src/migrations/shared/010_nl_assistant.sql apply on this database.
-- 059_llm_provider_config.sql restricts llm_system_prompt.use_case; the shared file seeds NL_QUERY and PAGE_AGENT.
ALTER TABLE llm_system_prompt DROP CONSTRAINT IF EXISTS llm_system_prompt_use_case_check;
ALTER TABLE llm_system_prompt ADD CONSTRAINT llm_system_prompt_use_case_check CHECK (use_case IN (
  'CLASSIFICATION','TRANSLATION','NARCOTICS_ANALYSIS','RISK_NARRATIVE','INVESTIGATION_SUMMARY',
  'NL_QUERY','PAGE_AGENT'));
