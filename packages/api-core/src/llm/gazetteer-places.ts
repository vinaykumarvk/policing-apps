/**
 * Built-in Andhra Pradesh place allow-list for the name heuristics (LLD FR-004 §5.3 AM-PPB001-1).
 *
 * Callers still add data-specific terms (code-master values incl. station names) through MaskContext.allowTerms;
 * this list makes contexts WITHOUT caller allow-terms (document ingest / embeddings, image questions) keep district
 * and town names readable. Multi-word names are allowed only as whole phrases (they often contain a person's name:
 * "Alluri Sitharama Raju", "Sri Potti Sriramulu Nellore"); single tokens are allowed on their own.
 *
 * Sources: the 26 districts, ranges and commissionerates are the ones in apps/cctns-simulator/data/ap-districts.json
 * (a unit test checks the two stay in step); towns are district headquarters and well-known AP towns / neighbouring
 * states, written from general knowledge (dependency-register DEP-DATA-PII-WORDLISTS; no third-party list copied).
 */

function list(s: string): string[] {
  return s.split("|").map((w) => w.trim().replace(/[\u200c\u200d]/g, "").replace(/\s+/g, " ").toLowerCase()).filter(Boolean);
}

/** Single-token place names (Latin lower-cased; Telugu as written). */
export const AP_PLACE_TOKENS: ReadonlySet<string> = new Set(list(`
andhra|pradesh|telangana|odisha|orissa|karnataka|tamilnadu|chennai|hyderabad|bengaluru|bangalore|yanam|puducherry|
srikakulam|vizianagaram|visakhapatnam|visakha|vizag|anakapalli|anakapalle|kakinada|konaseema|godavari|eluru|krishna|
ntr|guntur|palnadu|bapatla|prakasam|nellore|kurnool|nandyal|anantapuramu|anantapur|kadapa|cuddapah|annamayya|tirupati|
chittoor|parvathipuram|manyam|paderu|araku|vijayawada|bezawada|ongole|rajahmundry|rajamahendravaram|amalapuram|
bhimavaram|machilipatnam|bandar|narasaraopet|puttaparthi|rayachoti|tenali|mangalagiri|amaravati|tadepalli|hindupur|
hindupuram|adoni|proddatur|madanapalle|chirala|markapur|markapuram|kavali|gudur|srikalahasti|tirumala|nuzvid|nuzividu|
gudivada|tanuku|tadepalligudem|palakollu|narsipatnam|tuni|peddapuram|samalkot|samarlakota|mandapeta|ramachandrapuram|
bobbili|palasa|tekkali|ichchapuram|dharmavaram|kadiri|guntakal|tadipatri|rayadurg|yemmiganur|dhone|atmakur|jaggaiahpet|
nandigama|tiruvuru|repalle|ponnur|sattenapalli|vinukonda|macherla|piduguralla|kandukur|addanki|chilakaluripet|
pulivendula|jammalamadugu|badvel|rajampet|puttur|nagari|palamaner|kuppam|punganur|srisailam|simhachalam|gajuwaka|
bheemunipatnam|ibrahimpatnam|gannavaram|kovvur|nidadavolu|jangareddygudem|chintalapudi|narasapuram|kothapeta|
rampachodavaram|salur|cheepurupalli|rajam|amadalavalasa|pathapatnam|sompeta|kanigiri|giddalur|darsi|addateegala|
ఆంధ్రప్రదేశ్|ఆంధ్ర|తెలంగాణ|ఒడిశా|కర్ణాటక|తమిళనాడు|చెన్నై|హైదరాబాద్|బెంగళూరు|యానాం|
శ్రీకాకుళం|విజయనగరం|విశాఖపట్నం|విశాఖ|వైజాగ్|అనకాపల్లి|కాకినాడ|కోనసీమ|గోదావరి|ఏలూరు|కృష్ణా|ఎన్టీఆర్|గుంటూరు|
పల్నాడు|బాపట్ల|ప్రకాశం|నెల్లూరు|కర్నూలు|నంద్యాల|అనంతపురం|అనంతపురము|కడప|అన్నమయ్య|తిరుపతి|చిత్తూరు|పార్వతీపురం|
మన్యం|పాడేరు|అరకు|విజయవాడ|బెజవాడ|ఒంగోలు|రాజమండ్రి|రాజమహేంద్రవరం|అమలాపురం|భీమవరం|మచిలీపట్నం|బందరు|నరసరావుపేట|
పుట్టపర్తి|రాయచోటి|తెనాలి|మంగళగిరి|అమరావతి|తాడేపల్లి|హిందూపురం|ఆదోని|ప్రొద్దుటూరు|మదనపల్లె|చీరాల|మార్కాపురం|కావలి|
గూడూరు|శ్రీకాళహస్తి|తిరుమల|నూజివీడు|గుడివాడ|తణుకు|తాడేపల్లిగూడెం|పాలకొల్లు|నర్సీపట్నం|తుని|పెద్దాపురం|సామర్లకోట|
మండపేట|రామచంద్రపురం|బొబ్బిలి|పలాస|టెక్కలి|ఇచ్ఛాపురం|ధర్మవరం|కదిరి|గుంతకల్లు|తాడిపత్రి|రాయదుర్గం|ఎమ్మిగనూరు|డోన్|
ఆత్మకూరు|జగ్గయ్యపేట|నందిగామ|తిరువూరు|రేపల్లె|పొన్నూరు|సత్తెనపల్లి|వినుకొండ|మాచర్ల|పిడుగురాళ్ల|కందుకూరు|అద్దంకి|
చిలకలూరిపేట|పులివెందుల|జమ్మలమడుగు|బద్వేలు|రాజంపేట|పుత్తూరు|నగరి|పలమనేరు|కుప్పం|పుంగనూరు|శ్రీశైలం|సింహాచలం|గాజువాక|
భీమునిపట్నం|ఇబ్రహీంపట్నం|గన్నవరం|కొవ్వూరు|నిడదవోలు|జంగారెడ్డిగూడెం|చింతలపూడి|నరసాపురం|కొత్తపేట|రంపచోడవరం|సాలూరు|
చీపురుపల్లి|రాజాం|ఆమదాలవలస|పాతపట్నం|సోంపేట|కనిగిరి|గిద్దలూరు|దర్శి
`));

/**
 * Full official multi-word place names, allowed only as whole phrases (whitespace-collapsed, lower-cased) and only when
 * not followed by a name-shaped word or preceded by a person cue (LLD FR-004 AM-PPB001-5).
 */
export const AP_PLACE_PHRASES: readonly string[] = list(`
andhra pradesh|tamil nadu|east godavari|west godavari|parvathipuram manyam|alluri sitharama raju|alluri sitarama raju|
dr. b.r. ambedkar konaseema|sri potti sriramulu nellore|sri sathya sai|ysr kadapa|y.s.r. kadapa|visakhapatnam range|
visakhapatnam city commissionerate|eluru range|vijayawada (ntr) commissionerate|ntr commissionerate|vijayawada commissionerate|
guntur range|kurnool range|anantapuramu range|nagarjuna sagar|
తూర్పు గోదావరి|పశ్చిమ గోదావరి|పార్వతీపురం మన్యం|అల్లూరి సీతారామరాజు|డా. బి.ఆర్. అంబేద్కర్ కోనసీమ|
శ్రీ పొట్టి శ్రీరాములు నెల్లూరు|శ్రీ సత్యసాయి|వైఎస్ఆర్ కడప|విశాఖపట్నం రేంజ్|విశాఖపట్నం నగర కమిషనరేట్|ఏలూరు రేంజ్|
విజయవాడ (ఎన్టీఆర్) కమిషనరేట్|గుంటూరు రేంజ్|కర్నూలు రేంజ్|అనంతపురం రేంజ్|నాగార్జున సాగర్
`).sort((a, b) => b.length - a.length);

/** Short forms that are also person names: protected only when a place word follows ("Sathya Sai district"). */
export const AP_PLACE_SHORT_PHRASES: readonly string[] = list(`
sathya sai|potti sriramulu nellore|b.r. ambedkar konaseema|ambedkar konaseema|
సత్యసాయి|పొట్టి శ్రీరాములు నెల్లూరు|బి.ఆర్. అంబేద్కర్ కోనసీమ|అంబేద్కర్ కోనసీమ
`).sort((a, b) => b.length - a.length);
