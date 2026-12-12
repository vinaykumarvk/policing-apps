-- Oracle-owned source fixtures for the P6-02 import scripts (shapes of compliant-parser models.User and
-- Generic-RAG-app 001_foundation user_account / role / user_role at the base commits). Hashes are fake markers.
CREATE DATABASE iqw_src;
CREATE DATABASE kb_src;
\c iqw_src
CREATE TABLE users (id text PRIMARY KEY, employee_id text UNIQUE NOT NULL, full_name text NOT NULL, rank text, designation text,
  police_station_id text, jurisdiction_scope text, jurisdiction_ids json, role varchar(32) NOT NULL, email text, phone text,
  password_hash text, is_active boolean NOT NULL DEFAULT true);
INSERT INTO users (id, employee_id, full_name, role, is_active, password_hash) VALUES
  ('1', 'EMP001', 'Oracle One', 'SHO', true, 'ORACLE-IQW-HASH-ONE'),
  ('2', 'EMP002', 'Oracle Two', 'IO', true, 'ORACLE-IQW-HASH-TWO'),
  ('3', 'EMP003', 'Oracle Three', 'Clerk', false, 'ORACLE-IQW-HASH-THREE'),
  ('5', 'EMP005', 'Oracle Five', 'System_Admin', true, NULL),
  ('6', 'EMP006', 'Oracle Six', 'Legacy_Role', true, NULL);
\c kb_src
CREATE TABLE user_account (user_id uuid PRIMARY KEY, username text UNIQUE NOT NULL, email text UNIQUE NOT NULL, full_name text NOT NULL,
  user_type text NOT NULL DEFAULT 'MEMBER', status text NOT NULL DEFAULT 'ACTIVE', password_hash text);
CREATE TABLE role (role_id uuid PRIMARY KEY, name text UNIQUE NOT NULL, description text, permissions jsonb NOT NULL DEFAULT '[]');
CREATE TABLE user_role (user_id uuid REFERENCES user_account(user_id), role_id uuid REFERENCES role(role_id), PRIMARY KEY (user_id, role_id));
INSERT INTO role (role_id, name) VALUES
  ('00000000-0000-4000-8000-000000000001', 'admin'), ('00000000-0000-4000-8000-000000000002', 'editor'),
  ('00000000-0000-4000-8000-000000000003', 'viewer'), ('00000000-0000-4000-8000-000000000004', 'auditor');
INSERT INTO user_account (user_id, username, email, full_name, user_type, status, password_hash) VALUES
  ('00000000-0000-4000-9000-00000000000a', 'alice', 'a@oracle.invalid', 'Alice', 'ADMIN', 'ACTIVE', 'ORACLE-KB-HASH-ALICE'),
  ('00000000-0000-4000-9000-00000000000b', 'bob', 'b@oracle.invalid', 'Bob', 'VIEWER', 'ACTIVE', 'ORACLE-KB-HASH-BOB'),
  ('00000000-0000-4000-9000-00000000000c', 'carol', 'c@oracle.invalid', 'Carol', 'MEMBER', 'DISABLED', 'ORACLE-KB-HASH-CAROL'),
  ('00000000-0000-4000-9000-00000000000d', 'dave', 'd@oracle.invalid', 'Dave', 'MEMBER', 'ACTIVE', NULL);
INSERT INTO user_role (user_id, role_id) VALUES
  ('00000000-0000-4000-9000-00000000000a', '00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-9000-00000000000b', '00000000-0000-4000-8000-000000000003'),
  ('00000000-0000-4000-9000-00000000000c', '00000000-0000-4000-8000-000000000002'),
  ('00000000-0000-4000-9000-00000000000d', '00000000-0000-4000-8000-000000000002'),
  ('00000000-0000-4000-9000-00000000000d', '00000000-0000-4000-8000-000000000003'),
  ('00000000-0000-4000-9000-00000000000d', '00000000-0000-4000-8000-000000000004');
\c platform
INSERT INTO platform.platform_user (user_id, username, password_hash, totp_secret, display_name, persona, tenant_id, org_id, org_scope, jurisdiction, clearance) VALUES
  ('u-emp001', 'EMP001', 'ORACLE-PLATFORM-HASH', 'ORACLE-TOTP', 'P One', 'officer', 'ap', 'ap', 'unit', '{}', '{}'),
  ('u-emp005', 'EMP005', 'ORACLE-PLATFORM-HASH', 'ORACLE-TOTP', 'P Five', 'officer', 'ap', 'ap', 'unit', '{}', '{}'),
  ('u-emp006', 'EMP006', 'ORACLE-PLATFORM-HASH', 'ORACLE-TOTP', 'P Six', 'officer', 'ap', 'ap', 'unit', '{}', '{}'),
  ('u-alice', 'alice', 'ORACLE-PLATFORM-HASH', 'ORACLE-TOTP', 'P Alice', 'officer', 'ap', 'ap', 'unit', '{}', '{}'),
  ('u-dave', 'dave', 'ORACLE-PLATFORM-HASH', 'ORACLE-TOTP', 'P Dave', 'officer', 'ap', 'ap', 'unit', '{}', '{}'),
  ('u-other', 'zz.other', 'ORACLE-PLATFORM-HASH', 'ORACLE-TOTP', 'P Other', 'officer', 'ap', 'ap', 'unit', '{}', '{}');
