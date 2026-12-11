// ADR-006 D-P5-2 (case-fir producer): entity.observed.v1 for FIR accused, on the real case_fir database and a real Kafka
// broker. With a fingerprinter the connector asks for cctns.person.identifiers.read, getFir runs before the cursor
// transaction, one observation per ACC person (never VIC/COMP/WIT) lands in the outbox in the same transaction as
// cctns.fir.v1, fingerprints are the api-core chassis' HMACs of the unmasked identifiers, nothing raw is stored, a re-poll
// neither refetches nor duplicates, and a detail failure keeps the cursor. Without a fingerprinter nothing changes.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFingerprinter, kafkaTransport, validatePlatformEvent, type EventTransport, type Fingerprinter } from "@puda/api-core";
import { CctnsConnector, CCTNS_SCOPES } from "@puda/api-integrations";
import { connectorScopes, PERSON_IDENTIFIERS_SCOPE } from "../entity-observations";
import { createIngestion, type Ingestion } from "../ingestion";
import { capture, cursorOf, firBase, newPool, readTopic, resetCaseFir, startFakeFeed, testEnv, testKafka, waitFor, type FakeFeed, type FeedPerson } from "./helpers";

const TOPIC = "entity.observed.v1";
let pool: pg.Pool;
let feed: FakeFeed;
let fp: Fingerprinter;
const live: Ingestion[] = [];

function kt(): EventTransport {
  return kafkaTransport({ brokers: testEnv().brokers, clientId: `case-fir-obs-test-${process.pid}` });
}

function ingest(o: { fingerprinter: Fingerprinter | null; transport?: EventTransport | null }) {
  const cap = capture();
  const connector = new CctnsConnector({
    baseUrl: feed.baseUrl, clientId: feed.clientId, clientSecret: feed.clientSecret, mode: "simulator", scopes: connectorScopes(o.fingerprinter),
  });
  const ing = createIngestion({
    pool,
    connector,
    transport: o.transport ?? null,
    pollIntervalMs: 0,
    relayIntervalMs: 0,
    log: cap.log,
    retry: { calculateDelay: () => 10 },
    observations: o.fingerprinter ? { fingerprinter: o.fingerprinter, getFir: (id) => connector.getFir(id) } : null,
  });
  live.push(ing);
  return { ing, logs: cap.lines };
}

function persons(base: number): FeedPerson[] {
  return [
    { person_id: base + 1, name_en: "Testaccused  Onefirst", age_yrs: 34, gender_cd: "M", role_cd: "ACC", mobile_no: "+91 98450 12345", uid_no: "234567890124" },
    { person_id: base + 2, name_en: "Testaccused Twosecond", age_yrs: null, gender_cd: "F", role_cd: "ACC", mobile_no: "09123400001", uid_no: null },
    { person_id: base + 3, name_en: "Testvictim Threethird", age_yrs: 29, gender_cd: "F", role_cd: "VIC", mobile_no: "9988700002", uid_no: "345678901235" },
    { person_id: base + 4, name_en: "Testwitness Fourfourth", age_yrs: 52, gender_cd: "M", role_cd: "WIT", mobile_no: "9876500003", uid_no: null },
  ];
}
const RAW = (ps: FeedPerson[]) => ps.flatMap((p) => [p.mobile_no, p.uid_no, p.name_en, ...p.name_en.split(/\s+/)]).filter((x): x is string => !!x && x.length >= 4);

async function outbox(topic: string) {
  return (await pool.query<{ event_key: string; envelope: Record<string, any> }>("SELECT event_key, envelope FROM case_fir.event_outbox WHERE topic = $1 ORDER BY id", [topic])).rows;
}

async function rawLeaks(raws: string[]): Promise<string[]> {
  const tabs = (await pool.query<{ s: string; t: string }>(
    "SELECT table_schema s, table_name t FROM information_schema.tables WHERE table_schema = 'case_fir' AND table_type = 'BASE TABLE'",
  )).rows;
  const re = raws.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const out: string[] = [];
  for (const { s, t } of tabs) {
    const n = (await pool.query(`SELECT count(*)::int n FROM "${s}"."${t}" x WHERE x::text ~* $1`, [re])).rows[0].n;
    if (n) out.push(`${s}.${t}`);
  }
  return out;
}

beforeAll(async () => {
  pool = newPool();
  fp = createFingerprinter({ key: randomBytes(32).toString("hex"), keyId: "test-k1" });
  await kt().ensureTopics(["cctns.fir.v1", "cctns.fir.v1.dlq", TOPIC, `${TOPIC}.dlq`]);
});
beforeEach(async () => {
  await resetCaseFir(pool);
  feed = await startFakeFeed();
});
afterEach(async () => {
  while (live.length) await live.pop()?.stop();
  await feed.close();
});
afterAll(async () => {
  await pool.end();
});

describe("case-fir entity.observed.v1 for FIR accused (D-P5-2)", () => {
  it("connector scopes: identifiers scope only with a fingerprinter", () => {
    expect(connectorScopes(null)).toBe(CCTNS_SCOPES);
    expect(connectorScopes(fp).split(" ")).toEqual([...CCTNS_SCOPES.split(" "), PERSON_IDENTIFIERS_SCOPE]);
  });

  it("one observation per accused per change in the cursor transaction; chassis fingerprints; accused only; nothing raw stored", async () => {
    const f = firBase();
    const ps = persons(f * 10);
    feed.setPersons(f, ps);
    feed.setPersons(f + 1, []);
    const [c1, c2, c3] = feed.push({ fir_id: f, ps_cd: "PS0412" }, { fir_id: f + 1, ps_cd: "PS0413" }, { fir_id: f, record_version: 2, ps_cd: "PS0412" });
    const { ing } = ingest({ fingerprinter: fp, transport: kt() });
    await ing.start();
    expect(await ing.pollNow()).toMatchObject({ state: "IDLE", cursor: "3" });
    expect(feed.tokenScopes).toEqual([`${CCTNS_SCOPES} ${PERSON_IDENTIFIERS_SCOPE}`]);
    expect(feed.hits.filter((h) => h.path.startsWith("/firs/")).map((h) => h.path)).toEqual([`/firs/${f}`, `/firs/${f + 1}`, `/firs/${f}`]);

    const rows = await outbox(TOPIC);
    const accused = ps.filter((p) => p.role_cd === "ACC");
    const want = [c1, c3].flatMap((c) => accused.map((p) => `case-fir:person:${p.person_id}:${c.change_seq}`));
    expect(rows.map((r) => r.event_key).sort()).toEqual(want.sort());
    expect(c2.change_seq).toBe(2); // FIR without persons: no observation
    for (const r of rows) {
      const env = validatePlatformEvent(TOPIC, r.envelope);
      const d = env.data as Record<string, any>;
      const p = accused.find((x) => d.source_ref.record_id === `person:${x.person_id}`)!;
      const c = d.record_version === c1.change_seq ? c1 : c3;
      expect(env).toMatchObject({ producer: "case-fir", actor: { sub: "case-fir", kind: "service" }, data_classification: "synthetic", scope: { tenant: "ap-police", nodes: [`ps:${c.ps_cd}`] } });
      expect(d).toMatchObject({ source_key: `case-fir:person:${p.person_id}`, entity_type: "person", status: "active", fingerprint_key_id: "test-k1" });
      expect(d.context_refs).toEqual([{ service: "case-fir", record_id: `fir:${f}` }]);
      expect(d.fingerprints).toEqual(fp.fingerprints({ phones: [p.mobile_no], nationalIds: [p.uid_no], name: p.name_en, age: p.age_yrs ?? undefined }));
      expect(d.fingerprints.phone).toHaveLength(1);
    }
    // the observations share the cctns.fir.v1 transaction: correlation + causation link to the change's event
    const fir = await outbox("cctns.fir.v1");
    const byKey = new Map(fir.map((r) => [r.event_key, r.envelope]));
    for (const r of rows) {
      const parent = byKey.get(`${f}:${r.envelope.data.record_version === c1.change_seq ? 1 : 2}`)!;
      expect(r.envelope.correlation_id).toBe(parent.correlation_id);
      expect(r.envelope.causation_id).toBe(parent.event_id);
    }
    expect(await rawLeaks(RAW(ps))).toEqual([]);

    // re-poll over the re-scan window: no refetch, no duplicate row
    await ing.pollNow();
    expect(feed.hits.filter((h) => h.path.startsWith("/firs/"))).toHaveLength(3);
    expect((await outbox(TOPIC)).length).toBe(want.length);

    // published on Kafka, keyed by source_key, no raw identifier in any message
    await waitFor(async () => Number((await pool.query("SELECT count(*) n FROM case_fir.event_outbox WHERE published_at IS NULL")).rows[0].n) === 0, 30_000, "relay published");
    const msgs = (await readTopic(testKafka(), TOPIC)).filter((m) => want.some((k) => JSON.parse(m.value).event_key === k));
    expect(msgs).toHaveLength(want.length);
    for (const m of msgs) {
      expect(m.key).toBe(JSON.parse(m.value).data.source_key);
      for (const raw of RAW(ps)) expect(m.value.toLowerCase()).not.toContain(raw.toLowerCase());
    }
  });

  it("a FIR detail failure fails the poll: no cctns.fir.v1, no observation, cursor stays; recovery enqueues once", async () => {
    const f = firBase();
    feed.setPersons(f, persons(f * 10));
    feed.push({ fir_id: f });
    feed.setRule(({ path }) => (path.startsWith("/firs/") ? { status: 503, body: { error: "CCTNS_UNAVAILABLE" } } : null));
    const { ing, logs } = ingest({ fingerprinter: fp });
    const st = await ing.pollNow();
    expect(st).toMatchObject({ state: "DEGRADED", lastErrorCode: "CCTNS_UNAVAILABLE" });
    expect(await cursorOf(pool)).toBe(0n);
    expect(await outbox("cctns.fir.v1")).toEqual([]);
    expect(await outbox(TOPIC)).toEqual([]);
    for (const raw of RAW(persons(f * 10))) expect(JSON.stringify(logs).toLowerCase()).not.toContain(raw.toLowerCase());
    feed.setRule(null);
    expect(await ing.pollNow()).toMatchObject({ state: "IDLE", cursor: "1" });
    expect((await outbox(TOPIC)).map((r) => r.event_key).sort()).toEqual([`case-fir:person:${f * 10 + 1}:1`, `case-fir:person:${f * 10 + 2}:1`]);
  });

  it("without a fingerprinter: today's scopes, no FIR detail fetch, no observation", async () => {
    const f = firBase();
    feed.setPersons(f, persons(f * 10));
    feed.push({ fir_id: f }, { fir_id: f, record_version: 2 });
    const { ing } = ingest({ fingerprinter: null });
    expect(await ing.pollNow()).toMatchObject({ state: "IDLE", cursor: "2" });
    expect(feed.tokenScopes).toEqual([CCTNS_SCOPES]);
    expect(feed.hits.some((h) => h.path.startsWith("/firs/"))).toBe(false);
    expect(await outbox(TOPIC)).toEqual([]);
    expect((await outbox("cctns.fir.v1")).map((r) => r.event_key)).toEqual([`${f}:1`, `${f}:2`]);
  });
});
