// Types
export type {
  AuthPayload,
  AuthUser,
  AuthResult,
  ApiError,
  QueryFn,
  GetClientFn,
  PoolClientLike,
} from "./types";

// Errors
export { sendError, sendApiError, send400, send401, send403, send404, validateFilePath } from "./errors";

// Logging
export { logInfo, logWarn, logError } from "./logging/logger";
export { setLogContext, getLogContext } from "./logging/log-context";
export type { LogContext } from "./logging/log-context";
export { redactValue } from "./logging/redact";

// Auth
export {
  hashPassword,
  verifyPassword,
  getUserRoles,
  authenticate,
  createUser,
} from "./auth/local-auth";
export type { OidcConfig } from "./auth/types";
export { createOidcAuth } from "./auth/oidc-auth";
export type { OidcAuth } from "./auth/oidc-auth";
export { createLdapAuth } from "./auth/ldap-auth";
// FR-015 (AP KAVACH P05): platform launch-token exchange, direct-login gate, startup guard, public auth config
export { registerPlatformSsoRoute, PLATFORM_SSO_ROUTE, PLATFORM_SSO_RATE_LIMIT } from "./auth/platform-sso";
export type { PlatformSsoOptions, PlatformSsoUser } from "./auth/platform-sso";
export {
  isDirectLoginEnabled,
  isDirectLoginBlocked,
  registerDirectLoginGate,
  DIRECT_LOGIN_ALLOWED_ROUTES,
  AUTH_ROUTE_PREFIX,
} from "./auth/direct-login";
export {
  assertSecurityConfigAtStartup,
  securityConfigProblems,
  jwtSecretFingerprint,
  FATAL_DIRECT_LOGIN,
  FATAL_PLATFORM_LOGIN_URL,
  FATAL_JWT_EXPIRES_IN,
  FATAL_JWT_EXPIRES_IN_INVALID,
  FATAL_DB_OWNER,
} from "./auth/startup-guard";
export type { StartupGuardOptions } from "./auth/startup-guard";
export { registerAuthConfigRoute, DEFAULT_PLATFORM_LOGIN_URL } from "./routes/auth-config";
export type { LdapAuth, LdapAuthConfig, LdapAuthResult } from "./auth/ldap-auth";
// ADR-006 P1-04: shared domain verifier (platform access tokens only)
export {
  createPlatformTokenAuth,
  registerPlatformAuthMeRoute,
  platformJwksFromEnv,
  defaultUpsertActor,
  usernameMappedUpsertActor,
  DEFAULT_ACTOR_UPSERT_SQL,
  ACTOR_BY_USERNAME_SQL,
  ACTOR_INSERT_SQL,
  ACTOR_RENAME_SQL,
  DEFAULT_PLATFORM_USER_TYPE,
  PLATFORM_ACTOR_CACHE_TTL_MS,
  PLATFORM_ACTOR_CACHE_MAX,
} from "./auth/platform-token-auth";
export type {
  PlatformTokenAuth,
  PlatformTokenAuthConfig,
  PlatformTokenErrorCode,
  PlatformActor,
  PlatformActorRecord,
  UpsertActorFn,
} from "./auth/platform-token-auth";

// Middleware
export {
  createAuthMiddleware,
  parseDurationSeconds,
  sessionLifetimeSeconds,
  MAX_SESSION_SECONDS,
  DEFAULT_SESSION_DURATION,
} from "./middleware/auth-middleware";
export type { AuthMiddleware, AuthMiddlewareConfig } from "./middleware/auth-middleware";
export { createAuditLogger } from "./middleware/audit-logger";
export type { AuditLogger, AuditLoggerConfig } from "./middleware/audit-logger";
export { createIdempotencyMiddleware } from "./middleware/idempotency";
export { createRoleGuard } from "./middleware/role-guard";
export type { RoleGuardDenial } from "./middleware/role-guard";
export type { IdempotencyMiddleware, IdempotencyMiddlewareConfig } from "./middleware/idempotency";

// Scheduler
export { createSlaScheduler } from "./scheduler/sla-scheduler";
export type { SlaScheduler, SlaSchedulerConfig } from "./scheduler/sla-scheduler";

// Routes
export { createAuthRoutes } from "./routes/auth-routes";
export type { AuthRouteDeps } from "./routes/auth-routes";
export { createAdminRoutes } from "./routes/admin-routes";
export type { AdminRouteDeps } from "./routes/admin-routes";
export { createConfigRoutes } from "./routes/config-routes";
export type { ConfigRouteDeps } from "./routes/config-routes";
export { createNotificationRoutes } from "./routes/notification-routes";
export type { NotificationRouteDeps } from "./routes/notification-routes";
export { createTaskRoutes } from "./routes/task-routes";
export type { TaskRouteDeps } from "./routes/task-routes";
export { createOidcRoutes } from "./routes/oidc-routes";
export type { OidcRouteDeps } from "./routes/oidc-routes";
export { createConfigGovernanceRoutes } from "./routes/config-governance-routes";
export type { ConfigGovernanceRouteDeps } from "./routes/config-governance-routes";
export {
  createNlQueryRoutes, runNlQuery, detectLanguage, isPipelineMode, isDbUnavailable, NlQueryRejectedError, QUERY_REJECTED_MESSAGES, RowsFirstRegistry,
} from "./routes/nl-query-routes";
export type {
  NlQueryRouteDeps, NlQueryPattern, NlPrincipal, NlQueryInput, NlQueryOutcome, NlQueryResponse, NlQueryLogEntry,
  NlDictionary, NlMaskingHooks, NlSqlValidation, NlScopedResult, NlAuditEntry, NlLanguage, NlRoute, NlRequestedRoute,
  SqlRejectReasonAll, TraceStep, NlHybridHooks, NlRetrievedChunk, NlCall, NlProvisionalResponse,
} from "./routes/nl-query-routes";
export { createPageAgentRoutes } from "./routes/page-agent-routes";
export type { PageAgentRouteDeps } from "./routes/page-agent-routes";
export { createFeatureToggleRoutes } from "./routes/feature-toggle-routes";
export type { FeatureToggleRouteDeps } from "./routes/feature-toggle-routes";
export { createLlmConfigRoutes } from "./routes/llm-config-routes";
export type { LlmConfigRouteDeps } from "./routes/llm-config-routes";

// LLM
export { createLlmProvider, textOf } from "./llm/llm-provider";
export type {
  LlmProvider,
  LlmProviderDeps,
  LlmProviderConfig,
  LlmUseCase,
  LlmMessage,
  LlmCompletionRequest,
  LlmCompletionResponse,
  JsonFieldSpec,
  PartSource,
  LlmTextPart,
  LlmImagePart,
} from "./llm/llm-provider";
// LLM gateway route layer (AP KAVACH: SU-GATEWAY-ROUTES, SU-PII-MASKER, SU-GATEWAY-EMBED, SU-GATEWAY-VISION)
export { LlmUnavailableError, isLlmUnavailableError, LlmCallAbortedError, isLlmCallAbortedError } from "./llm/errors";
export type { LlmUnavailableCause } from "./llm/errors";
export { renderPrompt, JSON_INSTRUCTION, REPAIR_PROMPT } from "./llm/route-call";
export type { RouteCallRequest, RouteCallResult, JsonSchemaLite, JsonFieldType } from "./llm/route-call";
export { hedgePolicy, HEDGE_DEFAULT_AFTER_MS, HEDGE_DEFAULT_MAX_INFLIGHT } from "./llm/hedge";
export type { HedgeInfo, HedgePolicy } from "./llm/hedge";
export {
  createMaskContext, maskWithContext, maskRows, unmaskForCaller, maskText, addKnownValue, isWithinScope,
} from "./llm/pii-masker";
export type { MaskContext, MaskEntry, MaskHints, MaskOrigin, MaskResult, KnownValue, PiiKind } from "./llm/pii-masker";
export { COMMON_WORDS } from "./llm/gazetteer-common";
export { EMBEDDING_DIMENSIONS, MAX_EMBED_BATCH, EMBEDDING_PROMPT_VERSION } from "./llm/embed";
export type { EmbedRequest, EmbedResult } from "./llm/embed";
export { normaliseVision } from "./llm/vision";
export type { VisionRequest, VisionResult, VisionObject, VisionCategory, VisionMime } from "./llm/vision";
// Field encryption (LLD FR-015 WP-9, AMB-20)
export { encryptField, decryptField, fieldAad, isEncryptedField, fieldEncryptionKeyProblem, FieldEncryptionError, FIELD_ENC_PREFIX, FIELD_HKDF_SALT } from "./security/field-encryption";

// App builder
export { createApp } from "./app-builder";
export type { AppBuilderConfig, SwaggerTag } from "./app-builder";

// DB
export { createPool } from "./db";
export type { CreatePoolConfig } from "./db";

// Testing
export { createTestHelpers } from "./testing/test-helpers";
export type { TestHelperConfig } from "./testing/test-helpers";
export { ensureTestPlatformKey, mintTestAccessToken, refusedTestTokens, TEST_TOKEN_TENANT } from "./testing/platform-token";
export type { TestPlatformKey, TestAccessTokenInput } from "./testing/platform-token";

// Migrations (LLD FR-001 D-1)
export { runMigrations, SHARED_MIGRATIONS_DIR } from "./migrations/runner";
export type { MigrationSource, RunMigrationsOptions } from "./migrations/runner";

// FR-008 (AP KAVACH P07): domain data scoping by hierarchy paths, and the organization_unit.hierarchy_path backfill
export {
  resolveDataScope,
  unitPathPredicate,
  scopeFilter,
  pushScopeCondition,
  legacyUnitEquals,
  AP_TENANT_ID,
  UNMAPPED_UNIT_PATH,
} from "./auth/data-scope";
export type { DataScope, ScopePredicate } from "./auth/data-scope";
export {
  applyHierarchyBackfill,
  readOrgUnitMap,
  loadNodePaths,
  DEFAULT_ORG_UNIT_MAP,
  DEFAULT_HIERARCHY_FILES,
} from "./migrations/hierarchy-backfill";
export type { BackfillApp, HierarchyBackfillOptions, HierarchyBackfillResult, OrgUnitMapRow } from "./migrations/hierarchy-backfill";
// Reverse-proxy trust (AM-P12-TRUSTPROXY): Fastify trustProxy from TRUST_PROXY
export { parseTrustProxy } from "./security/trust-proxy";
// PPB-002 (AM-PPB002): shared rate-limit store in the service's own database; fail-closed auth-state error
export {
  createPgRateLimitStore,
  AuthStateUnavailableError,
  isAuthStateUnavailable,
  sendAuthStateUnavailable,
  AUTH_STATE_UNAVAILABLE,
  AUTH_STATE_RETRY_AFTER_S,
  RATE_LIMIT_MAX_KEY_LENGTH,
} from "./security/pg-rate-limit-store";
export type { PgRateLimitStoreOptions } from "./security/pg-rate-limit-store";
