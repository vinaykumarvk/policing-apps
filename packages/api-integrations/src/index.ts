// Reports (Phase 4)
export { createPdfGenerator, DRAFT_NOTICE, DRAFT_NOTICE_EN, DRAFT_NOTICE_TE, teluguFontPath } from "./reports/pdf-generator";
export type { PdfGeneratorConfig, ReportTemplate, ReportSection, PageStamp } from "./reports/pdf-generator";
export { createDocxGenerator } from "./reports/docx-generator";

// Connectors (Phase 6)
export type { ExternalConnector, ConnectorResult, ConnectorItem, ConnectorMode } from "./connectors/types";
export { createConnectorScheduler } from "./connectors/connector-scheduler";
export { createRetryHandler } from "./connectors/retry";
export { createDeadLetterQueue } from "./connectors/dead-letter";

// CCTNS connector, cursor poller, cctns.fir.v1 events, Kafka factory (AP KAVACH FR-009)
export { resolveConnectorMode, connectorModeVar } from "./connectors/connector-mode";
export { CctnsConnector, CctnsHttpError, CCTNS_PAGE_LIMIT, CCTNS_PERSON_IDENTIFIERS_SCOPE, CCTNS_SCOPES } from "./connectors/cctns-connector";
export type { CctnsConnectorConfig, CctnsChange, CctnsChangesPage, CctnsFirDetail, CctnsFirRecord, CctnsStation, CctnsPerson } from "./connectors/cctns-connector";
export {
  FIR_TOPIC,
  FIR_DLQ_TOPIC,
  FIR_EVENT_HEADERS,
  eventKey,
  buildFirEvent,
  validateFirEvent,
  validateDlqRecord,
  firPartitioner,
  partitionKeyOf,
} from "./connectors/cctns-event";
export type { FirEventV1, FirDlqRecord } from "./connectors/cctns-event";
export { createCursorPoller, CCTNS_RESCAN_WINDOW_SEQ, CCTNS_POLLER_LOCK_KEY, CCTNS_DEGRADED_INTERVAL_MS } from "./connectors/cctns-poller";
export type { CursorPoller, CursorPollerDeps, CursorPollerSink, CursorPollerConnector, PollerStatus, PollerState } from "./connectors/cctns-poller";
export { createKafka, createIdempotentProducer, ensureTopics, kafkaReachable, kafkaBrokers, FIR_TOPICS, KAFKA_RETRY } from "./connectors/kafka";

// ADR-006 platform catalogue (P0-02 service catalogue)
export * from "./platform-catalogue";

// Evidence (Phase 7)
export { createEvidencePackager } from "./evidence/evidence-packager";

// Dashboard (Phase 5)
export { buildFilterClauses } from "./dashboard/filters";
export type { DashboardFilters, FilterResult } from "./dashboard/filters";
export { askSource, askSources, checkSourceConfig, readCallFeed, readLiveCalls, readLiveSound, readRecording, SOURCE_IDS, SOURCE_TIMEOUT_MS, startDemo } from "./connectors/source-query";
export type { CallItem, CallPage, LiveCall, SourceAnswer, SourceConfig, SourceConfigs, SourceData, SourceId, SourceQuery, SourceRecord, SourceStatus } from "./connectors/source-query";
