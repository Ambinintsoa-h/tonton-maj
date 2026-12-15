/**
 * AUCUNE PERSONNE INVENTÉE : LES SIGNATURES D'AUTEUR QUE LE MODÈLE FABRIQUE.
 *
 * Constaté en production le 15/12/2026, en relisant un article de lot :
 *   « Article rédigé avec la relecture technique de Julien Marchetti, expert
 *     certifié en charpente bois, membre d'un bureau d'études structure. »
 * Cette personne n'existe pas. Tonton ne dispose d'AUCUNE donnée d'auteur : le
 * modèle l'a inventée pour répondre à une action de l'audit (« Ajouter un auteur
 * expert identifiable »), elle-même née de la grille QAT du skill
 * (« Transparency = auteur expert : Chercheur / Docteur / Expert certifié »).
 *
 * Ce n'était pas un accident isolé. Passé le même jour sur l'historique avec ce
 * module : 146 articles générés depuis août 2026, sur 29 sites, portent une
 * signature de ce type. Les noms tournent en boucle d'un site à
 * l'autre — « Camille Vasseur » est tour à tour experte RGE en rénovation
 * thermique et journaliste. Sur les articles dont l'original est conservé, le nom
 * n'y figurait jamais.
 *
 * Deux protections, parce qu'une consigne n'est pas une garantie :
 *   1. `consignePersonnes` — la règle, dite au modèle en fin de message ;
 *   2. `retirerSignaturesInventees` — le code retire ce qui passe quand même, à la
 *      fin de la génération, et le DIT (constat persisté, affiché en phase 2).
 * `signaturesInventees` LIT sans rien modifier : c'est la brique d'un contrôle à
 * la publication (articles générés avant ce correctif, texte édité à la main).
 * Elle n'est branchée nulle part pour l'instant.
 *
 * Module PUR et AUTONOME (aucun import), comme `consigneCibles.js`.
 *
 * ── CE QUI EST DÉTECTÉ, ET SURTOUT CE QUI NE L'EST PAS ───────────────────────
 * Une signature est une PHRASE qui s'ouvre par une formule d'attribution de
 * l'article lui-même. Les formes reconnues sont celles relevées en production.
 * La détection est volontairement ÉTROITE : retirer une phrase légitime serait
 * pire que laisser passer une signature. Trois niveaux d'exigence, du moins
 * ambigu au plus ambigu :
 *   • « Article rédigé par NOM » — l'objet est l'article lui-même. Il suffit que
 *     la phrase s'arrête au nom ou continue par une apposition (« , expert… »).
 *     « Cet article a été écrit par Victor Hugo en 1862 » n'est pas une signature.
 *   • « Ce guide a été relu par NOM », « Auteur : NOM » — peuvent parler d'un
 *     document tiers ou d'une fiche d'œuvre : un MÉTIER de la liste `ROLE` doit
 *     suivre le nom.
 *   • « Par NOM, … », « Rédigé par NOM, … », « Auteur : NOM, … » — sans objet,
 *     la phrase peut parler d'une œuvre (« Écrit par Jeph Loeb et dessiné par
 *     Jim Lee, Batman : Hush réunit… »). Elle n'est retenue que si elle est
 *     SEULE dans son bloc, éventuellement suivie d'une mention de date.
 * Jamais dans une citation, une légende, un tableau ; jamais une étiquette dans
 * une liste (« Auteur : … » y est une fiche technique).
 * Un nom déjà présent dans l'article d'origine ou dans la consigne de l'équipe
 * n'est pas inventé : la signature est gardée telle quelle.
 *
 * Hors périmètre, et dit comme tel :
 *   • un expert inventé CITÉ dans le corps (« selon Marc Durand, thermicien… ») :
 *     la consigne l'interdit, le code ne sait pas le distinguer d'une personne
 *     réelle venue d'une source ;
 *   • une signature inventée lors d'une MAJ précédente et déjà PUBLIÉE : elle est
 *     dans l'article d'origine, donc tenue pour vraie ;
 *   • les langues autres que le français et l'anglais.
 */

const LETTRE = 'A-Za-zÀ-ÖØ-öø-ÿ';
const MAJ = 'A-ZÀ-ÖØ-Ý';
const MIN = 'a-zà-öø-ÿ';
/** `\b` de JavaScript ignore les lettres accentuées (« rédigé » puis espace n'est pas une frontière). */
const FIN_MOT = `(?![${LETTRE}])`;

/**
 * Prénom Nom — SENSIBLE à la casse, c'est ce qui fait un nom. Groupe 1 : prénom
 * et nom ; groupe 2 : un troisième mot éventuel (« Claire Le Goff »). Un
 * déterminant en tête n'est pas un prénom : « La Rédaction » n'est personne.
 */
const CIVILITE = '(?:(?:Dr|Pr|Docteur|Professeur|Me|Mme|Mlle|M)\\.?\\s+)?';
const PAS_UN_PRENOM = '(?!(?:Le|La|Les|Un|Une|Des|Du|Notre|Nos|Votre|Vos|Ce|Cet|Cette|Ces|The|Our|An?|Your)\\s)';
const MOT_NOM = `[${MAJ}][${LETTRE}'’-]+`;
const NOM = `${CIVILITE}${PAS_UN_PRENOM}([${MAJ}][${MIN}][${LETTRE}'’-]*\\s+(?:(?:de|du|des|le|la|van|von)\\s+)?(?:d['’])?${MOT_NOM})(\\s+${MOT_NOM})?${FIN_MOT}`;

/** Verbes de RÉDACTION seulement : « réalisé », « signé », « publié » décrivent aussi des œuvres et des textes de loi. */
const PARTICIPE = `(?:co-?)?(?:r[ée]dig[ée]|[ée]crit|relu|v[ée]rifi[ée]|valid[ée]|r[ée]vis[ée]|supervis[ée])e?s?${FIN_MOT}`;
const PARTICIPE_INITIAL = `(?:R[ée]dig[ée]|Relu|V[ée]rifi[ée]|R[ée]vis[ée])e?s?${FIN_MOT}`;
const AUXILIAIRE = '(?:\\s+a\\s+[ée]t[ée]|\\s+est)?';
const MOT_MIN = `[${MIN}'’-]+`;
/** Ce qui relie le participe au nom : « par », « avec la relecture technique de », « sous la supervision de ». */
const LIAISON = `(?:par\\s+(?:(?:le|la)\\s+(?=(?:Dr|Pr|Docteur|Professeur)${FIN_MOT}))?|(?:en\\s+collaboration\\s+)?avec\\s+(?:(?:la|le|les)\\s+|l['’]\\s*)?(?:${MOT_MIN}\\s+){0,5}?(?:(?:de|du)\\s+|d['’]\\s*)?|sous\\s+(?:la|le)\\s+(?:${MOT_MIN}\\s+){1,4}?(?:(?:de|du)\\s+|d['’]\\s*))`;
const VERBE_EN = '(?:written|reviewed|fact-checked|edited|verified)';
const VERBE_EN_INITIAL = '(?:Written|Reviewed|Fact-checked|Edited|Verified)';

/** Un métier ou un titre : ce qui fait d'un « Par X, … » ou d'un « Auteur : X, … » une signature. */
const ROLE = /(?:expert|docteur|chercheu|ing[ée]nieur|sp[ée]cialis|consultant|certifi|dipl[ôo]m|professeur|architecte|artisan|journaliste|r[ée]dact(?:eur|rice)|technicien|conseill|formateur|formatrice|m[ée]decin|avocat|juriste|notaire|coach|paysagiste|charpentier|couvreur|plombier|[ée]lectricien|thermicien|acousticien|analyste|auditeu|v[ée]t[ée]rinaire|pharmacien|di[ée]t[ée]ticien|nutritionniste|naturopathe|kin[ée]sith[ée]rapeute|psychologue|engineer|researcher|specialist|writer|editor|phd)/i;
/** Fenêtre, après le nom, où le métier est cherché (« , experte RGE en rénovation »). */
const FENETRE_ROLE = 90;

/** Après le nom, une signature s'arrête ou continue par une apposition. « … Victor Hugo en 1862 » : ni l'un ni l'autre. */
const FIN_OU_APPOSITION = /^\s*(?:[.!…]*$|[,;(–—|-]|et\s|puis\s|and\s)/;
/** Sans objet (« Par X, … »), l'apposition doit en être une : un métier, ou une minuscule (« Par Victor Hugo, Les Misérables » n'en est pas). */
const APPOSITION_DE_PERSONNE = new RegExp(`^\\s*(?:[.!…]*$|,\\s*[${MIN}])`);

/**
 * Les formes. `exige` dit ce qui doit suivre le nom ; `seule` impose que le bloc
 * ne contienne rien d'autre ; `horsListe` écarte les `<li>` (fiches techniques).
 */
const FORMES = [
  { type: 'article', exige: 'apposition',
    ouverture: `^(?:[Cc]et\\s+)?[Aa]rticle${AUXILIAIRE}\\s+${PARTICIPE}(?:\\s+(?:et|puis)\\s+${PARTICIPE})?\\s+${LIAISON}` },
  { type: 'article', exige: 'apposition',
    ouverture: `^(?:This\\s+)?(?:[Aa]rticle|[Pp]ost)\\s+(?:was\\s+|is\\s+|has\\s+been\\s+)?${VERBE_EN}(?:\\s+and\\s+${VERBE_EN})?\\s+by\\s+` },
  { type: 'article', exige: 'role',
    ouverture: `^(?:[Cc]e(?:tte)?\\s+)?(?:[Gg]uide|[Dd]ossier|[Cc]omparatif|[Cc]ontenu|[Tt]utoriel|[Pp]age|[Ff]iche)${AUXILIAIRE}\\s+${PARTICIPE}(?:\\s+(?:et|puis)\\s+${PARTICIPE})?\\s+${LIAISON}` },
  { type: 'article', exige: 'role',
    ouverture: `^(?:[Cc]et\\s+)?[Aa]rticle\\s+(?:s['’]appuie|repose)\\s+sur\\s+(?:(?:la|le|les)\\s+|l['’]\\s*)(?:${MOT_MIN}\\s+){1,4}?(?:(?:de|du)\\s+|d['’]\\s*)` },
  { type: 'etiquette', exige: 'role', seule: true, horsListe: true,
    ouverture: '^(?:Auteure?|Autrice|R[ée]dact(?:eur|rice)|Relect(?:eur|rice)|Relecture|V[ée]rification|Author|Reviewer)\\s*:\\s*' },
  { type: 'par', exige: 'personne', seule: true,
    ouverture: `^(?:${PARTICIPE_INITIAL}(?:\\s+et\\s+${PARTICIPE})?\\s+par|Par)\\s+` },
  { type: 'par', exige: 'personne', seule: true,
    ouverture: `^(?:(?:Medically\\s+)?${VERBE_EN_INITIAL}(?:\\s+and\\s+${VERBE_EN})?\\s+by|By)\\s+` },
].map((f) => ({ ...f, re: new RegExp(`${f.ouverture}${NOM}`) }));

/**
 * Relecture ANONYME par un « expert » : pas de nom, mais la même invention
 * (« Cet article a été relu par une experte en droit des successions »).
 * Seulement derrière un objet (article, guide…), et seulement avec un titre :
 * « par la rédaction » ou « par notre équipe » ne prétendent rien.
 */
const ANONYME = new RegExp(`^(?:[Cc]e(?:t|tte)?\\s+)?(?:[Aa]rticle|[Gg]uide|[Dd]ossier|[Cc]omparatif|[Cc]ontenu|[Tt]utoriel)${AUXILIAIRE}\\s+${PARTICIPE}(?:\\s+(?:et|puis)\\s+${PARTICIPE})?\\s+par\\s+((?:un|une|notre|nos|des|deux|trois)\\s+[^.!?]{0,70})`);
const TITRE = /(?:expert|docteur|chercheu|ing[ée]nieur|sp[ée]cialiste|certifi|dipl[ôo]m|professeur|m[ée]decin|avocat|juriste|notaire|architecte|engineer|researcher|specialist|phd)/i;

/**
 * « Dernière mise à jour : 15 décembre 2026. », « Article publié le 30 novembre
 * 2026. » — ce qui accompagne une signature dans son bloc. Relevé en production :
 * 40 signatures « Par X, … » sur 56 étaient suivies d'une telle phrase.
 */
const DATE_SEULE = new RegExp(`^(?:(?:cet\\s+)?article\\s+)?(?:derni[èe]re\\s+)?(?:mise?s?\\s+[àa]\\s+jour|publi[ée]e?|cr[ée][ée]e?|actualis[ée]e?|modifi[ée]e?|r[ée]vis[ée]e?|v[ée]rifi[ée]e?|last\\s+updated|updated|published)${FIN_MOT}[^.!?]{0,90}[.!?…]*$`, 'i');

/**
 * Une phrase est-elle une signature ? Rend ce qu'elle attribue, ou null.
 * `seule` et `horsListe` sont des conditions que seul l'appelant peut vérifier
 * (elles portent sur le bloc) : voir `signaturesDuBloc`.
 * @returns {{nom:string|null, type:'article'|'etiquette'|'par'|'anonyme', seule?:boolean, horsListe?:boolean}|null}
 */
export const lireSignature = (phrase = '') => {
  const p = String(phrase).replace(/\s+/g, ' ').trim();
  for (const forme of FORMES) {
    const m = p.match(forme.re);
    if (!m) continue;
    const suite = p.slice(m[0].length);
    const role = ROLE.test(suite.slice(0, FENETRE_ROLE));
    const retenue = forme.exige === 'role' ? role
      : forme.exige === 'personne' ? (role || APPOSITION_DE_PERSONNE.test(suite))
        : FIN_OU_APPOSITION.test(suite);
    if (!retenue) continue;
    return {
      nom: `${m[1]}${m[2] || ''}`.replace(/\s+/g, ' '),
      base: m[1].replace(/\s+/g, ' '),
      type: forme.type,
      ...(forme.seule ? { seule: true } : {}),
      ...(forme.horsListe ? { horsListe: true } : {}),
    };
  }
  const anonyme = p.match(ANONYME);
  if (anonyme && TITRE.test(anonyme[1])) return { nom: null, base: null, type: 'anonyme' };
  return null;
};

const sansAccents = (s = '') => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Comparaison de noms et de phrases : casse, accents, apostrophes et espaces ignorés. */
const normaliser = (s = '') => ` ${sansAccents(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

const racine = (html) => {
  if (!html || typeof document === 'undefined') return null;
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
};

/** Le texte d'un bloc, et les positions de ses `<br>` : un saut de ligne sépare comme un point. */
const lireTexte = (el) => {
  let brut = '';
  const coupures = [];
  const visiter = (noeud) => {
    noeud.childNodes.forEach((n) => {
      if (n.nodeType === 3) brut += n.data;
      else if (n.nodeType === 1) {
        if (n.tagName === 'BR') coupures.push(brut.length);
        else visiter(n);
      }
    });
  };
  visiter(el);
  return { brut, coupures };
};

/** « Dr. », « M. » : le point ne finit pas la phrase, et il précède justement un nom. */
const ABREVIATION = /(?:^|[\s(])(?:Dr|Pr|M|Mme|Mlle|Me)\.$/;

/** Les phrases d'un bloc AVEC leurs positions dans le texte brut — c'est ce qui permet de n'en retirer qu'une. */
const phrasesDe = ({ brut, coupures }) => {
  const bornes = new Set(coupures);
  const fin = /[.!?…]+\s+/g;
  let m;
  while ((m = fin.exec(brut))) {
    if (ABREVIATION.test(brut.slice(Math.max(0, m.index - 6), m.index + 1))) continue;
    bornes.add(m.index + m[0].length);
  }
  const points = [...bornes].filter((b) => b > 0 && b < brut.length).sort((a, b) => a - b);
  const out = [];
  let debut = 0;
  [...points, brut.length].forEach((b) => {
    const texte = brut.slice(debut, b).replace(/\s+/g, ' ').trim();
    if (texte) out.push({ debut, fin: b, texte });
    debut = b;
  });
  return out;
};

const BLOCS = 'p, li, div, address, footer, small, aside, section, header';
const ENFANT_BLOC = 'p, div, ul, ol, table, h1, h2, h3, h4, h5, h6, figure, blockquote, details, section, aside';
/** Citations, légendes, tableaux, et le texte barré d'un diff en attente : jamais lus. */
const HORS_CHAMP = 'blockquote, figure, table, pre, del, .deleted-content';
/** Un bloc qui porte l'un de ces éléments n'est jamais modifié par le code (règles 8 et 9). */
const INTOUCHABLE = 'a, img, iframe, video, picture';

/** Les signatures d'un bloc, conditions de bloc comprises (`seule`, `horsListe`). */
const signaturesDuBloc = (el) => {
  const phrases = phrasesDe(lireTexte(el));
  const lues = phrases.map((ph) => lireSignature(ph.texte));
  if (!lues.some(Boolean)) return [];
  const estDate = phrases.map((ph) => DATE_SEULE.test(ph.texte));
  // « Seule » : le bloc ne contient que des signatures et des dates — ou bien la
  // signature OUVRE le bloc et sa date la suit (relevé : un appel à devis injecté
  // par le site à la suite, dans le même paragraphe).
  const blocDeSignature = phrases.every((ph, i) => lues[i] || estDate[i]);
  const seuleOk = (i) => blocDeSignature || (i === 0 && estDate[1]);
  const enListe = el.tagName === 'LI';
  return phrases
    .map((ph, i) => ({ ...ph, signature: lues[i], i }))
    .filter(({ signature, i }) => signature
      && !(signature.seule && !seuleOk(i))
      && !(signature.horsListe && enListe));
};

const blocsDe = (root) => [...root.querySelectorAll(BLOCS)]
  .filter((el) => !el.querySelector(ENFANT_BLOC) && !el.closest(HORS_CHAMP));

/** Toutes les chaînes d'une valeur quelconque (texte, liste, objet de skill) : `autres` accepte les trois. */
const chainesDe = (v, out = []) => {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => chainesDe(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => chainesDe(x, out));
  return out;
};

/**
 * Ce qui est CONNU : l'article d'origine et ce que l'équipe a écrit (consigne,
 * skills, base de connaissances — c'est là qu'un site déclare son vrai auteur). Une
 * signature qui nomme une personne déjà là n'est pas inventée. Une relecture
 * anonyme est tenue pour connue dès que l'article d'origine en revendiquait
 * déjà une : la refonte l'a reformulée, elle ne l'a pas inventée.
 */
const connaissances = ({ source = '', autres = [] } = {}) => {
  const origine = racine(source);
  const textes = [origine ? origine.textContent : '', ...chainesDe(autres)].map(normaliser);
  const contient = (s) => { const cle = normaliser(s); return cle.trim() && textes.some((t) => t.includes(cle)); };
  let anonymeDOrigine = null;
  return ({ signature, texte }) => {
    if (signature.nom) return contient(signature.nom) || contient(signature.base);
    if (contient(texte)) return true;
    if (anonymeDOrigine === null) {
      anonymeDOrigine = !!origine && blocsDe(origine)
        .some((el) => signaturesDuBloc(el).some((s) => s.signature.type === 'anonyme'));
    }
    return anonymeDOrigine;
  };
};

/**
 * Les signatures d'un texte que rien ne permet de tenir pour vraies : la personne
 * n'est ni dans l'article d'origine, ni dans la consigne. Sans article d'origine
 * (article de lot : il n'est pas enregistré), TOUTE signature est rendue : à
 * l'appelant de faire confirmer plutôt que de laisser passer.
 * @returns {Array<{nom:string|null, type:string, phrase:string}>}
 */
export const signaturesInventees = (html, connu = {}) => {
  const root = racine(html);
  if (!root) return [];
  const estConnue = connaissances(connu);
  return blocsDe(root).flatMap((el) => signaturesDuBloc(el)
    .filter((s) => !estConnue(s))
    .map((s) => ({ nom: s.signature.nom, type: s.signature.type, phrase: s.texte })));
};

/** Retire du bloc les caractères [debut, fin) de son texte, sans toucher au balisage du reste. */
const supprimerPlage = (el, debut, fin) => {
  let pos = 0;
  const visiter = (noeud) => {
    noeud.childNodes.forEach((n) => {
      if (n.nodeType === 3) {
        const a = pos;
        pos += n.data.length;
        if (pos <= debut || a >= fin) return;
        n.data = n.data.slice(0, Math.max(0, debut - a)) + n.data.slice(Math.min(n.data.length, fin - a));
      } else if (n.nodeType === 1) visiter(n);
    });
  };
  visiter(el);
};

/** Après un retrait : balises de mise en forme vidées, `<br>` et blancs laissés en tête. */
const nettoyer = (el) => {
  [...el.querySelectorAll('*')].reverse().forEach((n) => {
    if (n.tagName !== 'BR' && !n.textContent.trim() && !n.querySelector('br')) n.remove();
  });
  const premier = () => {
    let n = el;
    while (n.firstChild && n.firstChild.nodeType === 1 && n.firstChild.tagName !== 'BR') n = n.firstChild;
    return n.firstChild;
  };
  for (let n = premier(); n; n = premier()) {
    if (n.nodeType === 1) { n.remove(); continue; }          // <br> de tête
    if (n.nodeType === 3 && !n.data.trim()) { n.remove(); continue; }
    if (n.nodeType === 3) n.data = n.data.replace(/^\s+/, '');
    break;
  }
};

/**
 * Retire du texte généré les signatures inventées. DÉTERMINISTE, sans appel IA.
 *
 * Seule la PHRASE de signature part : « Dernière mise à jour : 15 décembre 2026 »,
 * dans le même paragraphe, reste, avec sa mise en forme. Un bloc vidé disparaît,
 * ainsi que l'enveloppe qu'il laisse vide. Un bloc qui porte un lien ou un média
 * n'est jamais touché — le code ne supprime pas de lien (règles 8 et 9) : la
 * signature est alors SIGNALÉE au rédacteur, qui tranche. Sans rien à retirer, le
 * HTML est rendu à l'octet près.
 *
 * @returns {{html:string, retirees:Array<{nom:string|null, phrase:string}>,
 *            signalees:Array<{nom:string|null, phrase:string}>}}
 */
export const retirerSignaturesInventees = (html, connu = {}) => {
  const rien = { html, retirees: [], signalees: [] };
  const root = racine(html);
  if (!root) return rien;
  const estConnue = connaissances(connu);
  const retirees = [];
  const signalees = [];

  blocsDe(root).forEach((el) => {
    const inventees = signaturesDuBloc(el).filter((s) => !estConnue(s));
    if (!inventees.length) return;
    const constat = inventees.map((s) => ({ nom: s.signature.nom, phrase: s.texte }));
    if (el.querySelector(INTOUCHABLE)) { signalees.push(...constat); return; }
    retirees.push(...constat);
    // De la dernière à la première : les positions des précédentes restent justes.
    [...inventees].reverse().forEach((s) => supprimerPlage(el, s.debut, s.fin));
    if (el.textContent.trim()) { nettoyer(el); return; }
    // Bloc vidé : on le retire, puis toute enveloppe qu'il laisse sans texte ni média.
    let parent = el.parentElement;
    el.remove();
    while (parent && parent !== root && !parent.textContent.trim()
      && !parent.querySelector('img, iframe, video, picture, table, hr')) {
      const suivant = parent.parentElement;
      parent.remove();
      parent = suivant;
    }
  });

  if (!retirees.length && !signalees.length) return rien;
  return { html: retirees.length ? root.innerHTML : html, retirees, signalees };
};

/**
 * La règle, dite au modèle À LA FIN du message utilisateur — là où une règle est
 * lue (règle 13 : la même phrase, au milieu du prompt système, ne l'était pas).
 * Elle prime sur l'audit : c'est lui qui réclame « un auteur expert identifiable ».
 */
export const consignePersonnes = () => `

## ═══ AUCUNE PERSONNE INVENTÉE — prime sur l'audit et sur toute directive ═══
Tu ne disposes d'AUCUNE donnée sur l'auteur, les relecteurs ou les experts du site.
N'écris donc aucune signature — « Article rédigé par… », « Relu par… », « Par X,
expert… », « Auteur : … » — qu'elle nomme quelqu'un ou non (« relu par un expert
certifié »). N'attribue à personne un nom, un titre, un diplôme ou une
certification qui ne figure pas déjà dans l'article d'origine, dans la consigne de
l'équipe ou dans les sources fournies.
Si l'audit ou une directive demande d'ajouter un auteur, un expert ou une
signature : ne l'écris pas, et dis-le dans notes_redaction (« signature d'auteur
à renseigner par la rédaction »). Une signature DÉJÀ présente dans l'article
d'origine se reproduit telle quelle.
Le code retire toute signature qui nomme une personne absente de l'article d'origine.`;
