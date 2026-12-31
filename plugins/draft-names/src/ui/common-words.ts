/**
 * Ordinary words, written by hand, that a draft uses in every sentence: English, French and the words of everyday software
 * work. A word on this list never counts as a name: "and", "add", "log", "main" or "dans" give no mark. A word that is not on
 * it is rare, and a rare word is what makes a thread named. Keep it short (under 14 KB): every word here is a word a name
 * can no longer be read from. Lower case, one space between words, no web-copied lists.
 */
const commonWords = `
 a about above across after again against all almost alone along already also although always am among an and another
any anyone anything are around as at back be became because become becomes been before behind being below beside between
beyond both but by can cannot could did do does doing done down during each either else enough even ever every everyone
everything except few for from further get gets getting give given go goes going gone good got great had has have having
he her here him his how however i if in indeed instead into is it its just keep kept last least less let like likely
little made make makes many may me might mine more most much must my near neither never next no none nor not nothing now
of off often on once one only onto or other others otherwise our ours out over own per please quite rather really same
seem several she should since so some someone something still such take taken than that the their theirs them then there
therefore these they this those though through throughout thus till to together too toward towards under unless until up
upon us very via was we well were what when where whether which while who whole whom whose why will with within without
would yet you your yours able accept accepted account act action actually add added adding adds address admit advice
affect age ago agree ahead air allow allowed alright amount answer apart apparently appear appears apply area argue
arrive ask asked asks asleep attempt available away awful bad base basically bear beat beautiful begin begins behave
belief believe bet better big bit black blame blank block blow blue board boat body bold bomb bond book bored born
borrow bought box boy brain branch brave bread break brief bright bring broad broke brother brought brown build building
built burn business busy buy call called calm came camp care career carry case cash cat catch cause cell centre certain
chain chance change changed changes chapter charge chart cheap check cheque chief child choice choose chose church city
claim class clean clear clearly clever climb close closed closes clothes cloud club coat cold collect colour come comes
coming comment common company compare complete completely concern condition confirm connect consider contact contain
content continue control cook cool copy corner correct cost count country couple course cover crazy cream create cross
crowd cry cup cure current cut daily damage dance danger dare dark data date daughter day dead deal dear death debate
decade decide decided deep deeply defend degree delay deliver demand depend desk detail develop diet differ different
difficult dinner direct direction dirty discuss dish district divide doctor dog door double doubt draft dragon draw
dream dress drink drive drop drove dry duty earlier early earn earth ease east easy eat edge educate effect effort egg
eight elect elder empty end ended enemy enjoy enter entire entry equal escape evening event exact exactly examine
example excellent excuse exist expect expense explain express extra eye face fact fail fair fall false family famous far
farm fast fat fault favour fear feed feel feeling fell fellow felt fence field fifteen fight figure fill film final find
fine finger finish fire firm first fish fit five fix fixed flag flat flight float floor flow fly focus fold follow food
fool foot force foreign forget forgot form forward found four frame free fresh friend front fruit fuel full fun fund
funny gain game gap garden gate gather gave gear general gentle gift girl glad glass goal gold golf grab grade grand
grass grave gray grew grey grip ground group grow guard guess guest guide gun guy habit hair half hall hand handle hang
happen happy hard harm hat hate head health hear heard heart heat heavy height held hell help hide high hill hire hit
hold hole holiday hollow home honest hope horse hot hotel hour house huge hundred hunt hurry hurt idea ideal identify
ignore image immediate import improve include income increase inform injury insist intend interest invite island issue
item jacket jail job join joint joke journey judge jump junior jury keen key kick kid kill kind king kiss kitchen knee
knew knock know known label lack lady lake land language large later laugh launch law lay lead leader leaf lean learn
leave left leg legal lend length lesson letter level lie life lift light limit line link lip list listen live load local
lock lonely long look loose lose loss lost lot loud love low lower luck lucky lunch machine mad magic mail main major
male manage manner map mark market marry mass master match matter maybe meal mean meaning means meant measure meat medal
meet member memory mental mention menu merely mess message metal method middle mile mind minor minute miss mistake mix
mode model modern moment money month mood moon moral morning mother motion mountain mouth move movie mud murder muscle
music mutual name narrow nation natural nature neat neck need negative neighbour nerve new news nice night nine noise
normal north nose note notification noun novel number nurse object obtain obvious occur ocean offer office officer oil okay
old open operate opinion oppose option order ordinary organ origin ought outside oven owe owner pack page paid pain
paint pair pale palm paper parent park part partly party pass past path patient pattern pay peace peak pen people
perfect perform period permit person phone photo phrase pick picture piece pig pile pill pink pipe place plain plan
plane plant plate play pleasant plenty plot plus pocket poem poet point poison pole police polite pool poor pop popular
port position possible post pound pour powder power practice prefer prepare present press pretty prevent price pride
prime print prior prison private prize problem produce profit promise proof proper property protect proud prove provide
public pull pupil pure purpose push put quality question quick quiet quit quote race radio rain raise range rank rare
rate reach read ready real realise realize reason rebuild receive recent record red reduce refer reflect refuse regard
region relate relax release rely remain remember remind remote remove rent repair repeat reply report represent require
rescue rest result return reveal rich ride right ring rise risk river road rock role roll roof room root rope rough
round row rub rule run rush sad safe said sail sale salt sand save saw say scale scene school score sea search season
seat second secret see seed seek sell send sense sent serious serve service set settle seven shade shake shall shape
share sharp shed sheet shelf shell shift shine ship shirt shock shoe shoot shop shore short shot shoulder shout show
shut sick side sight sign silent silly silver simple sing single sink sir sister sit site situation size skill skin
sleep slight slip slow small smell smile smoke smooth snow soft soil soldier solid solve son song soon sorry sort sound
source south space speak special speed spell spend spirit split spoke spot spread spring square stage stair stamp stand
standard star start state station stay steady steal step stick stone stop store storm story straight strange stream
street stress stretch strict strike string strong structure stuck student study stuff style subject succeed success
sudden suffer suggest suit sum summer sun supply support suppose sure surface surprise swear sweet swim swing switch
sword system table tail tale talk tall tank tap tape target taste tax tea teach team tear tell temple tend term terrible
test text thank theory thick thin thing think third thirty thought thousand threat throw ticket tie tight time tiny tip
tired title today toe told tone tongue tonight tool tooth top total touch tough tour town trace track trade traffic
train travel treat tree trial trip trouble truck true trust truth try tube turn twelve twenty twice type unable uncle
understand union unit unite universe unknown upper upset urge useful usual valley value van various vast vegetable
vehicle venture version victim view village violence visit voice volume vote wage wait wake walk wall want war warm warn
wash waste watch water wave wax way weak wealth wear weather week weekend weight welcome west wet whale wheel white wide
wife wild win wind window wine wing winter wire wise wish witness woman wonder wood word work world worry worth wrap
wrong yard year yellow yes young youth zero zone
`
  .split(/\s+/u)
  .filter(word => word !== '')
  .join(' ')

/** French ordinary words, written without accents as people type them, plus a few with accents kept as typed. */
const commonFrenchWords = `
alors apres aucun aucune aussi autre autres avant avec avoir beaucoup bien bon bonne car ce cela celui cette ceci ces
c'est chaque chez comme comment dans de deja demain depuis des donc dont du elle elles en encore entre es est et etait
etre eu fait faire fois font hier ici il ils je jour jours la las le les leur leurs lui maintenant mais meme mes mieux
moi moins mon ne ni nos notre nous on ou ouais oui par parce pas pendant peu peut peux plus pour pourquoi pourtant
pourra quand que quel quelle quelque quelques qui quoi rien sans se ses si soit son sont sous souvent sur ta tant te tes
toi ton toujours tous tout toute toutes tres trop tu un une vers vont vos votre vous vraiment ca deux trois quatre cinq
six sept huit neuf dix cent mille premier premiere derniere dernier seul seule vite peut-etre aujourd hui matin soir
heure heures semaine semaines mois annee annees temps moment fin debut chose choses personne personnes gens homme femme
enfant enfants jeune vieux vieille grand grande petit petite nouveau nouvelle nouveaux nouvelles tel telle tels telles
ainsi cependant toutefois ensuite enfin puis aussitot bientot tard tot parfois quelquefois jamais desormais actuellement
la-bas partout nulle part quelqu monde chacun chacune plusieurs certain certaine certains certaines tellement assez aime
aimer vouloir veux veut voulons voulez veulent pouvoir pouvons pouvez peuvent devoir dois doit devons devez doivent dire
dit disait ecrire ecrit voir vu voit vois savoir sais sait savons savez savent faut falloir falloit venir vient viens
venu prendre pris prend mettre mis met donner donne laisser laisse passer passe regarder regarde trouver trouve parler
parle parlez penser pense croire crois croit attendre attends attend garder garde changer change ajouter ajoute retirer
retire ouvrir ouvre ferme fermer lire lis lit suivre suis suit montrer montre utiliser utilise utilisez marcher marche
essayer essaie essaye relire relis revoir revois repondre reponds repond demander demande demandes bonjour merci salut
svp desole pardon bravo super ok d'accord ouf bof combien lequel laquelle lesquels lesquelles dessus dessous dedans
dehors devant derriere pres loin autour contre selon malgre mardi mercredi jeudi vendredi samedi dimanche lundi janvier
fevrier mars avril mai juin juillet aout septembre octobre novembre decembre
`
  .split(/\s+/u)
  .filter(word => word !== '')
  .join(' ')

/** Software words everyone in a project uses: they name a kind of work, not a name of this project. */
const commonSoftwareWords = `
add added adding api app apps application args array async auth backend batch bug bugs build builds button cache call
callback change changelog check checks class client clone code column commit config console copy create data date debug
default delete deploy deployed deploying dependency design detail dev developer diff folder docs doc document done
download draft driver edit editor email env error errors event example exception export failed failing fail feature
fetch field file files filter fix fixed flag fold folder form format frame function generate get git global handle
handler header help hook host html icon image import index init input install interface item js json key keys label
language layout length lib library line link list load loader local log logs main make map menu merge message method
mode model module move name network node none note object open option options output package page panel parse parser
pass path pattern pending pipe plugin port preview print process profile project property protocol pull push query queue
read reader readme ready record redo refactor refresh release remote remove rename render repo report request reset
resolve response retry return review root route row rule run runner save scope script search section select send server
service session set setting settings setup share shell show signal size skip sort source spec stack start state status
step stop store string style submit success sync system table tab tag target task team template test tests text theme
thread time title toggle token tool tools top trace track type types ui undo unit update upload url user users util
utils validate value var version view warning web window wrap write yaml zip child parent sibling coordinator worker
owner helper subagent lead background current previous active linked related side seen attached
`
  .split(/\s+/u)
  .filter(word => word !== '')
  .join(' ')

/** The three lists as one set of words: every entry and its stem. */
export const commonWordSet: ReadonlySet<string> = new Set(`${commonWords} ${commonFrenchWords} ${commonSoftwareWords}`.split(' ').filter(word => word !== ''))
