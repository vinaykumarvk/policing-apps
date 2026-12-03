// Client-side basis rule (LLD FR-012 §9.2, UX VAL-013; mirrors AMB-24 / ai_signoff_basis_check). A "letter" is any
// character that is not whitespace, punctuation, symbol or digit, so Telugu letters WITH their combining vowel signs
// (\p{M}) count as letters. Advisory only: the request schema and the database decide (AI_SIGNOFF_BASIS_INVALID).
export const BASIS_MIN = 20;
export const BASIS_MAX = 4000;

const LETTER_RUN = /[^\s\p{P}\p{S}\p{N}]{3,}/gu;
const TWO_RUNS = /[^\s\p{P}\p{S}\p{N}]{3,}[\s\S]*\s[\s\S]*[^\s\p{P}\p{S}\p{N}]{3,}/u;

export function isBasisValid(value: string): boolean {
  const t = value.trim();
  return t.length >= BASIS_MIN && t.length <= BASIS_MAX && TWO_RUNS.test(t);
}

/** Counter figures: trimmed characters and words of >= 3 letters (letter runs). */
export function basisStats(value: string): { chars: number; words: number } {
  const t = value.trim();
  return { chars: t.length, words: (t.match(LETTER_RUN) ?? []).length };
}
