/**
 * P12-PENDING — NOT collected in P02 (vitest includes only src/**\/*.test.ts).
 *
 * Moved out of P02 by amendment AM-P02-B (docs/spec/ap-kavach/phased-plan.yaml; P02 escalation finding B):
 * `ai_output_use` is created by migration 002 (schema-ai-signoff-links.sql), which ships in P12.
 *   - LLD FR-015-tests.md TC-074 — gate ledger hidden: INSERT INTO / SELECT FROM ai_output_use as <app>_api → 42501
 *   - LLD FR-012-tests.md TC-053 — the ai_output_use clause: INSERT INTO ai_output_use as dopams_api → 42501
 *
 * P12: rename this file to `ai-output-use.db.test.ts` (keeps it in the `test -- db` filter) when
 * aiSignoffMigrations() returns [001, 002, 003] for the domain apps. The cases are written and complete.
 */
import { describe, it, inject } from "vitest";
import { asRuntime, attempt, expectDenied } from "./db-helpers";

const dbs = inject("gateDbs");

for (const a of dbs) {
  describe(`${a.db}: gate ledger ai_output_use (P12)`, () => {
    it.skipIf(!a.ready)(`TC-074 gate ledger hidden: INSERT INTO / SELECT FROM ai_output_use as ${a.rolePrefix}_api → 42501`, async () => {
      await asRuntime(a, async (c) => {
        expectDenied(
          await attempt(c, "INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'p12-probe')"),
          "INSERT INTO ai_output_use",
        );
        expectDenied(await attempt(c, "SELECT count(*) FROM ai_output_use"), "SELECT FROM ai_output_use");
      });
    });

    it.skipIf(!a.ready)("TC-053 (ai_output_use clause) runtime cannot write the consumption ledger", async () => {
      await asRuntime(a, async (c) => {
        expectDenied(
          await attempt(c, "INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'p12-probe')"),
          "INSERT INTO ai_output_use",
        );
      });
    });
  });
}
