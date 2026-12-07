// ADR-006 D4 service catalogue (phase P0-02): typed loader, schema validation and catalogue invariants.
// Data: ./services.json; schema: ./schemas/services.schema.json (Ajv 2020-12, strict).
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import servicesJson from "./services.json";
import servicesSchema from "./schemas/services.schema.json";

export type PlatformServiceTier = "platform" | "core" | "domain" | "read";
export type PlatformServiceLanguage = "ts" | "python";
export type PlatformServiceOriginKind = "repo-path" | "external-repo" | "new";

export const PLATFORM_SERVICE_IDS = [
  "identity-postings",
  "audit-ledger",
  "ai-gateway",
  "notifications",
  "documents-ocr",
  "case-fir",
  "entity-registry",
  "evidence",
  "search",
  "dopams",
  "social-media",
  "forensic",
  "kavach",
  "iqw",
  "knowledge",
  "read-models",
] as const;
export type PlatformServiceId = (typeof PLATFORM_SERVICE_IDS)[number];

/** ADR-006 D4 rule of thumb: about 8 to 12 deployable units. */
export const DEPLOYABLE_UNIT_RANGE = { min: 8, max: 12 } as const;

export interface PlatformServiceOrigin {
  kind: PlatformServiceOriginKind;
  /** Primary origin: repo-relative path (repo-path) or repository name (external-repo). */
  ref?: string;
  /** Further repo-relative paths folded into the service (for external-repo: in-repo adapters). */
  refs?: string[];
  /** Kind new: where the capability is carved out from today. */
  from?: string;
}

export interface PlatformService {
  id: PlatformServiceId;
  name: string;
  tier: PlatformServiceTier;
  owns: string[];
  origin: PlatformServiceOrigin;
  language: PlatformServiceLanguage;
  deployable_unit: string;
  introduced_in_phase: number;
  notes?: string;
}

export interface DeployableUnit {
  id: string;
  rationale: string;
}

export interface CatalogueExclusion {
  path: string;
  category: "frontend" | "non-platform-backend" | "test-double";
  reason: string;
}

export interface ServiceCatalogue {
  catalogue: "adr006.services";
  notes: string[];
  deployable_units: DeployableUnit[];
  services: PlatformService[];
  excluded: CatalogueExclusion[];
}

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
const validateSchema = ajv.compile<ServiceCatalogue>(servicesSchema);

/** All origin paths of a service: ref plus refs. */
export function serviceOriginRefs(s: Pick<PlatformService, "origin">): string[] {
  return [...(s.origin.ref !== undefined ? [s.origin.ref] : []), ...(s.origin.refs ?? [])];
}

/** Catalogue invariants the JSON Schema cannot express. Returns human-readable violations (empty = ok). */
export function catalogueInvariantViolations(doc: ServiceCatalogue): string[] {
  const errors: string[] = [];
  const ids = doc.services.map((s) => s.id);
  if (new Set(ids).size !== ids.length) errors.push("service ids are not unique");
  for (const id of PLATFORM_SERVICE_IDS) if (!ids.includes(id)) errors.push(`missing ADR-006 service ${id}`);
  for (const id of ids) if (!(PLATFORM_SERVICE_IDS as readonly string[]).includes(id)) errors.push(`unknown service ${id}`);

  const owner = new Map<string, string>();
  for (const s of doc.services) {
    for (const e of s.owns) {
      const prev = owner.get(e);
      if (prev !== undefined) errors.push(`entity ${e} owned by ${prev} and ${s.id}`);
      else owner.set(e, s.id);
    }
  }

  const declared = new Set(doc.deployable_units.map((u) => u.id));
  if (declared.size !== doc.deployable_units.length) errors.push("deployable unit ids are not unique");
  const used = new Set(doc.services.map((s) => s.deployable_unit));
  for (const u of used) if (!declared.has(u)) errors.push(`deployable unit ${u} used but not declared`);
  for (const u of declared) if (!used.has(u)) errors.push(`deployable unit ${u} declared but unused`);
  if (used.size < DEPLOYABLE_UNIT_RANGE.min || used.size > DEPLOYABLE_UNIT_RANGE.max) {
    errors.push(`deployable units ${used.size} outside ${DEPLOYABLE_UNIT_RANGE.min}..${DEPLOYABLE_UNIT_RANGE.max}`);
  }

  for (const s of doc.services) {
    if (s.origin.kind === "new" && serviceOriginRefs(s).length > 0) errors.push(`${s.id}: origin kind new must not carry ref/refs`);
  }
  const excluded = doc.excluded.map((e) => e.path);
  if (new Set(excluded).size !== excluded.length) errors.push("excluded paths are not unique");
  const mapped = new Set(doc.services.flatMap(serviceOriginRefs));
  for (const p of excluded) if (mapped.has(p)) errors.push(`${p} is both mapped and excluded`);
  return errors;
}

export function validateServiceCatalogue(v: unknown): { ok: true; catalogue: ServiceCatalogue } | { ok: false; errors: string } {
  if (!validateSchema(v)) return { ok: false, errors: ajv.errorsText(validateSchema.errors, { separator: "; " }) };
  const violations = catalogueInvariantViolations(v);
  if (violations.length > 0) return { ok: false, errors: violations.join("; ") };
  return { ok: true, catalogue: v };
}

let cached: ServiceCatalogue | undefined;

/** The checked-in ADR-006 service catalogue, validated on first load. Throws if the data is invalid. */
export function loadServiceCatalogue(): ServiceCatalogue {
  if (cached) return cached;
  const r = validateServiceCatalogue(servicesJson);
  if (!r.ok) throw new Error(`platform-catalogue/services.json invalid: ${r.errors}`);
  cached = r.catalogue;
  return cached;
}

export function getPlatformService(id: PlatformServiceId): PlatformService {
  const s = loadServiceCatalogue().services.find((x) => x.id === id);
  if (!s) throw new Error(`unknown platform service ${id}`);
  return s;
}

/** Entity -> owning service id (D6 single-owner invariant). */
export function entityOwners(): Record<string, PlatformServiceId> {
  const out: Record<string, PlatformServiceId> = {};
  for (const s of loadServiceCatalogue().services) for (const e of s.owns) out[e] = s.id;
  return out;
}

export { servicesSchema as SERVICES_SCHEMA };
