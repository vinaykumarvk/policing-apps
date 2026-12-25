// Live updates: tells open screens which incidents have changed. A message carries ids only, and only of incidents that the
// officer may open; the screen then reads them the usual way. It is a help and not the only way: a screen that gets no
// messages asks every few seconds instead.
import type { ServerResponse } from "node:http";
import pg, { type Pool } from "pg";
import { logWarn } from "@puda/api-core";
import { visibleIncidents, type Caller } from "./incidents";

const CHANNEL = "raise112_incident";
const GATHER_MS = 200;
const BEAT_MS = 5000;
const RETRY_MS = 2000;
const MOST = 1000;
const MOST_EACH = 10;
/** no stream outlives its token; this is the limit when the token does not say */
const LONGEST_MS = 5 * 60_000;
const UNREAD_BYTES = 64 * 1024;
const AT_ONCE = 5;

interface Stream { caller: Caller; out: ServerResponse; known: Set<string>; timer: NodeJS.Timeout }
const keyOf = (c: Caller) => JSON.stringify([c.userId, c.roles, c.scope]);

export class LiveUpdates {
  private streams = new Set<Stream>();
  private changed = new Set<string>();
  private client: pg.Client | null = null;
  private beat: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private gather: NodeJS.Timeout | null = null;
  private telling: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly pool: Pool) {}

  get size(): number {
    return this.streams.size;
  }

  /** Its own connection, because listening needs one that stays. */
  async start(): Promise<void> {
    if (this.closed) return;
    const client = new pg.Client({ ...this.pool.options, password: this.pool.options.password });
    const lost = () => this.lose(client);
    client.on("error", lost);
    client.on("end", lost);
    client.on("notification", (n) => {
      if (n.payload) this.changed.add(n.payload);
      this.gather ??= setTimeout(() => {
        this.gather = null;
        this.telling = this.telling.then(() => this.tell()).catch((e) => {
          logWarn("live updates could not be told", { code: (e as { code?: string }).code ?? (e as Error).name });
          this.endAll(); // the screens ask for themselves and come back
        });
      }, GATHER_MS);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      if (this.closed) return void (await client.end());
      this.client = client;
      this.beat = setInterval(() => void this.beatOnce(client), BEAT_MS);
    } catch {
      void client.end().catch(() => undefined);
      this.lose(client);
    }
  }

  private async beatOnce(client: pg.Client): Promise<void> {
    for (const s of this.streams) this.write(s, ": still here\n\n");
    let timer: NodeJS.Timeout | undefined;
    // a connection can be dead without a word
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error("no answer")), BEAT_MS - 500); });
    await Promise.race([client.query("SELECT 1"), late]).catch(() => this.lose(client)).finally(() => clearTimeout(timer));
  }

  /** Without the database's signal nobody would be told: every stream ends, so that the screens ask for themselves. */
  private lose(client: pg.Client): void {
    if (this.client && this.client !== client) return;
    if (this.beat) clearInterval(this.beat);
    [this.client, this.beat] = [null, null];
    client.removeAllListeners("notification");
    void client.end().catch(() => undefined);
    this.endAll();
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.start();
    }, RETRY_MS);
  }

  /** False: not now. The screen then asks every few seconds. */
  async open(caller: Caller, out: ServerResponse, untilMs: number | null): Promise<boolean> {
    if (!this.client || this.closed || this.streams.size >= MOST || [...this.streams].filter((s) => s.caller.userId === caller.userId).length >= MOST_EACH) return false;
    const left = Math.min(LONGEST_MS, (untilMs ?? Date.now() + 60_000) - Date.now());
    if (left <= 0) return false;
    const s: Stream = { caller, out, known: new Set(), timer: setTimeout(() => this.end(s), left) };
    this.streams.add(s); // from here on nothing is missed
    out.on("close", () => this.end(s));
    out.on("error", () => this.end(s));
    try {
      for (const i of await visibleIncidents(this.pool, caller, { limit: 100, urgentFirst: true, withoutData: true })) s.known.add(i.incidentId);
    } catch (e) {
      this.drop(s);
      throw e;
    }
    if (!this.streams.has(s)) return false;
    // no buffering on the way: the edge would otherwise hold messages back
    out.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no", "x-content-type-options": "nosniff", connection: "close" }); // a connection kept for reuse would hold up a stopping server
    this.write(s, "event: open\ndata: {}\n\n");
    return true;
  }

  private async tell(): Promise<void> {
    const ids = [...this.changed];
    this.changed.clear();
    if (!ids.length) return;
    const groups = new Map<string, Stream[]>();
    for (const s of this.streams) groups.set(keyOf(s.caller), [...(groups.get(keyOf(s.caller)) ?? []), s]);
    const waiting = [...groups.values()];
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let g = waiting.pop(); g; g = waiting.pop()) {
        const now = new Set((await visibleIncidents(this.pool, g[0].caller, { incidentIds: ids, limit: ids.length, withoutData: true })).map((i) => i.incidentId));
        for (const s of g) {
          // also one that has just left this officer's work: it must go from their screen
          const news = ids.filter((id) => now.has(id) || s.known.has(id));
          for (const id of ids) now.has(id) ? s.known.add(id) : s.known.delete(id);
          if (news.length) this.write(s, `data: ${JSON.stringify({ incidents: news })}\n\n`);
        }
      }
    }));
  }

  private write(s: Stream, text: string): void {
    if (!s.out.headersSent || s.out.writableEnded) return;
    s.out.write(text);
    if (s.out.writableLength > UNREAD_BYTES) s.out.destroy(); // nobody reads it any more
  }

  private drop(s: Stream): void {
    clearTimeout(s.timer);
    this.streams.delete(s);
  }

  private end(s: Stream): void {
    this.drop(s);
    if (s.out.headersSent && !s.out.writableEnded) s.out.end();
  }

  private endAll(): void {
    for (const s of [...this.streams]) this.end(s);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of [this.beat, this.retry, this.gather]) if (t) clearTimeout(t);
    this.endAll();
    await this.telling;
    await this.client?.end().catch(() => undefined);
    this.client = null;
  }
}

/** When the token that opened a request runs out. It has been verified already; here only its end is read. */
export function tokenEnd(headers: { authorization?: string; cookie?: string }, cookie: string): number | null {
  const token = /^Bearer\s+(\S+)/i.exec(headers.authorization ?? "")?.[1] ?? headers.cookie?.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
  try {
    const { exp } = JSON.parse(Buffer.from(token!.split(".")[1], "base64url").toString());
    return typeof exp === "number" ? exp * 1000 : null;
  } catch {
    return null;
  }
}
