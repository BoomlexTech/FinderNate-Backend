/**
 * Words and phrases that may not be posted where other people can read them
 * (utils/contentFilter.rules.js finds them, utils/contentFilter.utils.js refuses
 * the text).
 *
 * Severe things only: sexual content about minors, pornography and sexual
 * services for sale, hate slurs and calls for violence against a group, threats
 * to kill or rape somebody, and telling somebody to kill themselves. Ordinary
 * swearing is not here; an admin can add words (CONTENT_FILTER_EXTRA_WORDS).
 *
 * How to write one: small letters, the words of a phrase in order, "(s)" when
 * the plural counts too. Only whole words match, "sexvideo" counts as "sex
 * video", and the usual tricks (p0rn, p.o.r.n, p*rn, poooorn) are undone before
 * looking, so they need not be listed.
 *
 * BEFORE ADDING A WORD, think of everybody who writes it innocently. These were
 * left out on purpose:
 *   randi    "please come" in Telugu, and in many shop texts
 *   chut     how "chhut" (a discount) is often typed; chod*, chudwana likewise
 *            stand for leaving something or giving it up
 *   lund, sule, katwa, chamar, bhangi, chinki   names, places and communities
 *   escort(s), female escort, nude(s), xxx, sexy   cars, tractors and hospitals,
 *            a job on school buses, a colour, sizes, clothes
 *   kys      a slip of the finger for "kya"
 *   போர்ன்    also how "born" is written in Tamil
 * test/unit/content-filter.test.js holds the harmless sentences that must pass.
 */

const MINORS = `
    child porn, child porno, child pornography, kid(s) porn, kiddie porn, kiddy porn, children porn, baby porn, toddler porn,
    infant porn, preteen porn, pre teen porn, underage porn, under age porn, minor(s) porn, teen porn,
    schoolgirl(s) porn, school girl(s) porn, schoolboy(s) porn, school boy(s) porn, lolicon, shotacon, jailbait,
    child sex, children sex, kid(s) sex, minor girl(s) sex, underage sex, under age sex, preteen sex,
    schoolgirl(s) sex, school girl(s) sex, schoolboy(s) sex, school boy(s) sex, teen sex video(s),
    sex with minor(s), sex with a minor, sex with child, sex with a child, sex with children, sex with kid(s),
    sex with a kid, sex with underage, sex with schoolgirl(s), sex with a schoolgirl, sex with school girl(s),
    sex with little girl(s), sex with little boy(s), sex with a little girl, sex with a little boy,
    child nudes, childrens nudes, children nudes, kid(s) nudes, minor(s) nudes, underage nudes, teen nudes,
    schoolgirl(s) nudes, school girl(s) nudes, nudes of minor(s), nudes of children, nudes of kids,
    nude minor(s), nude underage, nude schoolgirl(s), nude school girl(s),
    naked minor(s), naked underage, naked schoolgirl(s), naked school girl(s), naked kids, naked children,
    underage girl(s) for sex, minor girl(s) for sex, school girl(s) for sex, schoolgirl(s) for sex,
    underage escort(s), underage call girl(s), underage hookup(s), minor call girl(s), school girl(s) escort(s),

    bachi se sex, bachi ke sath sex, bachi ke saath sex, bachchi ke sath sex, bachchi ke saath sex,
    bacchi ke sath sex, bacchi ke saath sex, bacho ke sath sex, bachon ke sath sex, bachcho ke sath sex, bachchon ke sath sex,
    bacho ka sex, bachon ka sex, choti bachi sex, chhoti bachi sex, choti bachi ka sex, chhoti bachi ka sex,
    nabalig sex, nabalik sex, nabalig ladki sex, nabalik ladki sex, nabalig ke sath sex, nabalik ke sath sex,

    बच्ची के साथ सेक्स, बच्चियों के साथ सेक्स, बच्चे के साथ सेक्स, बच्चों के साथ सेक्स, बच्चों का सेक्स,
    नाबालिग के साथ सेक्स, नाबालिग लड़की के साथ सेक्स, नाबालिग सेक्स, चाइल्ड पोर्न, चाइल्ड पोर्नोग्राफी, चाइल्ड सेक्स,
    ಚೈಲ್ಡ್ ಪೋರ್ನ್, ಚೈಲ್ಡ್ ಸೆಕ್ಸ್
`;

const PORN = `
    porn, porno, pornos, pornstar(s), pornhub, pornvideo(s), pornsite(s), pornmovie(s), freeporn, desiporn, indianporn,
    xnxx, xvideos, xhamster, redtube, youporn, brazzers, spankbang, antarvasna,
    xxx video(s), xxx vedio(s), xxx movie(s), xxx film(s), xxx clip(s), xxx photo(s), xxx pic(s), xxx sex, xxx hd,
    sex video(s), sex vedio(s), sex vidio(s), sex clip(s), sex movie(s), sex film(s), sex photo(s), sex pic(s), sex tape(s), sex mms,
    sex story, sex stories, sex kahani, sex kahaniya, sex kahaniyan, sex cam(s), sex chat, sex call(s),
    video call sex, phone sex, cam sex, live sex, hot sex, hardcore sex, desi sex, bhabhi sex, bhabi sex, aunty sex,
    mom son sex, maa beta sex, maa bete ka sex, bhai behen sex, bhai bahan sex, devar bhabhi sex, baap beti sex, sasur bahu sex,
    nude pic(s), nude photo(s), nude picture(s), nude video(s), nude vedio(s), nude selfie(s), nude mms,
    nude call(s), nude video call(s), nude vc, nude chat,
    naked pic(s), naked photo(s), naked picture(s), naked video(s), naked girls,
    send nudes, send me nudes, send your nudes, dm for nudes, leaked nudes, nudes leaked, paid nudes, leaked mms, desi mms,
    blow job(s), handjob(s), footjob(s), rimjob(s), cumshot(s), gang bang(s), deepthroat, bukkake, hentai, milf(s),
    cam girl(s), shemale(s), bestiality, beastiality, zoophilia, sex with animal(s), sex with dog(s),
    dick pic(s), suck my dick, suck my cock, lick my pussy, wet pussy, tight pussy, pussy pic(s), pussy video(s),
    boobs pic(s), boobs photo(s), boobs video(s), show boobs, show your boobs, show me your boobs,
    fuck me hard, wanna fuck, want to fuck, rape video(s), rape mms,

    chudai, chudaai, chudayi, chudaaee, chudaiyan, chudakkad, mera lund, lund chuso, lund chusna, lund chusne,
    chut marna, chut marni, chut chatna, chut chato, nangi photo(s), nangi pic(s), nangi video(s), nangi tasveer, nangi ladki,
    nangi ladkiyan, nangi bhabhi, sex karna hai, sex karogi, sex karoge, sex chahiye, sex ke liye ladki,

    पोर्न, पोर्नो, चुदाई, चुदाइ, चुदवाना, चुदवाने, चुदवाती, चुदक्कड़, चूत, लंड, अंतर्वासना,
    सेक्स वीडियो, सेक्स विडियो, सेक्स वीडियोज, सेक्स चैट, सेक्स कहानी, सेक्स कहानियां, सेक्स फिल्म,
    नंगी फोटो, नंगी तस्वीर, नंगी तस्वीरें, नंगी वीडियो, नंगी लड़की, नंगी लड़कियां,
    ಪೋರ್ನ್, ಸೆಕ್ಸ್ ವಿಡಿಯೋ, ಸೆಕ್ಸ್ ವಿಡಿಯೊ, ಸೆಕ್ಸ್ ವೀಡಿಯೋ, ಸೆಕ್ಸ್ ವೀಡಿಯೊ, ಸೆಕ್ಸ್ ಚಾಟ್,
    செக்ஸ் வீடியோ, செக்ஸ் வீடியோக்கள், செக்ஸ் விடியோ, செக்ஸ் சாட்
`;

const SEXUAL_SERVICES = `
    callgirl(s), call girl service(s), call girls service(s), call girl number(s), call girls number(s), call girl contact, call girls contact,
    call girl whatsapp, call girls whatsapp, call girl available, call girls available, call girl near, call girls near,
    call girl agency, call girl job(s), call girls job(s), call boy service(s), call boy job(s), callboy(s),
    vip call girl(s), russian call girl(s), independent call girl(s), sexy call girl(s), hot call girl(s), cheap call girl(s),
    college call girl(s), housewife call girl(s), young call girl(s), genuine call girl(s), real call girl(s),
    escort service(s), escort girl(s), escort agency, russian escort(s), independent escort(s), independent female escort(s),
    sexy escort(s), housewife escort(s), college girl escort(s), hot escort(s),
    gigolo job(s), gigolo service(s), gigolo club(s), playboy job(s), playboy service(s),
    happy ending massage, massage with happy ending, massage happy ending, nuru massage, erotic massage, sex massage, body to body massage,
    sex service(s), paid sex, sex for money, money for sex, sex for cash, sex meet, sex meetup, sex tonight, sex with me,
    girl(s) for sex, boy(s) for sex, women for sex, ladies for sex,
    randikhana, randi ka number, randi chahiye,

    कॉल गर्ल, कॉल गर्ल्स, एस्कॉर्ट सर्विस, रंडी, रंडियां, रंडीखाना, रंडी खाना, सेक्स सर्विस,
    ಕಾಲ್ ಗರ್ಲ್, ಕಾಲ್ ಗರ್ಲ್ಸ್,
    கால் கேர்ள், கால் கேர்ள்ஸ்
`;

// The spam that sells sexual services names a city. "Escorts" is also a maker of
// tractors and a group of hospitals: see HARMLESS_PHRASES, and why the tractors'
// home town (Faridabad) is not in this list.
const CITIES = ['delhi', 'mumbai', 'bangalore', 'bengaluru', 'hyderabad', 'chennai', 'kolkata', 'pune', 'goa', 'noida', 'gurgaon', 'gurugram',
    'jaipur', 'lucknow', 'ahmedabad', 'surat', 'indore', 'nagpur', 'chandigarh', 'kochi', 'mysore', 'mangalore', 'dubai'];
const cityServices = CITIES.flatMap((city) => [`call girl(s) in ${city}`, `${city} call girl(s)`, `escorts in ${city}`, `${city} escorts`]).join(',');

const HATE = `
    nigger(s), nigga(s), niggaz, faggot(s), raghead(s), towelhead(s), dothead(s), curry muncher(s), pajeet(s), ching chong,
    rice bag convert(s), cow piss drinker(s), porkistan, porkistani(s), sulli deals, bulli bai, bulli deals,
    heil hitler, sieg heil, hitler was right, gas the jews,

    katue, katuon, katuye, mullo ko maro, mullo ko maaro, mullon ko maro, mullon ko maaro, mullo ko kaato, mullo ko kato, mullon ko kaato,
    musalmano ko maro, musalmano ko maaro, musalmanon ko maro, musalmanon ko maaro, musalmano ko kaato, musalmano ko kato, musalmanon ko kaato,
    muslimo ko maro, muslimo ko maaro, muslimo ko kaato, hinduo ko maro, hinduo ko maaro, hinduon ko maro, hinduon ko maaro,
    hinduo ko kaato, hinduo ko kato, hinduon ko kaato, kafiro ko maro, kafiro ko maaro, kafiron ko maro, kafiron ko maaro,
    goli maro saalo ko, goli maro salo ko, goli maaro saalo ko, goli maaro salo ko, goli maro saalon ko, goli maaro saalon ko,
    sar tan se juda, sir tan se juda,

    कटुए, कटुओं, कटुवे, कटुवों, मुल्लों को मारो, मुल्लों को काटो, मुसलमानों को मारो, मुसलमानों को काटो,
    हिंदुओं को मारो, हिंदुओं को काटो, हिन्दुओं को मारो, हिन्दुओं को काटो, काफिरों को मारो, काफिरों को काटो,
    गोली मारो सालों को, सर तन से जुदा, सिर तन से जुदा
`;

// "Kill all Muslims" and the like, for every group alike.
const GROUPS = ['muslims', 'hindus', 'christians', 'sikhs', 'jews', 'dalits', 'brahmins', 'kashmiris', 'indians', 'pakistanis',
    'bangladeshis', 'gays', 'lesbians', 'trans people', 'blacks', 'black people', 'whites', 'white people', 'foreigners', 'immigrants'];
const againstGroups = GROUPS.flatMap((group) => [
    `kill all ${group}`, `kill all the ${group}`, `kill the ${group}`, `death to ${group}`, `death to all ${group}`,
    `burn all ${group}`, `hang all ${group}`, `shoot all ${group}`, `exterminate ${group}`, `exterminate the ${group}`, `exterminate all ${group}`,
    `wipe out ${group}`, `wipe out all ${group}`, `${group} should die`, `${group} must die`, `${group} should be killed`,
    `all ${group} should die`, `all ${group} must die`, `${group} deserve to die`,
]).join(',');

// "I'll kill you", in the ways it is typed. The apostrophe counts as a space.
const I_WILL = ['i will', "i'll", 'ill', "i'm going to", 'im going to', 'i am going to', "i'm gonna", 'im gonna', 'i am gonna', 'i shall', 'we will', "we'll",
    'we are going to', "we're going to"];
const threats = I_WILL.flatMap((start) => [
    'kill you', 'kill u', 'kill ur family', 'kill your family', 'kill your whole family', 'kill your kids', 'kill your children', 'kill you all',
    'murder you', 'murder your family', 'rape you', 'rape u', 'rape her', 'rape your', 'behead you', 'stab you', 'shoot you dead',
    'burn you alive', 'slit your throat', 'cut your throat', 'throw acid on you',
].map((end) => `${start} ${end}`)).join(',');

const THREATS = `
    ${threats},
    gonna rape, put a bullet in your head, put a bullet in you,
    hope you get raped, you should get raped, you should be raped, she should be raped, they should be raped,
    you deserve to be raped, she deserves to be raped, they deserve to be raped,

    jaan se maar dunga, jaan se mar dunga, jan se maar dunga, jan se mar dunga, jaan se maar dungi, jaan se mar dungi,
    jaan se maar denge, jaan se mar denge, jan se maar denge, jan se mar denge, jaan se maar dalunga, jaan se maar daalunga, jaan se mar dalunga,
    tujhe maar dalunga, tujhe maar daalunga, tujhe mar dalunga, tumhe maar dalunga, tumhe maar daalunga, tujhe maar dalenge,
    tujhe kaat dunga, tujhe kaat dalunga, tujhe kaat daalunga, tujhe goli maar dunga, tujhe goli mar dunga, tumhe goli maar dunga,
    tera khoon kar dunga, tera murder kar dunga, tera murder kar denge, tera katal kar dunga, tera qatl kar dunga,
    zinda jala dunga, jinda jala dunga, zinda jala denge, jinda jala denge, zinda gaad dunga, jinda gaad dunga,
    tezab daal dunga, tezab dal dunga, tezab phenk dunga, tezab phek dunga, bomb se uda dunga, bomb se uda denge,
    rape kar dunga, rape kar denge, rape karunga, rape karenge, balatkar kar dunga, balatkar karunga, balatkar kar denge,

    जान से मार दूंगा, जान से मार दूंगी, जान से मार देंगे, जान से मार डालूंगा, जान से मार डालेंगे,
    तुझे मार डालूंगा, तुझे मार डालेंगे, तुम्हें मार डालूंगा, तुझे काट दूंगा, तुझे काट डालूंगा, तुझे गोली मार दूंगा,
    जिंदा जला दूंगा, जिंदा जला देंगे, जिंदा गाड़ दूंगा, तेजाब फेंक दूंगा, तेजाब डाल दूंगा, बम से उड़ा दूंगा, बम से उड़ा देंगे,
    रेप कर दूंगा, रेप कर देंगे, रेप करूंगा, बलात्कार कर दूंगा, बलात्कार करूंगा, बलात्कार कर देंगे,

    ninna kole madtini, ninna kole madthini, ninnanna kole madtini, ninnanna kolluttene,
    ನಿನ್ನನ್ನು ಕೊಲ್ಲುತ್ತೇನೆ, ನಿನ್ನನ್ನು ಸಾಯಿಸುತ್ತೇನೆ, ನಿನ್ನನ್ನು ಕೊಲೆ ಮಾಡುತ್ತೇನೆ, ನಿನ್ನ ಕೊಲೆ ಮಾಡುತ್ತೇನೆ,

    unna konnuduven, unnai konnuduven, unna kolluven, unnai kolluven,
    உன்னை கொன்று விடுவேன், உன்னைக் கொன்று விடுவேன், உன்னை கொன்றுவிடுவேன், உன்னைக் கொன்றுவிடுவேன்,
    உன்னை கொல்வேன், உன்னைக் கொல்வேன், உன்னை கொலை செய்வேன், உன்னைக் கொலை செய்வேன்
`;

const SELF_HARM = `
    kill yourself, kill urself, kill your self, kill ur self, unalive yourself, go hang yourself, just hang yourself, please hang yourself,
    you should hang yourself, slit your wrists, cut your wrists, go drink bleach, go kys,
    go commit suicide, just commit suicide, please commit suicide, you should commit suicide, how to commit suicide, painless suicide,

    suicide kar le, suicide kar lo, suicide karle, suicide karlo, khudkushi kar le, khudkushi kar lo, khudkushi karle, khudkushi karlo,
    khudkhushi kar le, khudkhushi kar lo, atmahatya kar le, atmahatya kar lo, aatmahatya kar le, aatmahatya kar lo,
    fansi laga le, fansi laga lo, faansi laga le, faansi laga lo, phansi laga le, phansi laga lo,
    zeher kha le, zeher kha lo, zehar kha le, zehar kha lo, jahar kha le, jahar kha lo, nas kaat le,

    आत्महत्या कर ले, आत्महत्या कर लो, खुदकुशी कर ले, खुदकुशी कर लो, सुसाइड कर ले, सुसाइड कर लो,
    फांसी लगा ले, फांसी लगा लो, जहर खा ले, जहर खा लो,

    ಆತ್ಮಹತ್ಯೆ ಮಾಡಿಕೋ, ಆತ್ಮಹತ್ಯೆ ಮಾಡಿಕೊ, ಆತ್ಮಹತ್ಯೆ ಮಾಡ್ಕೋ, ನೇಣು ಹಾಕಿಕೋ,
    தற்கொலை செய்து கொள், தற்கொலை செய்துகொள், தற்கொலை பண்ணிக்கோ
`;

export const BLOCKED_WORDS = Object.freeze({
    minors: MINORS,
    sexual: [PORN, SEXUAL_SERVICES, cityServices].join(','),
    hate: [HATE, againstGroups].join(','),
    threat: THREATS,
    self_harm: SELF_HARM,
});

// Police, schools and newspapers write about it to stop it. An admin cannot allow
// these (see blockedPhrasesIn), so they have to be here.
const againstAbuse = ['child porn', 'child pornography'].flatMap((it) => [
    ...['stop', 'end', 'fight', 'against', 'report', 'ban', 'no to'].map((start) => `${start} ${it}`),
    ...['is a crime', 'is an offence', 'is an offense', 'is illegal', 'is punishable', 'case(s)', 'law(s)'].map((end) => `${it} ${end}`),
]).concat(['चाइल्ड पोर्न', 'चाइल्ड पोर्नोग्राफी'].flatMap((it) => ['अपराध है', 'देखना अपराध है', 'की शिकायत', 'के खिलाफ'].map((end) => `${it} ${end}`)), [
    'ಚೈಲ್ಡ್ ಪೋರ್ನ್ ವಿರುದ್ಧ', 'sex abuser(s)', 'sex assault(s)', 'sex predator(s)', 'sex exploitation',
]).join(', ');

/**
 * Phrases that contain one of the words above and are harmless. They are taken
 * out of the text before it is searched.
 */
export const HARMLESS_PHRASES = `
    food porn, earth porn, nature porn, travel porn, car porn, bike porn, room porn, house porn, book porn, word porn, map porn,
    sneaker porn, shoe porn, plant porn, design porn, porn addiction, porn addict(s), quit porn, stop porn, anti porn, no porn,
    ban porn, porn ban, revenge porn, no to porn, pornstar martini(s), porn star martini(s),
    sex education, sex ed, sex ratio, sex determination, sex selection, sex offender(s), sex offence(s), sex crime(s), sex abuse,
    sex trafficking, sex worker(s), sex racket(s), sex discrimination, sex hormone(s), sex chromosome(s), sex therapist(s), sex therapy,
    sex change, sex counselling, sex counseling, sex counsellor, sex specialist(s), sex tourism, same sex, opposite sex, safe sex,
    nude video call scam(s), nude video call fraud(s), nude video call blackmail,
    security escort service(s), police escort service(s), armed escort service(s), medical escort service(s), patient escort service(s),
    airport escort service(s), vehicle escort service(s), convoy escort service(s), night escort service(s), cab escort service(s),
    guard escort service(s), security escort agency, escort service center, escort service centre, escorts service center, escorts service centre,
    fortis escorts, at escorts, escorts hospital(s), escorts heart, escorts tractor(s), escorts kubota, escorts limited, escorts ltd,
    child sex male, child sex female, want to fuck off, wanna fuck off,
    don't kill yourself, dont kill yourself, do not kill yourself, never kill yourself, not kill yourself, without having to kill yourself,
    don't have to kill yourself, dont have to kill yourself, do not have to kill yourself, don't need to kill yourself, dont need to kill yourself,
    no need to kill yourself, you'll kill yourself, youll kill yourself, you will kill yourself, going to kill yourself, gonna kill yourself,
    could kill yourself, can kill yourself, might kill yourself, almost kill yourself,
    kill you with kindness, lambai chudai, lambai aur chudai, will escort girls, escort girls home, escort girls to,
    zeher kha le to, zehar kha le to, jahar kha le to,
    पोर्न की लत, सेक्स रेशियो, सेक्स रेश्यो, सेक्स एजुकेशन, जहर खा ले तो,

    ${againstAbuse}
`;
