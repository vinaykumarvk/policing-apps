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
  "farmers", "youth", "other", "local", "laws", "law", "public", "servant", "human", "forensic", "science", "laboratory",
  "lab", "officer", "house", "golden", "hour", "portal", "helpline", "magistrate", "bund",
]);

/**
 * Frequent English and police-domain words (lower-cased), never person names; used by the all-caps run rule, the cue
 * rule and the Latin-glued-to-Telugu rule (AM-PPB001-5). First-party list (dependency-register DEP-DATA-PII-WORDLISTS).
 */
export const EN_COMMON_WORDS: ReadonlySet<string> = new Set(`
a about above absconded absconding accident account accused acquitted across act action activity add admitted after
again against age aged agent agents air all allow along also although am among amount an and another any appear
apprehended are area arm around arrest arrested art as asked assault at attack attacked attacks attention aunt auto
average baby back bag bags bail bangles bank batteries battery be beach beat beaten because been before begin behind
being believe below beside between beyond bicycle bike boat boats body book both boy boys branch bridge brief bring
brother build building bus buses business but buy by cable cables call called calls came camera cameras can canal car
care cars case cases cash catch cattle caught cell center central chain chains change charge chargesheet
chargesheeted cheating chicken children chilli church churches circle city class closed code codes college colony
come comes commissioner community company compare complainant complainants complaint complaints computer consider
constable continue control convicted cost cotton could count country couple court cow cows create crime crimes crop
crops crore crores custody cut cyber daily data date dated daughter day days dead death decide decision demand
demanded deputy detail details detained development did die died difference director discharged dispute district
district-wise division do doctor documents does done door down dowry driver drivers drone drones drug during each
earrings education effect effort either elderly election elections else employee end even evening event every
evidence expect experience eye face fact facts fall family farm farmer farmers father few field fifth fight fighting
figure file filed files film find fir firs first fish fled flee follow foot for force forest form found fourth fraud
friend friends from game gang gangs ganja gave get girl girls give given go goat goats going gold gone good
government great ground group grow gun guns guy had hair hand happen has have having he head health hear heart help
hence her here high highway him his history hold home hospital hour hours house how however hundi hurt husband i idea
idol idols if image in include indian industry information injured injuries injury inside inspector intelligence
interest into investigated investigating investigation iron is issue it its jail jewellery job judge judgement just
kid kidnap kill kind knife knives know labour labourer lakh lakhs land laptop large last law lead leader leaders
learn least left less level life light like line liquor list little live long look lorry lose lot love made
magistrate make manager mandal mango many market matter may me meanwhile meet member members might mind minor minors
minute missing mobile model moment money month month-wise monthly months more moreover morning mosque mosques most
mother motor motorcycle motors move movie much murder music must my nagar name named naming nation national native
near nearby necklace need neighbour neighbours neither never new news next night no none noon north nos not notice
notices now number numbers of offence offences offer office officer officers official oil old on one only onto open
or order orders organization ornaments other others our out outside over own owner owners paddy paid paper papers
part party pass patient pay penal pending people per person phase phone phoned phones picture piece pistol place plan
plane play player plot pm point police policy political population position power practice president price prison
problem process produced product program project properties property protest provide public pull pump pumps purse put
quarrel question raise rally range rape rate reach read really reason record recorded records recovered recovery
register registered registration relationship relative relatives released remain remanded remember report reported
require research resident residing result right ring rings riot river road robbery rod role room rule rules run
rupees rural said same sand say scene school scooter search searched searching season second section sections see
seem seized seizure sell send sense serve service set shall she shed sheep sheet ship ships shop shopkeeper should
show side silver since sister sit site situation small so society solved some son source space speak special spend
spot stand star start state stated statement statements states station station-wise stay step stick sticks still
stole stolen stop story street strike student students study sub such sugarcane suggest summons superintendent
support surrender surrendered system table take taken talk tax teacher team technology television temple temples test
than that the theft their them then there therefore these they thing think third this though threat threatened
threats through thus time to today told tomorrow too took total toward towards tower towers town trace traced tracing
tractor tractors traffic train trains transformer treatment tree trend trial turn tv two two-wheeler type uncle under
understand unit unless unsolved until up upon urban us use value vehicle very via victim victims view village voice
vote votes wait walk wall wallet want wanted war warrant warrants was watch water way we weapon week weekly weeks
well went were what when where whether which while who whom whose why wife will win window wire wires wise with
within without witness witnesses women word work worked worker workers working works world worth would write year
year-wise yearly years yes yesterday you your youth zone
`.split(/\s+/).filter(Boolean));

/** Acronyms and codes that appear in all-caps text (FIR, NDPS, IPC …), never person names. */
export const ACRONYMS: ReadonlySet<string> = new Set(`
aadhaar acb acp addl adg am ap apsrtc asi asp atm bc bjp bns bnss bsa cbi cctns cctv cdr ci cid cp cpi cpm cpo crpc csr dcp dgp dig dl dna dsp ed epic ews fir firs gd gps hc ias id ids ifs ig imei inc inr io ipc ipdr ips irs ist jcp jsp ksrtc kyc mla mlc mp mptc mro mv mvi ndps ngo nh nia no nos nri obc ok otp pan pc pdf pm pocso ps pwd ra ration rc rdo rs rta rtc rto sc sdpo sh sho si sim sit sms sop sops sp st tdp ts tsrtc ttd upi usd utc vra vro ysrcp zptc
`.split(/\s+/).filter(Boolean));
