// entity.observed.v1 for FIR accused (ADR-006 D-P5-2). With a fingerprinter (api-core fingerprinterFromEnv) case-fir
// requests cctns.person.identifiers.read, fetches the FIR detail (getFir) for every INSERT/UPDATE change BEFORE the
// cursor transaction, and enqueues one observation per person with role_cd ACC in the same transaction as
// cctns.fir.v1 and the cursor advance. Victims, complainants and witnesses are never observed. Raw identifiers live only
// in memory between getFir and the api-core fingerprinter: never in an envelope, a log line or a case-fir table.
import {
  buildObservationEnvelope,
  ENTITY_OBSERVED_TOPIC,
  type EntityObservedData,
  type Fingerprinter,
  type PlatformEventEnvelope,
} from "@puda/api-core";
import { CCTNS_SCOPES, type CctnsChange, type CctnsFirDetail, type ConnectorMode } from "@puda/api-integrations";

/** The CCTNS scope that unmasks mobile_no / uid_no in GET /firs/{firId} (requested only with a fingerprinter). */
export const PERSON_IDENTIFIERS_SCOPE = "cctns.person.identifiers.read";
export const ENTITY_TOPICS: readonly string[] = [ENTITY_OBSERVED_TOPIC, `${ENTITY_OBSERVED_TOPIC}.dlq`];
export const ACCUSED_ROLE = "ACC";

/** Connector scopes: today's CCTNS_SCOPES, plus the identifiers scope only when observations are enabled. */
export function connectorScopes(fingerprinter: Fingerprinter | null): string {
  return fingerprinter ? `${CCTNS_SCOPES} ${PERSON_IDENTIFIERS_SCOPE}` : CCTNS_SCOPES;
}

export interface FirObservationSource {
  fingerprinter: Fingerprinter;
  /** cctnsGetFir (CctnsConnector.getFir) */
  getFir(firId: number): Promise<CctnsFirDetail>;
}

interface AccusedPerson {
  person_id: number;
  role_cd: string;
  name_en?: unknown;
  age_yrs?: unknown;
  mobile_no?: unknown;
  uid_no?: unknown;
}

/**
 * One entity.observed.v1 per accused of the FIR detail, versioned by the change's change_seq:
 * source_ref {case-fir, person:<person_id>}, status active, context_refs [{case-fir, fir:<fir_id>}], scope ["ps:<ps_cd>"].
 */
export function accusedObservations(
  fingerprinter: Fingerprinter,
  change: CctnsChange,
  detail: CctnsFirDetail,
  mode: ConnectorMode,
  link: { correlationId: string; causationId?: string },
  producer: string,
  tenant: string,
): PlatformEventEnvelope<EntityObservedData>[] {
  const persons = (Array.isArray(detail?.persons) ? detail.persons : []) as unknown as AccusedPerson[];
  return persons
    .filter((p) => p && p.role_cd === ACCUSED_ROLE && Number.isSafeInteger(Number(p.person_id)))
    .map((p) =>
      buildObservationEnvelope({
        producer,
        sourceRef: { service: producer, record_id: `person:${Number(p.person_id)}` },
        recordVersion: change.change_seq,
        entityType: "person",
        status: "active",
        fingerprints: fingerprinter.fingerprints({
          phones: [p.mobile_no],
          nationalIds: [p.uid_no],
          name: p.name_en,
          age: typeof p.age_yrs === "number" ? p.age_yrs : undefined,
        }),
        keyId: fingerprinter.keyId,
        contextRefs: [{ service: producer, record_id: `fir:${change.fir_id}` }],
        scope: { tenant, nodes: [`ps:${change.ps_cd}`] },
        correlationId: link.correlationId,
        ...(link.causationId ? { causationId: link.causationId } : {}),
        actor: { sub: producer, kind: "service" },
        ...(mode === "simulator" ? { dataClassification: "synthetic" as const } : {}),
        occurredAt: change.changed_at,
      }),
    );
}
