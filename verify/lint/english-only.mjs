// Is this mail English? Pure functions, no dependencies: `englishProblems(text)`
// gives a list of plain sentences, empty when the text is English.
//
// Decision: every mail is English only
// (docs/decisions/2026-12-29-owner-emails-english-only.md in the app repository).
// THIS FILE EXISTS TWICE, byte for byte: verify/lint/english-only.mjs in the app
// repository and deploy/notice-mail/english-only.mjs in the website repository.
// Neither may need the other one, so a change goes into both.
//
// Two questions, because one is not enough:
//   1. Letters. Only A to Z and the marks an English text uses. This refuses
//      Chinese, Japanese, Korean, Russian, and every accent.
//   2. Words. "Der Preis ist jetzt 6 Dollar im Monat" has only A to Z. English
//      cannot do without its small words (the, you, and, of ...), and other
//      languages have their own; both are counted, sentence by sentence.
// What it cannot see: one foreign word or name inside an English sentence, a
// foreign line of one or two words without an accent that is not in the lists
// below, and whether the English is good.

// Quotes, dashes, dots, arrow, currency and trade marks, section, the non-breaking space.
const MARKS = new Set('\n\t\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u2022\u00b7\u00d7\u2192\u00b0\u00a3\u20ac\u00a9\u00ae\u2122\u00a7\u00a0');

const words = (s) => new Set(s.trim().split(/\s+/));

const EN = words(`
a about above across after again against all almost already also always am among an and another any anyone anything are around as asked at away
back be because been before being below between both but by can cannot could did do does doing done down during each either else enough even
ever every everyone everything few for from had has have having he her here hers him his how however i if in into is it its itself just keep
kept know least less let like longer made make makes many may me might more most much must my need needs never new next no nobody none nor not
nothing now of off often on once one only open or other others our ours out over own per please put rather read same see send sent several she
should since so some someone something soon still stop stops such take than that the their theirs them themselves then there these they thing
things this those though through to today too two under until up us use used uses using very want was way we well were what when where whether
which while who whole whose why will with within without works would write yes yet you your yours yourself
aren't can't couldn't didn't doesn't don't hasn't haven't isn't it's i'm let's shouldn't that's there's they're wasn't we'll we're we've
weren't what's won't wouldn't you'll you're you've
hello hi dear thank thanks welcome sorry best regards sincerely
`);

// Small and frequent words of the languages that write with A to Z, accents
// left off as people do when they type without them. A word that English has
// too (die, in, was, on, me, as, son) is taken out again below.
const FOREIGN = {
  German: words(`
aber alle allem allen aller alles als am an andere anderen auch auf aus bei beim bereits bis bist bitte brauchen da damit danach dann das dass
dein deine deinem deinen deiner dem den denn der des deshalb dich die dies diese diesem diesen dieser dieses dir doch du durch ein eine einem
einen einer eines einfach einmal er erst es etwas euch euer eure fuer fur gar geht genau gibt habe haben hast hat hatte heute hier hinter ich
ihm ihn ihnen ihr ihre ihrem ihren ihrer im immer ins ist ja jede jeden jeder jedes jetzt kann kannst kein keine keinen konnen konnte koennen
lassen man mehr mein meine meinem mit muss mussen muessen nach nachdem neben neu neue neuen neuer neues nicht nichts nie noch nun nur ob oder
ohne schon sehr sein seine seit selbst sich sie sind so sobald sollte sondern sowie uber ueber um und uns unser unsere unserem unseren unserer
unter viel viele vielen vom von vor wahrend war waren warum weil weiter wenn wer werden wie wieder will wir wird wirst wo wollen wurde wurden
zu zum zur zwei zwischen zwar
hallo danke dank gruss gruess gruesse grusse freundlichen liebe lieber guten willkommen herzlich preis preise monat monatlich jahr tag tage
konto datenschutz nutzungsbedingungen frage fragen antwort kostenlos anmelden kuendigen passwort`),
  French: words(`
afin alors ainsi apres au aucun aucune aura aussi autre autres aux avant avec avez avoir avons bien car ce ceci cela celle celui ces cet cette
ceux chaque chez comme comment dans de deja depuis dernier des deux devez doit donc dont du elle elles en encore entre est et etait ete etes
etre eu fait faire faites faut fois il ils ici je jusqu jusque la le les leur leurs lors lorsque lui ma mais meme mes mieux moins mois mon ne
ni nos notre nous on ont ou par parce pas pendant peu peut peuvent plus plusieurs pour pouvez pourquoi puis quand que quel quelle quelques qui
quoi rien sa sans se sera serait ses seulement si sinon soit sommes son sont sous suis sur ta tant te tes toi ton toujours tous tout toute
toutes tres tu un une utiliser vers veuillez voici voila vos votre vous
bonjour bonsoir salut merci cordialement bienvenue prix nouveau nouveaux nouvelle nouvelles gratuit gratuite compte confidentialite conditions
politique abonnement facture jour jours annee annuler reponse
aujourd c'est d'un d'une j'ai l'on n'est n'a qu'il qu'un s'il`),
  Spanish: words(`
a al algo algun alguna algunos antes aqui asi aun aunque cada casi como con cual cuando cuanto cuenta de debe deben del desde despues dia dias
donde dos durante el ella ellas ellos en entonces entre era eres es esa esas ese eso esos esta estaba estamos estan estar estas este esto
estos estoy fue fueron ha hace hacer hacia han has hasta hay la las le les lo los mas me mes meses mi mientras mis mismo misma mucho muy nada
ni ningun ninguna no nos nosotros nuestra nuestras nuestro nuestros nunca o otra otras otro otros para pero poco por porque pronto puede
pueden puedes pues que quien se sea segun ser si sido siempre sin sino sobre solo son su sus tambien tan tanto te tener tenemos tiene tienen
tienes toda todas todavia todo todos tu tus un una unas uno unos usar usted ustedes va vez y ya yo
hola gracias saludos bienvenido bienvenida atentamente precio precios nuevo nueva nuevos nuevas gratis gratuito mensual privacidad condiciones
politica suscripcion ano anos correo contrasena pregunta preguntas respuesta cancelar`),
  Italian: words(`
al alla alle anche ancora che chi ci come con cosa cui da dai dal dalla degli dei del della delle di dopo dove e essere fino gli ha hai hanno
ho il io la le lo loro ma mio molto ne nel nella nelle nessun niente noi non nostra nostro nostri ogni oggi oppure per perche piu poi prima
puo puoi quale quando quello questa queste questi questo qui quindi se sei sempre senza si siamo solo sono su sua sue sul sulla suo tua tuo
tuoi tutti tutto un una uno vi voi vostro
ciao grazie saluti benvenuto prezzo prezzi nuovo nuova nuovi nuove gratuito mese mesi giorno giorni domande`),
  Portuguese: words(`
ao aos apenas as ate com como da das de dele depois do dos e ela ele eles em entre era essa esse esta este eu foi isso isto ja mais mas me
mesmo meu minha muito na nada nao nas nem nenhum no nos nossa nosso novo nova novos novas num numa o onde os ou para pela pelo pode podem por
porque pra qual quando que quem se sem sempre ser seu seus so sua suas tambem te tem temos ter tudo um uma vai voce voces
ola obrigado obrigada bem-vindo preco precos mensal gratis dia dias`),
  Dutch: words(`
aan al alle alleen als altijd bent bij daar dan dat de deze die dit door een en er geen gaat had heb hebben heeft het hier hij hoe hun iets
ik in is je jij jou jouw jullie kan kunnen kunt maar mag meer met mijn moet moeten na naar niet niets nieuw nieuwe nog nu of om omdat onder
ons onze ook op over te tegen tot uit uw van veel voor waar wat we weer wel werd wie wij wil worden wordt zal ze zich zijn zo zoals zonder
hallo bedankt groet groeten prijs prijzen maand maanden welkom vragen`),
};
// English words that are not in the short list above but would be read as foreign.
const ALSO_ENGLISH = words('die war gar man son sous sale dos tan ton sea car comment conditions van era plus par pour pro no solo gratis hay con pan per non come prima tag her ins kind bot fort');
for (const set of Object.values(FOREIGN)) for (const w of [...set]) if (EN.has(w) || ALSO_ENGLISH.has(w) || w.length < 2) set.delete(w);

/** Addresses and names like FLOWMIC_MAIL_FROM belong to no language. */
const bare = (s) => s
  .replace(/https?:\/\/\S+/g, ' ')
  .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ')
  .replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:app|com|org|net|test)\b(?:\/\S*)?/gi, ' ')
  .replace(/\w*_\w*/g, ' ');

/** Wrapped lines are one sentence; an empty line or a list mark starts a new one. */
export function sentences(text) {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n|\n(?=[ \t]*[-*\u2022] )/);
  return blocks.flatMap((b) => {
    const parts = b.replace(/\s+/g, ' ').split(/(?<=[.!?:;])["'\u201d\u2019)*]*\s+/);
    return parts.length > 1 ? [...parts, b.replace(/\s+/g, ' ')] : parts;
  }).map((s) => s.trim()).filter(Boolean);
}

/** Null, or why one sentence is not English. */
export function sentenceProblem(sentence) {
  const w = bare(sentence).toLowerCase().replace(/\u2019/g, "'").match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  if (w.length === 0) return null;
  const english = w.filter((x) => EN.has(x)).length;
  let [language, foreign] = ['', 0];
  for (const [name, set] of Object.entries(FOREIGN)) {
    const elided = (x) => name === 'French' && /^(?:[cdjlmnst]|qu)'/.test(x) && !EN.has(x);
    const n = w.filter((x) => set.has(x) || elided(x)).length;
    if (n > foreign) [language, foreign] = [name, n];
  }
  if (foreign > english) return `does not read as English (closest: ${language})`;
  if (foreign >= 3 && foreign * 2 > english) return `is partly not English (closest: ${language})`;
  if ((w.length >= 7 && english / w.length < 0.1) || (w.length >= 12 && english / w.length < 0.15)) {
    return 'does not read as English (almost none of the small words every English sentence has)';
  }
  return null;
}

/** Characters no English mail needs, each once. */
export function foreignCharacters(text) {
  return [...new Set(text)].filter((c) => !(c >= ' ' && c <= '~') && c !== '\r' && !MARKS.has(c));
}

/** Everything that is not English in `text`; empty means English. */
export function englishProblems(text) {
  const out = [];
  const odd = foreignCharacters(text);
  if (odd.length > 0) {
    const some = odd.slice(0, 5).map((c) => `${c} (U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`);
    out.push(`it has letters or marks that English does not use: ${some.join(', ')}${odd.length > 5 ? ` and ${odd.length - 5} more` : ''}`);
  }
  for (const s of sentences(text)) {
    const why = sentenceProblem(s);
    if (why) out.push(`"${s.length > 60 ? `${s.slice(0, 60)}...` : s}" ${why}`);
  }
  return out;
}
