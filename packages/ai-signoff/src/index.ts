/**
 * @puda/ai-signoff — universal AI sign-off gate (LLD FR-012; SU-AI-SIGNOFF v6).
 * The only code that writes ai_output and ai_signoff. signOff() (the INSERT) is module-private to signoff.ts; every
 * caller goes through signOffAndApply().
 */
export {
  aiSignoffMigrations,
  aiSignoffMigrationSql,
  aiSignoffMigrationTransform,
  migratorDatabaseUrl,
  AI_SIGNOFF_MIGRATIONS_DIR,
  AI_SIGNOFF_MIGRATION_PREFIX,
  APP_IDS,
} from "./migrations";
export type { AppId } from "./migrations";
export type {
  AiOutput,
  AiOutputType,
  Decision,
  LegacyStateHandler,
  LegacyStateRegistry,
  ModifyValidator,
  OutputStatus,
  PostingClaim,
  RaiseOutputInput,
  SignOffArgs,
  SignOffOptions,
  SignOffResult,
  Signoff,
  SignoffAuditEntry,
  SignerPosting,
  VerifiedPrincipal,
} from "./types";
export { SignoffError, signoffError, mapDbError, toSignoffError, mapSignoffError, isInfrastructureError, SIGNOFF_HTTP } from "./errors";
export { covers, signerFromClaims, isSignableBy } from "./eligibility";
export type { IneligibleReason, EligibleSigner, EligibilityPosting } from "./eligibility";
export { raiseOutput } from "./raise";
export { signOffAndApply, assertHumanPrincipal } from "./signoff";
export { assertUsable, usablePayload } from "./usable";
export { list, get, encodeCursor, decodeCursor, isUuid, isLtree, OUTPUT_STATUSES } from "./query";
export type { ListQuery } from "./query";
export { listTypes, updateType } from "./types-admin";
export { expireDue, sweepOnce, startExpirySweep, EXPIRY_SWEEP_INTERVAL_MS, EXPIRY_LOCK_KEY } from "./expiry";
export { assertRegistryComplete, lookupHandler } from "./registry";
export {
  registerAiSignoffRoutes,
  runSignoff,
  signoffRateLimit,
  isSignoffLimiter,
  SIGNOFF_SHARED_STORE_FLAG,
  auditRequestId,
  OFFICER_ROLES,
  ANALYST_ROLE,
  PLATFORM_ADMIN_ROLE,
  SIGNOFF_RATE_LIMIT,
  logAuditFailure,
} from "./routes";
export type { AiSignoffRouteDeps, SignoffBody, SignoffOutcome } from "./routes";
export {
  LEGACY_SIGNOFF_PROPERTIES,
  legacySignoffBodySchema,
  resolveSignoffPrincipal,
  runLegacySignoff,
  sendOutcome,
  nodePathForUnit,
  parentNodePathForUnit,
  raiseAndLink,
  dbContentHash,
  legacyBackfillRequester,
  lazyRaiseRequester,
} from "./legacy";
export type { LegacySignoffDeps, RaiseAndLinkInput } from "./legacy";
export {
  createDomainSignoff,
  localUserId,
  localActor,
  transitionOrThrow,
  TRANSITION_FAILURE_POLICIES,
  refuseIfAlreadySigned,
  sendGateError,
  DOMAIN_AUDIT_TABLES,
  ZERO_UUID,
} from "./domain";
export type {
  DomainAppId,
  DomainAuditTable,
  DomainAuditEvents,
  DomainAuditRow,
  DomainSignoff,
  DomainSignoffConfig,
  DelegationAuthFactories,
  ExecuteTransition,
  LocalActor,
  RaiseAudit,
  TransitionFailurePolicy,
  TransitionOnClient,
  TransitionResult,
} from "./domain";
export { signoffRequestSchema, parseLimit, UUID_PATTERN, LTREE_PATTERN, OUTPUT_TYPE_PATTERN, APP_PATTERN } from "./schemas";
