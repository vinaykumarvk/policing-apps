// ADR-006 D-P4-1: the platform event chassis (envelope, outbox, relay, transports, consumer base, push handler).
export type { PlatformEventEnvelope } from "./catalogue";
export {
  buildEnvelope,
  validatePlatformEvent,
  EventContractError,
  isEventContractError,
  EVENT_CONTRACT_INVALID,
  orderingKeyOf,
  dlqTopic,
  envelopeHeaders,
} from "./envelope";
export type { BuildEnvelopeInput } from "./envelope";
export { outboxDdl, enqueueEvent, createOutboxRelay, defaultEventLogger } from "./outbox";
export type { EventLogger, OutboxRelay, OutboxRelayOptions, SweepResult, Queryable } from "./outbox";
export { kafkaTransport, pubsubTransport, memoryTransport, transportFromEnv } from "./transports";
export type {
  EventTransport,
  EventMessage,
  PublishedMessage,
  MemoryTransport,
  MemoryFailure,
  KafkaTransportOptions,
  PubSubTransportOptions,
} from "./transports";
export { createEventConsumer, runKafkaConsumer } from "./consumer";
export type { ConsumeOutcome, EventConsumer, EventConsumerOptions, HandleMessageMeta, RunKafkaConsumerOptions } from "./consumer";
export { registerPubSubPush, googleOidcVerifier } from "./pubsub-push";
export type { PubSubPushOptions, PushTokenVerifier } from "./pubsub-push";
