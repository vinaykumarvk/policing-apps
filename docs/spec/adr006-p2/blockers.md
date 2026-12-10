# ADR-006 Phase 2 — blockers

## 2026-12-10 — P2-07: oracle cannot be run from the session (permission prompt)

- Phase: P2-07 (Cutover runbook, exit check and ADR record).
- Rule triggered: `docs/spec/pipeline-adr006-p2/prompts/_rules.md` — "the oracle command itself cannot be run from
  your session (do not work around a permission prompt)".
- Evidence: in this session, `bash /Users/vinaykumar/policing-apps/policing-apps/docs/spec/pipeline-adr006-p2/checks/p2-07.sh`
  returned `This command requires approval` and did not run. Not retried or worked around.
- State of the phase deliverables (already committed in 35cdaf8 "adr006-p2: P2-07 Cutover runbook, exit check and ADR record"):
  - `docs/spec/adr006-p2/deploy-runbook.md` (steps 0–6: edge → four UIs → platform-api → domain APIs + kavach-api,
    rollback per step, `/kavach/api/` alias follow-up; no `--set-env-vars` / `--set-secrets`).
  - `docs/spec/adr006-p2/exit-report.md` (criteria E1–E9 with commands, residual risks incl. edge presence-only
    check, rate-limit key, IQW and Knowledge on their own hosts).
  - `docs/adr/006-unified-police-platform-microservices.md:125` row 2 status note linking
    `../spec/adr006-p2/exit-report.md`; `:3` status still `Accepted`.
- The oracle output in `exit-report.md` §2 comes from the session that produced 35cdaf8. This session could not
  re-run it, so it has **no independent GREEN**.
- To unblock: the operator either runs `bash docs/spec/pipeline-adr006-p2/checks/p2-07.sh` (it takes a while; it
  re-runs p2-01..p2-06) or allows that command for the session, then re-runs P2-07 verification.
- **Resolved 2026-12-10:** the operator approved the command in the same session. Run 1 was RED on one intermittent
  social-media-api suite failure; run 2 was GREEN (exit 0). See `exit-report.md` §2 and residual risk 8.
