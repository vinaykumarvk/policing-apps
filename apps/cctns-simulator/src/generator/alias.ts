/** Walker alias tables (Vose's construction, deterministic order) for categorical draws (LLD FR-002 D-7). */
import type { Rng } from "./prng";

export class Alias {
  readonly n: number;
  private readonly prob: Float64Array;
  private readonly alias: Int32Array;

  constructor(weights: readonly number[]) {
    const n = weights.length;
    if (n === 0) throw new Error("alias: no weights");
    const total = weights.reduce((a, b) => a + (b > 0 ? b : 0), 0);
    if (!(total > 0)) throw new Error("alias: weights sum to 0");
    this.n = n;
    this.prob = new Float64Array(n);
    this.alias = new Int32Array(n);
    const scaled = weights.map((w) => ((w > 0 ? w : 0) * n) / total);
    const small: number[] = [];
    const large: number[] = [];
    scaled.forEach((p, i) => (p < 1 ? small : large).push(i));
    while (small.length && large.length) {
      const s = small.pop() as number;
      const l = large.pop() as number;
      this.prob[s] = scaled[s];
      this.alias[s] = l;
      scaled[l] = scaled[l] + scaled[s] - 1;
      (scaled[l] < 1 ? small : large).push(l);
    }
    for (const i of large) this.prob[i] = 1;
    for (const i of small) this.prob[i] = 1;
    for (let i = 0; i < n; i++) if (this.prob[i] === 1) this.alias[i] = i;
  }

  /** Draw an index (two uniforms: column, coin). */
  draw(rng: Rng): number {
    const i = Math.floor(rng.uniform() * this.n);
    return rng.uniform() < this.prob[i] ? i : this.alias[i];
  }
}
