// Words and phrases in Telugu, Hindi and English, in their own script or typed in Latin letters.
// Indian-script entries match from the start of a word, because endings are joined on. Latin entries match whole words;
// a trailing * allows any ending. A space also matches a hyphen.
import type { Category, FactName } from "./vocabulary";

type Weighted = [weight: number, phrases: string];

const BODY_ORNAMENT = "chain|chains|mangalsutra|mangalsutram|pustela*|nallapusalu|necklace|golusu|haar|గొలుసు|చైన్|పుస్తెల|నల్లపూసల|మంగళసూత్ర|హారం|నెక్లెస్|चेन|चैन|मंगलसूत्र|हार|नेकलेस";
const PULL = "pull*|snatch*|grab*|laag*|lag*|laak*|lak*|temp*|thenp*|gunj*|kheench*|khinch*|khich*|cheen*|chheen*|jhapat*|jhatak*|took my chain|took her chain|లాగ|లాక్కు|లాక్కొ|తెంపు|తెంచు|గుంజు|కొట్టేశ|खींच|खीच|छीन|झपट|झटक|तोड़|ले गया|ले गए|ले भाग";

export const ORNAMENT_PULLED = { ornament: BODY_ORNAMENT, pull: PULL };

export const CATEGORY_WORDS: Record<Exclude<Category, "dacoity">, Weighted[]> = {
  chain_snatching: [[4, "chain snatch*|snatched my chain|snatched her chain|గొలుసు దొంగ|चेन स्नैचिंग|चेन छीन|चेन खींच"]],
  robbery: [
    [4, "robbed|held us up|mugged|hold up|made off with|demanded money|dacoit*|dakait*|dacoits|bandits|డబ్బు లాక్కు|ఫోన్ లాక్కు|బ్యాగ్ లాక్కు|లూటీ|బందిపోట్లు|లూట|छीना|छीनकर|लुटेरे|डकैत|डाका|dongalu padd*|robbery|robbing|loot*|dopidi|dochu*|దోచు|దోపిడీ|लूट|डकैती"],
    [3, "snatched|snatch|snatching|cheen liya|chheen liya|cheen ke|chheen ke|గుంజుకు|లాక్కున్నా|లాక్కుని|లాక్కుపో|छीन लिया|छीन के|छीन कर|छीन ली"],
    [3, "open the locker|give the money|give money|paise nikaal*|paise de*|dabbulu iv*|dabbulu laak*|cash ivv*|ఇచ్చెయ్|డబ్బులు లాక్కు|డబ్బులు ఇవ్వ|పర్సు|पैसे दे|पैसे निकाल|पर्स"],
    [2, "took my wallet|took my phone|took my bag|took the box|took my wallet and*|wallet|purse|తీసుకున్నారు|తీసుకుపోయారు|ఖాళీ చేశ|emptied|took everything|took full|ले गए|खाली कर दिया"],
  ],
  murder: [
    [6, "murder*|killed|dead man|dead woman|a body|corpse|shot dead|stabbed to death|beaten to death|చచ్చిపోయ|చంపారు|ప్రాణం తీ|కత్తితో పొడిచి చంప|मर गया|मर गई|मौत हो|क़त्ल|कत्ल|शव|मार के फेंक|chanipoy*|chachipoy*|savam|savam undi|mar gaya|maut ho|katl|qatl|killed him|killed her|has killed|have killed|was killed|been killed|lying dead|dead body|found dead|hathya|హత్య|చంపేశారు|చంపేశాడు|చంపేసారు|చంపేసాడు|చనిపోయి|శవం|champesaru|champesadu|champesaadu|hatya|हत्या|ख़ून कर|खून कर|मार डाला|मार दिया जान|लाश|जान से मार दिया|maar daala|mar dala|laash"],
    [3, "ఊపిరి లేదు|ఊపిరి ఆడట్లేదు|साँस नहीं|सांस नहीं|saans nahi|not breathing|body is cold"],
  ],
  bodily_offence: [
    [4, "beat|hits|hitting|thrash*|bashed|attack|attack on|injured him|broke his|broke her|slap|bleeding|throwing stones|pushed him|pushed her|strangl*|burnt|కొడతా|కొట్టి|కొట్టుకు|తన్న|తన్ను|గాయ|నరుకు|పొడుచు|రక్తం|మీద పడి|చెంప|मारा है|मार दिया|मारते|पिटाई|लात|घूँसे|घूंसे|धक्का|काट दिया|चाकू घोंप|घायल|लड़ाई|थप्पड|लहूलुहान|tannu*|thann*|gayam*|gaayam*|raktham|debbal*|khoon|laat|ghus* mara|pitai|beats|beating|beaten|stab*|assault*|attacked|attacking|hit him|hit her|hit me|punch*|kick*|slapp*|fight|fighting|నరికి|నరికే|పొడిచ|పొడిచే|కొడుతున్న|కొట్టారు|కొట్టాడు|కొట్టేశ|కొట్టుకుంటున్న|గొడవ|దాడి|मारपीट|मार रहा|मार रहे|मार रही|पीट|मुक्के|चाकू मार|थप्पड़|झगड़ा|हमला|kott*|kodth*|kodut*|kodtu*|nariki*|podich*|godava|maar rah*|mar rah*|maara|maar peet|marpeet|peet rah*|thappad|jhagda|ladai|hamla|chaku maar*"],
  ],
  sexual_harassment: [
    [5, "touching me|touched|touching|touches|rubbing against|rubbed against|pressed against|pressing against|put his hand|puts his hand|putting his hand|squeezed|hugged|hugging|kissed|forced himself|asking me to sleep|sexual favour*|sexual favor*|undress*|flash*|misbehav*|అసభ్యంగా తాక|తాకి|తాకుతా|చేతులు వేస|చెయ్యి వేస|చేయి వేస|ముద్దు|కౌగిలి|పడుకో|అసభ్యంగా ప్రవర్తి|गले लगा|चूम|किस कर|जबरदस्ती पकड़|बदतमीज़ी|बदतमीजी|छूने|छूता|छूते|गलत जगह|ग़लत जगह|गलत तरीके|ग़लत तरीके|जाँघ|जांघ|badtameezi|galat tareeke|chhoone|chhuta|chhu raha|chu raha|muddhu*|thakuth*|asabhyam*|touched me|touches me|touch me|touched my|touching my|touched her|groped|groping|molest*|on my thigh|on my waist|on my shoulder|kiss me|hug me|hug chey*|sexual*|తాకాడ|తాకుతున్న|తాకాడు|ముట్టుకున్న|చెయ్యి పట్టుకు|చేయి పట్టుకు|దగ్గరకి లాగ|లైంగిక|हाथ पकड़ रहा|हाथ रखा|हाथ लगाया|छुआ|छू रहा|छेड़छाड़|अकेले में मिलो|कमर पर|यौन|galat jagah|touch karta|touch karte|touch kiya|chhua|chhoo rah*|cheyyi ves*|cheyyi pattuk*|thaak*"],
    [2, "come to his room|come to my room|private session|నా మీద చెయ్యి"],
  ],
  eve_teasing: [
    [5, "eve teas*|harassing girls|commenting|comments on|dirty jokes|dirty songs|vulgar songs|obscene|hooting|singing at|winking|taunt*|calling out to girls|అసభ్య|బూతులు|కన్ను కొట్ట|అల్లరి|ఆటపట్టి|పాటలు పాడు|ఎగతాళి|कमेंट|इशारे|इशारा|आँख मार|अश्लील|भद्दे|भद्दी|ताने|छेड़खानी|छेड़|gande gaane|gande comment*|ishaare|ishare|aankh maar*|chhed*|ched*|allari|boothulu|bootulu|kannu kott*|whistl*|dirty comment*|dirty comments|filthy things|lewd|vulgar|kissing sounds|passing comments|pass comments|teasing|cat call*|catcall*|ఈలలు|ఈల వే|వెకిలి|పిచ్చి మాటలు|పిచ్చి పిచ్చి|ఏడిపి|టీజ్|కామెంట్|सीटी|सीटियाँ|गंदे गाने|गंदी बात|गंदे कमेंट|फब्तियाँ|क्या माल|छेड़ रहे|छेड़ते|comments pass*|comments ches*|comment karte|seeti|kya item|kya maal|gandi baat|gandi baatein|figure ra|figure undi|yedipi*|edipi*|eela*"],
  ],
  stalking: [
    [5, "following me|follows|followed|following|trailing|tailing|keeps coming|keeps messaging|keeps texting|keeps following|messages me|calls me daily|watching my house|watching me|outside my house every|waits for me|waiting for me|wherever i go|everywhere i go|stands outside my|ఎక్కడికి వెళ్తే అక్కడ|ప్రతిరోజూ|రోజూ ఫోన్|రోజూ వస్త|మెసేజ్|వేధి|जहाँ जाती|जहां जाती|रोज़ आता|रोज आता|बार बार फोन|बार बार कॉल|इंतज़ार करता|मैसेज करता|परेशान कर|ekkadiki velthe|rojoo phone|rojoo vast*|jahan jaati|jahan jati|baar baar call|baar baar message|roz aata|roz aa jata|following her|follows me|follows her|followed me|stalk*|behind me from|keeps calling|వెనకాలే|వెంబడి|వెంటపడ|వెంట పడ|నా వెనక వస్త|ఫాలో|पीछे लगा|पीछे लगी|पीछा|पीछे पीछे|बिल्कुल पीछे|फिर भी पीछे|मेरे पीछे|फिर से पीछे|peecha kar*|peeche aa rah*|peeche pada|peeche pad*|venaka vasthu*|venakale|venta pad*|follow avu*|follow ches*|follow kar*"],
    [4, "daily he will come|every day he|binoculars|sab pata hota|fake id|roz naye|ఫోన్లు వస్తున్నాయి|చూస్తున్నాడు ఎక్కడి|हर जगह पहुँच|हर जगह पहुंच|फ़ोन करने लगा|फोन करने लगा"],
  ],
  suspicious_vehicle: [
    [2, "car|van|suv|jeep|tempo|lorry|truck|vehicle|కారు|వ్యాన్|లారీ|వాహనం|బండి|कार|वैन|गाड़ी|ट्रक|gaadi|gadi|bandi"],
  ],
  suspicious_person: [
    [4, "suspicious|stranger|lurking|peeping|peeking|looking into|checking doors|trying doors|trying the door|trying the locks|climbing|climbed|jumped the wall|mask|masked|unknown|acting strange|anonymous|not from here|తెలియని|కొత్త మనిషి|గోడ దూక|గోడ ఎక్క|ముసుగు|దొంగలా|చూసుకుంటూ|अनजान|अजनबी|मंडरा|नकाब|नक़ाब|दीवार फाँद|दीवार फांद|ताला देख|ताले देख|ताँक|शक है|शक हो|teliyani|kotta manishi|goda dook*|musugu|anjaan|ajnabi|mandra*|shak hai|shak ho|suspect*|strange man|unknown person|unknown man|wandering|loitering|roaming|nobody called|hiding|అనుమాన|తిరుగుతున్నా|తాళాలు చూస్త|తొంగి|దాక్కు|अजीब|संदिग्ध|घूम रहा|झाँक|झांक|छिपा|ghoom raha|dhaakkun*|dakkun*|thirugu*|tirugu*|anumanam*|ajeeb"],
  ],
  other: [
    [5, "accident|fire|smoke|gas leak|gas smell|short circuit|snake|flood*|tree fell|electric wire|missing dog|heart attack|chest pain|fits|ambulance|medical|lost|missing|misplaced|crash*|collided|పొగ|పాము|గ్యాస్|పడిపోయింది|తప్పిపో|గుండె నొప్పి|గుండెపోటు|సౌండ్|మ్యూజిక్|आग|धुआँ|धुआं|साँप|सांप|गैस|गुम|लापता|टक्कर|पलट|दिल का दौरा|सीने में दर्द|dhuan|saanp|paamu|gum ho|kho gaya|kho gayi|takkar|music|sound ekkuva|poindi|fire engine|aag lagi|yaksident|turned over|యాక్సిడెంట్|ప్రమాదం|మంటలు|నిప్పు|दुर्घटना|एक्सीडेंट|आग लग|डीजे|शोर|loud music|noise|dj|phone track|bhool gaya|lost my|pogott*|పోగొట్టు|खो गया|खो गई"],
    [3, "stolen|theft|broke into|chori|dongatanam jarig*|దొంగతనం|ఎత్తుకెళ్ళ|ఎత్తుకెళ్|చోరీ|चोरी"],
  ],
};
/** A parked or circling vehicle is what makes it suspicious, not the word "car". */
export const VEHICLE_WAITING = "abandoned|been there|standing there|engine on|lights off|no plate|no number plate|covered plate|covered number|slowly|loading|roaming|చాలాసేపు|తిరుగుతు|నంబర్ ప్లేట్ లేదు|లైట్లు ఆఫ్|चक्कर लगा|चक्कर काट|घूम रही|बिना नंबर|नंबर प्लेट नहीं|खड़ा कर|ghoom rahi|bina number|chaala sepu|aagi|aapi|parked|standing|going round|circling|round and round|since morning|since night|without number|park ches*|aagi undi|ఆగి ఉంది|నిలబడి ఉంది|పార్క్|खड़ी है|खड़ी हैं|खड़ा है|khadi hai|khada hai|chakkar";

export const YES_WORDS: Partial<Record<FactName, string>> = {
  offender_threatening:
    "warning me|warned me|or else|otherwise we will|otherwise i will|threatened|i will kill|we will kill|will shoot|will cut|will stab|will burn|will not leave you|on gunpoint|at knifepoint|at gunpoint|చంపేస్తాన|చంపుతాన|అంతు చూస్త|కాల్చే|కాల్చేస్తా|కొడతాన|వదలం|మీ సంగతి|मार डालूँगा|मार डालूंगा|मार डालेंगे|काट दूँगा|काट दूंगा|गोली मार दूँगा|गोली मार दूंगा|छोड़ूँगा नहीं|छोड़ूंगा नहीं|नहीं छोड़|जला दूँगा|जला दूंगा|जान से मार|kaat dunga|goli maar dunga|chhodunga nahi|jala dunga|champesth*|anthu choos*|kosesth*|threat*|said they will|will kill|kill you|kill me|will come to the house|pointed at|break heads|చంపుతా|చంపేస్తా|పొడుస్తా|వేసేస్తా|బెదిరి|నరుకుతా|मार दूँगा|मार दूंगा|मार देंगे|घुसा दूँगा|घुसा दूंगा|फेंक दूँगा|फेंक दूंगा|धमकी|जान से मार देंगे|champutha*|champestha*|bediri*|dhamki|maar dunga|maar denge|maarunga|gaad denge|jaan se maar",
  // also without any offender: who drowns, or is about to jump or fall
  serious_injury:
    "drowning|is sinking|about to jump|going to jump|wants to jump|threatening to jump|trapped in the fire|మునిగిపోతున్న|మునిగిపోతుంద|మునిగిపోతాడ|దూకేస్తా|దూకుతా|దూకబోతున్న|डूब रहा|डूब रही|डूब रहे|कूदने वाला|कूदने वाली|कूदने जा रहा|कूदने जा रही|doob raha|doob rahi|doob rahe|dub raha|dub rahi|koodne wal*|kudne wal*|munigipoth*|dookesth*|dookuth*|dookaboth*|not moving|not breathing|bleeding badly|bleeding a lot|losing blood|badly hurt|badly injured|seriously injured|deep cut|broken leg|broken arm|broken hand|fractured|fainted|collapsed|shot in|కదలట్లే|కదలడం లేదు|విపరీతంగా రక్తం|చాలా రక్తం|విరిగి|విరిగింది|కోమా|हिल नहीं|बहुत खून|बहुत ख़ून|खून ही खून|हड्डी टूट|टूट गई है|टूट गया है|लहूलुहान|साँस नहीं ले|hil nahi|haddi toot*|khoon hi khoon|kadalatle*|virigi*|chala raktham|chaala raktham|unconscious|not responding|not answering properly|lot of blood|bleeding heavily|heavy bleeding|is stabbed|stabbed him|stabbed her|stabbed me|been stabbed|head injury|hit her head|hit his head|స్పృహ|రక్తం ఆగ|రక్తం కారు|తలకి దెబ్బ|తల పగి|बेहोश|सिर फट|खून बह|ख़ून बह|खून निकल|ख़ून निकल|होश नहीं|behosh|sir phat*|khoon beh*|bahut khoon|raktham kaar*|blood vasth*|blood vast*|spruha*|thala nundi blood|kadalatledu",
  attack_in_progress:
    "being beaten|being attacked|is stabbing|is strangling|is choking|keeps hitting|keep hitting|fight is going on|fighting now|they are fighting|is kicking|are kicking|is thrashing|are thrashing|is chasing him with|is chasing us with|breaking the door|breaking my door|breaking in now|తంతున్నా|తన్నుతున్నా|గొంతు పిసుకు|గొడవ జరుగుతో|తలుపు పగలగొడు|मार रहा|मार रहे|लड़ रहे|लड़ाई हो रही|झगड़ा हो रहा|गला दबा रह|दरवाज़ा तोड़ रह|दरवाजा तोड़ रह|मारपीट चल रही|jhagda ho raha|ladai ho rahi|gala daba rah*|darwaza tod rah*|talupu pagal*|godava jarugu*|thannuthunn*|is beating|are beating|is hitting|are hitting|is attacking|are attacking|beating him now|beating her now|still beating|are fighting|కొడుతున్నాడ|కొడుతున్నార|కొట్టుకుంటున్నార|నరుకుతున్న|పొడుస్తున్న|मार रहा है|मार रहे हैं|मार रही है|पीट रहा|पीट रहे|मारपीट हो रही|kodthunna*|kodutunna*|koduthunna*|kottukuntunna*|maar raha hai|maar rahe hai*|mar rahe hai*|peet rahe|peet raha|fight avuth*",
  person_held:
    "kept inside|holding him|holding her|holding us|hostage|took him away|took her away|forced into|pushed into the car|pulled into|will not let|not allowing to leave|bolted|బంధించి|లోపల పెట్టి|తాళం వేసి|తాళం వేశాడు|తాళం వేశారు|పెట్టి తాళం|బయట నుంచి తాళం|బయటనుంచి తాళం|గదికి తాళం|ఎత్తుకుపోయ|ఎత్తుకెళ్ళిపోయ|బందీ|కారులోకి లాగ|బయటకి రానివ్వ|बंधक|उठा ले गए|उठा कर ले गए|गाड़ी में डाल|कमरे में बंद|निकलने नहीं दे|कैद|utha le gaye|gaadi mein daal*|bandhak|nikalne nahi|lopala petti|thaalam vesi|talam vesi|car lo ki laag*|locked us|locked me|locked him|locked her|locked inside|not letting me go|not letting us|won't let me|kidnap*|tied up|tied us|tied him|dragged into|గొళ్ళెం|గొళ్లెం|బంధించ|కట్టేశ|కిడ్నాప్|వదలట్లేదు|जाने नहीं दे|बंद कर दिया|बंद कर रखा|बाँध|बांध|किडनैप|अगवा|kidnap*|jaane nahi de*|band kar diya|band karke rakha|kattes*|bandhinch*|vadalatledu",
  child_in_danger: "beating his small son|beating his son|beating the child|beating a child|beating her child|beating the boy|beating the girl|పిల్లాడిని కొడుతు|పాపని కొడుతు|బాబుని కొడుతు|పిల్లని కొడుతు|बच्चे को मार रह|बच्ची को मार रह|बच्चे को पीट|बच्ची को पीट|bachche ko maar rah*|bacche ko maar rah*|pillodini kod*|papa ni kod*|babu ni kod*",
  being_followed_now:
    "is still behind me|right behind me|following us now|is following us|are following us|walking behind me|coming behind me|driving behind me|chasing me|is chasing|వెనక వస్తున్న|వెనకాల వస్తున్న|వెనకే వస్తున్న|ఫాలో అవుతున్న|ఫాలో చేస్తున్న|पीछे आ रह|पीछे चल रह|पीछे-पीछे आ|पीछे पीछे आ|पीछा कर रही|फॉलो कर रह|follow kar raha|follow kar rahe|peeche peeche aa*|peeche chal rah*|venakala vasthunn*|venaka vastunn*|venake vasthunn*|is following me|are following me|is behind me|behind me from|following me now|still following|నా వెనకాలే వస్త|నా వెనకే వస్త|వెంబడిస్తున్న|मेरे पीछे लगी|मेरे पीछे लगा|फिर भी पीछे है|बिल्कुल पीछे है|पीछा कर रहा|पीछा कर रहे|फिर से पीछे है|मेरे पीछे आ रहा|मेरे पीछे आ रहे|peecha kar raha|peecha kar rahe|mere peeche aa rah*|naa venaka vasthunna*|na venaka vasthunna*|naa venakale vasth*|na venakale vasth*|follow avuthunna*|follow chesthunna*",
  offender_nearby:
    "still here|still there|is still|are still here|is there now|now it is parked|still sitting|still standing|ఇప్పుడు కూడా|అక్కడే ఉన్నా|ఇక్కడే ఉన్నా|ఇంకా ఉన్నా|अभी भी|बाहर खड़ा है|बैठे हैं|यहीं है|वहीं है|सामने खड़ा|ikkade unna*|akkade unna*|bayata unna*|ippudu kuda|ippudu kooda|abhi bhi|yahin hai|wahin hai|bahar khada",
  victim_alone:
    "i am alone|i'm alone|alone|nobody is here with me|ఒక్కదాన్నే|ఒక్కడినే|ఒంటరిగా|ఒక్కతే|अकेली|अकेला हूँ|अकेले हूँ|okkadanne|okkadaanne|okkadine|okkathe|ontari*|akeli|akela hoon|akele hoon",
  victim_vulnerable:
    "old lady|old man|old woman|elderly|grandfather|grandmother|years old child|small son|small boy|small girl|little girl|little boy|handicapped|disabled|blind|pregnant|seventy|eighty|ముసలా|ముసలి|వృద్ధ|అమ్మమ్మ|నాయనమ్మ|తాతయ్య|పాపని|పిల్లాడి|గర్భిణి|డెబ్బై|ఎనభై|वृद्ध|बुज़ुर्ग|बुजुर्ग|दादी|नानी|दादा जी|बच्चे को|बच्ची|गर्भवती|विकलांग|देख नहीं सकता|साल की हैं|ammamma|nanamma|thatha*|musal*|budhe|buddhi|buzurg|dadi|nani|bachche ko|bacchi|pregnant",
};
/** People inside something that burns or sinks. "Gas smell inside" is none of these. */
export const PEOPLE_INSIDE = "still inside|people are inside|people inside|children are inside|children inside|child is inside|mother is inside|father is inside|family is inside|లోపల పిల్లలు|లోపల ఉన్నా|లోపల మనుషులు|లోపల మా|లోపలే ఉన్నా|अंदर बच्चे|अंदर लोग|अंदर हैं|अंदर ही|अंदर मेरी|अंदर मेरे|lopala pillalu|lopala unna*|lopala manushulu|andar bachche|andar log|andar hain|andar hi";
/** "There is a fire station opposite" is no fire. */
export const FIRE_SERVICE = /fire[\s-]+(?:station|engine|brigade|service|exit|extinguisher)s?/g;
export const BURNS_OR_SINKS = "there is a fire|there is fire|there's a fire|there's fire|full of smoke|అగ్నిప్రమాద|on fire|is burning|flames|caught fire|fell into|sinking|కాలువలో పడ|చెరువులో పడ|నదిలో పడ|మునిగి|తగలబడు|మంటలు|కాలిపోతు|जल रहा|जल रही|आग लग|नहर में गिर|तालाब में गिर|नदी में गिर|डूब|jal raha|jal rahi|aag lag*|mantalu|tagalabad*";
/** People who cannot get out, in a call that also speaks of fire, smoke, gas or water: a life in danger. */
export const TRAPPED = "trapped|stuck inside|stuck upstairs|cannot come out|can't come out|cannot get out|can't get out|unable to come out|చిక్కుకు|ఇరుక్కు|బయటికి రాలే|బయటకు రాలే|फँसे|फँसा|फँसी|फंसे|फंसा|फंसी|निकल नहीं पा|chikkuku*|irukku*|bayataki raale*|phanse*|phansa|phansi|fanse*|fansa|fansi|nikal nahi pa*|nahi nikal pa*";
export const FIRE_OR_WATER = "కాలువలో పడ|చెరువులో పడ|నదిలో పడ|नहर में गिर|तालाब में गिर|नदी में गिर|fell into|sinking|fire|flames|smoke|gas|flood*|water|మంట|నిప్పు|పొగ|గ్యాస్|వరద|నీళ్ళ|నీళ్ల|నీటి|आग|धुआँ|धुआं|धुएँ|गैस|बाढ़|पानी|mantal*|nippu|poga|aag|dhuan|dhua|baadh|paani";

/** Just ran or rode away: a leaving word, and a "just now" word in the same call. */
export const FLED = "ran away|ran out|ran off|ran towards|they ran|he ran|drove off|drove away|rode off|went towards|escaped|fled|left five minutes|took my chain|పారిపోయా|పోయారు|పోయాడు|వెళ్ళిపోయా|వెళ్లిపోయా|పరిగెత్తా|తీసుకుపోయా|లాగేశ|భాగ|भाग|निकल गए|निकल गया|उतर कर|bhaag*|bhag*|nikal gay*|nikla hai|paripoy*|parigeth*|vellipoy*|velipoy*|laages*|lages*";
export const JUST_NOW = "just now|just|one minute back|two minutes back|minutes ago|minute ago|minutes back|right now|ఇప్పుడే|ఇప్పుడిప్పుడే|నిమిషాలు కూడా|అప్పుడే|अभी|अभी अभी|भाग रहा|ippude|ippudu|ippudey|abhi|abhi abhi|just abhi";

export const WEAPONS: Record<string, string> = {
  knife: "knife|knives|dagger|kathi|katthi|chaku|chaaku|chakoo|కత్తి|కత్తితో|కత్తిపీట|చాకు|चाकू|छुरा|छुरी",
  sickle: "sickle|kodavali|koduvali|కొడవలి|हँसिया|दरांती|दराँती",
  axe: "axe|goddali|గొడ్డలి|कुल्हाड़ी|kulhadi",
  sword: "sword|talwar|తల్వార్|కత్తులతో|तलवार",
  gun: "పిస్టల్|రివాల్వర్|పిస్టోల్|పిస్తౌల్|रिवॉल्वर|पिस्टल|gun|pistol|revolver|rifle|tupaki|thupaki|తుపాకి|తుపాకీ|పిస్తోల్|గన్|बंदूक|पिस्तौल|कट्टा|तमंचा|bandook|pistaul|katta",
  rod: "छड़|పైపు|पाइप|rod|iron rod|iron pipe|రాడ్|ఇనుప|रॉड|सरिया|raad",
  stick: "దుడ్డు|డండా|stick|sticks|lathi|danda|dande|karra|karralu|karratho|కర్ర|లాఠీ|डंडा|डंडे|लाठी|bat|బ్యాట్",
  belt: "with belt|with a belt|బెల్టుతో|बेल्ट से",
  bottle: "बोतल फोड़|బాటిల్‌తో|bottle phod*|bottle pagal*|beer bottle|broken bottle|సీసాతో|बोतल से|bottle tho|bottle se",
  stone: "with stones|with a stone|threw stones|రాళ్ళతో|రాయితో|पत्थर से|pathar se|raayi tho",
  acid: "acid|యాసిడ్|तेज़ाब|तेजाब|tezaab",
};
/** The weapon was used, not only shown. */
export const WEAPON_USED = "stabbed|stabbed me|slashed|shot him|shot her|shot at|fired at|hit him with|hit me with|hit her with|beating with|with belt|beat him with|నరికి|నరికే|పొడిచ|తో కొట్టి|తో కొట్టా|తో కొడుతు|चाकू मारा|चाकू मार दिया|से मारा|से पीट|से मार रह|गोली मार|podich*|nariki*|tho kott*|tho kodut*|tho kodth*|se maara|se mara|se peet*|chaku maar*|goli maar*";
/** "with a stick", "కర్రతో", "rod se": the weapon as the means of hitting. */
export const HIT = "hit|hitting|beat|beating|beaten|struck|కొట్ట|కొట్టి|కొడుతు|కొట్టా|मार|मारा|पीट|kott*|kodut*|kodth*|maar*|peet*";
/** A stolen or lost thing is not a weapon in someone's hand. */
export const WEAPON_AS_GOODS = "knife set|kitchen knife|vegetable knife|knives box|కత్తులు పెట్టె|కూరగాయల కత్తు|cricket bat|चाकू का सेट";
/** The toy and the weapon in one name. "A gun at the toy shop" is a gun. */
export const TOY = "toy gun|toy pistol|toy rifle|toy knife|toy sword|plastic gun|plastic pistol|plastic knife|plastic sword|water gun|బొమ్మ తుపాకి|బొమ్మ తుపాకీ|బొమ్మ గన్|బొమ్మ పిస్తోల్|బొమ్మ కత్తి|खिलौने वाली बंदूक|खिलौने की बंदूक|खिलौने वाली पिस्तौल|खिलौने की पिस्तौल|खिलौना बंदूक|bomma gun|bomma tupaki|bomma katthi|khilone wali bandook|khilone wali gun|khilona bandook|khilona gun";
/** "It looked like a toy gun", "he fired": then it may well be a real one. */
export const MAYBE_REAL = /look(?:s|ed) (?:like|real)|\breal\b|\bfired\b|లాంటి|నిజమైన|కాల్చ|जैस|असली|चलाई|\basli\b/u;
/**
 * "Locked" is somebody locked in, unless the sentence clearly tells of a theft, of the owner's own errand ("I", "we") or of what
 * is outside a locked house, and of nobody who is there. In doubt it stays a danger.
 */
export const LOCK = /తాళం వేసి/gu;
export const OWNERS_LOCK = /దొంగ|చోరీ|పెళ్[ళ్]*ికి|వెళ్[ళ్]*ా(?:ను|ం|మ)|పెట్టా(?:ను|ం)|తాళం వేసిన ఇ(?:ంటి|ళ్[ళ్]*) (?:ముందు|వైపు|దగ్గర|బయట)/u;
export const SOMEONE_THERE = /వాళ్[ళ్]*ని|ఆవిడ|కొడుకు|వాచ్.?మ[ాె]?న్|గదిలో|అత్త|మామ|రాలే|రానివ్వ|కేకలు|లో(?:నే)? ఉన్నా|కార్మిక|మనుషుల|కూతురు|కోడలు|నన్ను|మమ్మల్ని|(?:లో|లోపల) (?:పెట్టి|ఉంచి)|లోపల|ఒక్క(?:తే|డే|ర)|ఒంటరి|పలక|ఏడుస్|అరుస్|పిల్ల|పాప|బాబు|అమ్మ|నాన్న|తాత|అబ్బాయి|ముసల|మనిషి|భార్య|చెల్లి|అక్క|తమ్ము|అన్న(?:ని|ను)/u;

export const VEHICLES: Record<"motorcycle" | "car" | "auto" | "other", string> = {
  motorcycle: "bike|bikes|motorcycle|motorbike|scooter|scooty|scooties|two wheeler|bullet|activa|బైక్|స్కూటీ|స్కూటర్|మోటర్|మోటార్|बाइक|मोटरसाइकिल|स्कूटी|स्कूटर",
  auto: "auto|auto rickshaw|autorickshaw|ఆటో|ऑटो|रिक्शा",
  car: "car|suv|hatchback|sedan|jeep|cab|taxi|కారు|క్యాబ్|कार|कैब|टैक्सी",
  other: "van|tempo|lorry|truck|bus|వ్యాన్|లారీ|టెంపో|ట్రక్|वैन|ट्रक|टेम्पो|लॉरी",
};
export const COLOURS: Record<string, string> = {
  black: "black|nalla|kaala|kaali|kali|నల్ల|బ్లాక్ కలర్|काला|काली|काले|ब्लैक",
  white: "white|thella|tella|safed|తెల్ల|వైట్|सफ़ेद|सफेद|व्हाइट",
  red: "red|erra|yerra|laal|lal|ఎర్ర|రెడ్|लाल|रेड",
  blue: "blue|neelam|neela|neeli|నీలం|నీలి|బ్లూ|नीला|नीली|नीले|ब्लू",
  green: "green|aakupacha|pachha|hara|hari|ఆకుపచ్చ|గ్రీన్|हरा|हरी|हरे|ग्रीन",
  yellow: "yellow|pasupu|peela|peeli|పసుపు|ఎల్లో|पीला|पीली|पीले",
  grey: "grey|gray|బూడిద|గ్రే|स्लेटी|ग्रे",
  silver: "silver|సిల్వర్|వెండి రంగు|सिल्वर|चांदी",
  brown: "brown|గోధుమ|బ్రౌన్|भूरा|भूरी|ब्राउन",
};
export const NUMBERS: Record<number, string> = {
  1: "one man|one fellow|one boy|okadu|okatanu|ఒకడు|ఒకతను|एक आदमी|एक लड़का|ek aadmi|ek ladka",
  2: "two|iddaru|do ladke|do log|do bike|ఇద్దరు|दो लड़के|दो जनों|दो लोग|दो आदमी",
  3: "three|mugguru|teen ladke|teen log|ముగ్గురు|तीन लड़के|तीन लोग|तीन आदमी",
  4: "four|naluguru|nalugurru|chaar log|chaar ladke|నలుగురు|चार लड़के|चार लोग|चार आदमी",
  5: "five|aiduguru|paanch log|paanch ladke|ఐదుగురు|అయిదుగురు|पाँच लोग|पांच लोग|पाँच लड़के|पांच लड़के|पाँच आदमी|पांच आदमी|चार पाँच लोग|चार पांच लोग",
  6: "six|aaruguru|chhe log|che log|chhah log|ఆరుగురు|छह लोग|छः लोग|छह लड़के|छह आदमी|छह सात|छः सात",
  7: "seven|eduguru|yeduguru|saat log|ఏడుగురు|सात लोग|सात आदमी|सात आठ",
  8: "eight|enimidi mandi|aath log|aath dus|ఎనిమిది మంది|ఎనమండుగురు|आठ लोग|आठ आदमी|आठ दस",
  10: "ten|padi mandi|dus log|పది మంది|दस लोग|दस आदमी",
};
/** After an English number: only people are counted. */
export const PEOPLE = "men|people|persons|boys|guys|fellows|members|robbers|thieves|gundas|goondas|mandi|log|idiots|women";
export const NOT_BEFORE = "no|not|never|without|didn't|did not|don't|isn't|wasn't|nobody|none|any";
export const NOT_AFTER = "లేదు|లేవు|లేరు|ఏం లేదు|ఏమీ లేదు|ఏమీ లేవు|లేకుండా|ముట్టుకోలేదు|కాలేదు|नहीं|नही|कुछ नहीं|नहीं है|बिना|ledu|levu|leru|em ledu|em levu|kaaledu|kaledu|nahi|nahin|nai";
/** Telugu words of these lists, for the masker: they describe a crime and are not names. */
export const TELUGU_CALL_WORDS: Set<string> = new Set(
  [ORNAMENT_PULLED.ornament, ORNAMENT_PULLED.pull, ...Object.values(CATEGORY_WORDS).flatMap((l) => l.map(([, p]) => p)), VEHICLE_WAITING, ...Object.values(YES_WORDS), FLED, JUST_NOW, HIT, WEAPON_USED,
    ...Object.values(WEAPONS), ...Object.values(VEHICLES), ...Object.values(COLOURS), ...Object.values(NUMBERS)]
    .flatMap((list) => list.split(/[|\s]+/)).filter((w) => /^[\u0c00-\u0c7f]{2,}$/.test(w)).map((w) => w.normalize("NFC")),
);
