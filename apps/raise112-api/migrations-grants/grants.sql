-- Runtime grants, applied on every migration run. The group role is made by the DBA; without it there is nothing to do.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'raise112_runtime') THEN
    GRANT USAGE ON SCHEMA raise112 TO raise112_runtime;
    GRANT SELECT, INSERT, UPDATE ON raise112.incident TO raise112_runtime;
    GRANT SELECT, INSERT ON raise112.incident_version, raise112.audit_event TO raise112_runtime;
    GRANT SELECT, INSERT, DELETE ON raise112.incident_assignment TO raise112_runtime;
  END IF;
END
$$;
