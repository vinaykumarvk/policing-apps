# P07 escalation — oracle contradiction in `data-model/verify.sh` (P07-X5)

**RESOLVED 2026-12-03** by the conductor (verify.sh probe fixed in ae014f0, merged 3d9ea42); P07 check GREEN after `55c6c1e`.

*2026-12-03 · branch `ap-kavach-p07` · executor stopped here (escalate_when: "an oracle … contradicts another — request an amendment, do not edit it")*

## Failing check
`bash docs/spec/ap-kavach/pipeline/checks/p07.sh` → every criterion GREEN except **P07-X5**:
`docs/spec/ap-kavach/data-model/verify.sh` → `RESULT: 232 passed, 1 failed`
(log `docs/spec/ap-kavach/pipeline/logs/checks/p07-20261203-001247/P07-X5.log:176`):

```
FAIL  hierarchy: path not under parent  -- expected HIERARCHY_PATH_INVALID, got: ERROR:  duplicate key value violates unique constraint "hierarchy_node_code_key"
```

Because `verify.sh && npm run test:…` short-circuits, the baseline suites were run separately on a fresh environment:
dopams 419/419, forensic 421/421, social-media 577/577, all "DB-backed tests will run" (evidence §4).

## The contradiction
- **LLD FR-008 §2 / §4 / D-1** (and TC-011, TC-013): `apps/platform-api/src/migrate-runner.ts` runs `seedHierarchy(pool)` after the
  migrations, loading `ap-hierarchy.json`, whose STATE node is `node_id = code = 'AP'`, path `ap`.
- **verify.sh:29** runs that same migrate-runner on `policing_platform`, then **verify.sh:344** probes the path trigger with
  `insert … (node_id,code,…) values ('n1','AP','STATE','AP','AP','ap')`. With the hierarchy seeded (as the LLD requires), the probe's
  own setup row collides with the seeded `code = 'AP'` (and `path = 'ap'`) before the trigger under test can fire.
  The probe was written when the platform table was empty after migrate.

The implementation cannot satisfy both without either skipping the seed the LLD mandates or special-casing the verifier. The trigger
itself is proven: the parent-level probe at verify.sh:342 passes, and `apps/platform-api/src/__tests__/hierarchy.test.ts:171`
(TC-016) gets `P0001 HIERARCHY_PATH_INVALID` for exactly this case (`ap.rng_guntur.x` under `AP`).

## Attempts
1. First run: verify.sh failed wholesale with `No space left on device` in the Docker VM (unrelated to code: 384 anonymous volumes,
   41 GB reclaimable, left by earlier `docker rm -f` of postgres containers). `docker builder prune` freed ~5 GB; the P07 test
   setup now removes its container with `-v` (84fae23). Unattributed volumes were NOT pruned (operator decision, see below).
2. Second run: 232/233; the single failure is the collision above.

## Requested amendment (verify.sh is an oracle; not edited)
`docs/spec/ap-kavach/data-model/verify.sh:344-345`: use setup rows that do not collide with the seeded hierarchy, e.g.
```
insert … values ('n1','N1','STATE','N','N','vx'); insert … (…,parent_id,path) values ('n2','R1','RANGE','R','R','n1','other.r1')
```
(same intent: a child whose path is not under its parent's path → `HIERARCHY_PATH_INVALID`). The probe at :342-343 already uses
non-colliding codes (`PL1`, `pl`).

## Operator items raised alongside
- **O-3 (before_start, still open):** review `deploy/hierarchy/org-unit-map.csv` (summary in the evidence §7). The backfill ran only on
  throwaway `kv-env-*` containers (56761/56762) and the executor's own `p07-*` containers; never on any other database.
- **Docker disk:** ~41 GB of orphaned anonymous volumes in the Docker VM (most likely from earlier throwaway postgres containers removed
  without `-v`, including `test-env.sh down` and `cctns-simulator/scripts/local-env.ts`). Pruning them is an operator decision; without
  space the verify/test-env runs fail with `No space left on device`.
