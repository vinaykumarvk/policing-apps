-- ADR-006 Phase 5 D-P5-2: record_version of social-media's entity.observed.v1 (source_ref {social-media,
-- actor:<actor_id>}). Every actor_account identity write takes nextval('public.entity_observation_seq') in the
-- transaction that enqueues the observation, so versions are monotonic per actor. Idempotent; the runtime login gets
-- USAGE through migrations-grants/grants.sql (ALL SEQUENCES IN SCHEMA public).
CREATE SEQUENCE IF NOT EXISTS public.entity_observation_seq AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 NO CYCLE;
