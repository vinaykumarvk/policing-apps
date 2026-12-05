/**
 * PII masker (LLD FR-004 §5.3 incl. AM-PPB001-1..3, SU-PII-MASKER v4, BR-G2, AMB-22, PPB-001).
 *
 * Runs inside the gateway on every text part of every call; callers can only ADD allow-terms and known values,
 * never switch masking off. The placeholder → value map (ctx.map) lives in server memory for one request only:
 * it is never sent to an LLM, never logged and never persisted.
 *
 * Detection order inside maskWithContext (replaced spans are never re-scanned):
 *   1. ctx.knownValues (longest first, case-insensitive for Latin script)
 *   2. regex kinds (pii-patterns.ts)
 *   3. name heuristics, only when hints.heuristics !== false (user / data parts, rows, documents, image questions):
 *      a. multi-word allow phrases (caller allow-terms + AP place phrases) are protected as whole spans
 *      b. cue rule (EN / TE cue words)
 *      c. capitalised n-gram rule (Latin)
 *      d. single-token gazetteer rule (Latin; LATIN_NAMES incl. spelling variants and compounds, any case; initials join)
 *      e. preposition rule (Latin; "against / by / of … <Capitalised>" not a known non-name)
 *      f. Telugu default-deny: every Telugu-script token that is not ordinary vocabulary (gazetteer-te.ts, with case
 *         suffixes / oblique forms), a numeral, an AP place or a caller allow-term is masked; adjacent tokens merge;
 *         a trailing case marker stays outside the placeholder ([PERSON_1]పై).
 *
 * RESIDUAL RISK (PPB-001 closed for person names; see LLD FR-004 AM-PPB001-4): a person name is still sent unmasked
 * when it is (i) a Telugu word that is also ordinary vocabulary / a place / a caller allow-term and is typed on its own
 * (e.g. a house name like తోట, a name identical to a district such as ప్రకాశం); (ii) a Latin single token that is not in
 * LATIN_NAMES, not capitalised after a relation word and not next to another capitalised token (e.g. "tummalapalli
 * absconding"); (iii) a name in another script (Devanagari, Tamil…). Over-masking of ordinary Telugu prose (documents)
 * is the price of default-deny and only degrades answer quality, never privacy.
 */
import { createHash } from "node:crypto";
import {
  type PiiKind, PII_TAGS, PLACEHOLDER_RE, REGEX_KINDS, EN_NAME_CUES, TE_NAME_CUES, NAME_TOKEN_RE,
  TELUGU_RE, escapeRegExp,
} from "./pii-patterns";
import { isCommonWord, EN_CAPITALISED_NON_NAMES } from "./gazetteer-common";
import { TE_VOCAB, TE_ALLOW_SUFFIXES, TE_NAME_SUFFIXES, TE_MORPH_ENDINGS, normTe } from "./gazetteer-te";
import { isLatinName, TE_GIVEN_NAMES } from "./gazetteer-names";
import { AP_PLACE_TOKENS, AP_PLACE_PHRASES } from "./gazetteer-places";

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

// ── allow-lists ────────────────────────────────────────────────────────────────────────────────────────────

type AllowSets = { tokens: Set<string>; phraseRe: RegExp | null };
const allowCache = new WeakMap<Set<string>, { size: number; sets: AllowSets }>();
const NO_ALLOW = new Set<string>();

/**
 * Caller allow-terms split into single tokens and multi-word phrases (+ the built-in AP place phrases); the phrases are
 * compiled once per allow-term set into one alternation (longest first). A Telugu phrase may carry a case suffix
 * (… కోనసీమలో); a Latin one must end at a word boundary.
 */
function allowSets(ctx: MaskContext): AllowSets {
  const terms = ctx.allowTerms ?? NO_ALLOW;
  const hit = allowCache.get(terms);
  if (hit && hit.size === terms.size) return hit.sets;
  const tokens = new Set<string>();
  const phrases = new Set<string>(AP_PLACE_PHRASES);
  for (const raw of terms) {
    const t = normTe(collapse(String(raw))).toLowerCase();
    if (!t) continue;
    if (/\s/.test(t)) phrases.add(t);
    else tokens.add(t);
  }
  const alts = [...phrases].sort((a, b) => b.length - a.length).map((p) => {
    const body = p.split(" ").map(escapeRegExp).join("[\\s\\u200c\\u200d]+");
    return TELUGU_RE.test(p) ? body : `${body}(?![\\p{L}\\p{M}\\p{N}])`;
  });
  const phraseRe = alts.length ? new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${alts.join("|")})`, "giu") : null;
  const sets = { tokens, phraseRe };
  allowCache.set(terms, { size: terms.size, sets });
  return sets;
}

function isNameLike(token: string): boolean {
  return TELUGU_RE.test(token) ? TE_GIVEN_NAMES.has(normTe(token)) : isLatinName(token);
}

/** A token never treated as a name on its own: caller allow-term, AP place, common word or Telugu vocabulary. */
function isAllowed(token: string, ctx: MaskContext): boolean {
  const lower = normTe(token).toLowerCase();
  if (allowSets(ctx).tokens.has(lower) || AP_PLACE_TOKENS.has(lower) || isCommonWord(token)) return true;
  return TELUGU_RE.test(token) && teRecognised(lower, ctx);
}

// ── Telugu vocabulary recognition (default-deny) ─────────────────────────────────────────────────────────────

const TE_DIGITS_RE = /^[౦-౯]+$/u;

function teKnown(w: string, ctx: MaskContext): boolean {
  return TE_DIGITS_RE.test(w) || TE_VOCAB.has(w) || AP_PLACE_TOKENS.has(w) || allowSets(ctx).tokens.has(w);
}

const TE_CONSONANT_END = /[క-హ]$/u;

/**
 * Stem variants tried after a suffix is stripped: oblique / plural (నేరా→నేరం, దొంగతనాని→దొంగతనం, ఇద్దరి→ఇద్దరు,
 * కేసుల→కేసులు). A final vowel elided before a fused clitic (ఉందా→ఉంది, విడుదలయ్యాడా→విడుదలయ్యాడు, జరిగిందని→జరిగింది)
 * is restored only for finite verb forms (teVowelRestored), so పావని is not read as పావు + ని.
 */
function teStemVariants(stem: string): string[] {
  const out = [stem];
  if (stem.endsWith("ాని")) out.push(`${stem.slice(0, -3)}ం`);
  if (stem.endsWith("ాన్")) out.push(`${stem.slice(0, -3)}ం`); // చిత్రాన్ని → చిత్రాన్ + ని → చిత్రం
  if (stem.endsWith("న్")) out.push(`${stem.slice(0, -1)}ి`); // దీన్ని → దీన్ + ని → దీని
  if (stem.endsWith("ా")) out.push(`${stem.slice(0, -1)}ం`);
  if (stem.endsWith("ి")) out.push(`${stem.slice(0, -1)}ు`);
  if (stem.endsWith("ు")) out.push(`${stem.slice(0, -1)}ి`); // ఆసుపత్రుల్లో → ఆసుపత్రు + ల్లో → ఆసుపత్రి (i-stem plural)
  if (stem.endsWith("ల")) out.push(`${stem}ు`);
  if (stem.endsWith("మ")) out.push(`${stem.slice(0, -1)}ం`); // అతివేగమా → అతివేగమ + ా → అతివేగం
  if (TE_CONSONANT_END.test(stem)) out.push(`${stem}ం`); // ం dropped in compounds: గ్రామ (సచివాలయం), తీర (ప్రాంతాలు)
  return out;
}

/** Finite verb endings: only these may be restored when a clitic fused onto the final vowel (ఉందా → ఉంది). */
const TE_FINITE_VERB_END = /(?:ంది|ాయి|ారు|ాడు|ాను|ాము|తుంది|తాయి|తారు|లేదు|లేరు|లేవు)$/u;

function teVowelRestored(stem: string, ctx: MaskContext): boolean {
  if (!TE_CONSONANT_END.test(stem)) return false;
  return [`${stem}ి`, `${stem}ు`].some((v) => TE_FINITE_VERB_END.test(v) && teKnown(v, ctx));
}

/**
 * True when a Telugu token (ZWNJ-free) is ordinary vocabulary: known as is (or as an oblique/plural variant), a
 * productive verb / plural form (teMorph), or so after stripping up to three case / number / clitic suffixes
 * (TE_ALLOW_SUFFIXES) with stem variants. A derived match never
 * applies to a token that is itself a listed given name (చిన్నా is not చిన్న + ా).
 */
const TE_CONSONANTS = /[క-హ]/gu;

/** A productive verb / plural ending (TE_MORPH_ENDINGS) after at least two consonants. */
/** -ాయి after a conjunct (పడ్డాయి, వచ్చాయి, అయ్యాయి) or after -ిగ (జరిగాయి); never సాయి / బాయి. */
const TE_AAYI_RE = /(?:్[క-హ]|ిగ)ాయి(?:ా|ని|ో)?$/u;

function teMorph(w: string): boolean {
  if (TE_AAYI_RE.test(w) && (w.match(TE_CONSONANTS)?.length ?? 0) >= 3) return true;
  for (const end of TE_MORPH_ENDINGS) {
    if (w.endsWith(end) && (w.slice(0, -end.length).match(TE_CONSONANTS)?.length ?? 0) >= 2) return true;
  }
  return false;
}

function teRecognised(w: string, ctx: MaskContext, depth = 0): boolean {
  if (teKnown(w, ctx)) return true;
  if (depth === 0 && TE_GIVEN_NAMES.has(w)) return false;
  if (teMorph(w)) return true;
  if (depth === 0 && teStemVariants(w).some((v) => teKnown(v, ctx))) return true;
  if (depth >= 3) return false;
  for (const suf of TE_ALLOW_SUFFIXES) {
    if (!w.endsWith(suf) || w.length - suf.length < 2) continue;
    const stem = w.slice(0, -suf.length);
    if (TE_GIVEN_NAMES.has(stem)) continue; // అమలకు is అమల + కు, not అమలు
    for (const v of teStemVariants(stem)) if (teKnown(v, ctx)) return true;
    if (teVowelRestored(stem, ctx)) return true;
    if (teRecognised(stem, ctx, depth + 1)) return true;
  }
  return false;
}

/**
 * Length of the part of a masked Telugu token that is the name, i.e. without a trailing case marker
 * (రాజేష్‌పై → రాజేష్), so the placeholder keeps the grammar and the value is the bare name. Known given names and
 * stems shorter than two letters keep the whole token.
 */
function teNameCut(raw: string): number {
  const w = normTe(raw);
  if (TE_GIVEN_NAMES.has(w)) return raw.length;
  for (const suf of TE_NAME_SUFFIXES) {
    if (!w.endsWith(suf) || w.length - suf.length < 3) continue;
    let i = raw.length;
    let n = suf.length;
    while (n > 0 && i > 0) { i--; if (!/[\u200c\u200d]/.test(raw[i])) n--; }
    while (i > 0 && /[\u200c\u200d]/.test(raw[i - 1])) i--;
    return i;
  }
  return raw.length;
}

// ── phrase allow-list pre-pass ──────────────────────────────────────────────────────────────────────────────

/** Multi-word allow phrases (place names that contain a person's name) are protected as whole spans. */
function protectPhrases(segs: Seg[], ctx: MaskContext): Seg[] {
  const re = allowSets(ctx).phraseRe;
  if (!re) return segs;
  const out: Seg[] = [];
  for (const seg of segs) {
    if (seg.m || !seg.t) { out.push(seg); continue; }
    let pos = 0;
    for (const m of seg.t.matchAll(new RegExp(re.source, re.flags))) {
      const s = m.index ?? 0;
      if (s > pos) out.push({ t: seg.t.slice(pos, s), m: false });
      out.push({ t: m[0], m: true });
      pos = s + m[0].length;
    }
    if (pos < seg.t.length) out.push({ t: seg.t.slice(pos), m: false });
  }
  return out;
}

// ── cue rule ────────────────────────────────────────────────────────────────────────────────────────────────

const CUE_RE = new RegExp(
  `(?<![\\p{L}\\p{M}\\p{N}])(?:${[...EN_NAME_CUES, ...TE_NAME_CUES].map(escapeRegExp).join("|")})(?![\\p{L}\\p{M}\\p{N}])[.:]?[ \\t]+`,
  "giu",
);
const LETTER_AT = /[\p{L}\p{M}]/u;

/**
 * Cue rule: a cue word followed by 1–3 name tokens (capitalised Latin or Telugu run). A token stops the run when it is
 * allow-listed / common / Telugu vocabulary — unless it is also a listed name (after a cue, "Krishna" is a person).
 */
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
        let tokEnd = pos + tm[0].length;
        const te = TELUGU_RE.test(tm[0]);
        if (!te && tokEnd < text.length && LETTER_AT.test(text[tokEnd])) break; // "McDonald", "RAVI" etc.
        if (isAllowed(tm[0], ctx) && !isNameLike(tm[0])) break;
        if (te) {
          const cut = teNameCut(tm[0]);
          tokEnd = pos + cut;
          end = tokEnd;
          if (cut < tm[0].length) break; // a case marker ends the name
        } else {
          end = tokEnd;
        }
        const gap = /^[ \t]+/.exec(text.slice(tokEnd));
        if (!gap) break;
        pos = tokEnd + gap[0].length;
      }
      if (end > start) spans.push({ start, end, kind: "PERSON_NAME", value: text.slice(start, end) });
    }
    return spans;
  };
}

// ── Latin rules ─────────────────────────────────────────────────────────────────────────────────────────────

const CAP_RUN_RE = /(?<![\p{L}\p{M}\p{N}])[A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+)+(?![\p{L}\p{M}\p{N}])/gu;

/**
 * Capitalised n-gram rule (Latin): ≥ 2 capitalised tokens, at least one neither allow-listed, common nor a known
 * capitalised non-name (EN_CAPITALISED_NON_NAMES, e.g. "Excise Act"). Such ends
 * are trimmed, except a listed name next to the kept part ("Krishna Reddy" stays whole although Krishna is a district).
 */
function ngramSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const spans: Span[] = [];
    for (const m of text.matchAll(CAP_RUN_RE)) {
      const base = m.index ?? 0;
      const toks: Array<{ s: number; e: number; t: string }> = [];
      for (const t of m[0].matchAll(/[A-Z][a-z]+/g)) toks.push({ s: base + (t.index ?? 0), e: base + (t.index ?? 0) + t[0].length, t: t[0] });
      let i = 0;
      let j = toks.length - 1;
      const nonName = (t: string) => isAllowed(t, ctx) || EN_CAPITALISED_NON_NAMES.has(t.toLowerCase());
      while (i <= j && nonName(toks[i].t)) i++;
      while (j >= i && nonName(toks[j].t)) j--;
      if (i > j) continue;
      while (i > 0 && isNameLike(toks[i - 1].t) && !isCommonWord(toks[i - 1].t)) i--;
      while (j < toks.length - 1 && isNameLike(toks[j + 1].t) && !isCommonWord(toks[j + 1].t)) j++;
      spans.push({ start: toks[i].s, end: toks[j].e, kind: "PERSON_NAME", value: text.slice(toks[i].s, toks[j].e) });
    }
    return spans;
  };
}

const LATIN_WORD_RE = /(?<![\p{L}\p{M}\p{N}])[A-Za-z]+(?![\p{L}\p{M}\p{N}])/gu;
const LATIN_GAP_RE = /^[ \t]+$/u;
const INITIALS_BEFORE_RE = /(?:(?<![\p{L}\p{M}\p{N}])[A-Z]\.[ \t]?){1,3}$/u;

/**
 * Single-token gazetteer rule (Latin): a word that is a listed name (isLatinName: LATIN_NAMES, a spelling variant or a
 * compound of two listed names; any case), not common and not allow-listed, is a name; adjacent listed names (incl. allow-listed ones next to a non-allowed name) merge into one span, and leading
 * initials ("K. ", "K.V. ") join it.
 */
function latinGazetteerSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const toks: Array<{ s: number; e: number; t: string; st: "name" | "weak" | "other" }> = [];
    for (const m of text.matchAll(LATIN_WORD_RE)) {
      const t = m[0];
      const s = m.index ?? 0;
      let st: "name" | "weak" | "other" = "other";
      if (!isCommonWord(t) && !EN_CAPITALISED_NON_NAMES.has(t.toLowerCase()) && isLatinName(t)) st = isAllowed(t, ctx) ? "weak" : "name";
      toks.push({ s, e: s + t.length, t, st });
    }
    const adj = (a: number, b: number) => LATIN_GAP_RE.test(text.slice(toks[a].e, toks[b].s));
    let changed = true;
    while (changed) {
      changed = false;
      for (let k = 0; k < toks.length; k++) {
        if (toks[k].st !== "weak") continue;
        if ((k > 0 && toks[k - 1].st === "name" && adj(k - 1, k)) || (k + 1 < toks.length && toks[k + 1].st === "name" && adj(k, k + 1))) {
          toks[k].st = "name";
          changed = true;
        }
      }
    }
    const spans: Span[] = [];
    for (let k = 0; k < toks.length; k++) {
      if (toks[k].st !== "name") continue;
      let j = k;
      while (j + 1 < toks.length && toks[j + 1].st === "name" && adj(j, j + 1)) j++;
      let start = toks[k].s;
      const ini = INITIALS_BEFORE_RE.exec(text.slice(Math.max(0, start - 9), start));
      if (ini) start -= ini[0].length;
      spans.push({ start, end: toks[j].e, kind: "PERSON_NAME", value: text.slice(start, toks[j].e) });
      k = j;
    }
    return spans;
  };
}

const PREP_RE = /(?<![\p{L}\p{M}\p{N}])(?:against|by|of|from|involving|involves|on|about|regarding|concerning|with|to|for|named|naming)[ \t]+([A-Z][a-z]+)(?![\p{L}\p{M}\p{N}])/gu;

/**
 * Preposition rule (Latin): after a lower-case relation word ("cases against", "complaint by", "history of"), a single
 * capitalised word that is not common, not a known non-name (EN_CAPITALISED_NON_NAMES) and not allow-listed is a name.
 */
function prepositionSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const spans: Span[] = [];
    for (const m of text.matchAll(PREP_RE)) {
      const tok = m[1];
      const lower = tok.toLowerCase();
      if (isAllowed(tok, ctx) || EN_CAPITALISED_NON_NAMES.has(lower)) continue;
      const start = (m.index ?? 0) + m[0].length - tok.length;
      spans.push({ start, end: start + tok.length, kind: "PERSON_NAME", value: tok });
    }
    return spans;
  };
}

// ── Telugu default-deny rule ────────────────────────────────────────────────────────────────────────────────

const TE_WORD_RE = /[ఀ-౿](?:[ఀ-౿\u200c\u200d]*[ఀ-౿])?/gu;
const TE_GAP_RE = /^(?:[ \t]+|[ \t]*\.[ \t]*)$/u;

/**
 * Telugu default-deny (AM-PPB001-1): every Telugu-script token that is not ordinary vocabulary (teRecognised) is a
 * possible name. Adjacent candidates (whitespace or an initial's dot between them) merge into one span; a listed
 * given name that is allow-listed (ప్రకాశం, a district) joins an adjacent candidate; a trailing case marker on the
 * last token stays outside the placeholder.
 */
function teluguSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const toks: Array<{ s: number; e: number; raw: string; st: "cand" | "weak" | "ok" }> = [];
    for (const m of text.matchAll(TE_WORD_RE)) {
      const raw = m[0];
      const s = m.index ?? 0;
      const w = normTe(raw);
      let st: "cand" | "weak" | "ok" = "ok";
      if (!teRecognised(w, ctx)) st = "cand";
      else if (TE_GIVEN_NAMES.has(w)) st = "weak";
      toks.push({ s, e: s + raw.length, raw, st });
    }
    if (!toks.some((t) => t.st === "cand")) return [];
    const adj = (a: number, b: number) => TE_GAP_RE.test(text.slice(toks[a].e, toks[b].s));
    let changed = true;
    while (changed) {
      changed = false;
      for (let k = 0; k < toks.length; k++) {
        if (toks[k].st !== "weak") continue;
        if ((k > 0 && toks[k - 1].st === "cand" && adj(k - 1, k)) || (k + 1 < toks.length && toks[k + 1].st === "cand" && adj(k, k + 1))) {
          toks[k].st = "cand";
          changed = true;
        }
      }
    }
    const spans: Span[] = [];
    for (let k = 0; k < toks.length; k++) {
      if (toks[k].st !== "cand") continue;
      let j = k;
      let cut = teNameCut(toks[j].raw);
      while (cut === toks[j].raw.length && j + 1 < toks.length && toks[j + 1].st === "cand" && adj(j, j + 1)) {
        j++;
        cut = teNameCut(toks[j].raw);
      }
      const start = toks[k].s;
      const end = toks[j].s + cut;
      if (end > start) spans.push({ start, end, kind: "PERSON_NAME", value: text.slice(start, end) });
      k = j;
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
    segs = protectPhrases(segs, ctx);
    segs = applyFinder(segs, ctx, hints, cueSpans(ctx));
    segs = applyFinder(segs, ctx, hints, ngramSpans(ctx));
    segs = applyFinder(segs, ctx, hints, latinGazetteerSpans(ctx));
    segs = applyFinder(segs, ctx, hints, prepositionSpans(ctx));
    segs = applyFinder(segs, ctx, hints, teluguSpans(ctx));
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
 * placeholder; every other string value gets known values, regex kinds and — since AM-PPB001-2 — the name heuristics
 * (free-text columns such as brief facts mention people who are in no hinted column). Non-strings copied.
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
      else out[col] = maskInternal(v, c, { origin: "row", sourceNodePath });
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
