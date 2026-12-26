-- Runtime grants, applied on every migration run. The group role is made by the DBA; without it there is nothing to do.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'raise112_runtime') THEN
    GRANT USAGE ON SCHEMA raise112 TO raise112_runtime;
    GRANT SELECT, INSERT, UPDATE ON raise112.incident TO raise112_runtime;
    GRANT SELECT, INSERT ON raise112.incident_version, raise112.audit_event TO raise112_runtime;
    GRANT SELECT, INSERT, DELETE ON raise112.incident_assignment TO raise112_runtime;
    GRANT SELECT, INSERT, UPDATE ON raise112.intake_cursor, raise112.incident_fact TO raise112_runtime;
    GRANT SELECT, INSERT ON raise112.intake_rejected, raise112.incident_category, raise112.incident_update TO raise112_runtime;
    GRANT SELECT, INSERT, UPDATE ON raise112.incident_source TO raise112_runtime;
    GRANT SELECT, INSERT ON raise112.score_rule_version, raise112.incident_score, raise112.score_override TO raise112_runtime;
    GRANT UPDATE (ended_at) ON raise112.score_override TO raise112_runtime;
    GRANT SELECT, INSERT ON raise112.patrol_advice, raise112.patrol_decision, raise112.vehicle_sighting TO raise112_runtime;
    GRANT UPDATE (sighting, used_by, used_at) ON raise112.vehicle_sighting TO raise112_runtime;
    -- not created_at: the day that a shorter period waits must be a real one
    GRANT SELECT, INSERT (version, advice_days, sighting_days, reason, created_by) ON raise112.retention_version TO raise112_runtime;
    GRANT EXECUTE ON FUNCTION raise112.apply_retention(integer) TO raise112_runtime;
    GRANT SELECT, INSERT, UPDATE ON raise112.officer TO raise112_runtime;
    GRANT SELECT, INSERT, UPDATE (ask_at, ends_at, failing, answered_at) ON raise112.vehicle_watch TO raise112_runtime;
    GRANT SELECT, INSERT, UPDATE ON raise112.investigation_pack, raise112.investigation_task TO raise112_runtime;
    GRANT SELECT, INSERT ON raise112.investigation_evidence, raise112.incident_feedback TO raise112_runtime;
    GRANT SELECT ON raise112.llm_system_prompt TO raise112_runtime;
    GRANT INSERT ON raise112.model_prediction_log TO raise112_runtime;
  END IF;
END
$$;
