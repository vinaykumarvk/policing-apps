/**
 * PII regex kinds and name cues (LLD FR-004 §5.3, SU-PII-MASKER v4).
 * Patterns are exactly the LLD ones; order matters (BANK_ACCOUNT after AADHAAR/PHONE, ADDRESS last).
 */

export type PiiKind =
  | "AADHAAR"
  | "PAN"
  | "PHONE"
  | "EMAIL"
  | "BANK_ACCOUNT"
  | "IFSC"
  | "VEHICLE_REG"
  | "PERSON_NAME"
  | "ADDRESS";

/** Placeholder tag per kind: `[<TAG>_<n>]`. */
export const PII_TAGS: Record<PiiKind, string> = {
  AADHAAR: "AADHAAR",
  PAN: "PAN",
  PHONE: "PHONE",
  EMAIL: "EMAIL",
  BANK_ACCOUNT: "ACCOUNT",
  IFSC: "IFSC",
  VEHICLE_REG: "VEHICLE",
  PERSON_NAME: "PERSON",
  ADDRESS: "ADDRESS",
};

export const TAG_TO_KIND: Record<string, PiiKind> = Object.fromEntries(
  Object.entries(PII_TAGS).map(([k, t]) => [t, k as PiiKind]),
) as Record<string, PiiKind>;

/** Any placeholder already present in a text (never re-masked). */
export const PLACEHOLDER_RE = /\[(AADHAAR|PAN|PHONE|EMAIL|ACCOUNT|IFSC|VEHICLE|PERSON|ADDRESS)_(\d+)\]/g;

/** Regex kinds in detection order (step 2 of maskWithContext). All global + Unicode-aware. */
export const REGEX_KINDS: Array<{ kind: PiiKind; re: RegExp }> = [
  { kind: "EMAIL", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu },
  // fourth char includes X (AMB-02)
  { kind: "PAN", re: /\b[A-Z]{3}[ABCFGHLJPTKX][A-Z]\d{4}[A-Z]\b/gu },
  { kind: "IFSC", re: /\b(?:[A-Z]{4}0[A-Z0-9]{6}|TEST[A-Z0-9]{7})\b/gu },
  // any 12 digits in 4-4-4 grouping (space, hyphen or dot), Verhoeff-valid or not; digits are ASCII after normalisation
  { kind: "AADHAAR", re: /(?<!\d)\d{4}[ .-]?\d{4}[ .-]?\d{4}(?!\d)/gu },
  // 10 digits from 6-9 with any single space / hyphen / dot between digits, glued to letters allowed (AM-PPB001-5)
  { kind: "PHONE", re: /(?:\+?91[ .-]?)?(?<!\d)[6-9](?:[ .-]?\d){9}(?!\d)/gu },
  { kind: "VEHICLE_REG", re: /\b[A-Z]{2}[ -]?\d{1,2}[ -]?[A-Z]{0,3}[ -]?\d{4}\b/gu },
  { kind: "BANK_ACCOUNT", re: /(?<!\d)\d{9,18}(?!\d)/gu },
  {
    kind: "ADDRESS",
    re: /(?:\b(?:H\.?\s?No|D\.?\s?No|Door\s?No|Flat\s?No|Plot\s?No)\b|#\s?\d)[^,\n]{0,60}(?:,[^,\n]{1,40}){0,3}/gu,
  },
  { kind: "ADDRESS", re: /ఇంటి\s?నెం[^,\n]{0,60}(?:,[^,\n]{1,40}){0,3}/gu },
];

/** English cue words (matched case-insensitively, whole word). Longest first so "son of" wins over "s". */
export const EN_NAME_CUES = [
  "daughter of", "husband of", "complainant", "wife of", "son of", "accused", "witness", "victim",
  "named", "name", "shri", "sri", "smt", "mrs", "mr", "ms", "s/o", "d/o", "w/o",
];

/** Telugu cue words (longest first: శ్రీమతి before శ్రీ). */
export const TE_NAME_CUES = [
  "ఫిర్యాదుదారు", "నిందితురాలు", "నిందితుడు", "బాధితురాలు", "బాధితుడు", "శ్రీమతి", "సాక్షి", "పేరు", "శ్రీ",
];

/**
 * One name token after a cue: a capitalised Latin word (incl. D'Souza, O'Brien, McDougall), an all-caps word, or a run
 * of Telugu-block characters.
 */
export const NAME_TOKEN_RE = /(?:[A-Z](?:'[A-Z])?[a-z]+(?:[A-Z][a-z]+)?|[A-Z]{2,}(?:'[A-Z]+)?)(?![A-Za-z])|[ఀ-౿]+/uy;
export const LATIN_CAP_TOKEN_RE = /^[A-Z][a-z]+$/u;
export const TELUGU_RE = /[ఀ-౿]/u;

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
