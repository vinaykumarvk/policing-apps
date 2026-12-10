// ADR-006 D-P4-1: the chassis validates every envelope with the platform catalogue's own validator
// (@puda/api-integrations platform-catalogue). It is loaded at runtime, not imported at compile time: api-core builds
// before api-integrations (root build:packages), and only the catalogue sub-module is loaded (not the connector,
// PDF and DOCX code behind the package root).

/** ADR-006 D5 platform event envelope (schemas/platform.event-envelope.v1.json). */
export interface PlatformEventEnvelope<D = Record<string, unknown>> {
  event_id: string;
  event_key: string;
  schema: string;
  occurred_at: string;
  producer: string;
  correlation_id: string;
  causation_id?: string;
  actor: { sub: string; kind: "user" | "service" };
  scope: { tenant: string; nodes: string[] };
  data_classification?: "synthetic" | "restricted";
  data: D;
}

interface CatalogueTopic {
  topic: string;
  key: string;
  dlq: string;
  envelope: "platform" | "legacy";
}

interface CatalogueModule {
  validatePlatformEvent(topic: string, event: unknown): { ok: true } | { ok: false; errors: string };
  getEventTopic(topic: string): CatalogueTopic;
}

const CATALOGUE_MODULE = "@puda/api-integrations/dist/platform-catalogue";
let loaded: CatalogueModule | undefined;

export function catalogue(): CatalogueModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  if (!loaded) loaded = require(CATALOGUE_MODULE) as CatalogueModule;
  return loaded;
}

/** The catalogue entry of `topic`, or undefined for a name the catalogue does not know. */
export function catalogueTopic(topic: string): CatalogueTopic | undefined {
  try {
    return catalogue().getEventTopic(topic);
  } catch {
    return undefined;
  }
}
