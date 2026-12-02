/**
 * PII masker (LLD FR-004 §5.3, SU-PII-MASKER v3, BR-G2, AMB-22).
 *
 * Runs inside the gateway on every text part of every call; callers can only ADD allow-terms and known values,
 * never switch masking off. The placeholder → value map (ctx.map) lives in server memory for one request only:
 * it is never sent to an LLM, never logged and never persisted.
 *
 * Detection order inside maskWithContext (replaced spans are never re-scanned):
 *   1. ctx.knownValues (longest first, case-insensitive for Latin script)
 *   2. regex kinds (pii-patterns.ts)
 *   3. name heuristics, only when hints.heuristics !== false: cue rule, then capitalised n-gram rule (Latin only)
 *
 * RESIDUAL RISK (accepted for synthetic data only — PPB-001, AMB-22): a Telugu-script (or single-token English) name
 * typed without a cue word, for a person not in knownValues, is not masked.
 */
import { createHash } from "node:crypto";
import {
  type PiiKind, PII_TAGS, PLACEHOLDER_RE, REGEX_KINDS, EN_NAME_CUES, TE_NAME_CUES, NAME_TOKEN_RE,
  TELUGU_RE, escapeRegExp,
} from "./pii-patterns";
import { isCommonWord } from "./gazetteer-common";

export type { PiiKind } from "./pii-patterns";

export type MaskOrigin = "question" | "row" | "document" | "other";

export interface MaskEntry {
  value: string;
  kind: PiiKind;
  sourceNodePath?: string;
  origin: MaskOrigin;
}

export interface KnownValue {
  kind: PiiKind;
  sourceNodePath?: string;
  origin: "question" | "row";
}

export interface MaskContext {
  requestId: string;
  /** placeholder → original value. Server memory only. */
  map: Map<string, MaskEntry>;
  /** lower-cased terms never treated as names (gazetteer: master values, place names). */
  allowTerms?: Set<string>;
  /** exact values to mask wherever they appear. */
  knownValues?: Map<string, KnownValue>;
}

export interface MaskHints {
  sourceNodePath?: string;
  origin?: MaskOrigin;
  /** name heuristics; default on. false for template/catalog parts. */
  heuristics?: boolean;
}

export interface MaskResult {
  text: string;
  replacements: Array<{ kind: PiiKind; placeholder: string }>;
  inputSha256: string;
}

export function createMaskContext(requestId: string, opts?: { allowTerms?: Set<string> | Iterable<string> }): MaskContext {
  const allow = new Set<string>();
  if (opts?.allowTerms) for (const t of opts.allowTerms) allow.add(String(t).toLowerCase());
  return { requestId, map: new Map(), allowTerms: allow, knownValues: new Map() };
}

export function addKnownValue(ctx: MaskContext, value: string, kv: KnownValue): void {
  const v = collapse(value);
  if (!v) return;
  if (!ctx.knownValues) ctx.knownValues = new Map();
  if (!ctx.knownValues.has(v)) ctx.knownValues.set(v, kv);
}

// ── internals ───────────────────────────────────────────────────────────────

type Seg = { t: string; m: boolean };
type Span = { start: number; end: number; kind: PiiKind; value: string; origin?: MaskOrigin; sourceNodePath?: string };

function collapse(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

function normKey(kind: PiiKind, value: string): string {
  const v = collapse(value);
  return `${kind}|${TELUGU_RE.test(v) ? v : v.toLowerCase()}`;
}

/** Same value (whitespace-collapsed, case-insensitive for Latin) → same placeholder within one context. */
function assignPlaceholder(ctx: MaskContext, kind: PiiKind, value: string, origin: MaskOrigin, sourceNodePath?: string): string {
  const key = normKey(kind, value);
  const tag = PII_TAGS[kind];
  let count = 0;
  for (const [ph, e] of ctx.map) {
    if (e.kind === kind) {
      count++;
      if (normKey(e.kind, e.value) === key) return ph;
    }
  }
  const placeholder = `[${tag}_${count + 1}]`;
  ctx.map.set(placeholder, { value: collapse(value), kind, origin, ...(sourceNodePath ? { sourceNodePath } : {}) });
  return placeholder;
}

/** Split text so that existing placeholders are protected segments. */
function initialSegments(text: string): Seg[] {
  const segs: Seg[] = [];
  let last = 0;
  for (const m of text.matchAll(new RegExp(PLACEHOLDER_RE.source, "g"))) {
    const i = m.index ?? 0;
    if (i > last) segs.push({ t: text.slice(last, i), m: false });
    segs.push({ t: m[0], m: true });
    last = i + m[0].length;
  }
  if (last < text.length) segs.push({ t: text.slice(last), m: false });
  return segs;
}

function applyFinder(segs: Seg[], ctx: MaskContext, hints: MaskHints, finder: (text: string) => Span[]): Seg[] {
  const out: Seg[] = [];
  for (const seg of segs) {
    if (seg.m || !seg.t) { out.push(seg); continue; }
    const spans = finder(seg.t).sort((a, b) => a.start - b.start);
    let pos = 0;
    for (const s of spans) {
      if (s.start < pos || s.end <= s.start) continue; // overlapping → first wins
      if (s.start > pos) out.push({ t: seg.t.slice(pos, s.start), m: false });
      const ph = assignPlaceholder(ctx, s.kind, s.value, s.origin ?? hints.origin ?? "other", s.sourceNodePath ?? hints.sourceNodePath);
      out.push({ t: ph, m: true });
      pos = s.end;
    }
    if (pos < seg.t.length) out.push({ t: seg.t.slice(pos), m: false });
  }
  return out;
}

function regexSpans(re: RegExp, kind: PiiKind): (text: string) => Span[] {
  return (text) => {
    const spans: Span[] = [];
    for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))) {
      const value = m[0].replace(/\s+$/u, "");
      if (!value) continue;
      spans.push({ start: m.index ?? 0, end: (m.index ?? 0) + value.length, kind, value });
    }
    return spans;
  };
}

function knownValueSpans(ctx: MaskContext): (text: string) => Span[] {
  const entries = [...(ctx.knownValues ?? new Map<string, KnownValue>()).entries()].sort((a, b) => b[0].length - a[0].length);
  return (text) => {
    const spans: Span[] = [];
    const taken: Array<[number, number]> = [];
    for (const [value, kv] of entries) {
      const body = escapeRegExp(collapse(value)).replace(/ /g, "\\s+");
      const flags = TELUGU_RE.test(value) ? "gu" : "giu";
      const re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${body}(?![\\p{L}\\p{M}\\p{N}])`, flags);
      for (const m of text.matchAll(re)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (taken.some(([a, b]) => start < b && end > a)) continue; // longer value already took this span
        taken.push([start, end]);
        spans.push({ start, end, kind: kv.kind, value: collapse(value), origin: kv.origin, sourceNodePath: kv.sourceNodePath });
      }
    }
    return spans;
  };
}

function isAllowed(token: string, ctx: MaskContext): boolean {
  const lower = token.toLowerCase();
  return (ctx.allowTerms?.has(lower) ?? false) || isCommonWord(token);
}

const CUE_RE = new RegExp(
  `(?<![\\p{L}\\p{M}\\p{N}])(?:${[...EN_NAME_CUES, ...TE_NAME_CUES].map(escapeRegExp).join("|")})(?![\\p{L}\\p{M}\\p{N}])[.:]?[ \\t]+`,
  "giu",
);
const LETTER_AT = /[\p{L}\p{M}]/u;

/** Cue rule: a cue word followed by 1–3 name tokens (capitalised Latin or Telugu run), not allow-listed. */
function cueSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const spans: Span[] = [];
    for (const m of text.matchAll(CUE_RE)) {
      let pos = (m.index ?? 0) + m[0].length;
      const start = pos;
      let end = -1;
      for (let n = 0; n < 3; n++) {
        NAME_TOKEN_RE.lastIndex = pos;
        const tm = NAME_TOKEN_RE.exec(text);
        if (!tm) break;
        const tokEnd = pos + tm[0].length;
        if (!TELUGU_RE.test(tm[0]) && tokEnd < text.length && LETTER_AT.test(text[tokEnd])) break; // "McDonald", "RAVI" etc.
        if (isAllowed(tm[0], ctx)) break;
        end = tokEnd;
        const gap = /^[ \t]+/.exec(text.slice(tokEnd));
        if (!gap) break;
        pos = tokEnd + gap[0].length;
      }
      if (end > start) spans.push({ start, end, kind: "PERSON_NAME", value: text.slice(start, end) });
    }
    return spans;
  };
}

const CAP_RUN_RE = /(?<![\p{L}\p{M}\p{N}])[A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+)+(?![\p{L}\p{M}\p{N}])/gu;

/** Capitalised n-gram rule (Latin only): ≥ 2 capitalised tokens, at least one not allow-listed/common; ends trimmed. */
function ngramSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const spans: Span[] = [];
    for (const m of text.matchAll(CAP_RUN_RE)) {
      const base = m.index ?? 0;
      const toks: Array<{ s: number; e: number; t: string }> = [];
      for (const t of m[0].matchAll(/[A-Z][a-z]+/g)) toks.push({ s: base + (t.index ?? 0), e: base + (t.index ?? 0) + t[0].length, t: t[0] });
      let i = 0;
      let j = toks.length - 1;
      while (i <= j && isAllowed(toks[i].t, ctx)) i++;
      while (j >= i && isAllowed(toks[j].t, ctx)) j--;
      if (i > j) continue;
      spans.push({ start: toks[i].s, end: toks[j].e, kind: "PERSON_NAME", value: text.slice(toks[i].s, toks[j].e) });
    }
    return spans;
  };
}

function maskInternal(text: string, ctx: MaskContext, hints: MaskHints, kinds?: Set<PiiKind>): string {
  if (!text) return text;
  let segs = initialSegments(text);
  segs = applyFinder(segs, ctx, hints, knownValueSpans(ctx));
  for (const { kind, re } of REGEX_KINDS) {
    if (kinds && !kinds.has(kind)) continue;
    segs = applyFinder(segs, ctx, hints, regexSpans(re, kind));
  }
  if (hints.heuristics !== false && (!kinds || kinds.has("PERSON_NAME"))) {
    segs = applyFinder(segs, ctx, hints, cueSpans(ctx));
    segs = applyFinder(segs, ctx, hints, ngramSpans(ctx));
  }
  return segs.map((s) => s.t).join("");
}

// ── public API ──────────────────────────────────────────────────────────────

/** Mask one text; placeholders are recorded in ctx.map (origin / sourceNodePath from hints). */
export function maskWithContext(text: string, ctx: MaskContext, hints?: MaskHints): string {
  return maskInternal(text, ctx, hints ?? {});
}

/**
 * Mask result rows. Hinted columns: string values become knownValues (origin "row") and are replaced by their
 * placeholder; every other string value gets regex kinds + known values (no name heuristics). Non-strings copied.
 */
export function maskRows(
  rows: Record<string, unknown>[],
  columnHints: Record<string, PiiKind>,
  ctx?: MaskContext,
  sourceNodePath?: string,
): Record<string, unknown>[] {
  const c = ctx ?? createMaskContext("mask-rows");
  for (const row of rows) {
    for (const [col, kind] of Object.entries(columnHints)) {
      const v = row[col];
      if (typeof v === "string" && collapse(v)) addKnownValue(c, v, { kind, origin: "row", sourceNodePath });
    }
  }
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [col, v] of Object.entries(row)) {
      if (typeof v !== "string") { out[col] = v; continue; }
      const kind = columnHints[col];
      if (kind && collapse(v)) out[col] = assignPlaceholder(c, kind, v, "row", sourceNodePath);
      else out[col] = maskInternal(v, c, { origin: "row", heuristics: false, sourceNodePath });
    }
    return out;
  });
}

/** ltree descendant-or-self check (pure TS). */
export function isWithinScope(path: string, scopePaths: string[]): boolean {
  return scopePaths.some((s) => path === s || path.startsWith(`${s}.`));
}

/**
 * Restore only placeholders whose value came from the caller's own visible scope (entry.sourceNodePath within
 * callerScopePaths). Others — including document-origin values without a node path — stay masked.
 */
export function unmaskForCaller(text: string, ctx: MaskContext, callerScopePaths: string[]): string {
  if (!text) return text;
  return text.replace(new RegExp(PLACEHOLDER_RE.source, "g"), (ph) => {
    const e = ctx.map.get(ph);
    if (e && e.sourceNodePath && isWithinScope(e.sourceNodePath, callerScopePaths)) return e.value;
    return ph;
  });
}

/** Contract form: fresh context, heuristics on. inputSha256 is over the MASKED text (safe to log). */
export function maskText(text: string, opts?: { kinds?: PiiKind[]; reversible?: false }): MaskResult {
  const ctx = createMaskContext("mask-text");
  const masked = maskInternal(text, ctx, { origin: "other" }, opts?.kinds ? new Set(opts.kinds) : undefined);
  return {
    text: masked,
    replacements: [...ctx.map.entries()].map(([placeholder, e]) => ({ kind: e.kind, placeholder })),
    inputSha256: sha256Hex(masked),
  };
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}
