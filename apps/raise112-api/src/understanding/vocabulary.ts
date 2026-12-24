// The categories and facts RAISE-112 knows. The score (P05) reads these names.
export const CATEGORIES = [
  "suspicious_person", "suspicious_vehicle", "eve_teasing", "stalking", "sexual_harassment", "chain_snatching",
  "bodily_offence", "robbery", "dacoity", "murder", "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** Facts whose value is "yes". The first eight can raise the colour to Orange or Red. */
export const SAFETY_FACTS = [
  "attack_in_progress", "weapon_used", "serious_injury", "person_held", "child_in_danger", "weapon_seen", "being_followed_now", "offender_threatening",
] as const;
export const YES_FACTS = [...SAFETY_FACTS, "offender_fled_recently", "offender_nearby", "victim_alone", "victim_vulnerable"] as const;
export const VALUE_FACTS = ["weapon_type", "offender_count", "offender_description", "vehicle_type", "vehicle_colour", "vehicle_number", "direction", "landmark"] as const;
export const FACTS = [...YES_FACTS, ...VALUE_FACTS] as const;
export type FactName = (typeof FACTS)[number];

export interface StatedFact {
  name: FactName;
  value: string;
  /** the caller's own words */
  quote: string;
}
export interface Suggestion {
  category: Category;
  confidence: number;
}
export interface Understanding {
  first: Suggestion | null;
  second: Suggestion | null;
  facts: StatedFact[];
}

export const isYesFact = (n: string): boolean => (YES_FACTS as readonly string[]).includes(n);

/** The call as sentences, in the caller's own words. */
export function sentences(text: string): string[] {
  return text.split(/(?<=[.!?।|])\s+|\n+/u).map((s) => s.trim()).filter(Boolean);
}
