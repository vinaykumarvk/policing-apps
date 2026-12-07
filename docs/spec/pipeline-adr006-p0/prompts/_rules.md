# Rules for every ADR-006 Phase 0 pipeline session (read before doing anything)

Constraints
- Scope is exactly your phase of docs/spec/adr006-p0/phased-plan.yaml. Do not start later phases.
- Never edit anything under docs/spec/pipeline-adr006-p0/. The oracle is pinned by checks/oracle.sha256; any edit turns the gate RED.
- G-P0-001 no runtime change: no edits under apps/ or domains/, no migrations, no Dockerfile/compose edits, no edits to packages/api-integrations/src/connectors/.
- G-P0-003 deterministic outputs: no timestamps, no absolute paths, sorted keys/arrays where order is not meaningful.
- Never weaken, skip or delete an existing test to get green. The 40 baseline api-integrations tests must stay green.
- Facts come from the repo. IQW and Knowledge are external repos (compliant-parser, Generic-RAG-app); no network access.
- Every claim cites path:line or a command output. No prose-only "done".
- Run your phase's oracle (bash docs/spec/pipeline-adr006-p0/checks/<phase>.sh) as often as you like; GREEN there is the only definition of done.
- Finish by committing only your phase's files: git add <files> && git commit -m "adr006-p0: <PHASE-ID> <name>" with a final line: Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, write docs/spec/adr006-p0/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan assumes is false in the repo;
- a destructive operation, DB change or edit outside your phase's files would be needed.
