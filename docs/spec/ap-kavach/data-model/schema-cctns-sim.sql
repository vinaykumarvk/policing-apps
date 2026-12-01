-- AP KAVACH data model — database `cctns_sim` (CCTNS simulator, FR-002, FR-003, FR-009, AC-004-6)
-- Stands in for the real CCTNS (Oracle). Naming mimics CCTNS: m_* masters, t_* transactions,
-- *_cd codes, *_dt local (IST, timestamp without time zone) times as CCTNS stores them.
-- Caste and religion fields from the NCRB IIF forms are deliberately omitted (BR-G7).

CREATE EXTENSION IF NOT EXISTS ltree;
CREATE SCHEMA IF NOT EXISTS cctns;
CREATE SCHEMA IF NOT EXISTS cctns_truth;   -- planted ground truth; never read by serving APIs (AC-002-6)
CREATE SCHEMA IF NOT EXISTS cctns_outbox;  -- change feed behind the changed-since endpoint (AC-009-2)
CREATE SCHEMA IF NOT EXISTS cctns_scope;   -- jurisdiction mapping used by row-level security (AC-004-6)

-- ───────────── Masters ─────────────
CREATE TABLE IF NOT EXISTS cctns.m_state (
  state_cd      varchar(4)  PRIMARY KEY,
  state_name    text        NOT NULL
);
CREATE TABLE IF NOT EXISTS cctns.m_district (
  dist_cd       varchar(8)  PRIMARY KEY,
  state_cd      varchar(4)  NOT NULL REFERENCES cctns.m_state,
  dist_name_en  text        NOT NULL,
  dist_name_te  text        NOT NULL
);
CREATE TABLE IF NOT EXISTS cctns.m_police_station (
  ps_cd         varchar(12) PRIMARY KEY,
  dist_cd       varchar(8)  NOT NULL REFERENCES cctns.m_district,
  ps_name_en    text        NOT NULL,
  ps_name_te    text        NOT NULL,
  ps_lat        numeric(9,6),
  ps_long       numeric(9,6),
  active_flag   char(1)     NOT NULL DEFAULT 'Y' CHECK (active_flag IN ('Y','N'))
);
CREATE TABLE IF NOT EXISTS cctns.m_act (
  act_cd        varchar(12) PRIMARY KEY,
  act_name      text        NOT NULL,          -- BNS 2023, BNSS 2023, IPC 1860, NDPS 1985 …
  act_short     varchar(16) NOT NULL
);
CREATE TABLE IF NOT EXISTS cctns.m_section (
  act_cd        varchar(12) NOT NULL REFERENCES cctns.m_act,
  section_cd    varchar(16) NOT NULL,
  section_desc  text        NOT NULL,
  PRIMARY KEY (act_cd, section_cd)
);
CREATE TABLE IF NOT EXISTS cctns.m_crime_head (
  crime_head_cd varchar(8)  PRIMARY KEY,
  crime_head_en text        NOT NULL,          -- bodily, property, crimes against women, children, economic, road accidents, drugs …
  crime_head_te text        NOT NULL,
  parent_cd     varchar(8)  REFERENCES cctns.m_crime_head
);
CREATE TABLE IF NOT EXISTS cctns.m_court (
  court_cd      varchar(12) PRIMARY KEY,
  dist_cd       varchar(8)  REFERENCES cctns.m_district,
  court_name    text        NOT NULL
);

-- ───────────── Transactions (NCRB IIF-1 … IIF-7) ─────────────
CREATE TABLE IF NOT EXISTS cctns.t_person (                -- complainants, accused, victims, witnesses
  person_id       bigserial    PRIMARY KEY,
  name_en         text         NOT NULL,
  name_te         text         NOT NULL,
  gender_cd       char(1)      NOT NULL CHECK (gender_cd IN ('M','F','T','U')),
  age_yrs         smallint     CHECK (age_yrs BETWEEN 0 AND 120),
  relative_name   text,
  address_text    text,
  dist_cd         varchar(8)   REFERENCES cctns.m_district,
  mobile_no       varchar(15),
  uid_no          varchar(12)                                 -- synthetic Aadhaar-like; fails Verhoeff (AC-002-5)
);

CREATE TABLE IF NOT EXISTS cctns.t_fir_registration (     -- IIF-1
  fir_id          bigserial    PRIMARY KEY,
  fir_reg_num     varchar(32)  NOT NULL,                       -- <ps_cd>/<year>/<serial>
  ps_cd           varchar(12)  NOT NULL REFERENCES cctns.m_police_station,
  fir_reg_dt      timestamp    NOT NULL,                       -- local IST, as CCTNS stores it
  info_receipt_dt timestamp,
  occ_from_dt     timestamp,
  occ_to_dt       timestamp,
  occ_place_text  text,
  occ_lat         numeric(9,6),                                -- occurrence coordinates (AIC-003)
  occ_long        numeric(9,6),
  occ_geo_prec_cd char(1)      NOT NULL DEFAULT 'S' CHECK (occ_geo_prec_cd IN ('O','S','N')), -- O occurrence, S station only, N none
  complainant_id  bigint       REFERENCES cctns.t_person,
  brief_facts     text,
  fir_status_cd   varchar(4)   NOT NULL DEFAULT 'UI' CHECK (fir_status_cd IN ('UI','CS','FR','CL')), -- under investigation, charge-sheeted, final report, closed
  record_version  integer      NOT NULL DEFAULT 1,
  updated_dt      timestamp    NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Kolkata'),
  UNIQUE (fir_reg_num)
);
CREATE INDEX IF NOT EXISTS ix_fir_ps_dt ON cctns.t_fir_registration (ps_cd, fir_reg_dt);

CREATE TABLE IF NOT EXISTS cctns.t_fir_act_section (
  fir_id          bigint       NOT NULL REFERENCES cctns.t_fir_registration ON DELETE CASCADE,
  act_cd          varchar(12)  NOT NULL,
  section_cd      varchar(16)  NOT NULL,
  PRIMARY KEY (fir_id, act_cd, section_cd),
  FOREIGN KEY (act_cd, section_cd) REFERENCES cctns.m_section
);
CREATE TABLE IF NOT EXISTS cctns.t_crime_details (        -- IIF-2
  fir_id          bigint       PRIMARY KEY REFERENCES cctns.t_fir_registration ON DELETE CASCADE,
  crime_head_cd   varchar(8)   NOT NULL REFERENCES cctns.m_crime_head,
  modus_operandi  text,
  property_value  numeric(14,2),
  weapon_used     text
);
CREATE INDEX IF NOT EXISTS ix_crime_head ON cctns.t_crime_details (crime_head_cd);
CREATE TABLE IF NOT EXISTS cctns.t_fir_person (
  fir_id          bigint       NOT NULL REFERENCES cctns.t_fir_registration ON DELETE CASCADE,
  person_id       bigint       NOT NULL REFERENCES cctns.t_person,
  role_cd         varchar(4)   NOT NULL CHECK (role_cd IN ('ACC','VIC','COMP','WIT')),
  PRIMARY KEY (fir_id, person_id, role_cd)
);
CREATE INDEX IF NOT EXISTS ix_fir_person_person ON cctns.t_fir_person (person_id, role_cd);
CREATE TABLE IF NOT EXISTS cctns.t_arrest (               -- IIF-3
  arrest_id       bigserial    PRIMARY KEY,
  fir_id          bigint       NOT NULL REFERENCES cctns.t_fir_registration ON DELETE CASCADE,
  person_id       bigint       NOT NULL REFERENCES cctns.t_person,
  arrest_type_cd  varchar(4)   NOT NULL CHECK (arrest_type_cd IN ('ARR','SUR')),
  arrest_dt       timestamp    NOT NULL,
  ps_cd           varchar(12)  NOT NULL REFERENCES cctns.m_police_station
);
CREATE TABLE IF NOT EXISTS cctns.t_property_seizure (     -- IIF-4
  seizure_id      bigserial    PRIMARY KEY,
  fir_id          bigint       NOT NULL REFERENCES cctns.t_fir_registration ON DELETE CASCADE,
  property_type_cd varchar(8)  NOT NULL,
  description     text,
  quantity        numeric(14,3),
  unit_cd         varchar(8),
  value_inr       numeric(14,2),
  seizure_dt      timestamp    NOT NULL
);
CREATE TABLE IF NOT EXISTS cctns.t_final_report (         -- IIF-5
  final_report_id bigserial    PRIMARY KEY,
  fir_id          bigint       NOT NULL REFERENCES cctns.t_fir_registration ON DELETE CASCADE,
  report_type_cd  varchar(4)   NOT NULL CHECK (report_type_cd IN ('CS','FR')),  -- charge sheet / final report
  report_dt       timestamp    NOT NULL,
  court_cd        varchar(12)  REFERENCES cctns.m_court,
  accused_count   smallint
);
CREATE TABLE IF NOT EXISTS cctns.t_court_disposal (       -- IIF-6
  disposal_id     bigserial    PRIMARY KEY,
  fir_id          bigint       NOT NULL REFERENCES cctns.t_fir_registration ON DELETE CASCADE,
  court_cd        varchar(12)  NOT NULL REFERENCES cctns.m_court,
  disposal_dt     timestamp    NOT NULL,
  result_cd       varchar(4)   NOT NULL CHECK (result_cd IN ('CONV','ACQ','DISC','COMP','PEND'))
);
CREATE TABLE IF NOT EXISTS cctns.t_appeal (               -- IIF-7
  appeal_id       bigserial    PRIMARY KEY,
  disposal_id     bigint       NOT NULL REFERENCES cctns.t_court_disposal ON DELETE CASCADE,
  appeal_dt       timestamp    NOT NULL,
  appellate_court varchar(12)  REFERENCES cctns.m_court,
  result_cd       varchar(4)   CHECK (result_cd IN ('UPH','REV','MOD','PEND'))
);

-- ───────────── Change feed (transactional outbox, AC-009-2) ─────────────
CREATE TABLE IF NOT EXISTS cctns_outbox.fir_change (
  change_seq      bigserial    PRIMARY KEY,                    -- the changed-since cursor
  fir_id          bigint       NOT NULL,
  record_version  integer      NOT NULL,
  change_type     varchar(8)   NOT NULL CHECK (change_type IN ('INSERT','UPDATE')),
  changed_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION cctns_outbox.record_fir_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.record_version := OLD.record_version + 1;
    NEW.updated_dt := now() AT TIME ZONE 'Asia/Kolkata';
  END IF;
  INSERT INTO cctns_outbox.fir_change (fir_id, record_version, change_type)
  VALUES (NEW.fir_id, NEW.record_version, TG_OP);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_fir_change ON cctns.t_fir_registration;
CREATE TRIGGER trg_fir_change BEFORE INSERT OR UPDATE ON cctns.t_fir_registration
  FOR EACH ROW EXECUTE FUNCTION cctns_outbox.record_fir_change();
-- Same transaction as the FIR write, so a rolled-back FIR leaves no outbox row.

-- ───────────── Planted ground truth (AC-002-6, AC-002-7) ─────────────
CREATE TABLE IF NOT EXISTS cctns_truth.generator_run (
  run_id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  seed            bigint       NOT NULL,
  profile         varchar(8)   NOT NULL CHECK (profile IN ('train','holdout')),
  params          jsonb        NOT NULL,
  generator_card  text         NOT NULL,                       -- assumptions and known unrealism
  created_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cctns_truth.hotspot (
  hotspot_id      uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          uuid         NOT NULL REFERENCES cctns_truth.generator_run,
  crime_head_cd   varchar(8)   NOT NULL,
  centre_lat      numeric(9,6) NOT NULL,
  centre_long     numeric(9,6) NOT NULL,
  radius_m        integer      NOT NULL,
  active_from     date         NOT NULL,
  active_to       date         NOT NULL
);
CREATE TABLE IF NOT EXISTS cctns_truth.anomaly_station_week (
  run_id          uuid         NOT NULL REFERENCES cctns_truth.generator_run,
  ps_cd           varchar(12)  NOT NULL,
  crime_head_cd   varchar(8)   NOT NULL,
  week_start      date         NOT NULL,
  PRIMARY KEY (run_id, ps_cd, crime_head_cd, week_start)
);
CREATE TABLE IF NOT EXISTS cctns_truth.repeat_offender (
  run_id          uuid         NOT NULL REFERENCES cctns_truth.generator_run,
  person_id       bigint       NOT NULL,
  PRIMARY KEY (run_id, person_id)
);

-- ───────────── Jurisdiction scope + row-level security (AC-004-6) ─────────────
CREATE TABLE IF NOT EXISTS cctns_scope.station_scope (       -- synced from platform.hierarchy_node
  ps_cd           varchar(12)  PRIMARY KEY,
  node_path       ltree        NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_station_scope_path ON cctns_scope.station_scope USING gist (node_path);

-- ── Roles (Gate B attempt 2 F-003, F-006; CAV-B05) ──
-- cctns_writer : simulator runtime (reads/writes cctns, writes outbox)       — NOLOGIN, granted to the simulator login
-- kavach_query : generated-SQL role (SELECT on cctns, filtered by RLS)        — NOLOGIN
-- kavach_scope_binder : may call cctns_scope.bind_scope()                     — NOLOGIN
-- The query service logs in as a role that is a member of kavach_query and kavach_scope_binder (created by deployment,
-- e.g. kavach_query_svc). Tables are owned by the migration role; runtime roles are never owners and hold no
-- TRUNCATE/TRIGGER/REFERENCES privileges.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cctns_writer') THEN CREATE ROLE cctns_writer NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_query') THEN CREATE ROLE kavach_query NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_scope_binder') THEN CREATE ROLE kavach_scope_binder NOLOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA cctns, cctns_outbox TO cctns_writer;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA cctns TO cctns_writer;
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA cctns_outbox TO cctns_writer;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA cctns, cctns_outbox TO cctns_writer;
GRANT USAGE ON SCHEMA cctns TO kavach_query;
GRANT SELECT ON ALL TABLES IN SCHEMA cctns TO kavach_query;
REVOKE ALL ON SCHEMA cctns_truth, cctns_outbox, cctns_scope FROM kavach_query;
-- Function lookup only: neither role gets any privilege on the cctns_scope tables (functions are SECURITY DEFINER).
GRANT USAGE ON SCHEMA cctns_scope TO kavach_query, kavach_scope_binder;

-- Scope is bound per transaction in a table that only bind_scope() can write. Generated SQL runs as kavach_query,
-- which cannot call bind_scope(), cannot write the table, and cannot change settings or roles (revokes below).
CREATE TABLE IF NOT EXISTS cctns_scope.txn_scope (
  txid      xid8        PRIMARY KEY,
  scope     ltree[]     NOT NULL,
  bound_at  timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION cctns_scope.bind_scope(p_scope ltree[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cctns_scope, public, pg_temp AS $$
BEGIN
  DELETE FROM cctns_scope.txn_scope WHERE bound_at < now() - interval '1 hour';
  INSERT INTO cctns_scope.txn_scope (txid, scope) VALUES (pg_current_xact_id(), p_scope);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'SCOPE_ALREADY_BOUND' USING ERRCODE = 'P0001';   -- scope cannot be widened later in the transaction
END $$;
REVOKE ALL ON FUNCTION cctns_scope.bind_scope(ltree[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cctns_scope.bind_scope(ltree[]) TO kavach_scope_binder;

CREATE OR REPLACE FUNCTION cctns_scope.in_scope(p_ps_cd varchar) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = cctns_scope, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
      FROM cctns_scope.txn_scope t
      JOIN cctns_scope.station_scope s ON s.ps_cd = p_ps_cd
     WHERE t.txid = pg_current_xact_id_if_assigned()
       AND s.node_path <@ ANY (t.scope)
  )
$$;
REVOKE ALL ON FUNCTION cctns_scope.in_scope(varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cctns_scope.in_scope(varchar) TO kavach_query, cctns_writer;

-- Close the setting/role escape hatches for non-owner roles in this database.
REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO cctns_writer;
REVOKE UPDATE ON pg_catalog.pg_settings FROM PUBLIC;
DO $$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()); END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

ALTER TABLE cctns.t_fir_registration ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_scope ON cctns.t_fir_registration;
CREATE POLICY p_scope ON cctns.t_fir_registration FOR SELECT TO kavach_query
  USING (cctns_scope.in_scope(ps_cd));

-- Child tables follow their FIR.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['t_fir_act_section','t_crime_details','t_fir_person','t_arrest',
                           't_property_seizure','t_final_report','t_court_disposal'] LOOP
    EXECUTE format('ALTER TABLE cctns.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS p_scope ON cctns.%I', t);
    EXECUTE format('CREATE POLICY p_scope ON cctns.%I FOR SELECT TO kavach_query USING (
        EXISTS (SELECT 1 FROM cctns.t_fir_registration f WHERE f.fir_id = %I.fir_id))', t, t);
  END LOOP;
END $$;
ALTER TABLE cctns.t_appeal ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_scope ON cctns.t_appeal;
CREATE POLICY p_scope ON cctns.t_appeal FOR SELECT TO kavach_query USING (
  EXISTS (SELECT 1 FROM cctns.t_court_disposal d WHERE d.disposal_id = t_appeal.disposal_id));
-- A person is visible when linked to at least one in-scope FIR.
ALTER TABLE cctns.t_person ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_scope ON cctns.t_person;
CREATE POLICY p_scope ON cctns.t_person FOR SELECT TO kavach_query USING (
  EXISTS (SELECT 1 FROM cctns.t_fir_person fp WHERE fp.person_id = t_person.person_id));
-- Masters (m_*) are not restricted.
-- RLS is ENABLEd, not FORCEd: the owning (migration) role is not subject to it. Policies apply only TO kavach_query;
-- cctns_writer needs full access, so it gets an unrestricted policy.

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['t_fir_registration','t_fir_act_section','t_crime_details','t_fir_person','t_arrest',
                           't_property_seizure','t_final_report','t_court_disposal','t_appeal','t_person'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS p_writer ON cctns.%I', t);
    EXECUTE format('CREATE POLICY p_writer ON cctns.%I FOR ALL TO cctns_writer USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- Evaluation job role (contracts OI-14): reads planted truth and source data; used only by services/analytics evaluate.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_eval') THEN CREATE ROLE kavach_eval NOLOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA cctns, cctns_truth TO kavach_eval;
GRANT SELECT ON ALL TABLES IN SCHEMA cctns, cctns_truth TO kavach_eval;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['t_fir_registration','t_fir_act_section','t_crime_details','t_fir_person','t_arrest',
                           't_property_seizure','t_final_report','t_court_disposal','t_appeal','t_person'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS p_eval ON cctns.%I', t);
    EXECUTE format('CREATE POLICY p_eval ON cctns.%I FOR SELECT TO kavach_eval USING (true)', t);
  END LOOP;
END $$;
