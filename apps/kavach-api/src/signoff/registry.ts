// kavach legacyStateRegistry (LLD FR-012 D-16; companion FR-012-legacy §4.2 step 2). kavach outputs have no legacy row:
// subject refs `recommendation:<uuid>` (FR-014) and `risk_score:<modelVersionId>:<personRef>` (FR-010) are registered as
// 'NO_LEGACY_STATE'; any other subject table → INTERNAL_ERROR before an insert (signOffAndApply). The startup check
// (index.ts) also asserts that the kavach DB carries no trg_gate table.
import type { LegacyStateRegistry } from "@puda/ai-signoff";

export const KAVACH_REGISTRY: LegacyStateRegistry = Object.freeze({
  recommendation: "NO_LEGACY_STATE",
  risk_score: "NO_LEGACY_STATE",
}) as LegacyStateRegistry;
