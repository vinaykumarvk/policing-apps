-- One-URL local stack Knowledge seed (ADR-006 P6-09, D-P6-9). Throwaway data for the local journey only.
-- Run by one-url-up.sh after knowledge-api is healthy (its migrate-runner has built the schema, migrations 036/037
-- included), as the stack superuser on the stack's own knowledge database:
--   psql -d knowledge -v ON_ERROR_STOP=1 -v state_user=<ONE_URL_USER> -v station_user=<ONE_URL_STATION_USER> < this file
-- The split corpus (OD-2, D-P6-7) in the workspace the Knowledge manifest's scope request lists
-- (platform-conformance.yaml scope.request, 6b1d0000-0000-4000-8000-000000000001):
--   two reference documents (corpus_class reference, no node: every officer sees them) and case documents at
--   NTR PS 01 (the station officer's posting, two documents), NTR PS 05 (same district), NTR district, a Nellore
--   station (another district) and the state root ap.
-- The two journey users' profiles (keyed by platform username, D-P6-6) are members of the workspace (VIEWER), as
-- the API's middleware would create them on first use. Idempotent.
\set ON_ERROR_STOP on

INSERT INTO workspace (workspace_id, name, slug, description)
VALUES ('6b1d0000-0000-4000-8000-000000000001', 'One-URL Knowledge', 'one-url-knowledge', 'One-URL local stack fixture')
ON CONFLICT (workspace_id) DO NOTHING;

INSERT INTO document (document_id, workspace_id, title, file_name, mime_type, file_size_bytes, file_path, sha256,
                      status, metadata, corpus_class, node_path)
VALUES
  ('6b1d0000-0000-4000-8000-00000000c0a1', '6b1d0000-0000-4000-8000-000000000001', 'Reference: Supreme Court judgment',
   'ou-ref-1.txt', 'text/plain', 0, 'one-url/ou-ref-1.txt', repeat('a1', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'reference', NULL),
  ('6b1d0000-0000-4000-8000-00000000c0a2', '6b1d0000-0000-4000-8000-000000000001', 'Reference: Bharatiya Nyaya Sanhita',
   'ou-ref-2.txt', 'text/plain', 0, 'one-url/ou-ref-2.txt', repeat('a2', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'reference', NULL),
  ('6b1d0000-0000-4000-8000-00000000c0b1', '6b1d0000-0000-4000-8000-000000000001', 'Case file: NTR PS 01 (1)',
   'ou-case-1.txt', 'text/plain', 0, 'one-url/ou-case-1.txt', repeat('b1', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'case',
   'ap.cpt_vjwd.dst_2813.sdv_281301.cir_28130101.ps_28130001'),
  ('6b1d0000-0000-4000-8000-00000000c0b2', '6b1d0000-0000-4000-8000-000000000001', 'Case file: NTR PS 01 (2)',
   'ou-case-2.txt', 'text/plain', 0, 'one-url/ou-case-2.txt', repeat('b2', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'case',
   'ap.cpt_vjwd.dst_2813.sdv_281301.cir_28130101.ps_28130001'),
  ('6b1d0000-0000-4000-8000-00000000c0b3', '6b1d0000-0000-4000-8000-000000000001', 'Case file: NTR PS 05',
   'ou-case-3.txt', 'text/plain', 0, 'one-url/ou-case-3.txt', repeat('b3', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'case',
   'ap.cpt_vjwd.dst_2813.sdv_281301.cir_28130102.ps_28130005'),
  ('6b1d0000-0000-4000-8000-00000000c0b4', '6b1d0000-0000-4000-8000-000000000001', 'Case file: NTR district',
   'ou-case-4.txt', 'text/plain', 0, 'one-url/ou-case-4.txt', repeat('b4', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'case',
   'ap.cpt_vjwd.dst_2813'),
  ('6b1d0000-0000-4000-8000-00000000c0b5', '6b1d0000-0000-4000-8000-000000000001', 'Case file: Nellore PS 01',
   'ou-case-5.txt', 'text/plain', 0, 'one-url/ou-case-5.txt', repeat('b5', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'case',
   'ap.rng_guntur.dst_2818.sdv_281801.cir_28180101.ps_28180001'),
  ('6b1d0000-0000-4000-8000-00000000c0b6', '6b1d0000-0000-4000-8000-000000000001', 'Case file: state',
   'ou-case-6.txt', 'text/plain', 0, 'one-url/ou-case-6.txt', repeat('b6', 32), 'ACTIVE', '{"fixture":"one-url"}'::jsonb, 'case',
   'ap')
ON CONFLICT (document_id) DO UPDATE SET corpus_class = EXCLUDED.corpus_class, node_path = EXCLUDED.node_path;

INSERT INTO user_account (username, platform_username, full_name, user_type, status)
VALUES (:'state_user', :'state_user', 'One-URL Officer', 'MEMBER', 'ACTIVE'),
       (:'station_user', :'station_user', 'One-URL Station Officer', 'VIEWER', 'ACTIVE')
ON CONFLICT (platform_username) DO UPDATE SET updated_at = now();

INSERT INTO workspace_member (workspace_id, user_id, role)
SELECT '6b1d0000-0000-4000-8000-000000000001', user_id, 'VIEWER'
FROM user_account WHERE platform_username IN (:'state_user', :'station_user')
ON CONFLICT (workspace_id, user_id) DO NOTHING;
