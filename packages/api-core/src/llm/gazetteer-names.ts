/**
 * Name gazetteers for the single-token name rule (LLD FR-004 §5.3 AM-PPB001-1, SU-PII-MASKER v4).
 *
 * LATIN_NAMES: common given names, house names (intiperu) and surnames of people in Andhra Pradesh / Telangana and
 * India generally, in their usual Latin spellings (Hindu, Muslim and Christian names), lower-cased. A Latin token in
 * this set is masked as a person name even without a cue word or a second capitalised token. Words that are also
 * ordinary English words (Mark, Will, Grace, Joy, Hope, Rose, Victor, Sunny…) are deliberately left out so English
 * text is not over-masked; they are still caught by the cue / n-gram / preposition rules.
 *
 * TE_GIVEN_NAMES: Telugu-script given names and house names that are also ordinary words / places (కొత్త, తోట,
 * గుడివాడ), used only (a) to stop case-suffix stripping inside a known name
 * (భవాని is not భవా + ని) and (b) to let a name-like allow-listed token (e.g. a district that is also a name) join an
 * adjacent name span. Telugu names are otherwise caught by the default-deny rule, not by this list.
 *
 * Provenance (dependency-register DEP-DATA-PII-WORDLISTS): authored in this repository for PPB-001 from general
 * knowledge of naming practice; names are facts, not copied from any third-party list; no third-party licence applies.
 */

function list(s: string): string[] {
  return s.split(/\s+/u).map((w) => w.trim().toLowerCase()).filter(Boolean);
}

const MALE = list(`
aadi abhi abhilash abhinav abhishek adinarayana aditya ajay ajith akash akhil akhilesh amar amarnath ambedkar amith amit
anand anil anjaiah anjaneyulu anjaneya ankaiah ankamma annaiah anudeep anurag appa appala appalanaidu appalaraju
appalaswamy apparao arjun arun aruna ashok avinash ayyappa babji baburao babu bala balaji balakrishna balaraju balu
basavaiah bhanu bhanuprakash bharath bhaskar bhaskara bhaskararao bhupal bhushan bose brahmaiah brahmam
chaitanya chakradhar chakri chalapathi chandra chandrasekhar chandrashekar chandrababu chandu charan chennaiah chennakesavulu
chinna chinnababu chinnaiah chiranjeevi chitti chittibabu daniel dasu dattatreya david deepak devanand devendra dhanunjaya
dhanraj dileep dilip dinakar dinesh dorababu durga durgaprasad durgarao eswar eswara eswaraiah eswararao
ganapathi gangadhar gangaiah gangaraju ganesh gopal gopala gopalakrishna gopi gopichand govind govinda govindaiah gowtham
guravaiah guruvulu hanuma hanumanthu hanumantha hanumantharao hari harinath harikrishna haribabu harish harsha hemanth
ilaiah jagadeesh jagadish jagan jagannadham jaganmohan jaipal janardhan jayaram jayaprakash jeevan johnson joseph
kalyan kamal kamalakar kanaka kanakaiah karthik kasi kesava kishore kondaiah konda kotaiah koteswara koteswararao kotesh
krishna krishnaiah krishnamurthy krishnamurthi krishnarao kumar kumara kumaraswamy lakshmana lakshman lakshmaiah lingaiah
lingam lokesh lokeswar madhav madhava madhu madhusudhan madhusudan mahaboob mahesh malla mallaiah mallesh malleswara
malleswararao mallikarjuna mallikarjun manikanta manohar manoj mohan mohanrao moses muni munirathnam muniratnam murali
muralikrishna muralimohan murthy muthyalarao nagabhushanam nagaiah nagaraju nagarjuna nagendra nagesh nageswara nageswararao
naidu nani narasaiah narasimha narasimham narasimhulu narayana narayanarao naresh narendra naveen nitin nookaraju
obulesu obulesh obuleswar obulreddy padmanabham pandu pardhu pavan peddiraju penchalaiah pentaiah phani pothuraju
prabhakar prabhu pradeep prakash pramod prasad prasanna prasannakumar prasanth prashanth praveen prem premkumar pullaiah
pullarao purushotham raghava raghavendra raghu raghuram rahul rajesh raju rajasekhar rajashekar rajendra rajkumar rakesh
rama ramachandra ramaiah ramakrishna raman ramana ramanaiah ramanna rambabu ramesh ramu ranga rangaiah rangarao ranjith
rathnam ratnam ravi raviteja ravindra ravikumar reddaiah rosaiah sagar sai saikumar saicharan saiteja sambaiah sambasiva
sambasivarao samuel sanjay sankar sankara sarath satish satya satyam satyanarayana satyanarayan seenu seenaiah sekhar
seshagiri seshagirirao seshu shankar shiva siva sivaiah sivakumar sivaprasad sivaram somaiah somesh sreenu sreenivas
sreedhar sridhar srihari srikanth srinivas srinivasa srinivasarao srinu subbaiah subbarao subba subbareddy subrahmanyam
subramanyam sudhakar sudheer sudhir sujith sumanth sundar sundaraiah sunil suresh surya suryanarayana suryaprakash
swamy tataiah teja thirupathi thirupathaiah tirupathaiah tirupathi  uday udaykumar uma umamaheswara umamaheswararao
upendra vamsi vamshi varaprasad vasu vasudeva veera veerababu veeraiah veeranna venkaiah venkanna venkat venkata venkatesh
venkateswara venkateswarlu venkateswararao venkatarao venkatareddy venkataramana venkatasubbaiah venu vighneswara vijay
vijaykumar vinay vinod vishnu kiran sandeep santosh santhosh yashwanth sreekanth srikant sathish umesh mukesh suman
siddharth rohit tarun varun vikram bhargav gautham sairam raja eshwar hanumanth kalyani sreeram sriram srinath
sudarshan surendra mahendra rajendra jithendra jitendra ramprasad shyam shyamsundar sundararao veerabhadra veerabhadram
veeresh vishwanath yogesh yesubabu yohanu nagababu nagendra narendra pandurangaiah pedda peddanna ramanjaneyulu
seshaiah sreenivasulu srinivasulu subbanna subramanyeswara thimmaiah thimmappa venkatappa venkataiah venkataramaiah viswanath viswanadham vittal yadagiri yadaiah yellaiah yesu yesupadam yesuratnam yugandhar
`);

const FEMALE = list(`
aamani adilakshmi aishwarya akhila amala ammaji ammulu anasuya anitha anjali anjamma ankamma annapurna anuradha anusha
aparna archana aruna arundhati ashwini bhagya bhagyalakshmi bharathi bhavani bhavya bhulakshmi chamundeswari chandrakala
chandrika deepika devi dhanalakshmi divya durgabhavani durgamma eswaramma gangamma gauri gayathri gowri gowthami haritha
harika hemalatha indira jahnavi janaki jayalakshmi jayamma jyothi jyoshna kalavathi kalpana kalyani kamala kamakshi
kanakadurga kanakamma kanthamma karuna kavitha kavya keerthi kousalya krishnaveni kumari lakshmi lakshmidevi lalitha
lavanya leela madhavi madhavilatha madhuri mahalakshmi malathi mallamma malleswari mamatha manasa mangamma mangatayaru
manjula mary meena meenakshi mounika mrudula nagalakshmi nagamani nagamma nagaveni nalini narasamma neelima nirmala
padma padmaja padmavathi pallavi parvathi parvathamma pavani pooja prameela prasanthi prasanna priya priyanka pushpa
pushpalatha radha radhika rajani rajeswari rajyalakshmi ramadevi ramalakshmi ramanamma ramulamma rani ranjani rathnakumari
rathnamma rekha renuka revathi rohini roja rojaramani rukmini sailaja sakuntala samatha sandhya sangeetha sanjana santhi
santhakumari santhamma sarala saraswathi sarada saritha sarojini sasikala satyavathi savithri seetha seethamma
seethamahalakshmi shailaja sharada shanthi shobha shravani sirisha sitha sravani sravanthi sridevi srilakshmi srivani
subbalakshmi subbamma sudha sujatha sujana sumalatha sumathi sunitha supriya suseela susheela swapna swarupa swathi
tejaswini thulasi tulasamma tulasi uma umadevi umarani usha usharani vani varalakshmi vasantha vasundhara venkatalakshmi
venkatalakshmamma venkataramana venkayamma vijaya vijayalakshmi vimala yamuna yasoda yashoda ramya sowmya soumya
deepthi keerthana sahithi bindu hema latha geetha sita rajitha vasavi nandini sushma shalini spandana bhargavi harini
navya vennela sindhu yamini anuradha bhuvaneswari chandana dhanalaxmi gangadevi hymavathi indu jaya jayasree jayasri
kalyani kanaka koteswari lalithamma mamatha nagaratna nagarathnamma neeraja padmasri pavitra prabhavathi pramila
pravallika rajeswaramma ramanamma rathna sangeeta saroja sasirekha savitri sireesha sobha subhashini sujana sukanya
suneetha sunanda swarnalatha tejasri usharani varalaxmi vasantha venkamma vijayamma
`);

const MUSLIM = list(`
hasina haseena shabnam shabana nazia nazeema najma rubina reshma ruksana farzana yasmin yasmeen afreen tabassum
kausar mumtaz zareena zarina jabeen sameena sabiha sajida abdul abdullah ahmed ahmad akbar ali amjad anwar arif asif ayesha ayub azeez aziz basha begum   dawood fareed
farooq fathima fatima feroz ghouse gouse habeeb hafeez hussain hussein ibrahim imam imran irfan ismail jaffar jameel
jani kareem karimulla khader khaleel khan khaja mahaboob mahammad mahamood mastan mehaboob moinuddin mohammad mohammed
mohd mujeeb munna mustafa nagoor nasreen nawaz noor noorjahan parveen rabbani rafi rafiq rahaman rahim rahman rasheed
rehaman riyaz rizwan saleem salim salma sameer shabana shafi shahid shaik shaikh shakeel shameem shareef sharif shaheen
subhani sultana syed tahir yaseen yusuf zakir zubair
`);

const CHRISTIAN = list(`
abraham ananda andrews anthony babyrani benjamin christopher daniel david devadas devasahayam dinakaran elisha emmanuel
esther ezra isaac jacob jesudas jeevaratnam john johnny joseph joshua jashuva kumari lazarus martha mary moses nathaniel
paul paulraj peter philip prabhudas prasannaraju raju ratnakumari rebecca ruth samson samuel sarah simon solomon stephen
suvarna thomas vijayakumari wesley williams yacob yesudas yohan
`);

/** Common house names / surnames (incl. community surnames used as last names). */
const SURNAMES = list(`
  adapa allu alla allam ambati anumula appana avula bandaru bandi battula bhimavarapu bodapati boddu
bokka bollineni bonthu botcha botsa chava  chennamsetti cherukuri chinthala  chowdary chowdhary
dasari  dommeti  erra galla gandham gandi garapati gattu gollapudi  gottipati 
gummadi gundu gurram jakkula jampana jonnalagadda kakarla kalla kanchi kandula kanuri karri kasula katta kollu kolli
kommineni konda kondapalli konidela kota  kotha kuppili madala maddala maddi mandava manne marri meka mekala
mokka mudunuri mullapudi  muppala muthyala nadella naga nagelli nallapati nalla nandamuri nekkanti nimmagadda
pagadala palla pamarthi pamula pasupuleti pathan pendyala penumatsa perumalla pinnamaneni polisetti ponnaganti potla
pulla puli pulipati putta raavi ravela reddy rao naidu varma raju sharma sastry sarma setty shetty chetty goud gowd
yadav nayak naik patnaik patel choudary chowdari    vanga vankayala velagapudi yarlagadda yerra yalamanchili
yeddula sunkara sanka gaddam bollu chinta nallapu pothula siripurapu kancharla gorle uppala tummala gudivada vemula
duggirala bandi kotha thota mekala koneru kodali kesineni lagadapati maganti nannapaneni paritala parvataneni ravuri
somisetti sajja tirumalasetti vadde vallabhaneni veeramachaneni yadlapalli   thota thummala thatha  talari uppalapati uppu vadde vadlamudi valluri
`);

/** Every Latin name token (lower-cased). Do not add ordinary English words. */
export const LATIN_NAMES: ReadonlySet<string> = new Set([...MALE, ...FEMALE, ...MUSLIM, ...CHRISTIAN, ...SURNAMES]);

/**
 * Spelling key for Indian names written in Latin script: the same name is spelt many ways (Sirisha / Shirisha /
 * Sireesha, Venkateswarlu / Venkateshwarlu, Swathi / Swati). Aspirates and long vowels are folded and doubled letters
 * collapsed, so a spelling variant of a listed name is found.
 */
export function latinNameKey(token: string): string {
  return token
    .toLowerCase()
    .replace(/[^a-z]/g, "")
    .replace(/([bcdgjkpt])h/g, "$1")
    .replace(/sh/g, "s")
    .replace(/ee|ii|ie/g, "i")
    .replace(/oo|ou|uu/g, "u")
    .replace(/aa/g, "a")
    .replace(/w/g, "v")
    .replace(/z/g, "j")
    .replace(/y$/g, "i")
    .replace(/(.)\1+/g, "$1");
}

const LATIN_NAME_KEYS: ReadonlySet<string> = new Set([...LATIN_NAMES].map(latinNameKey));

/**
 * A Latin token is a listed name when it is in LATIN_NAMES, has (5+ letters) the spelling key of a listed name, or is a
 * compound (7+ letters) of two listed names of at least three letters each (venugopal = venu + gopal).
 */
export function isLatinName(token: string): boolean {
  const t = token.toLowerCase();
  if (t.length < 3) return false;
  if (LATIN_NAMES.has(t)) return true;
  // spelling keys only for 5+ letters and not for English inflections (say ≠ Sai, wires ≠ Veeresh)
  if (t.length >= 5 && !/(?:s|ed|ing|ly|er|tion|ment|ness)$/.test(t) && LATIN_NAME_KEYS.has(latinNameKey(t))) return true;
  if (t.length < 7) return false;
  for (let i = 3; i <= t.length - 3; i++) {
    const a = t.slice(0, i);
    const b = t.slice(i);
    if (LATIN_NAMES.has(a) && LATIN_NAMES.has(b)) return true;
  }
  return false;
}

/** Telugu-script given names / house names (see header). */
export const TE_GIVEN_NAMES: ReadonlySet<string> = new Set(
  `రాజు రాము రవి కృష్ణ కృష్ణా ప్రకాశం ప్రకాష్ లక్ష్మి లక్ష్మీ భవాని రజని సుజని మోహిని రోహిణి పద్మిని జానకి శ్రీను భాను వేణు సాయి
  శ్రీనివాస్ రమేష్ సురేష్ మహేష్ రాజేష్ వెంకటేష్ నరేష్ గణేష్ రమణ రాణి దేవి కుమార్ కుమారి రెడ్డి నాయుడు రావు శర్మ వర్మ బాబు
  నాని చిన్నా చిన్ని బుజ్జి కిరణ్ విజయ్ విజయ సూర్య చంద్ర శాంతి శక్తి భారతి సరస్వతి గంగ యమున గోదావరి తులసి రత్నం
  అన్నమయ్య ఎన్టీఆర్ అంబేద్కర్ శ్రీరాములు సత్యసాయి సీతారామరాజు పార్వతి సీత రాధ ఉమ ఉష పావని జ్యోతి
  కొత్త బండి తోట మేకల గుర్రం పులి కోట చింత కొండ గుడి బొమ్మ ఉప్పు ఉప్పల నల్ల ఎర్ర కత్తి కర్రి పల్లె చెరుకు గొర్రె మామిడి
  వేముల గుడివాడ దుగ్గిరాల గద్దె బొల్లు పోతుల అమల చిన్నారి బంగారం ముత్యాలు ముత్యం పండు వజ్రం కనకం సత్యం
  కోడి మామిడి సత్యసాయి జీవిత దీపాలి రూపాలి షెఫాలి సోనాలి వైశాలి మిటాలి`
    .split(/\s+/u).map((w) => w.replace(/[\u200c\u200d]/g, "")).filter(Boolean),
);
