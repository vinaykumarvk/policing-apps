/**
 * COMMON_WORDS for the name heuristics (LLD FR-004 §5.3): words that are never treated as person-name tokens.
 * Fixed array (lower-cased): months, weekdays, ordinal/number words, police and legal vocabulary, place words,
 * question/command words that start a sentence, and common Telugu query vocabulary.
 * Callers add data-specific terms (code-master values, place names) through MaskContext.allowTerms.
 * Telugu ordinary vocabulary for the default-deny rule lives in gazetteer-te.ts, names in gazetteer-names.ts, AP places
 * in gazetteer-places.ts (AM-PPB001-1).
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

/**
 * Capitalised English words that are not person names, used only by the preposition rule (AM-PPB001-1): after
 * "against / by / of / from / involving / …" a capitalised token that is not here, not in COMMON_WORDS and not
 * allow-listed is masked. Documents, acts, organisations, apps, festivals and generic nouns that are often capitalised.
 */
export const EN_CAPITALISED_NON_NAMES: ReadonlySet<string> = new Set([
  "annexure", "appendix", "schedule", "rule", "rules", "order", "orders", "government", "department", "ministry", "home",
  "affairs", "circular", "memo", "form", "table", "chapter", "part", "article", "clause", "page", "para", "paragraph",
  "sop", "sops", "guidelines", "standard", "operating", "procedure", "procedures", "telugu", "english", "hindi", "urdu",
  "bharatiya", "nyaya", "sanhita", "nagarik", "suraksha", "sakshya", "adhiniyam", "indian", "penal", "code", "evidence",
  "criminal", "constitution", "supreme", "high", "national", "highway", "highways", "excise", "prohibition", "arms",
  "explosives", "motor", "juvenile", "justice", "protection", "dowry", "prevention", "atrocities", "scheduled", "castes",
  "tribes", "technology", "narcotic", "drugs", "psychotropic", "substances", "pocso", "cid", "cbi", "nia", "acb", "sit",
  "dial", "annual", "review", "traffic", "zero", "whatsapp", "facebook", "instagram", "youtube",
  "twitter", "telegram", "google", "paytm", "phonepe", "gpay", "upi", "amazon", "flipkart", "aadhaar", "aadhar", "atm",
  "sbi", "bank", "banks", "covid", "sankranti", "sankranthi", "dasara", "dussehra", "diwali", "deepavali", "ugadi",
  "christmas", "ramzan", "ramadan", "bakrid", "holi", "unknown", "others", "other", "rest", "none", "nil", "same", "above",
  "below", "yes", "no", "not", "new", "old", "lakh", "lakhs", "crore", "crores", "rupees", "rs", "inr", "court",
  "courts", "tribunal", "magistrate", "judge", "sessions", "collector", "tahsildar", "mro", "rdo", "municipal",
  "corporation", "panchayat", "gram", "ward", "colony", "nagar", "street", "market", "temple", "church", "mosque", "school",
  "college", "university", "hospital", "railway", "airport", "port", "bus", "stand", "depot", "ghat", "beach", "lake",
  "river", "canal", "bridge", "junction", "main", "cross", "layout", "sector", "block", "phase", "zone", "range", "rural",
  "urban", "city", "town", "village", "mandal", "taluk", "district", "state", "central", "east", "west", "north", "south",
  "ap", "india", "telangana", "odisha", "karnataka", "tamil", "nadu", "kerala", "maharashtra", "delhi", "mumbai",
  "chennai", "hyderabad", "bengaluru", "bangalore", "kolkata", "fir", "firs", "csr", "gd", "cdr", "ipdr", "cctv",
  "dna", "ngo", "pti", "sho", "si", "ci", "asi", "hc", "pc", "dsp", "sp", "asp", "dig", "ig", "adg", "dgp", "io", "ps",
  "accused", "victim", "victims", "complainant", "witness", "station", "police", "case", "cases", "act", "section",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "offences", "offence", "offenses", "offense", "economic", "sexual", "cruelty", "rash", "negligent", "driving",
  "disobedience", "attempt", "abduction", "forgery", "grievous", "house", "breaking", "drunk", "chain", "snatching",
  "data", "details", "summary", "map", "graph", "chart", "comparison", "statistics", "stats", "solved", "unsolved",
  "undetected", "detected", "convicted", "acquitted", "bail", "warrant", "warrants", "arrests", "seizure", "seizures",
  "recovery", "persons", "person", "people", "men", "man", "woman", "child", "minors", "girls", "boys", "students",
  "farmers", "youth", "other", "local", "laws", "law", "public", "servant", "human",
]);
