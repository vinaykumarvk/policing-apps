#!/usr/bin/env bash
# Reproducible verification of the AP KAVACH data model.
# Builds throwaway databases ONLY from repo migrations + the artefact DDL files (in the documented apply
# order), loads every artefact twice (idempotency), then runs the rule tests. Prints PASS/FAIL per check.
# Usage: docs/spec/ap-kavach/data-model/verify.sh          (needs docker, psql, node/npx; repo root as cwd)
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"; D="$ROOT/docs/spec/ap-kavach/data-model"
PORT_APPS=55445; PORT_KAVACH=55446; export PGPASSWORD=t
pass=0; fail=0
ok()   { echo "PASS  $1"; pass=$((pass+1)); }
bad()  { echo "FAIL  $1  -- $2"; fail=$((fail+1)); }
psqlq(){ psql -h localhost -p "$1" -U postgres -d "$2" -v ON_ERROR_STOP=1 -q -t -A "${@:3}" 2>&1; }

cleanup() { docker rm -f -v kv-verify-apps kv-verify-kavach >/dev/null 2>&1; }
trap cleanup EXIT; cleanup
(cd "$ROOT/deploy/kavach-db" && docker build -q -t kavach-db:pg15 . >/dev/null) || { echo "image build failed"; exit 2; }
docker run -d --name kv-verify-apps   -e POSTGRES_PASSWORD=t -p $PORT_APPS:5432   kavach-db:pg15 >/dev/null
docker run -d --name kv-verify-kavach -e POSTGRES_PASSWORD=t -p $PORT_KAVACH:5432 kavach-db:pg15 >/dev/null
for p in $PORT_APPS $PORT_KAVACH; do for i in $(seq 1 60); do pg_isready -h localhost -p $p >/dev/null 2>&1 && break; sleep 1; done; done; sleep 3
for db in dopams forensic social_media policing_platform cctns_sim; do psqlq $PORT_APPS postgres -c "create database $db" >/dev/null; done
psqlq $PORT_KAVACH postgres -c "create database kavach" >/dev/null

# 1. existing app schemas from repo migrations
for pair in dopams-api:dopams:DOPAMS forensic-api:forensic:FORENSIC social-media-api:social_media:SM; do
  IFS=: read -r app db pfx <<<"$pair"; url="postgres://postgres:t@localhost:$PORT_APPS/$db"
  (cd "$ROOT/apps/$app" && env DATABASE_URL=$url ${pfx}_DATABASE_URL=$url DATABASE_SSL=false npx tsx scripts/migrate.ts >/dev/null 2>&1) \
    && ok "repo migrations: $db" || bad "repo migrations: $db" "migrate.ts failed"
done
(cd "$ROOT/apps/platform-api" && env DATABASE_URL=postgres://postgres:t@localhost:$PORT_APPS/policing_platform npx tsx src/migrate-runner.ts >/dev/null 2>&1) \
  && ok "repo migrations: policing_platform" || bad "repo migrations: policing_platform" "migrate-runner failed"

# 1b. introspection of existing tables referenced by schema-ai-signoff-links.sql (before amendments)
{ for spec in dopams:unocross_draft forensic:ai_finding forensic:report social_media:classification_result social_media:report_instance; do
    db=${spec%%:*}; t=${spec##*:}; echo "## $db :: $t"; psql -h localhost -p $PORT_APPS -U postgres -d $db -c "\\d $t"; echo; done
} > "$D/live-schema-introspection-links.txt" 2>&1 && ok "introspection of linked tables written" || bad "introspection" "psql failed"

# 2. artefact DDL, documented order, twice
section() { awk -v start="$2" -v stop="$3" 'index($0,start){f=1} stop!="" && index($0,stop){f=0} f' "$1"; }
apply_twice() { # port db label files...
  local port=$1 db=$2 label=$3; shift 3
  for round in 1 2; do for f in "$@"; do
    out=$(psqlq $port $db -f "$f" 2>&1) || { bad "$label (round $round)" "$(echo "$out" | grep -m1 ERROR)"; return; }
  done; done; ok "$label loads twice"
}
tmp=$(mktemp -d)
section "$D/schema-amendments.sql" "platform DB" "dopams DB" > $tmp/plat.sql
section "$D/schema-amendments.sql" "dopams DB" "forensic DB" > $tmp/dop.sql
section "$D/schema-amendments.sql" "forensic DB" "social_media DB" > $tmp/for.sql
section "$D/schema-amendments.sql" "social_media DB" "" > $tmp/sm.sql
section "$D/schema-ai-signoff-links.sql" "═ common" "═ dopams" > $tmp/l-common.sql
{ cat $tmp/l-common.sql; section "$D/schema-ai-signoff-links.sql" "═ dopams" "═ forensic"; } > $tmp/l-dop.sql
{ cat $tmp/l-common.sql; section "$D/schema-ai-signoff-links.sql" "═ forensic" "═ social_media"; } > $tmp/l-for.sql
{ cat $tmp/l-common.sql; section "$D/schema-ai-signoff-links.sql" "═ social_media" ""; } > $tmp/l-sm.sql
apply_twice $PORT_APPS  cctns_sim         "cctns_sim: schema-cctns-sim"                 "$D/schema-cctns-sim.sql"
apply_twice $PORT_APPS  policing_platform "platform: amendments"                        $tmp/plat.sql
apply_twice $PORT_APPS  dopams            "dopams: amendments+signoff+links"            $tmp/dop.sql "$D/schema-ai-signoff.sql" $tmp/l-dop.sql
apply_twice $PORT_APPS  forensic          "forensic: amendments+signoff+links"          $tmp/for.sql "$D/schema-ai-signoff.sql" $tmp/l-for.sql
apply_twice $PORT_APPS  social_media      "social_media: amendments+signoff+links"      $tmp/sm.sql  "$D/schema-ai-signoff.sql" $tmp/l-sm.sql
apply_twice $PORT_KAVACH kavach           "kavach: shared+kavach+signoff+post-signoff"  "$ROOT/packages/api-core/src/migrations/shared/002_connector_dead_letter.sql" "$ROOT/packages/api-core/src/migrations/shared/010_nl_assistant.sql" "$D/schema-kavach.sql" "$D/schema-ai-signoff.sql" "$D/schema-kavach-post-signoff.sql"

# 2b. roles and grants (CAV-B05, schema-roles.sql) after every schema file; test logins stand in for the DBA bootstrap
section "$D/schema-roles.sql" "═ gate runtime" "═ domain runtime" > $tmp/r-gate.sql
section "$D/schema-roles.sql" "═ domain runtime" "═ kavach runtime" > $tmp/r-dom.sql
section "$D/schema-roles.sql" "═ kavach runtime" "═ cctns_sim runtime" > $tmp/r-kav.sql
section "$D/schema-roles.sql" "═ cctns_sim runtime" "" > $tmp/r-sim.sql
mklogins() { for l in "${@:2}"; do psqlq $1 postgres -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='$l') THEN CREATE ROLE $l LOGIN PASSWORD 't' NOSUPERUSER INHERIT; END IF; END \$\$" >/dev/null; done; }
mklogins $PORT_APPS dopams_migrator dopams_api dopams_worker forensic_migrator forensic_api forensic_worker sm_migrator sm_api sm_worker \
  cctns_sim_migrator cctns_sim_api cctns_sim_worker kavach_api kavach_analytics
mklogins $PORT_KAVACH kavach_migrator kavach_api kavach_worker kavach_analytics
apply_twice $PORT_APPS  dopams       "dopams: roles"       $tmp/r-gate.sql $tmp/r-dom.sql
apply_twice $PORT_APPS  forensic     "forensic: roles"     $tmp/r-gate.sql $tmp/r-dom.sql
apply_twice $PORT_APPS  social_media "social_media: roles" $tmp/r-gate.sql $tmp/r-dom.sql
apply_twice $PORT_KAVACH kavach      "kavach: roles"       $tmp/r-gate.sql $tmp/r-kav.sql
apply_twice $PORT_APPS  cctns_sim    "cctns_sim: roles"    $tmp/r-sim.sql

# 3. rule tests (expect_err: statement must fail with the given marker; expect_val: query must return value)
expect_err() { # port db label marker sql
  out=$(psqlq $1 $2 -c "$5" 2>&1); if echo "$out" | grep -q "$4"; then ok "$3"; else bad "$3" "expected $4, got: $(echo "$out" | head -1)"; fi; }
expect_val() { # port db label expected sql
  out=$(psqlq $1 $2 -c "$5" 2>&1 | tail -1); [ "$out" = "$4" ] && ok "$3" || bad "$3" "expected '$4', got '$out'"; }
K="$PORT_KAVACH kavach"
B="'Independent review of the FIR history and statements.'"
psqlq $K -c "insert into kavach.model_version (model_version_id,model_name,version,model_type) values ('00000000-0000-0000-0000-0000000000aa','patrol','1','CLASSIFIER')" >/dev/null
mk() { psqlq $K -c "insert into ai_output (app,output_type,node_path,payload,model_ref,requested_by,expires_at) values ('kavach','$1','ap.r1.d1','{}','m@1','analyst1',${2:-NULL}) returning output_id" | head -1; }
so() { echo "insert into ai_signoff (output_id,signer_user_id,signer_rank,signer_rank_level,signer_designation,signer_node_path,decision,basis${6:+,signed_at}) values ('$1','$2','R',$3,'D','$4','$5',$B${6:+,'$6'})"; }
expect_err $K "type: cannot exempt adverse type via flag flip" AI_OUTPUT_TYPE_PROTECTED "update ai_output_type set adverse_capable=false, informational=true where output_type='RISK_FLAG'"
expect_err $K "type: cannot unprotect"                         AI_OUTPUT_TYPE_PROTECTED "update ai_output_type set is_protected=false where output_type='RISK_FLAG'"
expect_err $K "type: cannot delete protected type"             AI_OUTPUT_TYPE_PROTECTED "delete from ai_output_type where output_type='SUSPECT_LINK'"
expect_err $K "type: new adverse+informational type rejected"  ai_output_type_no_adverse_exemption "insert into ai_output_type (output_type,adverse_capable,informational,is_protected,min_rank_level) values ('X',true,true,false,1)"
O=$(mk RISK_FLAG)
expect_val $K "output: client status ignored on insert" PENDING_REVIEW "select status from ai_output where output_id='$O'"
expect_err $K "output: direct status flip without sign-off"    AI_OUTPUT_NO_SIGNOFF "update ai_output set status='SIGNED_CONCUR' where output_id='$O'"
expect_err $K "output: payload edit"                           AI_OUTPUT_IMMUTABLE "update ai_output set payload='{\"x\":1}' where output_id='$O'"
expect_err $K "output: delete"                                 AI_OUTPUT_IMMUTABLE "delete from ai_output where output_id='$O'"
expect_val $K "output: not usable while pending" f "select ai_output_is_usable('$O')"
expect_err $K "signoff: self"          AI_SIGNOFF_SELF         "$(so $O analyst1 4 ap.r1 CONCUR)"
expect_err $K "signoff: out of scope"  AI_SIGNOFF_OUT_OF_SCOPE "$(so $O sp2 4 ap.r1.d2 CONCUR)"
expect_err $K "signoff: rank too low"  AI_SIGNOFF_RANK         "$(so $O sho1 1 ap.r1.d1 CONCUR)"
psqlq $K -c "$(so $O sp1 4 ap.r1 CONCUR 2020-01-01)" >/dev/null
expect_val $K "signoff: backdated signed_at replaced by server time" t "select signed_at > now() - interval '1 minute' from ai_signoff where output_id='$O'"
expect_val $K "signoff: output now SIGNED_CONCUR and usable" "SIGNED_CONCUR|true" "select status||'|'||ai_output_is_usable(output_id) from ai_output where output_id='$O'"
expect_err $K "signoff: second sign-off"   AI_SIGNOFF_NOT_PENDING "$(so $O dig1 5 ap CONCUR)"
expect_err $K "signoff: update"            AI_SIGNOFF_IMMUTABLE   "update ai_signoff set decision='REJECT' where output_id='$O'"
expect_err $K "output: status change after final" AI_OUTPUT_STATUS_FINAL "update ai_output set status='REJECTED' where output_id='$O'"
R=$(mk PATROL_RECOMMENDATION "date_trunc('second', now()) + interval '1 day'")
psqlq $K -c "insert into kavach.recommendation (recommendation_id,district_path,shift_date,shift,model_version_id,output_id,expires_at) select '00000000-0000-0000-0000-0000000000b1','ap.r1.d1',current_date,'NIGHT','00000000-0000-0000-0000-0000000000aa',output_id,expires_at from ai_output where output_id='$R'" >/dev/null
psqlq $K -c "$(so $R sp1 4 ap.r1 REJECT)" >/dev/null
RS=$(psqlq $K -c "select signoff_id from ai_signoff where output_id='$R'")
expect_err $K "issue: against REJECTED sign-off" RECOMMENDATION_NOT_SIGNED "insert into kavach.recommendation_issue (recommendation_id,output_id,signoff_id,issued_by) values ('00000000-0000-0000-0000-0000000000b1','$R','$RS','sp1')"
expect_err $K "issue: with another output's sign-off" RECOMMENDATION_OUTPUT_MISMATCH "insert into kavach.recommendation_issue (recommendation_id,output_id,signoff_id,issued_by) values ('00000000-0000-0000-0000-0000000000b1','$O',(select signoff_id from ai_signoff where output_id='$O'),'sp1')"
E=$(mk PATROL_RECOMMENDATION "now() - interval '1 minute'")
expect_err $K "expiry: sign-off after expiry"  AI_SIGNOFF_EXPIRED "$(so $E sp1 4 ap.r1 CONCUR)"
expect_val $K "expiry: sweep marks EXPIRED" "EXPIRED" "select ai_output_expire_due(); select status from ai_output where output_id='$E'"
expect_err $K "audit: append-only" AUDIT_APPEND_ONLY "insert into kavach.audit_event (actor_user_id,action,resource,outcome) values ('u','x','r','ALLOWED'); update kavach.audit_event set action='y'"
# links: FKs present in each app DB (dopams 5 incl. alert, forensic 3, social_media 4 incl. sm_alert — CAV-B08)
for spec in dopams:5 forensic:3 social_media:4; do db=${spec%%:*}; n=${spec##*:}
  expect_val $PORT_APPS $db "links($db): $n ai_output FKs present" $n "select count(*) from pg_constraint where contype='f' and conname like 'fk\\_%\\_ai\\_output'"
done
# ── Gate B attempt 2 regressions (kavach) ──
expect_err $K "type: rename protected type"          AI_OUTPUT_TYPE_PROTECTED "update ai_output_type set output_type='RISK_FLAG_OLD' where output_type='RISK_FLAG'"
expect_err $K "type: reserved name re-created as informational" ai_output_type_reserved_names "insert into ai_output_type (output_type,adverse_capable,informational,is_protected,min_rank_level) values ('RISK_FLAG',false,true,false,1)"
expect_err $K "type: truncate"                       AI_GATE_NO_TRUNCATE "truncate ai_output_type cascade"
expect_err $K "signoff: truncate"                    "AI_GATE_NO_TRUNCATE\\|cannot truncate a table referenced" "truncate ai_signoff"
expect_err $PORT_APPS dopams "signoff(dopams): truncate"   AI_GATE_NO_TRUNCATE "truncate ai_signoff"
expect_err $K "audit: truncate"                      AUDIT_APPEND_ONLY "truncate kavach.audit_event"
expect_err $K "type audit: delete"                   AUDIT_APPEND_ONLY "update ai_output_type set min_rank_level=4 where output_type='TRANSLATION'; delete from ai_output_type_audit"
expect_err $K "expiry: patrol output needs expires_at" AI_OUTPUT_EXPIRY_REQUIRED "insert into ai_output (app,output_type,node_path,payload,model_ref,requested_by) values ('kavach','PATROL_RECOMMENDATION','ap.r1.d1','{}','m','a')"
expect_err $K "signoff: self with case/space variant" AI_SIGNOFF_SELF "$(so $(mk RISK_FLAG) ' Analyst1 ' 4 ap.r1 CONCUR)"
expect_err $K "signoff: basis of punctuation"        ai_signoff_basis_check "insert into ai_signoff (output_id,signer_user_id,signer_rank,signer_rank_level,signer_designation,signer_node_path,decision,basis) values ('$(mk RISK_FLAG)','sp1','R',4,'D','ap.r1','CONCUR','....................')"
TB="'కేసు వివరాలు పరిశీలించాను, సాక్ష్యాలు సరిపోతాయి'"
expect_val $K "signoff: Telugu basis accepted" SIGNED_CONCUR "insert into ai_signoff (output_id,signer_user_id,signer_rank,signer_rank_level,signer_designation,signer_node_path,decision,basis) values ('$(mk RISK_FLAG)','sp1','R',4,'D','ap.r1','CONCUR',$TB); select status from ai_output o join ai_signoff s using (output_id) where s.basis=$TB"
P=$(mk PATROL_RECOMMENDATION "date_trunc('second', now()) + interval '8 hours'")
PEXP=$(psqlq $K -c "select expires_at from ai_output where output_id='$P'")
rec() { echo "insert into kavach.recommendation (recommendation_id,district_path,shift_date,shift,model_version_id,output_id,expires_at) values ('$1','$2',current_date,'NIGHT','00000000-0000-0000-0000-0000000000aa','$3','$4')"; }
expect_err $K "rec: output of wrong type"        RECOMMENDATION_OUTPUT_TYPE "$(rec 00000000-0000-0000-0000-0000000000c1 ap.r1.d1 $(mk RISK_FLAG) "$PEXP")"
expect_err $K "rec: district outside output node" RECOMMENDATION_OUTPUT_SCOPE "$(rec 00000000-0000-0000-0000-0000000000c2 ap.r9.d9 $P "$PEXP")"
expect_err $K "rec: expiry mismatch"             RECOMMENDATION_EXPIRY_MISMATCH "$(rec 00000000-0000-0000-0000-0000000000c3 ap.r1.d1 $P '2099-01-01')"
psqlq $K -c "$(rec 00000000-0000-0000-0000-0000000000c4 ap.r1.d1 $P "$PEXP")" >/dev/null
psqlq $K -c "insert into kavach.recommendation_area values ('00000000-0000-0000-0000-0000000000c4',1,'PS01',ST_GeomFromText('POLYGON((80 16,80.1 16,80.1 16.1,80 16.1,80 16))',4326),0.9,4,1,'[]')" >/dev/null
expect_err $K "rec: second recommendation on same output" "duplicate key" "$(rec 00000000-0000-0000-0000-0000000000c5 ap.r1.d1 $P "$PEXP")"
expect_err $K "rec: update after creation"       RECOMMENDATION_IMMUTABLE "update kavach.recommendation set district_path='ap.r7' where recommendation_id='00000000-0000-0000-0000-0000000000c4'"
psqlq $K -c "$(so $P sp1 4 ap.r1 CONCUR)" >/dev/null
expect_err $K "rec: add area after sign-off"     RECOMMENDATION_IMMUTABLE "insert into kavach.recommendation_area values ('00000000-0000-0000-0000-0000000000c4',2,'PS01',ST_GeomFromText('POLYGON((80 16,80.1 16,80.1 16.1,80 16.1,80 16))',4326),0.5,9,9,'[]')"
expect_err $K "rec: edit allocation after sign-off" RECOMMENDATION_IMMUTABLE "update kavach.recommendation_area set beat_officers=50"
PS=$(psqlq $K -c "select signoff_id from ai_signoff where output_id='$P'")
psqlq $K -c "insert into kavach.recommendation_issue (recommendation_id,output_id,signoff_id,issued_by) values ('00000000-0000-0000-0000-0000000000c4','$P','$PS','sp1')" >/dev/null
expect_val $K "rec: issue of own signed output succeeds" 1 "select count(*) from kavach.recommendation_issue where recommendation_id='00000000-0000-0000-0000-0000000000c4'"
expect_err $K "rec: delete issue"                RECOMMENDATION_ISSUE_IMMUTABLE "delete from kavach.recommendation_issue"
expect_err $K "alert rule: area outside node"    alert_rule_area_within_node "insert into kavach.alert_rule (name,owner_user_id,node_path,area_path,crime_heads,window_minutes,threshold) values ('x','u','ap.r1','ap.r2',ARRAY['A'],60,1)"

# ── legacy-table gate triggers (one probe per app) ──
expect_err $PORT_APPS dopams "gate(dopams): unocross_draft APPROVED without signed output" AI_GATE_SIGNOFF_REQUIRED \
  "insert into unocross_draft (state_id, created_by) values ('APPROVED', gen_random_uuid())"
expect_err $PORT_APPS forensic "gate(forensic): ai_finding reviewed without signed output" AI_GATE_SIGNOFF_REQUIRED \
  "insert into ai_finding (case_id, finding_type, title, state_id) values (gen_random_uuid(),'X','t','CONFIRMED')"
expect_err $PORT_APPS social_media "gate(social_media): AI classification REVIEWED without signed output" AI_GATE_SIGNOFF_REQUIRED \
  "insert into classification_result (entity_type, entity_id, classified_by, review_status) values ('post', gen_random_uuid(), 'SYSTEM', 'REVIEWED')"
expect_val $PORT_APPS social_media "gate(social_media): human classification not gated" 1 \
  "begin; insert into classification_result (entity_type, entity_id, classified_by, review_status) values ('post', gen_random_uuid(), 'analyst1', 'REVIEWED'); select count(*) from classification_result where classified_by='analyst1'; rollback"
# ── CAV-B08: legacy approval paths bound to one signed output (Gate B attempt 3 F-001/F-002 vectors) ──
u() { printf '00000000-0000-0000-0000-%012d' "$1"; }
sref() { [ -n "$1" ] && echo "'$1'" || echo NULL; }
# amk db app type subject node -> output_id (requested by analyst1)
amk() { psqlq $PORT_APPS $1 -c "insert into ai_output (app,output_type,subject_ref,node_path,payload,model_ref,requested_by) values ('$2','$3',$(sref "$4"),'$5','{}','m@1','analyst1') returning output_id" | head -1; }
# asign db output [decision] -> state-level SP signs (rank 4, node ap)
asign() { psqlq $PORT_APPS $1 -c "insert into ai_signoff (output_id,signer_user_id,signer_rank,signer_rank_level,signer_designation,signer_node_path,decision,basis) values ('$2','sp1','SP',4,'SP','ap','${3:-CONCUR}',$B)" >/dev/null; }
signed() { local o; o=$(amk "$@"); asign $1 $o; echo $o; }
A=$PORT_APPS

# ---- dopams ----
psqlq $A dopams <<SQL >/dev/null
INSERT INTO organization_unit (unit_id,name,code,unit_type,hierarchy_path) VALUES
  ('$(u 901)','D1','CB8D1','DISTRICT','ap.r1.d1'),('$(u 902)','D2','CB8D2','DISTRICT','ap.r1.d2'),('$(u 903)','UM','CB8UM','DISTRICT',NULL);
INSERT INTO statute_library (statute_id,act_name,section) VALUES ('$(u 911)','NDPS','8');
INSERT INTO alert (alert_id,alert_type,title,unit_id) VALUES
  ('$(u 921)','RULE','a1','$(u 901)'),('$(u 922)','RULE','a2','$(u 901)'),('$(u 923)','RULE','a3','$(u 903)');
INSERT INTO legal_mapping (mapping_id,entity_type,entity_id,statute_id,mapping_source) VALUES
  ('$(u 931)','dopams_alert','$(u 921)','$(u 911)','AUTO'),('$(u 932)','dopams_alert','$(u 921)','$(u 911)',NULL),
  ('$(u 933)','dopams_alert','$(u 921)','$(u 911)','AUTO'),('$(u 934)','dopams_alert','$(u 921)','$(u 911)','AUTO');
INSERT INTO classification_result (classification_id,entity_type,entity_id) VALUES ('$(u 941)','dopams_alert','$(u 921)');
SQL
expect_err $A dopams "cavb08(dopams) legal: /confirm on AUTO mapping without link"      AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set confirmed=true where mapping_id='$(u 931)'"
expect_err $A dopams "cavb08(dopams) legal: reviewer_status APPROVED without link"      AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set reviewer_status='APPROVED' where mapping_id='$(u 931)'"
expect_err $A dopams "cavb08(dopams) legal: NULL mapping_source counts as AI"           AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set confirmed=true where mapping_id='$(u 932)'"
expect_err $A dopams "cavb08(dopams) legal: AUTO->MANUAL relabel"                       AI_GATE_ORIGIN_ONE_WAY   "update legal_mapping set mapping_source='MANUAL' where mapping_id='$(u 933)'"
expect_err $A dopams "cavb08(dopams) legal: NULL->MANUAL relabel"                       AI_GATE_ORIGIN_ONE_WAY   "update legal_mapping set mapping_source='MANUAL', confirmed=true where mapping_id='$(u 932)'"
OM1=$(signed dopams dopams LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 931)" ap.r1.d1)
expect_err $A dopams "cavb08(dopams) legal: reuse another row's signed output"          AI_GATE_SUBJECT_MISMATCH "update legal_mapping set ai_output_id='$OM1', confirmed=true where mapping_id='$(u 934)'"
expect_err $A dopams "cavb08(dopams) legal: signed output with no subject_ref"          AI_GATE_SUBJECT_MISMATCH "update legal_mapping set ai_output_id='$(signed dopams dopams LEGAL_SECTION_SUGGESTION '' ap.r1.d1)', confirmed=true where mapping_id='$(u 934)'"
expect_err $A dopams "cavb08(dopams) legal: output of wrong type"                       AI_GATE_TYPE_MISMATCH    "update legal_mapping set ai_output_id='$(signed dopams dopams RISK_FLAG "legal_mapping:$(u 934)" ap.r1.d1)', confirmed=true where mapping_id='$(u 934)'"
expect_err $A dopams "cavb08(dopams) legal: linked output still pending"                AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set ai_output_id='$(amk dopams dopams LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 934)" ap.r1.d1)', confirmed=true where mapping_id='$(u 934)'"
expect_err $A dopams "cavb08(dopams) legal: linked output REJECTed"                     AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set ai_output_id='$(o=$(amk dopams dopams LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 934)" ap.r1.d1); asign dopams $o REJECT; echo $o)', confirmed=true where mapping_id='$(u 934)'"
expect_err $A dopams "cavb08(dopams) legal: output node does not cover the row's unit"  AI_GATE_UNIT_MISMATCH    "update legal_mapping set ai_output_id='$(signed dopams dopams LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 934)" ap.r1.d2)', confirmed=true where mapping_id='$(u 934)'"
expect_val $A dopams "cavb08(dopams) legal: own signed output approves its row (happy)" 1 "update legal_mapping set ai_output_id='$OM1', confirmed=true, confirmed_by=gen_random_uuid(), confirmed_at=now() where mapping_id='$(u 931)'; select count(*) from legal_mapping where mapping_id='$(u 931)' and confirmed and ai_output_id='$OM1'"
expect_val $A dopams "cavb08(dopams) legal: approval recorded in ai_output_use" "legal_mapping:$(u 931)" "select subject_ref from ai_output_use where output_id='$OM1'"
expect_err $A dopams "cavb08(dopams) legal: unlink after approval"                     AI_GATE_LINK_FROZEN      "update legal_mapping set ai_output_id=NULL where mapping_id='$(u 931)'"
expect_err $A dopams "cavb08(dopams) legal: swap link after approval"                  AI_GATE_LINK_FROZEN      "update legal_mapping set ai_output_id='$(signed dopams dopams LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 931)" ap.r1.d1)' where mapping_id='$(u 931)'"
expect_err $A dopams "cavb08(dopams) legal: unlink together with un-confirm"            AI_GATE_LINK_FROZEN      "update legal_mapping set ai_output_id=NULL, confirmed=false where mapping_id='$(u 931)'"
psqlq $A dopams -c "update legal_mapping set confirmed=false where mapping_id='$(u 931)'" >/dev/null
expect_err $A dopams "cavb08(dopams) legal: same output re-approves after un-confirm"   AI_GATE_OUTPUT_CONSUMED  "update legal_mapping set confirmed=true where mapping_id='$(u 931)'"
expect_err $A dopams "cavb08(dopams) ai_output_use: append-only"                        AI_GATE_USE_APPEND_ONLY  "delete from ai_output_use"
expect_err $A dopams "cavb08(dopams) alert: ESCALATED without link (ESCALATE action)"   AI_GATE_SIGNOFF_REQUIRED "update alert set state_id='ESCALATED', severity='HIGH' where alert_id='$(u 921)'"
expect_err $A dopams "cavb08(dopams) alert: output for another unit (cross-unit)"       AI_GATE_UNIT_MISMATCH    "update alert set ai_output_id='$(signed dopams dopams ESCALATION "alert:$(u 922)" ap.r1.d2)', state_id='ESCALATED' where alert_id='$(u 922)'"
expect_err $A dopams "cavb08(dopams) alert: escalation output of another alert"        AI_GATE_SUBJECT_MISMATCH "update alert set ai_output_id='$(signed dopams dopams ESCALATION "alert:$(u 921)" ap.r1)', state_id='ESCALATED' where alert_id='$(u 922)'"
expect_val $A dopams "cavb08(dopams) alert: own signed ESCALATION output (happy)" ESCALATED "update alert set ai_output_id='$(signed dopams dopams ESCALATION "alert:$(u 921)" ap.r1)', state_id='ESCALATED' where alert_id='$(u 921)'; select state_id from alert where alert_id='$(u 921)'"
expect_err $A dopams "cavb08(dopams) alert: unmapped unit needs state-node output"     AI_GATE_UNIT_MISMATCH    "update alert set ai_output_id='$(signed dopams dopams ESCALATION "alert:$(u 923)" ap.r1.d1)', state_id='ESCALATED' where alert_id='$(u 923)'"
expect_val $A dopams "cavb08(dopams) alert: unmapped unit with state-node output (happy)" ESCALATED "update alert set ai_output_id='$(signed dopams dopams ESCALATION "alert:$(u 923)" ap)', state_id='ESCALATED' where alert_id='$(u 923)'; select state_id from alert where alert_id='$(u 923)'"
expect_err $A dopams "cavb08(dopams) escalation_request: APPROVED without link"        AI_GATE_SIGNOFF_REQUIRED "insert into escalation_request (alert_id,requested_by,reason,status) values ('$(u 922)',gen_random_uuid(),'r','APPROVED')"
expect_val $A dopams "cavb08(dopams) unocross: own signed output approves draft (happy)" APPROVED "insert into unocross_draft (draft_id,created_by,state_id) values ('$(u 951)',gen_random_uuid(),'PENDING_APPROVAL'); update unocross_draft set ai_output_id='$(signed dopams dopams DRAFTED_DOCUMENT "unocross_draft:$(u 951)" ap)', state_id='APPROVED', approved_by=gen_random_uuid(), approved_at=now() where draft_id='$(u 951)'; select state_id from unocross_draft where draft_id='$(u 951)'"
expect_err $A dopams "cavb08(dopams) unocross: approved_by stamp alone without link"    AI_GATE_SIGNOFF_REQUIRED "insert into unocross_draft (created_by,state_id,approved_by) values (gen_random_uuid(),'PENDING_APPROVAL',gen_random_uuid())"
expect_err $A dopams "cavb08(dopams) classification: SYSTEM->human relabel"            AI_GATE_ORIGIN_ONE_WAY   "update classification_result set classified_by='analyst1' where classification_id='$(u 941)'"
expect_val $A dopams "cavb08(dopams) MANUAL mapping entered confirmed needs no output" 1 "begin; insert into legal_mapping (entity_type,entity_id,statute_id,mapping_source,confirmed,confirmed_by,confirmed_at) values ('dopams_alert','$(u 921)','$(u 911)','MANUAL',true,gen_random_uuid(),now()); select count(*) from legal_mapping where mapping_source='MANUAL'; rollback"

# ---- forensic ----
psqlq $A forensic <<SQL >/dev/null
INSERT INTO organization_unit (unit_id,name,code,hierarchy_path) VALUES ('$(u 901)','D1','CB8D1','ap.r1.d1'),('$(u 902)','D2','CB8D2','ap.r1.d2');
INSERT INTO forensic_case (case_id,title,unit_id) VALUES ('$(u 961)','c1','$(u 901)');
INSERT INTO statute_library (statute_id,act_name,section) VALUES ('$(u 911)','NDPS','8');
INSERT INTO legal_mapping (mapping_id,entity_type,entity_id,statute_id,mapping_source) VALUES
  ('$(u 931)','forensic_case','$(u 961)','$(u 911)','AUTO'),('$(u 932)','forensic_case','$(u 961)','$(u 911)','AUTO'),
  ('$(u 933)','forensic_case','$(u 961)','$(u 911)','AUTO');
INSERT INTO ai_finding (finding_id,case_id,finding_type,title) VALUES ('$(u 971)','$(u 961)','LINK','f1'),('$(u 972)','$(u 961)','LINK','f2');
INSERT INTO report (report_id,case_id,title,ai_assisted) VALUES ('$(u 981)','$(u 961)','r1',true),('$(u 982)','$(u 961)','r2',true),('$(u 983)','$(u 961)','r3',false);
SQL
expect_err $A forensic "cavb08(forensic) legal: /confirm path sets confirmed=true only"  AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set confirmed=true, confirmed_by=gen_random_uuid(), confirmed_at=now() where mapping_id='$(u 931)'"
expect_err $A forensic "cavb08(forensic) legal: approved_by stamp alone"                 AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set approved_by=gen_random_uuid() where mapping_id='$(u 931)'"
expect_err $A forensic "cavb08(forensic) legal: state CONFIRMED without link"            AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set state_id='CONFIRMED' where mapping_id='$(u 931)'"
expect_err $A forensic "cavb08(forensic) legal: AUTO->MANUAL relabel"                    AI_GATE_ORIGIN_ONE_WAY   "update legal_mapping set mapping_source='MANUAL', confirmed=true where mapping_id='$(u 932)'"
expect_err $A forensic "cavb08(forensic) legal: output node does not cover case unit"    AI_GATE_UNIT_MISMATCH    "update legal_mapping set ai_output_id='$(signed forensic forensic LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 933)" ap.r1.d2)', state_id='CONFIRMED' where mapping_id='$(u 933)'"
expect_val $A forensic "cavb08(forensic) legal: /approve with own signed output (happy)" CONFIRMED "update legal_mapping set ai_output_id='$(signed forensic forensic LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 931)" ap.r1.d1)', state_id='CONFIRMED', confirmed=true, confirmed_by=gen_random_uuid(), confirmed_at=now(), approved_by=gen_random_uuid(), approved_at=now() where mapping_id='$(u 931)'; select state_id from legal_mapping where mapping_id='$(u 931)'"
expect_err $A forensic "cavb08(forensic) legal: unlink after approval"                   AI_GATE_LINK_FROZEN      "update legal_mapping set ai_output_id=NULL where mapping_id='$(u 931)'"
expect_val $A forensic "cavb08(forensic) finding: FALSE_POSITIVE (rejection) not gated" FALSE_POSITIVE "update ai_finding set state_id='FALSE_POSITIVE' where finding_id='$(u 972)'; select state_id from ai_finding where finding_id='$(u 972)'"
expect_err $A forensic "cavb08(forensic) finding: ESCALATED without link"               AI_GATE_SIGNOFF_REQUIRED "update ai_finding set state_id='ESCALATED' where finding_id='$(u 971)'"
expect_val $A forensic "cavb08(forensic) finding: own signed SUSPECT_LINK confirms (happy)" CONFIRMED "update ai_finding set ai_output_id='$(signed forensic forensic SUSPECT_LINK "ai_finding:$(u 971)" ap.r1.d1)', state_id='CONFIRMED' where finding_id='$(u 971)'; select state_id from ai_finding where finding_id='$(u 971)'"
expect_err $A forensic "cavb08(forensic) report: ai_assisted true->false"               AI_GATE_ORIGIN_ONE_WAY   "update report set ai_assisted=false where report_id='$(u 981)'"
expect_err $A forensic "cavb08(forensic) report: approve AI-assisted without link"      AI_GATE_SIGNOFF_REQUIRED "update report set approved_at=now() where report_id='$(u 982)'"
expect_val $A forensic "cavb08(forensic) report: two-statement approve in one txn (happy)" APPROVED "begin; update report set ai_output_id='$(signed forensic forensic DRAFTED_DOCUMENT "report:$(u 982)" ap.r1.d1)', approved_at=now() where report_id='$(u 982)'; update report set state_id='APPROVED' where report_id='$(u 982)'; commit; select state_id from report where report_id='$(u 982)'"
expect_err $A forensic "cavb08(forensic) report: unlink after approval"                 AI_GATE_LINK_FROZEN      "update report set ai_output_id=NULL where report_id='$(u 982)'"
expect_val $A forensic "cavb08(forensic) report: linking derives ai_assisted=true" t "update report set ai_output_id='$(amk forensic forensic DRAFTED_DOCUMENT "report:$(u 983)" ap.r1.d1)' where report_id='$(u 983)'; select ai_assisted from report where report_id='$(u 983)'"
expect_err $A forensic "cavb08(forensic) report: clearing link of a derived AI report"  AI_GATE_ORIGIN_ONE_WAY   "update report set ai_output_id=NULL, ai_assisted=false where report_id='$(u 983)'"

# ---- social_media ----
psqlq $A social_media <<SQL >/dev/null
INSERT INTO organization_unit (unit_id,name,unit_type,hierarchy_path) VALUES ('$(u 901)','D1','DISTRICT','ap.r1.d1');
INSERT INTO sm_alert (alert_id,alert_type,title,unit_id) VALUES ('$(u 921)','AUTO_DETECTED','s1','$(u 901)'),('$(u 922)','AUTO_DETECTED','s2','$(u 901)');
INSERT INTO statute_library (statute_id,act_name,section) VALUES ('$(u 911)','IT Act','67');
INSERT INTO legal_mapping (mapping_id,entity_type,entity_id,statute_id,mapping_source) VALUES ('$(u 931)','sm_alert','$(u 921)','$(u 911)','AUTO');
INSERT INTO classification_result (classification_id,entity_type,entity_id,classified_by_llm) VALUES ('$(u 941)','content_item',gen_random_uuid(),true);
INSERT INTO report_instance (report_id,title,unit_id,ai_assisted) VALUES ('$(u 981)','r1','$(u 901)',true),('$(u 982)','r2','$(u 901)',true);
SQL
expect_err $A social_media "cavb08(sm) classification: LLM/SYSTEM->human relabel"        AI_GATE_ORIGIN_ONE_WAY   "update classification_result set classified_by='analyst1', classified_by_llm=false where classification_id='$(u 941)'"
expect_val $A social_media "cavb08(sm) classification: LLM->rules reclassify stays AI (allowed)" f "update classification_result set classified_by_llm=false where classification_id='$(u 941)'; select classified_by_llm from classification_result where classification_id='$(u 941)'"
expect_err $A social_media "cavb08(sm) classification: NULL origin markers count as AI"  AI_GATE_SIGNOFF_REQUIRED "insert into classification_result (entity_type,entity_id,classified_by,classified_by_llm,review_status) values ('content_item',gen_random_uuid(),NULL,NULL,'REVIEWED')"
expect_val $A social_media "cavb08(sm) alert: escalation request (pending, level+1) not gated" t "update sm_alert set pending_approval=true, escalation_level=escalation_level+1, approval_requested_at=now() where alert_id='$(u 921)'; select pending_approval from sm_alert where alert_id='$(u 921)'"
expect_err $A social_media "cavb08(sm) alert: approveEscalation without link"            AI_GATE_SIGNOFF_REQUIRED "update sm_alert set pending_approval=false, approved_at=now(), state_id='ESCALATED', escalation_level=escalation_level+1 where alert_id='$(u 921)'"
expect_err $A social_media "cavb08(sm) alert: workflow ESCALATE_SUP without link"        AI_GATE_SIGNOFF_REQUIRED "update sm_alert set state_id='ESCALATED_SUPERVISOR' where alert_id='$(u 922)'"
SA1=$(signed social_media social-media ESCALATION "sm_alert:$(u 921)" ap.r1)
expect_val $A social_media "cavb08(sm) alert: approveEscalation with own signed output (happy)" ESCALATED "update sm_alert set ai_output_id='$SA1', pending_approval=false, approved_at=now(), state_id='ESCALATED', escalation_level=escalation_level+1 where alert_id='$(u 921)'; select state_id from sm_alert where alert_id='$(u 921)'"
psqlq $A social_media -c "update sm_alert set pending_approval=true, escalation_level=escalation_level+1 where alert_id='$(u 921)'" >/dev/null
expect_err $A social_media "cavb08(sm) alert: next escalation step reuses consumed output" AI_GATE_OUTPUT_CONSUMED "update sm_alert set pending_approval=false, approved_at=now(), escalation_level=escalation_level+1 where alert_id='$(u 921)'"
expect_err $A social_media "cavb08(sm) alert: swap link outside an escalation step"      AI_GATE_LINK_FROZEN      "update sm_alert set ai_output_id='$(signed social_media social-media ESCALATION "sm_alert:$(u 921)" ap.r1)' where alert_id='$(u 921)'"
expect_val $A social_media "cavb08(sm) alert: next escalation step with fresh signed output (happy)" f "update sm_alert set ai_output_id='$(signed social_media social-media ESCALATION "sm_alert:$(u 921)" ap.r1)', pending_approval=false, approved_at=now(), escalation_level=escalation_level+1 where alert_id='$(u 921)'; select pending_approval from sm_alert where alert_id='$(u 921)'"
expect_err $A social_media "cavb08(sm) report: ai_assisted true->false"                  AI_GATE_ORIGIN_ONE_WAY   "update report_instance set ai_assisted=false where report_id='$(u 981)'"
expect_err $A social_media "cavb08(sm) report: approved_by without link"                 AI_GATE_SIGNOFF_REQUIRED "update report_instance set approved_by=gen_random_uuid() where report_id='$(u 981)'"
expect_val $A social_media "cavb08(sm) report: approve with own signed output (happy)" APPROVED "begin; update report_instance set ai_output_id='$(signed social_media social-media DRAFTED_DOCUMENT "report_instance:$(u 982)" ap.r1.d1)', state_id='APPROVED' where report_id='$(u 982)'; commit; select state_id from report_instance where report_id='$(u 982)'"
expect_err $A social_media "cavb08(sm) legal: reviewer_status APPROVED without link"     AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set reviewer_status='APPROVED' where mapping_id='$(u 931)'"
expect_err $A social_media "cavb08(sm) legal: /confirm without link"                     AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set confirmed=true where mapping_id='$(u 931)'"
expect_val $A social_media "cavb08(sm) legal: own signed output approves mapping (happy)" APPROVED "update legal_mapping set ai_output_id='$(signed social_media social-media LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 931)" ap.r1.d1)', reviewer_status='APPROVED', reviewed_at=now() where mapping_id='$(u 931)'; select reviewer_status from legal_mapping where mapping_id='$(u 931)'"
# ── CAV-C03: escalation_source (sm_alert), RULE_ENGINE mappings, dopams escalation-approval columns ──
psqlq $A social_media <<SQL >/dev/null
INSERT INTO sm_alert (alert_id,alert_type,title,unit_id) VALUES ('$(u 923)','AUTO_DETECTED','s3','$(u 901)'),('$(u 924)','AUTO_DETECTED','s4','$(u 901)'),
  ('$(u 925)','AUTO_DETECTED','s5','$(u 901)'),('$(u 926)','AUTO_DETECTED','s6','$(u 901)');
UPDATE sm_alert SET pending_approval=true, approval_requested_at=now() WHERE alert_id='$(u 925)';
SQL
expect_err $A social_media "cavc03(sm) escalation_source: pending AI request relabelled SLA"     AI_GATE_ORIGIN_ONE_WAY "update sm_alert set escalation_source='SLA' where alert_id='$(u 925)'"
expect_err $A social_media "cavc03(sm) escalation_source: pending AI request relabelled OFFICER" AI_GATE_ORIGIN_ONE_WAY "update sm_alert set escalation_source='OFFICER' where alert_id='$(u 925)'"
expect_err $A social_media "cavc03(sm) escalation_source: escalated AI alert relabelled OFFICER" AI_GATE_ORIGIN_ONE_WAY "update sm_alert set escalation_source='OFFICER' where alert_id='$(u 921)'"
expect_err $A social_media "cavc03(sm) escalation_source: relabel in the approving statement"   AI_GATE_ORIGIN_ONE_WAY "update sm_alert set escalation_source='SLA', pending_approval=false, approved_at=now(), state_id='ESCALATED', escalation_level=escalation_level+1 where alert_id='$(u 925)'"
expect_err $A social_media "cavc03(sm) escalation_source: value outside AI/SLA/OFFICER"         sm_alert_escalation_source_check "update sm_alert set escalation_source='HUMAN' where alert_id='$(u 926)'"
expect_val $A social_media "cavc03(sm) SLA escalation (request + approve) not gated" ESCALATED "update sm_alert set escalation_source='SLA', pending_approval=true, escalation_level=escalation_level+1 where alert_id='$(u 923)'; update sm_alert set pending_approval=false, approved_at=now(), state_id='ESCALATED', escalation_level=escalation_level+1 where alert_id='$(u 923)'; select state_id from sm_alert where alert_id='$(u 923)'"
expect_val $A social_media "cavc03(sm) OFFICER escalation (ESCALATE action) not gated" ESCALATED "update sm_alert set escalation_source='OFFICER', state_id='ESCALATED', priority='HIGH' where alert_id='$(u 924)'; select state_id from sm_alert where alert_id='$(u 924)'"
expect_err $A social_media "cavc03(sm) explicit AI escalation still gated"                      AI_GATE_SIGNOFF_REQUIRED "update sm_alert set escalation_source='AI', state_id='ESCALATED_SUPERVISOR' where alert_id='$(u 926)'"
expect_val $A social_media "cavc03(sm) RULE_ENGINE mapping accepted by widened CHECK" 1 "begin; insert into legal_mapping (entity_type,entity_id,statute_id,mapping_source,reviewer_status) values ('sm_alert','$(u 921)','$(u 911)','RULE_ENGINE','PENDING'); select count(*) from legal_mapping where mapping_source='RULE_ENGINE'; rollback"
psqlq $A social_media -c "insert into legal_mapping (mapping_id,entity_type,entity_id,statute_id,mapping_source) values ('$(u 935)','sm_alert','$(u 921)','$(u 911)','RULE_ENGINE')" >/dev/null
expect_err $A social_media "cavc03(sm) RULE_ENGINE mapping approve without link gated"         AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set reviewer_status='APPROVED' where mapping_id='$(u 935)'"
expect_err $A social_media "cavc03(sm) RULE_ENGINE->MANUAL relabel"                            AI_GATE_ORIGIN_ONE_WAY   "update legal_mapping set mapping_source='MANUAL' where mapping_id='$(u 935)'"
psqlq $A dopams <<SQL >/dev/null
INSERT INTO legal_mapping (mapping_id,entity_type,entity_id,statute_id,mapping_source) VALUES ('$(u 935)','dopams_alert','$(u 921)','$(u 911)','RULE_ENGINE');
INSERT INTO alert (alert_id,alert_type,title,unit_id) VALUES ('$(u 924)','RULE','a4','$(u 901)'),('$(u 925)','RULE','a5','$(u 901)');
SQL
expect_err $A dopams "cavc03(dopams) RULE_ENGINE mapping confirm without link gated"            AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set confirmed=true where mapping_id='$(u 935)'"
expect_val $A dopams "cavc03(dopams) RULE_ENGINE mapping with own signed output (happy)" t "update legal_mapping set ai_output_id='$(signed dopams dopams LEGAL_SECTION_SUGGESTION "legal_mapping:$(u 935)" ap.r1.d1)', confirmed=true where mapping_id='$(u 935)'; select confirmed from legal_mapping where mapping_id='$(u 935)'"
expect_val $A dopams "cavc03(dopams) escalation request (D-1 columns) not gated" t "update alert set pending_approval=true, escalation_reason='r', approval_requested_at=now() where alert_id='$(u 924)'; select pending_approval from alert where alert_id='$(u 924)'"
expect_err $A dopams "cavc03(dopams) escalation approve (D-2) without link"                    AI_GATE_SIGNOFF_REQUIRED "update alert set pending_approval=false, state_id='ESCALATED', escalation_level=coalesce(escalation_level,0)+1, approved_at=now() where alert_id='$(u 924)'"
expect_val $A dopams "cavc03(dopams) escalation approve (D-2) with own signed output (happy)" "ESCALATED|1|false" "update alert set ai_output_id='$(signed dopams dopams ESCALATION "alert:$(u 924)" ap.r1)', pending_approval=false, state_id='ESCALATED', escalation_level=coalesce(escalation_level,0)+1, approved_at=now() where alert_id='$(u 924)'; select state_id||'|'||escalation_level||'|'||pending_approval from alert where alert_id='$(u 924)'"
expect_val $A dopams "cavc03(dopams) escalation reject (D-3) not gated" f "update alert set pending_approval=true where alert_id='$(u 925)'; update alert set pending_approval=false, approved_at=now() where alert_id='$(u 925)'; select pending_approval from alert where alert_id='$(u 925)'"
# ── Gate C att. 3 F-002: re-approval after NEW_VERSION_PUB swaps the link in the approving statement ──
psqlq $A forensic -c "insert into report (report_id,case_id,title,ai_assisted) values ('$(u 984)','$(u 961)','r4',true)" >/dev/null
RV1=$(signed forensic forensic DRAFTED_DOCUMENT "report:$(u 984)" ap.r1.d1)
expect_val $A forensic "f002(forensic) v1: approve then publish in separate transactions" PUBLISHED "begin; update report set ai_output_id='$RV1', approved_at=now() where report_id='$(u 984)'; update report set state_id='APPROVED' where report_id='$(u 984)'; commit; update report set state_id='PUBLISHED', published_at=now() where report_id='$(u 984)'; select state_id from report where report_id='$(u 984)'"
expect_val $A forensic "f002(forensic) NEW_VERSION_PUB + edit keep the old link" "DRAFT|true" "update report set state_id='DRAFT' where report_id='$(u 984)'; update report set content_jsonb='{\"v\":2}' where report_id='$(u 984)'; select state_id||'|'||(ai_output_id='$RV1') from report where report_id='$(u 984)'"
expect_err $A forensic "f002(forensic) re-enter PUBLISHED without re-approval"            AI_GATE_OUTPUT_CONSUMED  "update report set state_id='PUBLISHED' where report_id='$(u 984)'"
RV2=$(amk forensic forensic DRAFTED_DOCUMENT "report:$(u 984)" ap.r1.d1)
expect_err $A forensic "f002(forensic) new version: link a new output outside approval"  AI_GATE_LINK_FROZEN      "update report set ai_output_id='$RV2' where report_id='$(u 984)'"
asign forensic $RV2
expect_err $A forensic "f002(forensic) swap to signed new output without re-stamp"        AI_GATE_LINK_FROZEN      "update report set ai_output_id='$RV2', content_jsonb='{\"v\":3}' where report_id='$(u 984)'"
expect_err $A forensic "f002(forensic) swap to unsigned output with re-stamp"             AI_GATE_SIGNOFF_REQUIRED "update report set ai_output_id='$(amk forensic forensic DRAFTED_DOCUMENT "report:$(u 984)" ap.r1.d1)', approved_at=now() where report_id='$(u 984)'"
expect_err $A forensic "f002(forensic) swap to another report's signed output"            AI_GATE_SUBJECT_MISMATCH "update report set ai_output_id='$(signed forensic forensic DRAFTED_DOCUMENT "report:$(u 981)" ap.r1.d1)', approved_at=now() where report_id='$(u 984)'"
expect_err $A forensic "f002(forensic) re-stamp with the old (consumed) output"           AI_GATE_OUTPUT_CONSUMED  "update report set approved_at=now() where report_id='$(u 984)'"
expect_err $A forensic "f002(forensic) clear the link while re-stamping"                  AI_GATE_SIGNOFF_REQUIRED "update report set ai_output_id=NULL, approved_at=now() where report_id='$(u 984)'"
expect_err $A forensic "f002(forensic) swap to signed output for another unit"            AI_GATE_UNIT_MISMATCH    "update report set ai_output_id='$(signed forensic forensic DRAFTED_DOCUMENT "report:$(u 984)" ap.r1.d2)', approved_at=now() where report_id='$(u 984)'"
expect_val $A forensic "f002(forensic) re-approve: swap + re-stamp with fresh signed output (happy)" "APPROVED|true" "begin; update report set ai_output_id='$RV2', approved_at=now() where report_id='$(u 984)'; update report set state_id='APPROVED' where report_id='$(u 984)'; commit; select state_id||'|'||(ai_output_id='$RV2') from report where report_id='$(u 984)'"
expect_val $A forensic "f002(forensic) v2 publish after re-approval" PUBLISHED "update report set state_id='PUBLISHED', published_at=now() where report_id='$(u 984)'; select state_id from report where report_id='$(u 984)'"
psqlq $A forensic -c "update report set state_id='DRAFT' where report_id='$(u 984)'" >/dev/null
expect_err $A forensic "f002(forensic) old output not reusable (swap back to v1 output)"   AI_GATE_OUTPUT_CONSUMED  "update report set ai_output_id='$RV1', approved_at=now() where report_id='$(u 984)'"
expect_err $A social_media "f002(sm) SLA escalation step cannot swap in an unsigned output" AI_GATE_SIGNOFF_REQUIRED "update sm_alert set pending_approval=true, escalation_level=escalation_level+1 where alert_id='$(u 923)'; update sm_alert set ai_output_id='$(amk social_media social-media ESCALATION "sm_alert:$(u 923)" ap.r1)', pending_approval=false, escalation_level=escalation_level+1 where alert_id='$(u 923)'"
# ── CAV-B05: probes run as the runtime logins (schema-roles.sql; operator split <app>_api / <app>_worker / <app>_migrator) ──
asr()  { PGPASSWORD=t psql -h localhost -p $1 -U $2 -d $3 -v ON_ERROR_STOP=1 -q -t -A -c "$4" 2>&1; }
rerr() { out=$(asr $1 $2 $3 "$6"); echo "$out" | grep -q "$5" && ok "$4" || bad "$4" "expected $5, got: $(echo "$out" | head -1)"; }
rval() { out=$(asr $1 $2 $3 "$6" | tail -1); [ "$out" = "$5" ] && ok "$4" || bad "$4" "expected '$5', got '$out'"; }
OWNQ="select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','v','m') and not exists (select 1 from pg_depend d where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e') and pg_get_userbyid(c.relowner)"
expect_val $A dopams       "roles(dopams): every table/view owned by dopams_migrator"     0 "$OWNQ <> 'dopams_migrator'"
expect_val $A forensic     "roles(forensic): every table/view owned by forensic_migrator" 0 "$OWNQ <> 'forensic_migrator'"
expect_val $A social_media "roles(social_media): every table/view owned by sm_migrator"   0 "$OWNQ <> 'sm_migrator'"
rerr $A dopams_api   dopams       "runtime(dopams_api): ALTER TABLE … DISABLE TRIGGER trg_gate denied"     "must be owner" "alter table legal_mapping disable trigger trg_gate"
rerr $A dopams_worker dopams      "runtime(dopams_worker): ALTER TABLE ai_signoff DISABLE TRIGGER denied"   "must be owner" "alter table ai_signoff disable trigger trg_ai_signoff_immutable"
rerr $A forensic_api forensic     "runtime(forensic_api): ALTER TABLE report DISABLE TRIGGER denied"        "must be owner" "alter table report disable trigger trg_gate"
rerr $A sm_worker    social_media "runtime(sm_worker): ALTER TABLE sm_alert DISABLE TRIGGER denied"         "must be owner" "alter table sm_alert disable trigger trg_gate"
rerr $A dopams_api   dopams       "runtime(dopams_api): TRUNCATE ai_signoff denied"                          "permission denied" "truncate ai_signoff"
rerr $A forensic_worker forensic  "runtime(forensic_worker): TRUNCATE report denied"                         "permission denied" "truncate report cascade"
rerr $A dopams_api   dopams       "runtime(dopams_api): no direct write to ai_output_use"                    "permission denied" "insert into ai_output_use (output_id,subject_ref) values (gen_random_uuid(),'x')"
rerr $A dopams_api   dopams       "runtime(dopams_api): direct ai_gate_enforce call refused"                 AI_GATE_USE_APPEND_ONLY "select ai_gate_enforce('UPDATE','x',ARRAY['X'],NULL,NULL,false,false,false,false,'{}')"
expect_val $A dopams "runtime(dopams_api): no UPDATE/DELETE privilege on audit_event (append-only)" "false|false" "select has_table_privilege('dopams_api','audit_event','UPDATE')||'|'||has_table_privilege('dopams_api','audit_event','DELETE')"
rerr $A dopams_api   dopams       "runtime(dopams_api): ai_signoff update denied"                            "permission denied" "update ai_signoff set basis = basis"
psqlq $A dopams -c "insert into legal_mapping (mapping_id,entity_type,entity_id,statute_id,mapping_source) values ('$(u 936)','dopams_alert','$(u 921)','$(u 911)','AUTO')" >/dev/null
rerr $A dopams_api   dopams       "runtime(dopams_api): confirm without link is gated (trigger runs as runtime)" AI_GATE_SIGNOFF_REQUIRED "update legal_mapping set confirmed=true where mapping_id='$(u 936)'"
RTO=$(asr $A dopams_api dopams "insert into ai_output (app,output_type,subject_ref,node_path,payload,model_ref,requested_by) values ('dopams','LEGAL_SECTION_SUGGESTION','legal_mapping:$(u 936)','ap.r1.d1','{}','m@1','system:dopams:legal') returning output_id" | head -1)
rerr $A dopams_worker dopams "runtime(dopams_worker): worker cannot sign (AMB-17)" "permission denied" "insert into ai_signoff (output_id,signer_user_id,signer_rank,signer_rank_level,signer_designation,signer_node_path,decision,basis) values ('$RTO','sp1','SP',4,'SP','ap','CONCUR',$B)"
asr $A dopams_api dopams "insert into ai_signoff (output_id,signer_user_id,signer_rank,signer_rank_level,signer_designation,signer_node_path,decision,basis) values ('$RTO','sp1','SP',4,'SP','ap','CONCUR',$B)" >/dev/null
rval $A dopams_api   dopams       "runtime(dopams_api): raise, sign, approve own row end-to-end as runtime logins (happy)" t "update legal_mapping set ai_output_id='$RTO', confirmed=true where mapping_id='$(u 936)'; select confirmed from legal_mapping where mapping_id='$(u 936)'"
RSW=$(signed social_media social-media DRAFTED_DOCUMENT "report_instance:$(u 982)" ap.r1.d1)
rerr $A sm_api social_media       "runtime(sm_api): report_instance link swap outside an approval event"    AI_GATE_LINK_FROZEN "update report_instance set ai_output_id='$RSW' where report_id='$(u 982)'"
expect_err $PORT_APPS policing_platform "hierarchy: DISTRICT directly under STATE (parent-level rule, FR-008)" HIERARCHY_PATH_INVALID \
  "insert into platform.hierarchy_node (node_id,code,level,name_en,name_te,path) values ('pl1','PL1','STATE','S','S','pl'); insert into platform.hierarchy_node (node_id,code,level,name_en,name_te,parent_id,path) values ('pl2','PL2','DISTRICT','D','D','pl1','pl.d1')"
expect_err $PORT_APPS policing_platform "hierarchy: path not under parent" HIERARCHY_PATH_INVALID \
  "insert into platform.hierarchy_node (node_id,code,level,name_en,name_te,path) values ('vp1','VPROBE','STATE','VP','VP','vprobe'); insert into platform.hierarchy_node (node_id,code,level,name_en,name_te,parent_id,path) values ('vp2','VPR1','RANGE','R','R','vp1','other.r1')" 2>/dev/null

# ── CCTNS scope, tested as a real non-superuser service login ──
C="$PORT_APPS cctns_sim"
psqlq $C <<'SQL' >/dev/null
INSERT INTO cctns.m_state VALUES ('AP','Andhra Pradesh') ON CONFLICT DO NOTHING;
INSERT INTO cctns.m_district VALUES ('D01','AP','Guntur','గుంటూరు'),('D02','AP','Krishna','కృష్ణా') ON CONFLICT DO NOTHING;
INSERT INTO cctns.m_police_station (ps_cd,dist_cd,ps_name_en,ps_name_te) VALUES ('PS01','D01','Tenali','తెనాలి'),('PS02','D02','Gudivada','గుడివాడ') ON CONFLICT DO NOTHING;
INSERT INTO cctns_scope.station_scope VALUES ('PS01','ap.r1.d01.ps01'),('PS02','ap.r1.d02.ps02') ON CONFLICT DO NOTHING;
INSERT INTO cctns.t_fir_registration (fir_reg_num,ps_cd,fir_reg_dt) VALUES ('PS01/2026/1','PS01',now()),('PS02/2026/1','PS02',now()) ON CONFLICT DO NOTHING;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='kq_svc') THEN CREATE ROLE kq_svc LOGIN PASSWORD 't' IN ROLE kavach_query, kavach_scope_binder; END IF; END $$;
SQL
svc() { PGPASSWORD=t psql -h localhost -p $PORT_APPS -U kq_svc -d cctns_sim -q -t -A -c "$1" 2>&1; }
sval() { out=$(svc "$3" | tail -1); [ "$out" = "$2" ] && ok "$1" || bad "$1" "expected '$2', got '$out'"; }
serr() { out=$(svc "$3"); echo "$out" | grep -q "$2" && ok "$1" || bad "$1" "expected $2, got: $(echo "$out" | head -1)"; }
BIND="begin; select cctns_scope.bind_scope('{ap.r1.d01}'); set local role kavach_query;"
sval "cctns: no scope bound -> 0 rows"           0 "begin; set local role kavach_query; select count(*) from cctns.t_fir_registration; commit"
sval "cctns: bound ap.r1.d01 -> 1 row"           1 "$BIND select count(*) from cctns.t_fir_registration; commit"
serr "cctns: set_config CTE cannot widen scope"  "permission denied" "$BIND with s as materialized (select set_config('kavach.scope','{ap}',true)) select count(*) from s, cctns.t_fir_registration; commit"
serr "cctns: set_config role switch denied"      "permission denied" "$BIND select set_config('role','kq_svc',true); commit"
serr "cctns: pg_settings update denied"          "permission denied" "$BIND update pg_settings set setting='kq_svc' where name='role'; commit"
sval "cctns: pg_settings role switch in CTE has no effect" kavach_query "$BIND with u as (update pg_settings set setting='kq_svc' where name='role') select current_user; commit"
serr "cctns: query role cannot re-bind scope"    "permission denied" "$BIND select cctns_scope.bind_scope('{ap}'); commit"
serr "cctns: login cannot widen after binding"   SCOPE_ALREADY_BOUND "begin; select cctns_scope.bind_scope('{ap.r1.d01}'); select cctns_scope.bind_scope('{ap}'); commit"
serr "cctns: query role cannot write"            "permission denied" "$BIND delete from cctns.t_fir_registration; commit"
serr "cctns: query role cannot read truth"       "permission denied" "$BIND select * from cctns_truth.hotspot; commit"
serr "cctns: query role cannot create temp"      "permission denied" "$BIND create temp table x(a int); commit"
expect_val $C "cctns: rolled-back FIR leaves no outbox row" 2 "begin; insert into cctns.t_fir_registration (fir_reg_num,ps_cd,fir_reg_dt) values ('PS01/2026/9','PS01',now()); rollback; select count(*) from cctns_outbox.fir_change"
# ── canonical cctns_sim logins (CAV-B05): groups granted to kavach_api / kavach_analytics / cctns_sim_api ──
expect_val $C "roles(cctns_sim): every cctns* table owned by cctns_sim_migrator" 0 "select count(*) from pg_tables where schemaname like 'cctns%' and tableowner <> 'cctns_sim_migrator'"
rval $PORT_APPS kavach_api cctns_sim "runtime(kavach_api on cctns_sim): bound ap.r1.d01 -> 1 row via kavach_query" 1 "$BIND select count(*) from cctns.t_fir_registration; commit"
rerr $PORT_APPS kavach_api cctns_sim "runtime(kavach_api on cctns_sim): cannot read planted truth" "permission denied" "select count(*) from cctns_truth.hotspot"
rval $PORT_APPS kavach_analytics cctns_sim "runtime(kavach_analytics on cctns_sim): reads planted truth via kavach_eval" 0 "select count(*) from cctns_truth.hotspot"
rerr $PORT_APPS cctns_sim_api cctns_sim "runtime(cctns_sim_api): ALTER TABLE … DISABLE TRIGGER trg_fir_change denied" "must be owner" "alter table cctns.t_fir_registration disable trigger trg_fir_change"
rerr $PORT_APPS cctns_sim_api cctns_sim "runtime(cctns_sim_api): TRUNCATE outbox denied" "permission denied" "truncate cctns_outbox.fir_change"

# ── Data-plane DDL amendments (Gate C att. 3): simulator ──
expect_val $C "sim: child-table write bumps FIR version + outbox (FR-002 D-9)" "2|2" "insert into cctns.m_crime_head values ('BOD','Bodily','శారీరక',NULL) on conflict do nothing; insert into cctns.t_crime_details (fir_id,crime_head_cd) select fir_id,'BOD' from cctns.t_fir_registration where fir_reg_num='PS01/2026/1'; select (select record_version from cctns.t_fir_registration where fir_reg_num='PS01/2026/1')||'|'||(select count(*) from cctns_outbox.fir_change o join cctns.t_fir_registration f using (fir_id) where f.fir_reg_num='PS01/2026/1')"
expect_val $C "sim: bulk-load flag skips the child bump" 2 "begin; set local cctns.bulk_load='on'; update cctns.t_crime_details set weapon_used='knife' where fir_id=(select fir_id from cctns.t_fir_registration where fir_reg_num='PS01/2026/1'); commit; select record_version from cctns.t_fir_registration where fir_reg_num='PS01/2026/1'"
expect_val $C "sim: appeal write bumps the FIR via its disposal" 3 "insert into cctns.m_court values ('C1','D01','Court') on conflict do nothing; insert into cctns.t_court_disposal (disposal_id,fir_id,court_cd,disposal_dt,result_cd) select 9001,fir_id,'C1',now(),'CONV' from cctns.t_fir_registration where fir_reg_num='PS02/2026/1'; insert into cctns.t_appeal (disposal_id,appeal_dt) values (9001,now()); select record_version from cctns.t_fir_registration where fir_reg_num='PS02/2026/1'"
expect_val $C "sim: outbox rows carry the writer txid (FR-003 D-5)" 0 "select count(*) from cctns_outbox.fir_change where txid is null"
expect_val $C "sim: outbox writer takes the serialising advisory lock" t "select pg_get_functiondef('cctns_outbox.record_fir_change'::regproc) like '%pg_advisory_xact_lock(7300201)%'"
expect_val $C "sim: every cctns table and column has a dictionary comment (AC-002-2)" 0 "select count(*) from information_schema.columns c join pg_class k on k.relname=c.table_name join pg_namespace n on n.oid=k.relnamespace and n.nspname=c.table_schema left join pg_description d on d.objoid=k.oid and d.objsubid=c.ordinal_position where c.table_schema='cctns' and d.description is null"
expect_err $C "sim: oauth_client rejects a non-scrypt secret"     oauth_client_client_secret_hash_check "insert into cctns_api.oauth_client (client_id,client_secret_hash,scopes) values ('kavach','plain','{cctns.fir.read}')"
expect_err $C "sim: oauth_client rejects an unknown scope"        oauth_client_scopes_check "insert into cctns_api.oauth_client (client_id,client_secret_hash,scopes) values ('kavach','scrypt\$x','{cctns.admin}')"
serr "sim: query role cannot read oauth clients" "permission denied" "$BIND select * from cctns_api.oauth_client; commit"

# ── Data-plane DDL amendments: kavach ──
expect_err $K "kavach: station_scope node must sit in its district" station_scope_in_district "insert into kavach.station_scope (ps_cd,node_path,district_path,source) values ('PS9','ap.r1.d2.ps9','ap.r1.d1','test')"
expect_val $K "kavach: fir_accused_current shows the latest version only" 1 "insert into analytics.fir_event (fir_id,record_version,registered_at_utc,ps_cd,node_path,crime_head_cd,geo_precision) values (1,1,'2026-01-01','PS1','ap.r1.d1.ps1','BOD','STATION'),(1,2,'2026-01-01','PS1','ap.r1.d1.ps1','BOD','STATION'); insert into analytics.fir_accused_event values (1,1,'2026-01-01','p1',30,'M',0,false,false,'BOD','PS1','ap.r1.d1.ps1'),(1,2,'2026-01-01','p1',30,'M',1,false,false,'BOD','PS1','ap.r1.d1.ps1'); select count(*) from analytics.fir_accused_current where fir_id=1"
expect_val $K "kavach: hotspot_result.params defaults to {}" "{}" "insert into analytics.hotspot_result (model_version_id,method,area_path,window_from,window_to,cluster_no,geom,fir_count) values ('00000000-0000-0000-0000-0000000000aa','DBSCAN','ap.r1','2026-01-01','2026-02-01',1,ST_GeomFromText('POINT(80 16)',4326),3) returning params"
expect_val $K "kavach: trend_component accepts NULL components" 1 "insert into analytics.trend_component (model_version_id,node_path,crime_head_cd,week_start,fir_count) values ('00000000-0000-0000-0000-0000000000aa','ap','BOD','2026-01-05',4); select count(*) from analytics.trend_component"
expect_val $K "kavach: v_risk_score_usable hides unsigned scores (CAV-B09)" 0 "insert into analytics.risk_score (model_version_id,person_ref,node_path,score,contributions,output_id) values ('00000000-0000-0000-0000-0000000000aa','p1','ap.r1.d1',0.9,'{}','$(mk RISK_FLAG)'),('00000000-0000-0000-0000-0000000000aa','p2','ap.r1.d1',0.8,'{}',NULL); select count(*) from analytics.v_risk_score_usable"
psqlq $K <<'SQL' >/dev/null
INSERT INTO kavach.model_version (model_version_id,model_name,version,model_type) VALUES
  ('00000000-0000-0000-0000-0000000000e1','risk_rf','1','CLASSIFIER'),('00000000-0000-0000-0000-0000000000e2','risk_rf','2','CLASSIFIER');
INSERT INTO kavach.evaluation_set (eval_set_id,name,version,sha256,split_rule) VALUES ('00000000-0000-0000-0000-0000000000f1','holdout','1',repeat('a',64),'time-ordered');
INSERT INTO kavach.evaluation_run (eval_run_id,model_version_id,eval_set_id,dataset_provenance,triggered_by) VALUES
  ('00000000-0000-0000-0000-0000000000d1','00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000f1','synthetic','ci');
SQL
expect_err $K "kavach: second RUNNING run for the same model and set" ux_eval_run_running "insert into kavach.evaluation_run (model_version_id,eval_set_id,dataset_provenance,triggered_by) values ('00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000f1','synthetic','ci')"
expect_val $K "kavach: complete_evaluation_run passes a CANDIDATE -> APPROVED (T-MV-01)" "CANDIDATE|APPROVED|{T-MV-01}" "select status_before||'|'||status_after||'|'||transitions::text from kavach.complete_evaluation_run('00000000-0000-0000-0000-0000000000d1',true,'{\"ok\":true}','/r/d1')"
expect_val $K "kavach: completed run stores the UAT report" "COMPLETED|true|true" "select status||'|'||passed||'|'||(uat_report is not null) from kavach.evaluation_run where eval_run_id='00000000-0000-0000-0000-0000000000d1'"
expect_err $K "kavach: completing a finished run is a CONFLICT" CONFLICT "select * from kavach.complete_evaluation_run('00000000-0000-0000-0000-0000000000d1',true,'{}','/r')"
expect_val $K "kavach: newer passing version retires the approved one (T-MV-03)" "RETIRED|APPROVED" "insert into kavach.evaluation_run (eval_run_id,model_version_id,eval_set_id,dataset_provenance,triggered_by) values ('00000000-0000-0000-0000-0000000000d2','00000000-0000-0000-0000-0000000000e2','00000000-0000-0000-0000-0000000000f1','synthetic','ci'); select 1 from kavach.complete_evaluation_run('00000000-0000-0000-0000-0000000000d2',true,'{}','/r/d2'); select string_agg(status, '|' order by version) from kavach.model_version where model_name='risk_rf'"
expect_val $K "kavach: failing the approved version reinstates the retired one (T-MV-04/05)" "{T-MV-04,T-MV-05}" "insert into kavach.evaluation_run (eval_run_id,model_version_id,eval_set_id,dataset_provenance,triggered_by) values ('00000000-0000-0000-0000-0000000000d3','00000000-0000-0000-0000-0000000000e2','00000000-0000-0000-0000-0000000000f1','synthetic','ci'); select transitions::text from kavach.complete_evaluation_run('00000000-0000-0000-0000-0000000000d3',false,'{}','/r/d3')"
# ── kavach: LLD FR-004…FR-014 DDL + runtime logins (CAV-B05, CAV-B09, CAV-B10) ──
expect_val $K "kavach: model_prediction_log has prompt_version + input_sha256 (FR-004)" 2 "select count(*) from information_schema.columns where table_name='model_prediction_log' and column_name in ('prompt_version','input_sha256')"
expect_val $K "kavach: ROUTE_ACCURACY metric accepted (FR-005)" 1 "begin; insert into kavach.evaluation_metric (eval_run_id,metric,value) values ('00000000-0000-0000-0000-0000000000d1','ROUTE_ACCURACY',0.95); select count(*) from kavach.evaluation_metric where metric='ROUTE_ACCURACY'; rollback"
expect_err $K "kavach: eval_question.expected_route outside SQL/DOCS/BOTH" eval_question_expected_route_check "insert into kavach.eval_question (question_set,language,question,expected_route) values ('SEALED','en','q','WEB')"
expect_val $K "kavach: image_upload.uploader_scope_paths defaults to {} (FR-006)" "{}" "begin; insert into kavach.image_upload (user_id,sha256,mime_type,size_bytes,storage_key,image_policy) values ('u',repeat('a',64),'image/png',1,'k','testing') returning uploader_scope_paths; rollback"
expect_err $K "kavach: rehearsal_result needs its run header (FR-007)" fk_rehearsal_result_run "with q as (insert into kavach.eval_question (question_set,language,question) values ('REHEARSAL','en','q') returning question_id) insert into kavach.rehearsal_result (run_id,question_id,score_answer,score_justification,score_presentation,scored_by) select gen_random_uuid(),question_id,3,1,1,'op' from q"
KA="$PORT_KAVACH"
expect_val $K "roles(kavach): every kavach/analytics/public table and view owned by kavach_migrator" 0 "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','kavach','analytics') and c.relkind in ('r','v','m') and not exists (select 1 from pg_depend d where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e') and pg_get_userbyid(c.relowner) <> 'kavach_migrator'"
psqlq $K -c "$(so $(psqlq $K -c "select output_id from analytics.risk_score where person_ref='p1'") sp1 4 ap.r1 CONCUR)" >/dev/null
rerr $KA kavach_api kavach    "runtime(kavach_api): analytics.risk_score base table unreadable (CAV-B09)" "permission denied" "select count(*) from analytics.risk_score"
rval $KA kavach_api kavach    "runtime(kavach_api): v_risk_score_usable returns only the signed score" 1 "select count(*) from analytics.v_risk_score_usable"
rval $KA kavach_worker kavach "runtime(kavach_worker): risk_score readable for output linking" 2 "select count(*) from analytics.risk_score"
rerr $KA kavach_analytics kavach "runtime(kavach_analytics): cannot set model_version.status directly (AM-013-1)" "permission denied" "update kavach.model_version set status='APPROVED'"
rval $KA kavach_analytics kavach "runtime(kavach_analytics): a new model_version is born CANDIDATE even if APPROVED is supplied (AM-013-1)" CANDIDATE "insert into kavach.model_version (model_name,version,model_type,status) values ('probe_am0131','v1','ANOMALY','APPROVED') returning status"
rerr $KA kavach_analytics kavach "runtime(kavach_analytics): evaluation_set is append-only (AM-013-1)" "permission denied" "delete from kavach.evaluation_set"
rerr $KA kavach_analytics kavach "runtime(kavach_analytics): cannot set risk_score.output_id" "permission denied" "update analytics.risk_score set output_id = NULL"
rerr $KA kavach_api kavach    "runtime(kavach_api): ALTER TABLE recommendation_issue DISABLE TRIGGER denied" "must be owner" "alter table kavach.recommendation_issue disable trigger trg_recommendation_issue_guard"
rerr $KA kavach_worker kavach "runtime(kavach_worker): ALTER TABLE ai_signoff DISABLE TRIGGER denied"        "must be owner" "alter table ai_signoff disable trigger trg_ai_signoff_immutable"
rerr $KA kavach_worker kavach "runtime(kavach_worker): worker cannot sign (AMB-17)"                         "permission denied" "insert into ai_signoff (output_id,signer_user_id,signer_rank,signer_rank_level,signer_designation,signer_node_path,decision,basis) values (gen_random_uuid(),'sp1','SP',4,'SP','ap','CONCUR','independent review of the record done')"
rerr $KA kavach_worker kavach "runtime(kavach_worker): TRUNCATE kavach.audit_event denied"                    "permission denied" "truncate kavach.audit_event"
rerr $KA kavach_api kavach    "runtime(kavach_api): audit_event is append-only"                               "permission denied" "update kavach.audit_event set action = action"
rerr $KA kavach_api kavach    "runtime(kavach_api): cannot refresh dashboard views (worker job)"              "permission denied" "select analytics.refresh_kpi_views()"
# plan issued after the end of its shift (CAV-B10, FR-014 D-15), as the api login
SE=$(mk PATROL_RECOMMENDATION "date_trunc('second', now()) + interval '3 seconds'")
psqlq $K -c "insert into kavach.recommendation (recommendation_id,district_path,shift_date,shift,model_version_id,output_id,expires_at) select '00000000-0000-0000-0000-0000000000c9','ap.r1.d1',current_date,'NIGHT','00000000-0000-0000-0000-0000000000aa',output_id,expires_at from ai_output where output_id='$SE'" >/dev/null
psqlq $K -c "$(so $SE sp1 4 ap.r1 CONCUR)" >/dev/null
sleep 4
SES=$(psqlq $K -c "select signoff_id from ai_signoff where output_id='$SE'")
rerr $KA kavach_api kavach    "runtime(kavach_api): plan issue after shift end refused" "RECOMMENDATION_NOT_SIGNED: shift ended" "insert into kavach.recommendation_issue (recommendation_id,output_id,signoff_id,issued_by) values ('00000000-0000-0000-0000-0000000000c9','$SE','$SES','sp1')"
# dashboard views (FR-011): worker refreshes; api reads; rows carry station paths so the API's scope filter returns only in-scope rows
psqlq $K -c "insert into analytics.fir_event (fir_id,record_version,registered_at_utc,ps_cd,node_path,crime_head_cd,geo_precision) values (2,1,'2026-01-02','PS9','ap.r2.d5.ps9','BOD','STATION')" >/dev/null
rval $KA kavach_worker kavach "runtime(kavach_worker): refresh_kpi_views() as the worker" t "select analytics.refresh_kpi_views() is not null"
rval $KA kavach_api kavach    "runtime(kavach_api): mv_fir_kpi scoped to ap.r1.d1 returns only in-scope FIRs" "1|2" "select (select count(*) from analytics.mv_fir_kpi where node_path <@ 'ap.r1.d1')||'|'||(select count(*) from analytics.mv_fir_kpi)"
rval $KA kavach_api kavach    "runtime(kavach_api): weekly per-station counts scoped to ap.r1.d1 (latest version only)" "1|1" "select (select count(*) from analytics.mv_weekly_node_counts where node_path <@ 'ap.r1.d1')||'|'||(select sum(fir_count) from analytics.mv_weekly_node_counts where node_path <@ 'ap.r1.d1')"
echo; echo "RESULT: $pass passed, $fail failed"; [ $fail -eq 0 ]
