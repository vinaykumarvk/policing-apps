/**
 * JSON schemas of the sign-off routes (LLD FR-012 §4.10; api.openapi.yaml SignoffRequest; VAL-POLICY strict bodies:
 * additionalProperties false — `signedAt`, `signerRank`, `signerNodePath` or any other field → 400 VALIDATION_ERROR).
 * Query values are strings (kavach-api runs AJV without type coercion), so numbers are matched by pattern and parsed.
 */
export const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
export const LTREE_PATTERN = "^[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*$";
export const OUTPUT_TYPE_PATTERN = "^[A-Z][A-Z0-9_]{2,63}$";
export const APP_PATTERN = "^(kavach|dopams|forensic|social-media)$";
export const SUBJECT_REF_PATTERN = "^[a-z_]+(:|%3A|%3a)[0-9a-fA-F-]{36}$";

export const signoffRequestSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decision", "basis"],
  properties: {
    decision: { type: "string", enum: ["CONCUR", "MODIFY", "REJECT"] },
    basis: { type: "string", minLength: 20, maxLength: 4000 },
    modifiedPayload: { type: "object" },
  },
} as const;

export const outputIdParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["outputId"],
  properties: { outputId: { type: "string", pattern: UUID_PATTERN } },
} as const;

export const listQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["PENDING_REVIEW", "SIGNED_CONCUR", "SIGNED_MODIFIED", "REJECTED", "EXPIRED", "INFORMATIONAL"] },
    outputType: { type: "string", pattern: OUTPUT_TYPE_PATTERN },
    nodePath: { type: "string", maxLength: 1000, pattern: LTREE_PATTERN },
    createdAfter: { type: "string", maxLength: 40 },
    limit: { type: "string", pattern: "^(?:[1-9]\\d{0,2})$" },
    cursor: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

export const typeParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["outputType"],
  properties: { outputType: { type: "string", pattern: OUTPUT_TYPE_PATTERN } },
} as const;

export const typePatchSchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    informational: { type: "boolean" },
    adverseCapable: { type: "boolean" },
    minRankLevel: { type: "integer", minimum: 1, maximum: 7 },
    reason: { type: "string", minLength: 10, maxLength: 500 },
  },
} as const;

export const subjectParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["subjectRef"],
  properties: { subjectRef: { type: "string", maxLength: 120, pattern: SUBJECT_REF_PATTERN } },
} as const;

/** limit query (1..200, default 50); anything else → null (caller answers 400). */
export function parseLimit(raw: string | undefined, def = 50, max = 200): number | null {
  if (raw === undefined) return def;
  if (!/^[1-9]\d{0,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= max ? n : null;
}
