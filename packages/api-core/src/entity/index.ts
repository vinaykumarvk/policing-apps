// ADR-006 D-P5-1: the one entity fingerprint chassis (normalizers, keyed HMAC fingerprinter, entity.observed.v1 builder).
export { normalizePhone, normalizeNationalId, normalizeHandle, normalizeName, ageBand } from "./normalize";
export type { AgeBandInput } from "./normalize";
export {
  createFingerprinter,
  fingerprinterFromEnv,
  FingerprintConfigError,
  FINGERPRINT_KINDS,
  FINGERPRINT_KEY_MIN_LENGTH,
  FINGERPRINT_KEY_ID_PATTERN,
  ENTITY_FINGERPRINT_KEY_ENV,
  ENTITY_FINGERPRINT_KEY_ID_ENV,
} from "./fingerprint";
export type { Fingerprinter, FingerprintKind, FingerprintInput, EntityFingerprints } from "./fingerprint";
export { ENTITY_OBSERVED_TOPIC, buildObservationEnvelope, withCanonicalFingerprints } from "./observation";
export type { ObservationEnvelopeInput, EntityObservedData, SourceRef } from "./observation";
