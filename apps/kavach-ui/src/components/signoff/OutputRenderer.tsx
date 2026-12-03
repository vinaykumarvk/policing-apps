// Type-specific AI output renderer (LLD FR-012 §9.1; UX SCR-010 "AI output"); Generic for unknown types.
import { RiskFlag, riskFlagSummary } from "./renderers/RiskFlag";
import { SuspectLink, suspectLinkSummary } from "./renderers/SuspectLink";
import { PatrolPlan, patrolSummary } from "./renderers/PatrolPlan";
import { LegalSuggestion, legalSummary } from "./renderers/LegalSuggestion";
import { Escalation, escalationSummary } from "./renderers/Escalation";
import { DraftedDocument, documentSummary } from "./renderers/DraftedDocument";
import { Generic, genericSummary } from "./renderers/Generic";
import type { RendererProps } from "./renderers/shared";

type Renderer = { view: (p: RendererProps) => JSX.Element; summary: (payload: Record<string, unknown>) => string };

const RENDERERS: Record<string, Renderer> = {
  RISK_FLAG: { view: RiskFlag, summary: riskFlagSummary },
  SUSPECT_LINK: { view: SuspectLink, summary: suspectLinkSummary },
  PATROL_RECOMMENDATION: { view: PatrolPlan, summary: patrolSummary },
  LEGAL_SECTION_SUGGESTION: { view: LegalSuggestion, summary: legalSummary },
  ESCALATION: { view: Escalation, summary: escalationSummary },
  DRAFTED_DOCUMENT: { view: DraftedDocument, summary: documentSummary },
};
const GENERIC: Renderer = { view: Generic, summary: genericSummary };

const rendererOf = (outputType: string): Renderer => RENDERERS[outputType] ?? GENERIC;

/** One-line card summary from the payload (QueueCard). */
export function summaryOf(outputType: string, payload: Record<string, unknown>): string {
  try {
    return rendererOf(outputType).summary(payload ?? {});
  } catch {
    return "";
  }
}

export function OutputRenderer({ outputType, payload }: { outputType: string; payload: Record<string, unknown> }): JSX.Element {
  const View = rendererOf(outputType).view;
  return <View payload={payload ?? {}} />;
}
