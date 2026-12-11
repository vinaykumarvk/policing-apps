-- ADR-006 Phase 5 D-P5-2: record_version of dopams' entity.observed.v1 (source_ref {dopams, subject:<subject_id>}).
-- Every subject_profile write path takes nextval('public.entity_observation_seq') in the transaction that enqueues the
-- observation, so versions are monotonic per subject (and globally). Idempotent; the runtime login gets USAGE through
-- migrations-grants/grants.sql (ALL SEQUENCES IN SCHEMA public).
CREATE SEQUENCE IF NOT EXISTS public.entity_observation_seq AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 NO CYCLE;
