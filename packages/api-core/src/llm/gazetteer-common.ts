/**
 * COMMON_WORDS for the name heuristics (LLD FR-004 §5.3): words that are never treated as person-name tokens.
 * Fixed array (lower-cased): months, weekdays, ordinal/number words, police and legal vocabulary, place words,
 * question/command words that start a sentence, and common Telugu query vocabulary.
 * Callers add data-specific terms (code-master values, place names) through MaskContext.allowTerms.
 */

const MONTHS = [
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
];
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "today", "yesterday", "tomorrow"];
const NUMBERS = [
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "twenty", "hundred", "thousand",
  "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "last", "next", "previous",
];
const POLICE_LEGAL = [
  "police", "station", "district", "range", "circle", "sub", "division", "court", "section", "act", "report", "information",
  "charge", "sheet", "final", "theft", "murder", "robbery", "burglary", "dacoity", "assault", "cheating", "fraud", "kidnapping",
  "rape", "hurt", "narcotics", "ndps", "ipc", "bns", "crpc", "bnss", "fir", "firs", "case", "cases", "crime", "crimes", "head",
  "heads", "accused", "victim", "victims", "complainant", "witness", "officer", "inspector", "constable", "superintendent",
  "commissioner", "deputy", "additional", "general", "director", "sho", "sp", "dsp", "ci", "si", "ig", "dig", "dgp", "zone",
  "urban", "rural", "commissionerate", "headquarters", "unit", "cell", "special", "branch", "investigation", "arrest", "arrested",
  "registered", "pending", "closed", "disposal", "status", "property", "stolen", "recovered", "vehicle", "vehicles", "mobile",
  "phone", "cyber", "women", "children", "missing", "dead", "body", "unnatural", "death", "road", "accident", "accidents",
];
const PLACES = ["andhra", "pradesh", "india", "state", "city", "town", "village", "mandal", "north", "south", "east", "west", "central"];
const QUESTION_WORDS = [
  "show", "list", "find", "count", "give", "get", "display", "how", "what", "which", "who", "when", "where", "why", "number",
  "total", "all", "top", "most", "least", "average", "compare", "trend", "month", "year", "week", "day", "the", "in", "of", "and",
  "for", "with", "from", "by", "per", "each", "every", "many", "much", "please", "tell", "me", "is", "are", "was", "were",
];
/** Telugu query vocabulary (exact tokens). */
const TELUGU = [
  "కేసులు", "కేసు", "ఎఫ్ఐఆర్", "ఎఫ్ఐఆర్లు", "జిల్లా", "జిల్లాలో", "పోలీస్", "స్టేషన్", "స్టేషన్లో", "నెల", "గత", "ఈ", "ఎన్ని",
  "చూపించు", "చూపండి", "జాబితా", "మొత్తం", "లో", "యొక్క", "మరియు", "దొంగతనం", "హత్య", "దోపిడీ", "నేరాలు", "నేరం",
];

export const COMMON_WORDS: ReadonlySet<string> = new Set([
  ...MONTHS, ...WEEKDAYS, ...NUMBERS, ...POLICE_LEGAL, ...PLACES, ...QUESTION_WORDS, ...TELUGU,
]);

export function isCommonWord(token: string): boolean {
  return COMMON_WORDS.has(token.toLowerCase());
}
