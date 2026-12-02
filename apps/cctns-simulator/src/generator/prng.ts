/**
 * Deterministic PRNG (LLD FR-002 D-7): sfc32 seeded by splitmix32, one independent stream per
 * (seed, profile, stream name); stream seed = FNV-1a-32 of "<seed>|<profile>|<stream>".
 * Normal: Box–Muller (both values used, cached). Poisson: Knuth for λ < 30, else round(normal(λ, √λ)) clipped at 0.
 * No dependency; determinism is defined for the same Node major.
 */

/** FNV-1a 32-bit over the UTF-8 bytes of `text`. */
export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(text, "utf8")) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** splitmix32 generator (used only to expand a 32-bit seed into the sfc32 state). */
export function splitmix32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;
  private cachedNormal: number | null = null;

  constructor(seed32: number) {
    const sm = splitmix32(seed32);
    this.a = sm();
    this.b = sm();
    this.c = sm();
    this.d = sm();
    for (let i = 0; i < 12; i++) this.next();
  }

  /** Next uint32 (sfc32). */
  next(): number {
    const t = (((this.a + this.b) >>> 0) + this.d) >>> 0;
    this.d = (this.d + 1) >>> 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) >>> 0;
    this.c = ((this.c << 21) | (this.c >>> 11)) >>> 0;
    this.c = (this.c + t) >>> 0;
    return t >>> 0;
  }

  /** Uniform in [0, 1). */
  uniform(): number {
    return this.next() / 4294967296;
  }

  /** Uniform in (0, 1]. */
  uniformPos(): number {
    return (this.next() + 1) / 4294967296;
  }

  /** Integer uniform in [lo, hi] (inclusive). */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.uniform() * (hi - lo + 1));
  }

  /** Bernoulli(p). */
  bern(p: number): boolean {
    return this.uniform() < p;
  }

  /** Standard normal via Box–Muller; the second value is cached and used by the next call. */
  stdNormal(): number {
    if (this.cachedNormal !== null) {
      const v = this.cachedNormal;
      this.cachedNormal = null;
      return v;
    }
    const u1 = this.uniformPos();
    const u2 = this.uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    const th = 2 * Math.PI * u2;
    this.cachedNormal = r * Math.sin(th);
    return r * Math.cos(th);
  }

  normal(mean: number, sd: number): number {
    return mean + sd * this.stdNormal();
  }

  /** Exponential with the given mean. */
  exponential(mean: number): number {
    return -mean * Math.log(this.uniformPos());
  }

  /** Poisson(λ): Knuth for λ < 30, else round(normal(λ, √λ)) clipped at 0. */
  poisson(lambda: number): number {
    if (lambda <= 0) return 0;
    if (lambda < 30) {
      const L = Math.exp(-lambda);
      let k = 0;
      let p = 1;
      do {
        k++;
        p *= this.uniform();
      } while (p > L);
      return k - 1;
    }
    return Math.max(0, Math.round(this.normal(lambda, Math.sqrt(lambda))));
  }

  /** Uniform pick from an array. */
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.uniform() * items.length)];
  }
}

/** Stream seed = FNV-1a-32 of "<seed>|<profile>|<stream>" (D-7). */
export function streamSeed(seed: number, profile: string, stream: string): number {
  return fnv1a32(`${seed}|${profile}|${stream}`);
}

/** One independent stream per (seed, profile, stream name). */
export function stream(seed: number, profile: string, name: string): Rng {
  return new Rng(streamSeed(seed, profile, name));
}
