/**
 * PASSE DE RÉÉCRITURE CIBLÉE — quand une refonte recalque le texte d'origine.
 *
 * Mesuré en production le 15/12/2026, sur un lot de 15 refontes :
 *   • 8 articles jamais refondus par Tonton : 0 à 9 % de phrases reprises dès le
 *     premier essai — rien à faire ;
 *   • 7 articles DÉJÀ refondus par Tonton : 37 à 69 % au premier essai, encore 25
 *     à 47 % après une ou deux reprises complètes. Un seul sur sept sous le seuil.
 *   • l'article « fermette », refondu trois jours plus tôt : 78 %, puis 66 % après
 *     deux reprises.
 * Quand le modèle relit sa propre prose, il la réécrit presque à l'identique :
 *   « La charpente fermette industrielle accélère la pose mais limite
 *     l'aménagement des combles, faute d'entrait haut. »
 *   → « La fermette industrielle accélère la pose mais bride souvent
 *     l'aménagement des combles, faute d'entrait haut. »
 * Relancer TOUTE la génération lui redonne le même texte à relire : le chiffre
 * baisse, presque jamais assez, et chaque reprise coûte une génération entière.
 *
 * Même remède que la passe de gras (règle 10) : UNE PASSE, UNE TÂCHE.
 *   • le CODE choisit les paragraphes — ceux qui portent une phrase calquée,
 *     d'après la mesure même du constat (`reprisesDuCorps`) ;
 *   • l'IA ne réécrit QUE ceux-là, en texte nu ;
 *   • le CODE vérifie chaque paragraphe rendu, puis le pose ou le refuse.
 *
 * ── CE QUE LE CODE GARANTIT, QUOI QUE RENDE LE MODÈLE ────────────────────────
 *   • LIENS (règles 8 et 9) : le modèle ne voit jamais une balise. Chaque lien
 *     est un jeton `[[n|ancre]]` ; le code remet la balise D'ORIGINE, attributs
 *     compris. Un jeton manquant ou en double : paragraphe refusé. Après la
 *     passe, la liste des liens de l'article doit être identique, sinon TOUT est
 *     rejeté (`invariantsTenus`).
 *   • FAITS : les chiffres du paragraphe doivent se retrouver à l'identique, et
 *     aucun chiffre nouveau. Les noms propres et sigles restent ; aucun nom
 *     propre absent de l'article n'entre (règle 14 : aucune personne inventée).
 *   • MOT-CLÉ : présent avant, présent après.
 *   • CASSE DES ANCRES : une ancre à majuscule qui ouvrait une phrase en ouvre
 *     encore une, une ancre à minuscule ne passe pas en tête (voir `casseRompue`).
 *   • MIEUX, ou rien : un paragraphe n'est posé que s'il compte MOINS de phrases
 *     calquées qu'avant. Sinon l'ancien reste.
 * Jamais touchés : chapô (paragraphe entièrement en gras ou en italique),
 * paragraphes à citation, à image, à saut de ligne, à exposant ; tableaux, FAQ,
 * légendes et blocs de citation ne sont de toute façon pas mesurés.
 * Le gras intérieur d'un paragraphe réécrit est perdu : la passe de gras, qui
 * tourne après, le repose.
 *
 * Module PUR (aucun appel réseau) : l'appel IA vit dans `agentReecriture.js`.
 */
import {
  reprisesDuCorps, CITATION, SEUIL_PHRASE_REPRISE, SEUIL_PART_PHRASES_REPRISES,
} from './consigneCibles';
import { MOTS_MAX_PHRASE } from './stylePatterns';

/** Deux tours au plus : le second ne reprend que ce que le premier a laissé. */
export const MAX_TOURS_REECRITURE = 2;
/** Paragraphes soumis par appel. Au-delà, la réponse approcherait le plafond de sortie. */
export const MAX_PARAGRAPHES_PAR_APPEL = 60;
/** Longueur du paragraphe rendu, en mots, rapportée à l'ancien. */
const LONGUEUR_MIN = 0.6;
const LONGUEUR_MAX = 1.6;

/** Un bloc qui porte l'un de ces éléments n'est pas réécrit : le texte nu les perdrait. */
const INELIGIBLE = 'img, iframe, video, picture, br, sup, sub, code, input, button, table, ul, ol';
const JETON = /\[\[(\d+)\|[^\]]*\]\]/g;

const norm = (s = '') => String(s).replace(/\s+/g, ' ').trim();
const sansAccents = (s = '') => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Minuscules, sans accents ni ponctuation : pour comparer des mots, pas des graphies. */
const mots = (s = '') => sansAccents(s).toLowerCase().replace(/[’'`]/g, ' ')
  .replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(Boolean);

/** Le texte d'un bloc, ses liens remplacés par des jetons `[[n|ancre]]`. */
const versTexte = (el) => {
  const liens = [];
  const lire = (noeud) => [...noeud.childNodes].map((n) => {
    if (n.nodeType === 3) return n.data;
    if (n.nodeType !== 1) return '';
    if (n.tagName === 'A') {
      liens.push({ html: n.outerHTML, ancre: norm(n.textContent) });
      return `[[${liens.length}|${norm(n.textContent)}]]`;
    }
    return lire(n);
  }).join('');
  return { texte: norm(lire(el)), liens };
};

/** Le même texte, jetons retirés (`''`) ou rendus à leur ancre (`'ancre'`). */
const sansJetons = (texte, liens, mode) => texte
  .replace(JETON, (_, n) => (mode === 'ancre' && liens[n - 1] ? liens[n - 1].ancre : ' '));

/** Le jeton n° n ouvre-t-il une phrase ? Début du texte, ou juste après une ponctuation forte. */
const ouvreUnePhrase = (texte, n) => {
  const i = texte.indexOf(`[[${n}|`);
  if (i < 0) return false;
  const avant = texte.slice(0, i).trim();
  return !avant || /[.!?…:]$/.test(avant);
};
const MAJUSCULE_DE_PHRASE = /^[A-ZÀ-ÖØ-Ý][a-zà-öø-ÿ]/;
const MINUSCULE = /^[a-zà-öø-ÿ]/;

export const PLACE_TETE = 'tete';
export const PLACE_INTERIEUR = 'interieur';

/**
 * LA PLACE QUE CHAQUE LIEN D'UN PARAGRAPHE DOIT GARDER — la règle de `casseRompue`,
 * lue À L'AVANCE pour être DITE au modèle, lien par lien (21/12/2026).
 *
 * Mesuré en production : la règle générale figurait déjà dans le prompt (« un jeton
 * dont l'ancre commence par une majuscule reste en tête de phrase… »), et le motif
 * « ancre » a pourtant fait refuser 16 paragraphes sur 60 le 15/12, puis 18 sur 60
 * le 17/12, sur le même article — presque autant que « encore trop proche ». Une
 * règle générale, que le modèle doit appliquer lui-même à chaque jeton, face à la
 * règle 1 qui lui demande de changer le sujet et l'ordre des idées : c'est la
 * règle 1 qui gagne. Et la phrase était inexacte — une ancre à majuscule placée au
 * MILIEU d'une phrase (un nom propre) n'est tenue à rien.
 *
 * Même leçon que la règle 13 du projet : ce qu'on dit au modèle doit être EXACTEMENT
 * ce que le code vérifie. Une seule source pour les deux : `casseRompue` lit cette
 * liste, `promptReecriture` l'écrit sous chaque paragraphe.
 *
 * @returns {Array<{n:number, ancre:string, place:'tete'|'interieur'}>} les seuls
 *   liens tenus à une place ; un lien absent de la liste se place librement.
 */
export const placesImposees = (it) => it.liens.map((l, i) => {
  const ouvre = ouvreUnePhrase(it.texte, i + 1);
  if (MAJUSCULE_DE_PHRASE.test(l.ancre) && ouvre) return { n: i + 1, ancre: l.ancre, place: PLACE_TETE };
  if (MINUSCULE.test(l.ancre) && !ouvre) return { n: i + 1, ancre: l.ancre, place: PLACE_INTERIEUR };
  return null;
}).filter(Boolean);

/**
 * UNE ANCRE GARDE SA CASSE, DONC SA PLACE DANS LA PHRASE. Relevé au premier lot
 * en production (15/12/2026, article « fermette ») : trois liens dont l'ancre
 * ouvrait une phrase ont été replacés au milieu — « font le charme de La fermette
 * industrielle », « comment juger Les avantages et inconvénients… ». Le code remet
 * l'ancre À L'IDENTIQUE (règle 9) : il ne peut pas lui retirer sa majuscule, il
 * refuse donc le paragraphe. Même chose dans l'autre sens : une ancre à minuscule
 * placée en tête ferait commencer la phrase par une minuscule.
 */
const casseRompue = (it, texte) => placesImposees(it).some(({ n, place }) => {
  const ouvre = ouvreUnePhrase(texte, n);
  return place === PLACE_TETE ? !ouvre : ouvre;
});

const NOMBRE = /\d+(?:[.,]\d+)*/g;
const nombresDe = (texte) => (String(texte).match(NOMBRE) || []).map((x) => x.replace(/,/g, '.')).sort();

/**
 * Noms propres et sigles d'un texte : mots à majuscule HORS début de phrase, et
 * tout mot en capitales ou portant un chiffre. Le premier mot d'une phrase prend
 * une majuscule sans être un nom : il n'est retenu que s'il est en capitales.
 */
const nomsPropresDe = (texte) => {
  const out = new Set();
  String(texte).split(/[.!?…:]+\s+/).forEach((phrase) => {
    phrase.split(/[\s,;()«»"“”/]+/).filter(Boolean).forEach((brut, i) => {
      const mot = brut.replace(/^[’'`-]+|[’'`.-]+$/g, '').replace(/^(?:[ldjnmtscLDJNMTSC]|qu|Qu)[’']/, '');
      if (mot.length < 2 || !/^[A-ZÀ-ÖØ-Ý]/.test(mot)) return;
      const sigle = /^[A-ZÀ-ÖØ-Ý0-9-]{2,}$/.test(mot) || /\d/.test(mot);
      if (i === 0 && !sigle) return;
      mots(mot).forEach((m) => out.add(m));
    });
  });
  return out;
};

const tout = (html) => {
  if (!html || typeof document === 'undefined') return '';
  const d = document.createElement('div');
  d.innerHTML = html;
  return d.textContent || '';
};

/**
 * Choisit les paragraphes à réécrire.
 * @returns {null | {
 *   root: Element,
 *   mesure: {phrases:number, reprises:number, part:number},
 *   items: Array<{id:number, el:Element, texte:string, liens:Array, paires:Array, calquees:number}>,
 *   ecartes: number,          // paragraphes calqués que la passe ne peut pas toucher
 *   juger: Function, vocabulaire: Set<string>, motCle: string,
 * }} null quand la mesure ne peut pas conclure (texte trop court).
 */
export const preparerReecriture = (originalHtml, html, { motCle = '' } = {}) => {
  const lu = reprisesDuCorps(originalHtml, html);
  if (!lu) return null;
  const parBloc = new Map();
  lu.reprises.forEach((r) => {
    if (!r.el) return;
    if (!parBloc.has(r.el)) parBloc.set(r.el, []);
    parBloc.get(r.el).push({ avant: r.avant, apres: r.apres });
  });

  const items = [];
  let ecartes = 0;
  // Ordre du document : c'est celui dans lequel le rédacteur relira.
  [...lu.root.querySelectorAll('p, li')].forEach((el) => {
    const paires = parBloc.get(el);
    if (!paires) return;
    const seul = el.children.length === 1 ? el.firstElementChild : null;
    const chapo = !!seul && /^(STRONG|EM|B|I)$/.test(seul.tagName) && norm(seul.textContent) === norm(el.textContent);
    const { texte, liens } = versTexte(el);
    const ancreIllisible = liens.some((l) => /[[\]|]/.test(l.ancre));
    if (chapo || ancreIllisible || el.querySelector(INELIGIBLE) || CITATION.test(norm(el.textContent))) {
      ecartes += 1;
      return;
    }
    items.push({ id: items.length + 1, el, texte, liens, paires, calquees: paires.length });
  });

  return {
    root: lu.root,
    mesure: { phrases: lu.phrases, reprises: lu.reprises.length, part: lu.reprises.length / lu.phrases },
    items,
    ecartes,
    juger: lu.juger,
    vocabulaire: new Set([...mots(lu.root.textContent), ...mots(tout(originalHtml))]),
    motCle: norm(motCle),
  };
};

/**
 * Le prompt de la passe. La règle 1 est celle de la mesure, chiffre compris : une
 * règle plus vague que le contrôle est une règle contournée (règle 13).
 * `motifs` : pour un second tour, ce qui a fait refuser un paragraphe au premier.
 */
export const promptReecriture = (items, { motCle = '', motifs = {} } = {}) => {
  const moitie = Math.round(SEUIL_PHRASE_REPRISE * 100);
  const blocs = items.map((it) => {
    const modeles = [...new Set(it.paires.map((p) => p.avant))];
    const refus = motifs[it.texte] ? `\nRefusé au tour précédent : ${motifs[it.texte]}.` : '';
    // La place de chaque lien tenu à une place, DITE sous le paragraphe : c'est la
    // liste même que `casseRompue` vérifie (voir `placesImposees`).
    const places = placesImposees(it);
    const lignePlaces = places.length ? `\nPlace des liens :\n${places.map((pl) => (pl.place === PLACE_TETE
      ? `- [[${pl.n}|${pl.ancre}]] : PREMIER MOT d'une phrase.`
      : `- [[${pl.n}|${pl.ancre}]] : À L'INTÉRIEUR d'une phrase, jamais en premier mot.`)).join('\n')}` : '';
    return `### PARAGRAPHE ${it.id}${refus}
Texte actuel :
${it.texte}${lignePlaces}
Phrases de l'article d'origine dont il reste trop proche :
${modeles.map((m) => `- ${m}`).join('\n')}`;
  }).join('\n\n');

  return `Les ${items.length} paragraphes ci-dessous sortent d'une refonte d'article. Ils reprennent presque mot pour mot des phrases de l'article d'origine : même construction, deux ou trois synonymes. Réécris chacun d'eux.

## CE QUE LE CODE VÉRIFIE — un paragraphe qui manque une règle est refusé, l'ancien reste
1. CONSTRUCTION NEUVE. Une phrase qui partage ${moitie} % de ses mots avec l'une des phrases d'origine citées sous le paragraphe est refusée. Remplacer quelques mots ne suffit pas : change le sujet, l'ordre des idées, le verbe ; coupe une phrase en deux, ou fonds-en deux en une.
2. MÊMES FAITS, RIEN DE PLUS. Tous les chiffres du paragraphe, écrits en chiffres, à l'identique. Tous les noms propres et les sigles. Aucun fait, aucun chiffre, aucun nom, aucune personne nouvelle.
3. LIENS. Un jeton [[n|ancre]] est un lien : recopie-le tel quel, une seule fois, et garde les jetons d'un paragraphe dans leur ordre. L'ancre ne change pas, pas même sa première lettre : c'est elle qui fixe la place du jeton. Quand un paragraphe porte une ligne « Place des liens », elle dit pour chaque jeton concerné s'il doit être le PREMIER MOT d'une phrase (début du paragraphe, ou juste après un point) ou rester À L'INTÉRIEUR d'une phrase. Respecte-la à la lettre : un jeton « premier mot » peut ouvrir une autre phrase que celle d'origine, jamais se retrouver derrière un autre mot. Réécris alors la suite de sa phrase, pas son début. Un jeton absent de cette ligne se place librement. N'en ajoute aucun, n'écris aucune adresse web.${motCle ? `
4. MOT-CLÉ. Quand le paragraphe contient « ${norm(motCle)} », garde l'expression telle quelle.` : ''}
5. LONGUEUR comparable à celle du texte actuel. Aucune phrase de plus de ${MOTS_MAX_PHRASE} mots.
6. TEXTE NU : ni HTML, ni Markdown. Même langue que le paragraphe.

## RÉPONSE
Uniquement ce JSON, un objet par paragraphe, avec son numéro :
{"paragraphes":[{"id":1,"texte":"…"}]}

${blocs}`;
};

/**
 * LA TAILLE D'UN TOUR, AVANT DE LE PAYER (21/12/2026) : caractères envoyés, et
 * caractères attendus en retour (chaque paragraphe revient à une longueur
 * comparable, dans un objet JSON). Sert au plafond de coût d'un article
 * (`budgetArticle.js`) : un tour ne part que si le budget le couvre.
 */
const SURCOUT_JSON_PAR_PARAGRAPHE = 30;
export const tailleDuTour = (prompt, items) => ({
  carsEntree: String(prompt || '').length,
  carsSortie: (items || []).reduce((n, it) => n + Math.ceil(it.texte.length * 1.1) + SURCOUT_JSON_PAR_PARAGRAPHE, 0),
});

/** La réponse du modèle, ramenée à une liste `{id, texte}` — ou `[]` si elle n'en porte pas. */
export const lirePropositions = (brut) => {
  const liste = Array.isArray(brut) ? brut : (brut && Array.isArray(brut.paragraphes) ? brut.paragraphes : []);
  return liste
    .map((p) => ({ id: Number(p && p.id), texte: norm(p && typeof p.texte === 'string' ? p.texte : '') }))
    .filter((p) => Number.isInteger(p.id) && p.texte);
};

/** Motifs de refus, dans les mots montrés au rédacteur et redonnés au modèle. */
export const MOTIFS = {
  html: 'balise HTML ou Markdown dans le texte',
  liens: 'un lien manque, est en double, a été ajouté ou déplacé avant un autre',
  ancre: 'un lien n\'est plus à sa place dans la phrase (premier mot, ou à l\'intérieur) : son ancre garde sa majuscule ou sa minuscule',
  url: 'adresse web écrite dans le texte',
  chiffres: 'chiffres modifiés, ajoutés ou retirés',
  noms: 'nom propre ou sigle retiré',
  nouveau: 'nom propre absent de l\'article',
  motcle: 'mot-clé cible retiré',
  longueur: 'longueur trop différente',
  calque: 'phrases encore trop proches de l\'original',
};

/** Vérifie UN paragraphe rendu. Rend le motif de refus, ou null s'il peut être posé. */
const refus = (it, texte, prep) => {
  if (/<\/?[a-z][^>]*>/i.test(texte) || /(?:^|\s)(?:\*\*|__|#{1,6}\s)/.test(texte)) return 'html';
  // Même liste ET même ordre : l'ordre des liens de l'article ne bouge pas (`invariantsTenus`).
  const vus = [...texte.matchAll(JETON)].map((m) => Number(m[1]));
  if (vus.length !== it.liens.length || vus.some((n, i) => n !== i + 1)) return 'liens';
  // Un crochet double qui n'est pas un jeton reconnu : jeton abîmé, il sortirait tel quel.
  if (/\[\[|\]\]/.test(texte.replace(JETON, ''))) return 'liens';
  if (casseRompue(it, texte)) return 'ancre';
  const nu = sansJetons(texte, it.liens, '');
  const nuAvant = sansJetons(it.texte, it.liens, '');
  if (/https?:\/\/|www\./i.test(nu)) return 'url';
  if (nombresDe(nu).join('|') !== nombresDe(nuAvant).join('|')) return 'chiffres';
  const lisible = sansJetons(texte, it.liens, 'ancre');
  const lisibleAvant = sansJetons(it.texte, it.liens, 'ancre');
  const motsRendus = new Set(mots(lisible));
  if ([...nomsPropresDe(nuAvant)].some((n) => !motsRendus.has(n))) return 'noms';
  if ([...nomsPropresDe(nu)].some((n) => !prep.vocabulaire.has(n))) return 'nouveau';
  const cle = mots(prep.motCle).join(' ');
  if (cle && ` ${mots(lisibleAvant).join(' ')} `.includes(` ${cle} `)
    && !` ${mots(lisible).join(' ')} `.includes(` ${cle} `)) return 'motcle';
  const rapport = mots(lisible).length / Math.max(1, mots(lisibleAvant).length);
  if (rapport < LONGUEUR_MIN || rapport > LONGUEUR_MAX) return 'longueur';
  // MIEUX, ou rien : la même mesure que le constat, sur ce seul paragraphe.
  if (prep.juger(lisible).length >= it.calquees) return 'calque';
  return null;
};

const echapper = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Pose les paragraphes rendus qui passent toutes les vérifications. Modifie
 * `prep.root`. Un paragraphe absent de la réponse, ou refusé, garde son texte.
 * @returns {{appliques:number[], rejetes:Array<{id:number, motif:string, texte:string}>}}
 */
export const appliquerReecriture = (prep, propositions = []) => {
  const parId = new Map(prep.items.map((it) => [it.id, it]));
  const appliques = [];
  const rejetes = [];
  const faits = new Set();
  propositions.forEach(({ id, texte }) => {
    const it = parId.get(id);
    if (!it || faits.has(id)) return;          // numéro inconnu, ou rendu deux fois
    faits.add(id);
    const motif = refus(it, texte, prep);
    if (motif) { rejetes.push({ id, motif, texte: it.texte }); return; }
    it.el.innerHTML = echapper(texte).replace(JETON, (_, n) => it.liens[n - 1].html);
    appliques.push(id);
  });
  return { appliques, rejetes };
};

/** Liens, médias et titres d'un HTML, dans l'ordre : ce que la passe ne doit JAMAIS changer. */
const empreinte = (html) => {
  if (typeof document === 'undefined') return '';
  const d = document.createElement('div');
  d.innerHTML = html || '';
  return [...d.querySelectorAll('a, img, iframe, video, table, h1, h2, h3, h4, details, figure, blockquote')]
    .map((el) => (el.tagName === 'A' || el.tagName === 'IMG' || /^H\d$/.test(el.tagName) ? el.outerHTML : el.tagName))
    .join('\n');
};

/**
 * Filet global (règles 8 et 9) : après la passe, chaque lien — balise entière,
 * attributs compris —, chaque image et chaque titre doit être là, à l'identique
 * et dans le même ordre. Sinon le résultat de la passe est jeté en entier.
 */
export const invariantsTenus = (avantHtml, apresHtml) => empreinte(avantHtml) === empreinte(apresHtml);

/** Sous ce seuil la refonte est jugée réécrite : la passe n'a plus rien à faire. */
export const sousLeSeuil = (mesure) => !mesure || mesure.part <= SEUIL_PART_PHRASES_REPRISES;
