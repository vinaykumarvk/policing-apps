/**
 * PII masker (LLD FR-004 §5.3 incl. AM-PPB001-1..5, SU-PII-MASKER v5, BR-G2, AMB-22, PPB-001).
 *
 * Runs inside the gateway on every text part of every call; callers can only ADD allow-terms and known values,
 * never switch masking off. The placeholder → value map (ctx.map) lives in server memory for one request only:
 * it is never sent to an LLM, never logged and never persisted.
 *
 * Every text is first normalised (normaliseForMasking: NFKC, Latin diacritics folded, invisible characters removed,
 * Cyrillic / Greek homoglyphs → Latin, all decimal digits → ASCII, hyphenated line breaks joined); placeholder-shaped
 * literals the context did not create are reserved, never reused. Detection order (replaced spans are never re-scanned):
 *   1. ctx.knownValues (longest first, case-insensitive for Latin script; script boundary = word boundary)
 *   2. regex kinds (pii-patterns.ts; phone / Aadhaar / account separator-tolerant, no leading word boundary)
 *   3. name heuristics, only when hints.heuristics !== false (every part except the versioned prompt template):
 *      a. letters of another script (and Latin glued to them) — masked
 *      b. multi-word allow phrases protected whole, only before a place word or as a full official name not followed by
 *         a name-shaped word, never after a person cue
 *      c. cue rule (EN / TE cue words; the first token after the cue is masked whatever it is; all-caps tokens)
 *      d. all-caps run rule (≥ 2 adjacent all-caps words that are not English / acronyms / allow-listed)
 *      e. capitalised n-gram rule (Latin; across one line break; D'Souza / McDougall shapes)
 *      f. single-token gazetteer rule (Latin; spelling variants and compounds; a vowel-final unknown word next to a name
 *         joins it; initials join)
 *      g. preposition rule (Latin; "against / by / of … <Capitalised | ALL-CAPS>")
 *      h. Latin word glued to Telugu (Gollapudiగారు) unless English / acronym / allow-listed
 *      i. Telugu default-deny: every Telugu-script token that is not ordinary vocabulary (gazetteer-te.ts, with case
 *         suffixes / oblique forms), an AP place or a caller allow-term is masked, and so is the word before అనే;
 *         adjacent tokens merge (across one line break); a bare noun / listed house name directly before a name joins
 *         it (కోడి రామారావు); a trailing case marker stays outside the placeholder ([PERSON_1]పై).
 *
 * RESIDUAL RISK (LLD FR-004 AM-PPB001-4 as amended by AM-PPB001-5): a person name is still sent unmasked when it is
 * (i) a Telugu word that is also ordinary vocabulary / a place / a caller allow-term and is typed on its own with no cue
 * and no adjacent name (a house name alone such as తోట, a name identical to a district such as ప్రకాశం);
 * (ii) a single Latin word that is not a listed name / spelling variant, is lower-case or sentence-initial, not after a
 * relation word or cue, not glued to Telugu and not next to another name (e.g. "tummalapalli absconding");
 * (iii) an English word used as a name (Rose, Victor) outside a cue / n-gram. Over-masking of ordinary Telugu prose
 * (documents) is the price of default-deny and only degrades answer quality, never privacy.
 */
import { createHash } from "node:crypto";
import {
  type PiiKind, PII_TAGS, PLACEHOLDER_RE, REGEX_KINDS, EN_NAME_CUES, TE_NAME_CUES, NAME_TOKEN_RE,
  TELUGU_RE, escapeRegExp,
} from "./pii-patterns";
import { isCommonWord, EN_CAPITALISED_NON_NAMES, EN_COMMON_WORDS, ACRONYMS } from "./gazetteer-common";
import { TE_VOCAB, TE_ALLOW_SUFFIXES, TE_NAME_SUFFIXES, TE_MORPH_ENDINGS, TE_FUNCTION_WORDS, TE_MERGEABLE_NOUNS, normTe } from "./gazetteer-te";
import { isLatinName, TE_GIVEN_NAMES } from "./gazetteer-names";
import { AP_PLACE_TOKENS, AP_PLACE_PHRASES, AP_PLACE_SHORT_PHRASES } from "./gazetteer-places";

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
  /** placeholder-shaped literals seen in input that this context did not create; never allocated (AM-PPB001-5). */
  reserved?: Set<string>;
}

export interface MaskHints {
  sourceNodePath?: string;
  origin?: MaskOrigin;
  /** name heuristics; default on. false for the versioned prompt template only. */
  heuristics?: boolean;
  /**
   * "document" (default for origin "document"): Telugu default-deny is replaced by the document rule (AM-PPB001-6) —
   * an unknown Telugu word is masked only when it is name-shaped, next to another unknown word, after a title or before
   * గారు / అనే. Every other rule is the same. "strict" (default otherwise): full Telugu default-deny.
   */
  mode?: "strict" | "document";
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
  let n = count + 1;
  while (ctx.map.has(`[${tag}_${n}]`) || ctx.reserved?.has(`[${tag}_${n}]`)) n++;
  const placeholder = `[${tag}_${n}]`;
  ctx.map.set(placeholder, { value: collapse(value), kind, origin, ...(sourceNodePath ? { sourceNodePath } : {}) });
  return placeholder;
}

/** Split text so that existing placeholders are protected segments. */
/**
 * UUIDs and long hex strings (chunk ids, hashes) are system identifiers, not PII: they are kept whole so the
 * separator-tolerant digit patterns (AM-PPB001-5) cannot cut an Aadhaar / phone look-alike out of them.
 */
const IDENTIFIER_RE = /(?<![0-9A-Za-z])(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[0-9a-f]*[a-f])[0-9a-f]{16,})(?![0-9A-Za-z])/giu;

function protectIdentifiers(segs: Seg[]): Seg[] {
  const out: Seg[] = [];
  for (const seg of segs) {
    if (seg.m || !seg.t) { out.push(seg); continue; }
    let pos = 0;
    for (const m of seg.t.matchAll(IDENTIFIER_RE)) {
      const s = m.index ?? 0;
      if (s > pos) out.push({ t: seg.t.slice(pos, s), m: false });
      out.push({ t: m[0], m: true });
      pos = s + m[0].length;
    }
    if (pos < seg.t.length) out.push({ t: seg.t.slice(pos), m: false });
  }
  return out;
}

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
      const v = collapse(normaliseForMasking(value));
      const body = escapeRegExp(v).replace(/ /g, "\\s+");
      const te = TELUGU_RE.test(v);
      // script boundaries are word boundaries (Rameshకు); a Telugu value may carry a case suffix (రమేష్పై)
      const re = te
        ? new RegExp(`(?<![\\u0C00-\\u0C7F])${body}`, "gu")
        : new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, "giu");
      for (const m of text.matchAll(re)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (te && /[\u0C00-\u0C7F]/u.test(text[end] ?? "")) {
          const tail = /^[\u0C00-\u0C7F\u200c\u200d]+/u.exec(text.slice(end));
          if (!isSuffixChain(normTe(tail ? tail[0] : ""), 2)) continue;
        }
        if (taken.some(([a, b]) => start < b && end > a)) continue; // longer value already took this span
        taken.push([start, end]);
        spans.push({ start, end, kind: kv.kind, value: collapse(value), origin: kv.origin, sourceNodePath: kv.sourceNodePath });
      }
    }
    return spans;
  };
}

// ── input normalisation (AM-PPB001-5) ───────────────────────────────────────────────────────────────────────

/** Cyrillic / Greek letters that look like Latin letters (homoglyphs) → Latin. */
const HOMOGLYPHS: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s", "һ": "h", "ԁ": "d",
  "ӏ": "l", "ԛ": "q", "ԝ": "w", "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C",
  "Т": "T", "Х": "X", "І": "I", "Ј": "J", "Ѕ": "S", "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K",
  "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X", "ο": "o", "ν": "v", "α": "a",
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join("")}]`, "gu");

/**
 * Normalise text before masking so that look-alike spellings cannot slip past the rules: NFKC (full-width letters and
 * digits), Latin diacritics folded (Ramésh → Ramesh), invisible characters removed (U+200B, U+00AD, U+2060, U+FEFF,
 * U+180E, U+200E/F — ZWNJ / ZWJ are kept, they matter in Telugu), Cyrillic / Greek homoglyphs → Latin, every Unicode
 * decimal digit → ASCII (౯ → 9), and a word hyphenated across a line break re-joined (Gollapu-\ndi → Gollapudi).
 * The masked text and the recorded values are in this normalised form (the values are what SQL and the caller see).
 */
export function normaliseForMasking(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[À-ɏḀ-ỿ]/gu, (c) => c.normalize("NFD").replace(/[̀-ͯ]/g, ""))
    .replace(/([A-Za-z])[̀-ͯ]+/gu, "$1")
    .replace(/[​­⁠﻿᠎‎‏]/gu, "")
    .replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c] ?? c)
    .replace(/\p{Nd}/gu, (d) => (/[0-9]/.test(d) ? d : String(digitValue(d))))
    .replace(/([A-Za-zఀ-౿])-[ \t]*\r?\n[ \t]*(?=[A-Za-zఀ-౿])/gu, "$1");
}

function digitValue(d: string): number {
  const cp = d.codePointAt(0) ?? 48;
  // zero code points of the Unicode decimal-digit blocks (NFKC already maps full-width digits)
  for (const zero of ND_ZEROS) if (cp >= zero && cp <= zero + 9) return cp - zero;
  return 0;
}
const ND_ZEROS = [
  0x0660, 0x06f0, 0x07c0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0de6, 0x0e50, 0x0ed0,
  0x0f20, 0x1040, 0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50, 0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0,
  0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10, 0x104a0, 0x1d7ce, 0x1d7d8, 0x1d7e2, 0x1d7ec, 0x1d7f6,
];

/**
 * Placeholder-shaped text that the context did not create (typed by a user or present in data) stays as literal text but
 * its number is reserved, so a real placeholder never gets the same literal: "did [PERSON_1] call Ramesh?" →
 * "did [PERSON_1] call [PERSON_2]?", and unmaskForCaller leaves the user's literal alone (AM-PPB001-5).
 */
function reserveForeignPlaceholders(text: string, ctx: MaskContext): void {
  for (const m of text.matchAll(new RegExp(PLACEHOLDER_RE.source, "g"))) {
    if (ctx.map.has(m[0])) continue;
    if (!ctx.reserved) ctx.reserved = new Set();
    ctx.reserved.add(m[0]);
  }
}

// ── allow-lists ────────────────────────────────────────────────────────────────────────────────────────────

type AllowSets = { tokens: Set<string>; phrases: Array<{ p: string; full: boolean; re: RegExp }> };
const allowCache = new WeakMap<Set<string>, { size: number; sets: AllowSets }>();
const NO_ALLOW = new Set<string>();

/**
 * Caller allow-terms split into single tokens and multi-word phrases (+ the built-in AP place phrases). Caller
 * phrases and AP_PLACE_PHRASES are full official names; AP_PLACE_SHORT_PHRASES (short forms that are also person names,
 * e.g. "Sathya Sai", "సత్యసాయి") are protected only before a place word.
 */
function allowSets(ctx: MaskContext): AllowSets {
  const terms = ctx.allowTerms ?? NO_ALLOW;
  const hit = allowCache.get(terms);
  if (hit && hit.size === terms.size) return hit.sets;
  const tokens = new Set<string>();
  const full = new Set<string>(AP_PLACE_PHRASES);
  for (const raw of terms) {
    const t = normTe(collapse(normaliseForMasking(String(raw)))).toLowerCase();
    if (!t) continue;
    if (/\s/.test(t)) full.add(t);
    else tokens.add(t);
  }
  const mk = (p: string, isFull: boolean) => {
    const body = p.split(" ").map(escapeRegExp).join("[\\s\\u200c\\u200d]+");
    const head = TELUGU_RE.test(p[0]) ? "(?<![\\u0C00-\\u0C7F])" : "(?<![A-Za-z0-9])";
    // the end is checked in protectPhrases (a Telugu phrase may only carry a case suffix)
    return { p, full: isFull, re: new RegExp(`${head}${body}`, "giuy") };
  };
  const phrases = [
    ...[...full].map((p) => mk(p, true)),
    ...AP_PLACE_SHORT_PHRASES.filter((p) => !full.has(p)).map((p) => mk(p, false)),
  ].sort((a, b) => b.p.length - a.p.length);
  const sets = { tokens, phrases };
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

/** A Latin word that is ordinary English / an acronym / a known capitalised non-name / allow-listed. */
function isLatinNonName(token: string, ctx: MaskContext): boolean {
  const l = token.toLowerCase().replace(/'s$/, "");
  return isAllowed(l, ctx) || EN_CAPITALISED_NON_NAMES.has(l) || EN_COMMON_WORDS.has(l) || ACRONYMS.has(l);
}

// ── Telugu vocabulary recognition (default-deny) ─────────────────────────────────────────────────────────────

function teKnown(w: string, ctx: MaskContext): boolean {
  return TE_VOCAB.has(w) || AP_PLACE_TOKENS.has(w) || allowSets(ctx).tokens.has(w);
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
    // అమలకు is అమల + కు, not అమలు; but a listed house name that is itself a word keeps its forms (తోటల్లో)
    if (TE_GIVEN_NAMES.has(stem) && !TE_VOCAB.has(stem)) continue;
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

const PLACE_WORD_RE = /^[\s,.:-]*(?:district|dist|distt|mandal|range|commissionerate|city|town|nagar|colony|zone|ps|police|station|division|sub-division|circle|village|area|region|jilla|zilla|జిల్లా|మండల|రేంజ్|కమిషనరేట్|నగర్|నగర|కాలనీ|గ్రామ|పట్టణ|పరిధి|ప్రాంత|పోలీస్|స్టేషన్|డివిజన్|సర్కిల్)/iu;
const CUE_BEFORE_RE = new RegExp(
  `(?:^|[^A-Za-z\\u0C00-\\u0C7F])(?:${[...EN_NAME_CUES, ...TE_NAME_CUES].filter((c) => !/^(?:sri|shri|శ్రీ)$/iu.test(c)).map(escapeRegExp).join("|")})[.:]?\\s+$`,
  "iu",
);

/** True when the text after a matched phrase ends the phrase legitimately (see protectPhrases). */
function phraseEndOk(text: string, end: number, telugu: boolean): boolean {
  const next = text[end];
  if (next === undefined) return true;
  if (telugu) {
    if (!/[ఀ-౿]/u.test(next)) return true;
    const m = /^[ఀ-౿‌‍]+/u.exec(text.slice(end));
    const tail = normTe(m ? m[0] : "");
    return isSuffixChain(tail, 2);
  }
  return !/[A-Za-z0-9]/.test(next);
}

function isSuffixChain(w: string, depth: number): boolean {
  if (!w) return true;
  if (depth < 0) return false;
  return TE_ALLOW_SUFFIXES.some((s) => w.startsWith(s) && isSuffixChain(w.slice(s.length), depth - 1));
}

/** Next word after `end` (Latin or Telugu), or null at the end / before punctuation. */
function nextWord(text: string, end: number): string | null {
  const m = /^[ \t]*\n?[ \t]*([A-Za-z]+|[ఀ-౿‌‍]+)/u.exec(text.slice(end));
  return m ? m[1] : null;
}

/**
 * Multi-word allow phrases (place names that contain a person's name) are protected as whole spans, but only when
 * (a) a place word follows (… district, … జిల్లాలో), or (b) the phrase is a full official name / caller allow-term and
 * the next word is not name-shaped; never when a person cue precedes it ("accused SRI POTTI SRIRAMULU NELLORE").
 * A Telugu phrase may carry only a case suffix (సత్యసాయిరాంపై is not protected).
 */
function protectPhrases(segs: Seg[], ctx: MaskContext): Seg[] {
  const { phrases } = allowSets(ctx);
  if (!phrases.length) return segs;
  const out: Seg[] = [];
  for (const seg of segs) {
    if (seg.m || !seg.t) { out.push(seg); continue; }
    const text = seg.t;
    const lower = text.toLowerCase();
    let pos = 0;
    let i = 0;
    while (i < text.length) {
      let hit: { s: number; e: number } | null = null;
      const c = lower[i];
      const wordStart = i === 0 || !/[A-Za-z0-9\u0C00-\u0C7F]/u.test(text[i - 1]);
      if (wordStart && /[a-z\u0C00-\u0C7F]/u.test(c)) {
        for (const ph of phrases) {
          if (ph.p[0] !== c) continue;
          ph.re.lastIndex = i;
          const m = ph.re.exec(text);
          if (!m) continue;
          const e = i + m[0].length;
          const telugu = TELUGU_RE.test(ph.p[0]);
          if (!phraseEndOk(text, e, telugu)) continue;
          if (CUE_BEFORE_RE.test(text.slice(Math.max(0, i - 24), i))) continue;
          let tail = e;
          if (telugu) { const t = /^[ఀ-౿‌‍]+/u.exec(text.slice(e)); if (t) tail = e + t[0].length; }
          const nw = nextWord(text, tail);
          const placeNext = PLACE_WORD_RE.test(text.slice(tail));
          const nameShapedNext = nw !== null && (TELUGU_RE.test(nw) ? !teRecognised(normTe(nw), ctx) : /^[A-Z]/.test(nw) && !isLatinNonName(nw, ctx));
          if (placeNext || (ph.full && !nameShapedNext)) { hit = { s: i, e }; break; }
        }
      }
      if (hit) {
        if (hit.s > pos) out.push({ t: text.slice(pos, hit.s), m: false });
        out.push({ t: text.slice(hit.s, hit.e), m: true });
        pos = hit.e;
        i = hit.e;
      } else {
        i++;
      }
    }
    if (pos < text.length) out.push({ t: text.slice(pos), m: false });
  }
  return out;
}

// ── other scripts ───────────────────────────────────────────────────────────────────────────────────────────

const OTHER_SCRIPT_RE = /[A-Za-z]*(?:(?![A-Za-zఀ-౿])[\p{L}\p{M}])+[A-Za-z]*/gu;

/**
 * Letters in a script other than Latin or Telugu (Devanagari, Tamil, Urdu, unmapped Cyrillic …) — and a Latin token
 * glued to them — are treated as a possible name (fail-closed; the app's languages are English and Telugu).
 */
function otherScriptSpans(): (text: string) => Span[] {
  return (text) => [...text.matchAll(OTHER_SCRIPT_RE)].map((m) => ({
    start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, kind: "PERSON_NAME" as PiiKind, value: m[0],
  }));
}

// ── cue rule ────────────────────────────────────────────────────────────────────────────────────────────────

const CUE_RE = new RegExp(
  `(?<![A-Za-z0-9\\u0C00-\\u0C7F])(?:${[...EN_NAME_CUES, ...TE_NAME_CUES].map(escapeRegExp).join("|")})(?![A-Za-z0-9\\u0C00-\\u0C7F])[.:]?\\s+`,
  "giu",
);

/** Words that may follow a cue without being a name ("accused in", "victim was", "నిందితుడు ఎవరు"). */
const CUE_STOP = new Set([
  "the", "a", "an", "in", "at", "of", "and", "or", "is", "was", "were", "are", "to", "by", "from", "with", "on", "for", "no",
  "not", "person", "persons", "unknown", "who", "whose", "has", "had", "have", "said", "also", "he", "she", "they", "his",
  "her", "their", "it", "as", "that", "this", "these", "those", "all", "any", "some", "one", "two", "three", "list", "count",
  "number", "names", "name", "details", "absconding", "arrested", "since", "still", "people", "cases", "case",
]);

/**
 * Cue rule: a cue word followed by 1–3 name tokens (capitalised, all-caps or Telugu). The FIRST token after the cue is
 * masked whatever it is (vocabulary, place, allow-term), unless it is a function word (CUE_STOP / Telugu function words);
 * later tokens stop the run when they are ordinary words — unless they are listed names.
 */
function cueSpans(ctx: MaskContext, mode: "strict" | "document" = "strict"): (text: string) => Span[] {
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
        const w = te ? normTe(tm[0]) : tm[0].toLowerCase();
        if (te ? TE_FUNCTION_WORDS.has(w) : CUE_STOP.has(w)) break;
        // document mode: after a cue an ordinary word that is not also a name is not forced (సాక్షి సంతకం)
        if (n === 0 && mode === "document" && (te ? isAllowed(tm[0], ctx) : isLatinNonName(tm[0], ctx)) && !isNameLike(tm[0])) break;
        if (n > 0) {
          const ordinary = te ? isAllowed(tm[0], ctx) : isLatinNonName(tm[0], ctx);
          if (ordinary && !isNameLike(tm[0])) break;
        }
        if (te) {
          const cut = teNameCut(tm[0]);
          tokEnd = pos + cut;
          end = tokEnd;
          if (cut < tm[0].length) break; // a case marker ends the name
        } else {
          end = tokEnd;
        }
        const gap = /^[ \t]*\n?[ \t]*/.exec(text.slice(tokEnd));
        if (!gap || !gap[0]) break;
        pos = tokEnd + gap[0].length;
      }
      if (end > start) spans.push({ start, end, kind: "PERSON_NAME", value: text.slice(start, end) });
    }
    return spans;
  };
}

// ── Latin rules ─────────────────────────────────────────────────────────────────────────────────────────────

/** Latin word: letters with an optional internal apostrophe (D'Souza); script boundary = word boundary. */
const LATIN_TOKEN_RE = /(?<![A-Za-z'])[A-Za-z]+(?:'[A-Za-z]+)*(?![A-Za-z])/gu;
const CAP_SHAPE_RE = /^(?:[A-Z][a-z]+|[A-Z]'[A-Z][a-z]+|(?:Mc|Mac|De|Di|Da|La|Le)[A-Z][a-z]+)$/u;
const ALLCAPS_RE = /^[A-Z]{2,}(?:'[A-Z]+)?$/u;
const LATIN_GAP_RE = /^[ \t]*\n?[ \t]*$/u;
/** Name shapes that are not English words: D'Souza, O'Brien, McDougall, MacKenzie. */
const APOSTROPHE_NAME_RE = /^(?:[A-Z]'[A-Z][a-z]+|(?:Mc|Mac)[A-Z][a-z]+)$/u;
const INITIALS_BEFORE_RE = /(?:(?<![A-Za-z])[A-Z]\.[ \t]?){1,3}$/u;

type LTok = { s: number; e: number; t: string };
function latinTokens(text: string): LTok[] {
  return [...text.matchAll(LATIN_TOKEN_RE)].map((m) => ({ s: m.index ?? 0, e: (m.index ?? 0) + m[0].length, t: m[0] }));
}

/**
 * All-caps run rule (FIR / brief-facts style): within a run of all-caps words, every stretch of ≥ 2 adjacent words that
 * are not English / acronyms / allow-listed is a name; a single such word is a name when it is a listed name.
 */
function allCapsSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const toks = latinTokens(text);
    const spans: Span[] = [];
    let k = 0;
    while (k < toks.length) {
      // a listed name that is also allow-listed (KRISHNA, a district) may join a run of unknown all-caps words
      const member = (t: string) => ALLCAPS_RE.test(t) && (!isLatinNonName(t, ctx) || (isLatinName(t) && !EN_COMMON_WORDS.has(t.toLowerCase())));
      if (!member(toks[k].t)) { k++; continue; }
      let j = k;
      while (j + 1 < toks.length && member(toks[j + 1].t) && LATIN_GAP_RE.test(text.slice(toks[j].e, toks[j + 1].s))) j++;
      const run = toks.slice(k, j + 1);
      const unknown = run.filter((x) => !isLatinNonName(x.t, ctx)).length;
      if ((run.length > 1 && unknown > 0) || (run.length === 1 && unknown === 1 && isLatinName(run[0].t))) {
        spans.push({ start: toks[k].s, end: toks[j].e, kind: "PERSON_NAME", value: text.slice(toks[k].s, toks[j].e) });
      }
      k = j + 1;
    }
    return spans;
  };
}

/**
 * Capitalised n-gram rule (Latin): ≥ 2 adjacent capitalised words (a single line break may separate them), at least one
 * neither allow-listed, common nor a known capitalised non-name. Such ends are trimmed, except a listed name next to the
 * kept part ("Krishna Reddy" stays whole although Krishna is a district).
 */
function ngramSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const toks = latinTokens(text);
    const spans: Span[] = [];
    const nonName = (t: string) => isAllowed(t, ctx) || EN_CAPITALISED_NON_NAMES.has(t.toLowerCase());
    let k = 0;
    while (k < toks.length) {
      if (!CAP_SHAPE_RE.test(toks[k].t)) { k++; continue; }
      let j = k;
      while (j + 1 < toks.length && CAP_SHAPE_RE.test(toks[j + 1].t) && LATIN_GAP_RE.test(text.slice(toks[j].e, toks[j + 1].s))) j++;
      const run = toks.slice(k, j + 1);
      k = j + 1;
      if (run.length < 2) continue;
      let a = 0;
      let b = run.length - 1;
      while (a <= b && nonName(run[a].t)) a++;
      while (b >= a && nonName(run[b].t)) b--;
      if (a > b) continue;
      while (a > 0 && isNameLike(run[a - 1].t) && !isCommonWord(run[a - 1].t)) a--;
      while (b < run.length - 1 && isNameLike(run[b + 1].t) && !isCommonWord(run[b + 1].t)) b++;
      spans.push({ start: run[a].s, end: run[b].e, kind: "PERSON_NAME", value: text.slice(run[a].s, run[b].e) });
    }
    return spans;
  };
}

/**
 * Single-token gazetteer rule (Latin): a word that is a listed name (isLatinName: LATIN_NAMES, a spelling variant or a
 * compound of two listed names; any case, also glued to Telugu text: Rameshకు), not common and not allow-listed, is a
 * name; adjacent listed names (incl. allow-listed ones next to a non-allowed name) merge into one span, and leading
 * initials ("K. ", "K.V. ") join it.
 */
function latinGazetteerSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const toks = latinTokens(text).map((x) => {
      let st: "name" | "weak" | "unk" | "other" = "other";
      const base = x.t.replace(/'s$/i, "");
      const ordinary = isCommonWord(base) || EN_CAPITALISED_NON_NAMES.has(base.toLowerCase()) || EN_COMMON_WORDS.has(base.toLowerCase()) || ACRONYMS.has(base.toLowerCase());
      if (!ordinary && (isLatinName(base) || APOSTROPHE_NAME_RE.test(base))) st = isAllowed(base, ctx) ? "weak" : "name";
      // unknown word shaped like a transliterated Telugu house name (ends in a vowel: mamidi, kodali, palla)
      else if (!ordinary && !isAllowed(base, ctx) && /^[A-Za-z]{4,}$/.test(base) && /[aeiou]$/i.test(base)) st = "unk";
      return { ...x, e: x.s + base.length, st };
    });
    const adj = (a: number, b: number) => LATIN_GAP_RE.test(text.slice(toks[a].e, toks[b].s));
    let changed = true;
    while (changed) {
      changed = false;
      for (let k = 0; k < toks.length; k++) {
        // an allow-listed listed name, or an unknown non-English word (a house name: "mamidi ramesh"), next to a name
        if (toks[k].st !== "weak" && toks[k].st !== "unk") continue;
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

const PREP_RE = /(?<![A-Za-z])(?:against|by|of|from|involving|involves|on|about|regarding|concerning|with|to|for|named|naming|AGAINST|BY|OF|FROM|INVOLVING|ON|ABOUT|REGARDING|WITH|TO|FOR|NAMED|NAMING)\s+([A-Za-z]+(?:'[A-Za-z]+)*)(?![A-Za-z])/gu;

/**
 * Preposition rule (Latin): after a relation word ("cases against", "complaint by", "history of"), one name-shaped word
 * (capitalised incl. D'Souza / McDougall, or all-caps) that is not ordinary English, an acronym or allow-listed is a name.
 */
function prepositionSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => {
    const spans: Span[] = [];
    for (const m of text.matchAll(PREP_RE)) {
      const tok = m[1];
      if (!CAP_SHAPE_RE.test(tok) && !ALLCAPS_RE.test(tok)) continue;
      if (isLatinNonName(tok, ctx)) continue;
      const start = (m.index ?? 0) + m[0].length - tok.length;
      spans.push({ start, end: start + tok.length, kind: "PERSON_NAME", value: tok });
    }
    return spans;
  };
}

/**
 * Latin word glued to Telugu (Gollapudiగారు, Talluriపై, Yesupadamయొక్క): a Latin word directly followed by Telugu
 * letters is a name unless it is ordinary English, an acronym (FIRలు, NDPSలో) or allow-listed (Gunturలో).
 */
function latinGluedSpans(ctx: MaskContext): (text: string) => Span[] {
  return (text) => latinTokens(text)
    .filter((x) => /^[ఀ-౿]/u.test(text[x.e] ?? "") && !isLatinNonName(x.t, ctx))
    .map((x) => ({ start: x.s, end: x.e, kind: "PERSON_NAME" as PiiKind, value: x.t }));
}

// ── Telugu default-deny rule ────────────────────────────────────────────────────────────────────────────────

const TE_WORD_RE = /[ఀ-౿](?:[ఀ-౿‌‍]*[ఀ-౿])?/gu;
const TE_GAP_RE = /^(?:[ \t]*\n?[ \t]*|[ \t]*\.[ \t]*)$/u;
const TE_GAP_NONEMPTY = (g: string) => g.length > 0 && TE_GAP_RE.test(g);

/**
 * Telugu default-deny (AM-PPB001-1/5): every Telugu-script token that is not ordinary vocabulary (teRecognised) is a
 * possible name; so is the word before అనే ("X అనే వ్యక్తి"). Adjacent candidates (whitespace, one line break or an
 * initial's dot between them) merge into one span; a listed given / house name (ప్రకాశం, కోడి) or a bare ordinary noun
 * (TE_MERGEABLE_NOUNS) directly before a candidate joins it (house names that are words: కోడి రామారావు); a trailing case
 * marker on the last token stays outside the placeholder.
 */
/**
 * Section / clause label: one or two Telugu letters (a letter with its vowel sign) glued to a number (498ఎ, 66డి) or in
 * brackets after a number or bracket (3(1)(బి)). Never a name (AM-PPB001-7).
 */
function isSectionLabel(text: string, start: number, w: string): boolean {
  if ([...w].length > 4 || (w.match(/[క-హఅ-ఔ]/gu)?.length ?? 0) > 2) return false;
  const before = text.slice(Math.max(0, start - 2), start);
  return /\d$/u.test(before) || /[\d)]\($/u.test(before);
}

/** Endings of Telugu given names / surnames (after a case suffix is cut): used by the document rule. */
const TE_NAME_ENDINGS_RE = /(?:రావు|రెడ్డి|నాయుడు|చౌదరి|శర్మ|వర్మ|రాజు|బాబు|కుమార్|కుమారి|లక్ష్మి|లక్ష్మీ|దేవి|రాణి|మూర్తి|ప్రసాద్|శేఖర్|నాథ్|వతి|మతి|య్య|మ్మ|ప్ప|న్న|ష్|శ్|ణ్|్లు|ులు|ఈశ్వర్|శ్వరి|శ్రీ|పాదం|రంగం|రత్నం|నారాయణ)$/u;
/** Titles that precede a name in case diaries and circulars. */
const TE_TITLES = new Set(["ఎస్సై", "ఎస్ఐ", "సీఐ", "ఏఎస్ఐ", "డీఎస్పీ", "ఎస్పీ", "ఏఎస్పీ", "డీజీపీ", "ఐజీ", "డీఐజీ", "కానిస్టేబుల్", "హెడ్‌కానిస్టేబుల్", "ఇన్‌స్పెక్టర్", "డాక్టర్", "డా", "శ్రీ", "శ్రీమతి", "కుమారి", "సాక్షి", "అనుచరుడు", "భార్య", "భర్త", "కుమారుడు", "కుమార్తె", "తండ్రి", "తల్లి", "రైతు", "యజమాని", "డ్రైవర్", "న్యాయవాది"].map(normTe));
const TE_AFTER_NAME = new Set(["గారు", "గారి", "గారికి", "గారిని", "గారితో", "అనే"]);

function teNameShaped(raw: string): boolean {
  const w = normTe(raw);
  const bare = normTe(raw.slice(0, teNameCut(raw)));
  return TE_GIVEN_NAMES.has(w) || TE_NAME_ENDINGS_RE.test(bare) || TE_NAME_ENDINGS_RE.test(w);
}

function teluguSpans(ctx: MaskContext, mode: "strict" | "document" = "strict"): (text: string) => Span[] {
  return (text) => {
    const toks: Array<{ s: number; e: number; raw: string; w: string; st: "cand" | "weak" | "noun" | "ok" }> = [];
    for (const m of text.matchAll(TE_WORD_RE)) {
      const raw = m[0];
      const s = m.index ?? 0;
      const w = normTe(raw);
      let st: "cand" | "weak" | "noun" | "ok" = "ok";
      if (isSectionLabel(text, s, w)) st = "ok"; // 498ఎ, 376ఎ, 3(1)(బి) (AM-PPB001-7)
      else if (!teRecognised(w, ctx)) st = "cand";
      else if (TE_GIVEN_NAMES.has(w)) st = "weak";
      else if (TE_MERGEABLE_NOUNS.has(w)) st = "noun";
      toks.push({ s, e: s + raw.length, raw, w, st });
    }
    const adj = (a: number, b: number) => TE_GAP_NONEMPTY(text.slice(toks[a].e, toks[b].s));
    for (let k = 0; k + 1 < toks.length; k++) {
      if (toks[k + 1].w === "అనే" && adj(k, k + 1) && !TE_FUNCTION_WORDS.has(toks[k].w)) toks[k].st = "cand";
    }
    if (mode === "document") {
      // document rule (AM-PPB001-6): an unknown word stays a candidate only with name evidence
      const cand = toks.map((t) => t.st === "cand");
      toks.forEach((t, k) => {
        if (!cand[k]) return;
        // an unknown word or a listed given / house name next to it (మామిడి సత్యనారాయణ)
        const near = (i: number) => cand[i] || TE_GIVEN_NAMES.has(toks[i].w);
        const neighbour = (k > 0 && near(k - 1) && adj(k - 1, k)) || (k + 1 < toks.length && near(k + 1) && adj(k, k + 1));
        const titled = k > 0 && TE_TITLES.has(toks[k - 1].w) && adj(k - 1, k);
        const marked = k + 1 < toks.length && TE_AFTER_NAME.has(toks[k + 1].w) && adj(k, k + 1);
        if (!(neighbour || titled || marked || teNameShaped(t.raw))) t.st = "ok";
      });
    }
    if (!toks.some((t) => t.st === "cand")) return [];
    let changed = true;
    while (changed) {
      changed = false;
      for (let k = 0; k < toks.length; k++) {
        if (toks[k].st === "weak") {
          if ((k > 0 && toks[k - 1].st === "cand" && adj(k - 1, k)) || (k + 1 < toks.length && toks[k + 1].st === "cand" && adj(k, k + 1))) {
            toks[k].st = "cand";
            changed = true;
          }
        } else if (toks[k].st === "noun" && k + 1 < toks.length && toks[k + 1].st === "cand" && adj(k, k + 1)) {
          toks[k].st = "cand"; // a bare noun before a name is a house name (కోడి రామారావు)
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

function maskInternal(input: string, ctx: MaskContext, hints: MaskHints, kinds?: Set<PiiKind>): string {
  if (!input) return input;
  const heur = hints.heuristics !== false && (!kinds || kinds.has("PERSON_NAME"));
  const text = normaliseForMasking(input);
  reserveForeignPlaceholders(text, ctx);
  let segs = protectIdentifiers(initialSegments(text));
  segs = applyFinder(segs, ctx, hints, knownValueSpans(ctx));
  for (const { kind, re } of REGEX_KINDS) {
    if (kinds && !kinds.has(kind)) continue;
    segs = applyFinder(segs, ctx, hints, regexSpans(re, kind));
  }
  if (heur) {
    segs = applyFinder(segs, ctx, hints, otherScriptSpans());
    segs = protectPhrases(segs, ctx);
    segs = applyFinder(segs, ctx, hints, cueSpans(ctx, hints.mode ?? (hints.origin === "document" ? "document" : "strict")));
    segs = applyFinder(segs, ctx, hints, allCapsSpans(ctx));
    segs = applyFinder(segs, ctx, hints, ngramSpans(ctx));
    segs = applyFinder(segs, ctx, hints, latinGazetteerSpans(ctx));
    segs = applyFinder(segs, ctx, hints, prepositionSpans(ctx));
    segs = applyFinder(segs, ctx, hints, latinGluedSpans(ctx));
    segs = applyFinder(segs, ctx, hints, teluguSpans(ctx, hints.mode ?? (hints.origin === "document" ? "document" : "strict")));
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
