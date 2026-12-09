// Fixture: a registered backend whose topic constants and HTTP env reads all appear in its catalogue.
export const DEMO_TOPIC = "demo.thing.v1";
export const DEMO_DLQ_TOPIC = "demo.thing.v1.dlq";
export const subscription = { topic: "demo.thing.v1" };
export const peer = process.env.PEER_API_URL;
