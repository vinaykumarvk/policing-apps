-- 006_person_identifiers_scope.sql — ADR-006 Phase 5 D-P5-2: OAuth scope cctns.person.identifiers.read.
-- A client registered with it (CCTNS_SIM_CLIENTS) may request it; GET /cctns/v1/firs/{firId} then adds the unmasked
-- mobile_no / uid_no to each person. Widens the scopes CHECK of cctns_api.oauth_client (001_cctns_schema.sql);
-- idempotent (drop + re-add under the same name).
ALTER TABLE cctns_api.oauth_client DROP CONSTRAINT IF EXISTS oauth_client_scopes_check;
ALTER TABLE cctns_api.oauth_client ADD CONSTRAINT oauth_client_scopes_check
  CHECK (scopes <@ ARRAY['cctns.fir.read','cctns.person.read','cctns.changes.read','cctns.person.identifiers.read']::text[]);
