// The road map and the shortest-time search on it. It runs inside this service, so no incident's place is ever sent to a map
// company. Times are estimates from the kind of road: there is no live traffic, and turn bans are not in the map.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { metresBetween } from "../geo/repeats";

export interface Point { latitude: number; longitude: number }
/** What scripts/build-roads.py writes. nodes and shapes: latitude, longitude in 1/100000 degree. A link road's class is 10 higher. */
export interface RoadFile {
  source: string;
  asOf: string;
  box: [south: number, west: number, north: number, east: number];
  names: string[];
  nodes: number[];
  edges: [from: number, to: number, metres: number, cls: number, oneWay: number, name: number, shape: number[]][];
}
/** km/h: motorway, trunk, primary, secondary, tertiary, unclassified, residential, living street */
const SPEED = [60, 35, 30, 26, 22, 18, 15, 10];
const CELL = 200; // 1/100000 degree, about 200 m
const SNAP_M = 300;
const NONE = -1;

/** as near as the nearest road: the place of a call is not known better than this */
const AS_NEAR_M = 15;
/** For a vehicle that reports its own position: the road below a flyover, or the other carriageway, is not its road. */
export const ON_ROAD_M = 3;
/** seconds per metre between a place and its road, 10 km/h */
const OFF_ROAD = 0.36;

/** A place on a road: `t` is how far along the road it lies, 0 to 1. */
export interface Spot { edge: number; t: number; offM: number }
/** The nearest road, and in `spots` every road about as near: at a junction one may start on any of them. `node`: the junction itself. */
export interface Snap extends Spot { spots: Spot[]; node?: number }
export interface Reach { start: Snap; seconds: Float64Array; via: Int32Array }
/** Roads leading out of (or into) each junction, laid flat: the search reads these a hundred thousand times. */
interface Net { start: Int32Array; arcs: Int32Array; next: Int32Array; time: Float64Array }
// One search at a time uses these: it never waits for anything.
let [heap, cost] = [new Int32Array(1024), new Float64Array(1024)];

let turn: Promise<void> = Promise.resolve();
/** Wait for this before a search. Searches go one at a time with room between them, so that many officers at once do not stop the service. */
export const myTurn = (): Promise<void> => (turn = turn.then(() => new Promise((done) => setImmediate(done))));

export class RoadMap {
  readonly source: string;
  readonly asOf: string;
  readonly box: RoadFile["box"];
  private readonly count: number;
  private readonly out: Net;
  private readonly into: Net;
  private readonly time: Float64Array;
  private readonly cells = new Map<number, number[]>();
  /** junctions that can be reached from the main road net and lead back to it */
  private readonly main: Uint8Array;

  constructor(private readonly f: RoadFile) {
    [this.source, this.asOf, this.box, this.count] = [f.source, f.asOf, f.box, f.nodes.length / 2];
    this.time = Float64Array.from(f.edges, (e) => (e[2] / 1000 / (SPEED[e[3] % 10] * (e[3] >= 10 ? 0.8 : 1))) * 3600);
    // arc = edge * 2, + 1 when it is driven against its drawing
    const build = (from: 0 | 1): Net => {
      const start = new Int32Array(this.count + 1);
      f.edges.forEach((e) => { start[(from ? e[1] : e[0]) + 1]++; if (!e[4]) start[(from ? e[0] : e[1]) + 1]++; });
      for (let i = 0; i < this.count; i++) start[i + 1] += start[i];
      const at = start.slice();
      const arcs = new Int32Array(start[this.count]);
      f.edges.forEach((e, i) => { arcs[at[from ? e[1] : e[0]]++] = i * 2; if (!e[4]) arcs[at[from ? e[0] : e[1]]++] = i * 2 + 1; });
      return { start, arcs, next: arcs.map((arc) => this.endOf(arc, from ? 0 : 1)), time: Float64Array.from(arcs, (arc) => this.time[arc >> 1]) };
    };
    this.out = build(0);
    this.into = build(1);
    this.main = this.mainNet();
    f.edges.forEach((e, i) => {
      if (!this.main[e[0]] || !this.main[e[1]]) return;
      const line = this.line(i);
      const [y, x] = [line.map((p) => p[0]), line.map((p) => p[1])];
      for (let a = Math.floor(Math.min(...y) / CELL); a <= Math.floor(Math.max(...y) / CELL); a++)
        for (let b = Math.floor(Math.min(...x) / CELL); b <= Math.floor(Math.max(...x) / CELL); b++) {
          const k = a * 1e6 + b;
          this.cells.get(k)?.push(i) ?? this.cells.set(k, [i]);
        }
    });
  }

  /** The junction an arc starts from (0) or leads to (1). */
  private endOf(arc: number, end: 0 | 1): number {
    const e = this.f.edges[arc >> 1];
    return ((arc & 1) ^ end) === 0 ? e[0] : e[1];
  }
  private flood(from: number, { start, next: nexts }: Net): Uint8Array {
    const [seen, todo] = [new Uint8Array(this.count), [from]];
    seen[from] = 1;
    while (todo.length) {
      const n = todo.pop()!;
      for (let i = start[n]; i < start[n + 1]; i++) {
        const next = nexts[i];
        if (!seen[next]) { seen[next] = 1; todo.push(next); }
      }
    }
    return seen;
  }
  private mainNet(): Uint8Array {
    let best = new Uint8Array(this.count);
    let size = 0;
    const tried = new Uint8Array(this.count);
    for (let n = 0; n < this.count && size <= this.count / 2; n++) {
      if (tried[n]) continue;
      const [ahead, back] = [this.flood(n, this.out), this.flood(n, this.into)];
      const both = ahead.map((v, i) => v & back[i]);
      let s = 0;
      both.forEach((v, i) => { if (v) { s++; tried[i] = 1; } });
      if (s > size) [best, size] = [both, s];
    }
    return best;
  }

  /** The road's points from its first junction to its last. */
  private line(edge: number): [number, number][] {
    const [a, b, , , , , mid] = this.f.edges[edge];
    const at = (n: number): [number, number] => [this.f.nodes[n * 2], this.f.nodes[n * 2 + 1]];
    const between: [number, number][] = [];
    for (let i = 0; i < mid.length; i += 2) between.push([mid[i], mid[i + 1]]);
    return [at(a), ...between, at(b)];
  }
  /** Nearest place on a road, no more than 300 m off, with every road that is up to `asNearM` farther. */
  snap(p: Point, asNearM = AS_NEAR_M): Snap | null {
    const [py, px] = [p.latitude * 1e5, p.longitude * 1e5];
    const spots: Spot[] = [];
    const near = new Set<number>();
    for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) this.cells.get((Math.floor(py / CELL) + a) * 1e6 + Math.floor(px / CELL) + b)?.forEach((e) => near.add(e));
    for (const edge of near) {
      const line = this.line(edge);
      const { offM, along, total } = nearestOn(line, py, px);
      if (offM <= SNAP_M) spots.push({ edge, t: total ? along / total : 0, offM });
    }
    if (!spots.length) return null;
    spots.sort((a, b) => a.offM - b.offM || a.edge - b.edge);
    return { ...spots[0], spots: spots.filter((s) => s.offM <= spots[0].offM + asNearM) };
  }
  /** A junction as a place. */
  at(node: number): Snap {
    return { edge: NONE, t: 0, offM: 0, spots: [], node };
  }

  /**
   * Seconds between a place and the junctions around it. "from": driving away from it; "to": driving to it, for "who can be
   * there soonest". One-way roads count in the right direction in both. `via` holds the arc used last; -arc - 2 for the road
   * the place itself lies on. Junctions are settled nearest first; `settled` may end the search there, or
   * say that it need not go on from this junction. Only times of settled junctions, and those within the limit, are final.
   */
  reach(s: Snap, way: "from" | "to", limitS = Infinity, settled?: (node: number, seconds: number, r: Reach) => "END" | "NO_FURTHER" | void): Reach {
    const seconds = new Float64Array(this.count).fill(Infinity);
    const via = new Int32Array(this.count).fill(NONE);
    const r = { start: s, seconds, via };
    let size = 0;
    const push = (n: number, c: number) => {
      if (size === heap.length) {
        const [h, k] = [new Int32Array(size * 2), new Float64Array(size * 2)];
        h.set(heap); k.set(cost);
        [heap, cost] = [h, k];
      }
      let i = size++;
      while (i) {
        const up = (i - 1) >> 1;
        if (cost[up] <= c) break;
        heap[i] = heap[up]; cost[i] = cost[up]; i = up;
      }
      heap[i] = n; cost[i] = c;
    };
    for (const { node, seconds: c, arc } of this.ends(s, way)) if (c < seconds[node]) { seconds[node] = c; via[node] = arc === NONE ? NONE : -arc - 2; push(node, c); }
    const { start, arcs, next: nexts, time } = way === "from" ? this.out : this.into;
    while (size) {
      const [n, c] = [heap[0], cost[0]];
      const [m, k] = [heap[--size], cost[size]];
      let i = 0;
      for (;;) {
        let low = 2 * i + 1;
        if (low >= size) break;
        if (low + 1 < size && cost[low + 1] < cost[low]) low++;
        if (cost[low] >= k) break;
        heap[i] = heap[low]; cost[i] = cost[low]; i = low;
      }
      heap[i] = m; cost[i] = k;
      if (c > seconds[n]) continue;
      if (c > limitS) break;
      const say = settled?.(n, c, r);
      if (say === "END") break;
      if (say) continue;
      for (let j = start[n]; j < start[n + 1]; j++) {
        const next = nexts[j];
        const to = c + time[j];
        if (to < seconds[next]) { seconds[next] = to; via[next] = arcs[j]; push(next, to); }
      }
    }
    return r;
  }
  /** The junctions next to a place, as far as one may drive there ("from") or come from there ("to"). */
  ends(s: Snap, way: "from" | "to"): { node: number; seconds: number; arc: number }[] {
    if (s.node !== undefined) return [{ node: s.node, seconds: 0, arc: NONE }];
    return s.spots.flatMap(({ edge, t: part, offM }) => {
      const [a, b, , , oneWay] = this.f.edges[edge];
      const [t, off] = [this.time[edge], offM * OFF_ROAD];
      const first = { node: a, seconds: off + part * t, arc: edge * 2 + (way === "from" ? 1 : 0) };
      const last = { node: b, seconds: off + (1 - part) * t, arc: edge * 2 + (way === "from" ? 0 : 1) };
      return !oneWay ? [first, last] : way === "from" ? [last] : [first];
    });
  }
  /** Seconds from `s` to the place `reach(target, "to")` was made for. Infinity: no way there within its limit. */
  secondsTo(s: Snap, target: Snap, r: Reach): number {
    const straight = s.spots.flatMap((a) => target.spots.filter((b) => b.edge === a.edge && (!this.f.edges[a.edge][4] || a.t <= b.t)).map((b) => Math.abs(b.t - a.t) * this.time[a.edge] + (a.offM + b.offM) * OFF_ROAD));
    return Math.min(...straight, ...this.ends(s, "from").map((e) => e.seconds + r.seconds[e.node]));
  }

  /** The roads driven from the start of `reach(…, "from")` to a junction, first to last; with `last`, only so many before it. */
  path(r: Reach, node: number, last = Infinity): Leg[] {
    const legs: Leg[] = [];
    for (let n = node; r.via[n] !== NONE && legs.length < last; ) {
      const first = r.via[n] < 0;
      const arc = first ? -r.via[n] - 2 : r.via[n];
      const road = this.leg(arc);
      legs.push({ arc, to: n, seconds: r.seconds[n], ...(first ? cut(road, arc & 1 ? 1 - this.spot(r, arc).t : this.spot(r, arc).t) : road) });
      if (first) break;
      n = this.endOf(arc, 0);
    }
    return legs.reverse();
  }
  /** The kind of road by which a junction was reached. */
  cameBy(r: Reach, node: number): number {
    const arc = r.via[node] < 0 ? -r.via[node] - 2 : r.via[node];
    return this.f.edges[arc >> 1][3] % 10;
  }
  /** For asking about many junctions: is this one at least so far from `p`? */
  farFrom(p: Point, metres: number): (node: number) => boolean {
    const k = Math.cos((p.latitude * Math.PI) / 180);
    return (n) => {
      const [y, x] = [(this.f.nodes[n * 2] - p.latitude * 1e5) * 1.11195, (this.f.nodes[n * 2 + 1] - p.longitude * 1e5) * 1.11195 * k];
      const m = Math.hypot(x, y);
      return Math.abs(m - metres) > 50 ? m > metres : metresBetween(p, this.node(n)) >= metres; // the quick measure decides only what is clear
    };
  }
  private spot(r: Reach, arc: number): Spot {
    return r.start.spots.find((s) => s.edge === arc >> 1)!;
  }
  leg(arc: number): Road {
    const e = this.f.edges[arc >> 1];
    const line = this.line(arc >> 1).map(([y, x]) => ({ latitude: y / 1e5, longitude: x / 1e5 }));
    return { name: this.f.names[e[5]], metres: e[2], cls: e[3] % 10, line: arc & 1 ? line.reverse() : line };
  }
  /** Roads as they meet at a junction, each once, main ones first. */
  meeting(node: number): { name: string; cls: number }[] {
    const all = new Map<number, { name: string; cls: number }>();
    for (const { start, arcs } of [this.out, this.into]) for (let i = start[node]; i < start[node + 1]; i++) {
      const e = this.f.edges[arcs[i] >> 1];
      const old = all.get(e[5]);
      if (!old || e[3] % 10 < old.cls) all.set(e[5], { name: this.f.names[e[5]], cls: e[3] % 10 });
    }
    return [...all.values()].sort((a, b) => a.cls - b.cls || (a.name < b.name ? -1 : 1));
  }
  node(n: number): Point {
    return { latitude: this.f.nodes[n * 2] / 1e5, longitude: this.f.nodes[n * 2 + 1] / 1e5 };
  }
  /** Main roads near a place, by name, to tell officers where it is. */
  roadsNear(p: Point): string[] {
    const near = this.snap(p, 200)?.spots.map((s) => this.leg(s.edge * 2)).filter((r) => r.name) ?? [];
    return [...new Set(near.sort((a, b) => a.cls - b.cls).map((r) => r.name))].slice(0, 2);
  }
  /** Main roads for drawing a map: kind of road, then its points in 1/100000 degree, latitude first. */
  background(): { box: RoadFile["box"]; asOf: string; source: string; lines: number[][] } {
    this.drawn ??= this.f.edges.flatMap((e, i) => (e[3] % 10 <= 3 ? [[e[3] % 10, ...this.line(i).flat()]] : []));
    return { box: this.box, asOf: this.asOf, source: this.source, lines: this.drawn };
  }
  private drawn?: number[][];
  /** Metres to the nearest edge of the map; 0 outside it. */
  toBorder(p: Point): number {
    const [s, w, n, e] = this.box;
    if (p.latitude <= s || p.latitude >= n || p.longitude <= w || p.longitude >= e) return 0;
    return Math.min(...[{ ...p, latitude: s }, { ...p, latitude: n }, { ...p, longitude: w }, { ...p, longitude: e }].map((q) => metresBetween(p, q)));
  }
}
/** One road of a path, as it is driven: up to the junction `to`, reached after `seconds`. */
export interface Leg extends Road { arc: number; to: number; seconds: number }
interface Road { name: string; metres: number; cls: number; line: Point[] }
/** What is left of a road when one starts `part` of the way along it. */
function cut(road: Road, part: number): Road {
  let skip = part * road.line.slice(1).reduce((n, p, i) => n + metresBetween(road.line[i], p), 0);
  let i = 1;
  for (; i < road.line.length - 1 && skip > metresBetween(road.line[i - 1], road.line[i]); i++) skip -= metresBetween(road.line[i - 1], road.line[i]);
  const [a, b] = [road.line[i - 1], road.line[i]];
  const t = Math.min(1, skip / (metresBetween(a, b) || 1));
  const start = { latitude: a.latitude + (b.latitude - a.latitude) * t, longitude: a.longitude + (b.longitude - a.longitude) * t };
  return { ...road, metres: Math.round(road.metres * (1 - part)), line: [start, ...road.line.slice(i)] };
}

/** Distance from a point to a line of [latitude, longitude] in 1/100000 degree, and how far along the line that is. */
function nearestOn(line: [number, number][], py: number, px: number): { offM: number; along: number; total: number } {
  const k = Math.cos((py / 1e5) * (Math.PI / 180));
  const [M, best] = [1.11195, { offM: Infinity, along: 0 }];
  let total = 0;
  for (let i = 1; i < line.length; i++) {
    const [ax, ay] = [(line[i - 1][1] - px) * M * k, (line[i - 1][0] - py) * M];
    const [dx, dy] = [(line[i][1] - line[i - 1][1]) * M * k, (line[i][0] - line[i - 1][0]) * M];
    const long = Math.hypot(dx, dy);
    const t = long ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (long * long))) : 0;
    const off = Math.hypot(ax + t * dx, ay + t * dy);
    if (off < best.offM) [best.offM, best.along] = [off, total + t * long];
    total += long;
  }
  return { ...best, total };
}
/** Metres from a point to a line. */
export const metresToLine = (p: Point, line: Point[]): number => nearestOn(line.map((q) => [q.latitude * 1e5, q.longitude * 1e5]), p.latitude * 1e5, p.longitude * 1e5).offM;

export const readRoads = (file: string): RoadMap => new RoadMap(JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as RoadFile);
