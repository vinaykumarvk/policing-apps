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

cleanup() { docker rm -f kv-verify-apps kv-verify-kavach >/dev/null 2>&1; }
trap cleanup EXIT; cleanup
(cd "$ROOT/deploy/kavach-db" && docker build -q -t kavach-db:dev . >/dev/null) || { echo "image build failed"; exit 2; }
docker run -d --name kv-verify-apps   -e POSTGRES_PASSWORD=t -p $PORT_APPS:5432   kavach-db:dev >/dev/null
docker run -d --name kv-verify-kavach -e POSTGRES_PASSWORD=t -p $PORT_KAVACH:5432 kavach-db:dev >/dev/null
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
section "$D/schema-ai-signoff-links.sql" "═ dopams" "═ forensic" > $tmp/l-dop.sql
section "$D/schema-ai-signoff-links.sql" "═ forensic" "═ social_media" > $tmp/l-for.sql
section "$D/schema-ai-signoff-links.sql" "═ social_media" "" > $tmp/l-sm.sql
apply_twice $PORT_APPS  cctns_sim         "cctns_sim: schema-cctns-sim"                 "$D/schema-cctns-sim.sql"
apply_twice $PORT_APPS  policing_platform "platform: amendments"                        $tmp/plat.sql
apply_twice $PORT_APPS  dopams            "dopams: amendments+signoff+links"            $tmp/dop.sql "$D/schema-ai-signoff.sql" $tmp/l-dop.sql
apply_twice $PORT_APPS  forensic          "forensic: amendments+signoff+links"          $tmp/for.sql "$D/schema-ai-signoff.sql" $tmp/l-for.sql
apply_twice $PORT_APPS  social_media      "social_media: amendments+signoff+links"      $tmp/sm.sql  "$D/schema-ai-signoff.sql" $tmp/l-sm.sql
apply_twice $PORT_KAVACH kavach           "kavach: kavach+signoff+post-signoff"         "$D/schema-kavach.sql" "$D/schema-ai-signoff.sql" "$D/schema-kavach-post-signoff.sql"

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
# links: FKs present in each app DB (dopams 4, forensic 3, social_media 3)
for spec in dopams:4 forensic:3 social_media:3; do db=${spec%%:*}; n=${spec##*:}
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
expect_err $PORT_APPS policing_platform "hierarchy: path not under parent" HIERARCHY_PATH_INVALID \
  "insert into platform.hierarchy_node (node_id,code,level,name_en,name_te,path) values ('n1','AP','STATE','AP','AP','ap'); insert into platform.hierarchy_node (node_id,code,level,name_en,name_te,parent_id,path) values ('n2','R1','RANGE','R','R','n1','other.r1')" 2>/dev/null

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
echo; echo "RESULT: $pass passed, $fail failed"; [ $fail -eq 0 ]
