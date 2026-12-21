/**
 * consignePlan.js — LA CONSIGNE EST LUE AVANT L'AUDIT, PUIS MÉLANGÉE À LUI (70/30).
 *
 * Décision d'Andrianina, 15/12/2026 : « il faut faire une analyse / compréhension
 * de la consigne en lisant l'article donné, et ensuite générer des instructions
 * bien claires avant même de faire l'audit. Ensuite mixer l'instruction et
 * l'audit (70 % instruction et 30 % audit) avant la génération. »
 *
 * Ce que cela corrige. Une consigne de ligne tient en sept mots (« Changes
 * l'introduction, les H2 et les paragraphes », « Enlèves les infos obsolètes et
 * ajoutes un nouveau H2 »). Même bien placée (`rappelConsigne`, règle 15), elle
 * laisse au modèle de la rédaction le soin de deviner QUOI changer, OÙ, et quel
 * sujet donner au H2 demandé — au milieu d'un message de plusieurs dizaines de
 * milliers de caractères. Et le code la lisait avec des mots-clés (`detecterCibles`),
 * qui ont pris « ajoutes un nouveau H2 » pour « change les H2 ».
 *
 * Une passe, une tâche — le partage des rôles du gras (règle 10) et de la
 * réécriture ciblée (règle 13) :
 *   • l'IA lit l'article et la consigne, et rend des INSTRUCTIONS typées, en texte
 *     nu (`promptLecture`) ;
 *   • le CODE vérifie chacune (`lireInstructions`) : elle doit venir des mots de
 *     la consigne, et les passages qu'elle cite doivent exister dans l'article ;
 *   • le CODE fait le mélange (`melangerAudit`) : toutes les instructions partent,
 *     l'audit complète avec « 3 actions pour 7 instructions ».
 *
 * Ce module est PUR : aucun appel IA (il vit dans `agentConsigne.js`), aucune
 * décision de relance (elle vit dans `agentQat.js`).
 *
 * LA CONSIGNE RESTE L'AUTORITÉ. Les instructions en sont le mode d'emploi : le
 * texte du rédacteur part toujours mot pour mot, et il l'emporte en cas d'écart.
 * Si la lecture échoue ou ne rend rien d'exploitable, tout se passe comme avant
 * elle (consigne seule, cibles lues par `detecterCibles`).
 */
import { CIBLE_AJOUT } from './consigneCibles';

/** Instructions gardées au plus. Au-delà, ce n'est plus une consigne de ligne. */
export const MAX_INSTRUCTIONS = 10;
/** Texte d'article soumis à la lecture : borne le coût de l'appel. */
export const MAX_CARS_ARTICLE = 30000;
/** Consigne soumise à la lecture — même plafond que l'instruction de rédaction. */
const MAX_CARS_CONSIGNE = 2500;
const MAX_CARS_QUOI = 400;
const MAX_CARS_OU = 160;
const MAX_PASSAGES = 4;
const MAX_CARS_PASSAGE = 200;
/**
 * Part des mots de « extrait » qui doivent figurer dans la consigne. Le modèle
 * doit la recopier ; on tolère une faute corrigée au passage (« Enlèves » →
 * « Enlève »), pas une demande que le rédacteur n'a pas écrite.
 */
export const SEUIL_EXTRAIT = 0.6;

/** « 3 actions de l'audit pour 7 instructions » : la part de l'audit dans le mélange. */
export const INSTRUCTIONS_POUR_3_ACTIONS = 7;

export const TYPES = ['ajouter', 'changer', 'retirer', 'mettre_a_jour', 'autre'];
export const CIBLES_PLAN = ['titres_h2', 'chapo', 'introduction', 'paragraphes', 'section', 'tableau', 'faq', 'autre'];

const LIBELLE_TYPE = {
  ajouter: 'AJOUTER', changer: 'CHANGER', retirer: 'RETIRER', mettre_a_jour: 'METTRE À JOUR', autre: 'FAIRE',
};
const LIBELLE_CIBLE = {
  titres_h2: 'titres H2', chapo: 'chapô', introduction: 'introduction', paragraphes: 'paragraphes',
  section: 'section H2', tableau: 'tableau', faq: 'FAQ', autre: '',
};

/* ─────────────────────────────── Outils de texte ─────────────────────────────── */

const sansAccents = (s = '') => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Minuscules, sans accents ni ponctuation, espaces simples : pour COMPARER, jamais pour afficher. */
const normaliser = (s = '') => sansAccents(s).toLowerCase().replace(/[’'`]/g, ' ')
  .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

const motsDe = (s = '') => normaliser(s).split(' ').filter(Boolean);

/** Texte nu d'un champ rendu par le modèle : ni balise, ni saut de ligne, borné. */
const propre = (v, max) => String(v == null ? '' : v)
  .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

const racine = (html) => {
  if (!html || typeof document === 'undefined') return null;
  const d = document.createElement('div');
  d.innerHTML = html;
  return d;
};

const texteDe = (el) => el.textContent.replace(/\s+/g, ' ').trim();

/* ───────────────────────── L'article, tel que la lecture le voit ───────────────────────── */

/**
 * L'article en texte : titres et paragraphes, dans l'ordre. Pas de HTML — la
 * lecture n'a besoin ni des balises ni des attributs, et le HTML triple le volume.
 * Les tableaux et les images sont SIGNALÉS, pas reproduits : la consigne peut les
 * viser (« ajoute un tableau »), leur contenu n'aide pas à la comprendre.
 */
export const articleEnTexte = (html) => {
  const root = racine(html);
  if (!root) return '';
  const lignes = [];
  root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, summary, table, figure').forEach((el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'table') {
      if (el.parentElement && el.parentElement.closest('table')) return;
      lignes.push(`[TABLEAU — ${el.querySelectorAll('tr').length} ligne(s)]`);
      return;
    }
    if (el.closest('table')) return;                       // cellules : le tableau est déjà signalé
    if (tag === 'figure') {
      if (el.querySelector('table')) return;               // figure de tableau : signalée par sa table
      if (el.querySelector('img, video, iframe')) lignes.push('[IMAGE OU VIDÉO]');
      return;
    }
    if (el.closest('figure')) return;                      // légende : pas de la prose
    if (tag === 'p' && el.closest('li, blockquote')) return; // lu avec son conteneur
    if (tag === 'li' && el.querySelector('li')) return;    // liste imbriquée : ses puces sont lues à part
    const t = texteDe(el);
    if (!t) return;
    if (tag === 'h1') lignes.push(`# ${t}`);
    else if (tag === 'h2') lignes.push(`\n## ${t}`);
    else if (tag === 'h3' || tag === 'h4') lignes.push(`### ${t}`);
    else if (tag === 'li') lignes.push(`- ${t}`);
    else if (tag === 'blockquote') lignes.push(`> ${t}`);
    else if (tag === 'summary') lignes.push(`? ${t}`);    // question d'une FAQ en accordéon
    else lignes.push(t);
  });
  const texte = lignes.join('\n').trim();
  return texte.length > MAX_CARS_ARTICLE
    ? `${texte.slice(0, MAX_CARS_ARTICLE)}\n[… suite de l'article non montrée]`
    : texte;
};

/* ─────────────────────────────── Le prompt de la lecture ─────────────────────────────── */

export const SYSTEME_LECTURE = 'Tu prépares la mise à jour d\'un article web. Un rédacteur a écrit une '
  + 'CONSIGNE courte pour cet article. Tu lis l\'article, puis tu transformes la consigne en '
  + 'INSTRUCTIONS précises pour la personne qui réécrira l\'article et qui ne pourra pas te poser de '
  + 'question. Tu ne rédiges pas l\'article. Tu réponds UNIQUEMENT par du JSON valide, sans aucun '
  + 'texte autour.';

/**
 * Message de la lecture. Trois garde-fous y sont écrits, parce que chacun
 * correspond à un travers connu :
 *   • AUCUNE demande ajoutée — la lecture précise la consigne, elle ne l'étend pas
 *     (l'audit est fait à part, et il a sa part du mélange) ;
 *   • AUCUN fait avancé — c'est en « arbitrant » qu'un modèle a inventé une date
 *     confirmée (règle 12) ;
 *   • AUCUNE personne inventée (règle 14).
 *
 * @returns {string} '' quand il n'y a rien à lire (pas de consigne, pas d'article)
 */
export const promptLecture = ({ consigne = '', sourceHtml = '', motCle = '', dateFr = '' } = {}) => {
  const texte = String(consigne || '').trim().slice(0, MAX_CARS_CONSIGNE);
  const article = articleEnTexte(sourceHtml);
  if (!texte || !article) return '';
  return `${dateFr ? `Nous sommes le ${dateFr}.\n\n` : ''}## CONSIGNE DU RÉDACTEUR (mot pour mot)
${texte}

## MOT-CLÉ CIBLE
${String(motCle || '').trim() || '(non précisé)'}

## ARTICLE (titres et texte, dans l'ordre)
${article}

## CE QUE TU RENDS
Une instruction par DEMANDE de la consigne — une demande par verbe (« change X et
ajoute Y » = deux instructions). Rien d'autre : tu n'ajoutes AUCUNE demande que
la consigne ne contient pas, même utile. L'audit de l'article est fait à part.

Pour chaque instruction :
- "extrait" : les mots de la consigne dont elle vient, recopiés TELS QUELS.
- "type" : "ajouter" (un élément NOUVEAU, en plus de l'existant), "changer"
  (réécrire un élément existant), "retirer" (le faire disparaître),
  "mettre_a_jour" (remplacer une donnée par sa valeur actuelle) ou "autre".
- "cible" : "titres_h2", "chapo", "introduction", "paragraphes", "section" (une
  section H2 entière, titre et texte), "tableau", "faq" ou "autre".
- "ou" : où dans l'article — le ou les titres H2 concernés, recopiés tels quels ;
  ou « tout l'article » ; ou, pour un ajout, « après la section "…" ».
- "quoi" : l'instruction elle-même, à l'impératif, en une ou deux phrases,
  PRÉCISE pour cet article : ce qu'il faut faire, sur quoi, et ce qui fera dire
  que c'est fait. Pour l'ajout d'une section, propose son SUJET : un sujet que
  l'article ne traite pas encore et qui sert le mot-clé cible.
- "passages" : pour "retirer" et "mettre_a_jour" seulement — jusqu'à ${MAX_PASSAGES} courts
  extraits de l'article, recopiés TELS QUELS (20 mots au plus chacun), qui
  montrent ce qui est visé. Sinon [].

Règles :
- Tu n'écris PAS le nouveau texte : tu dis quoi faire, pas comment le formuler.
- Tu n'avances AUCUN fait, chiffre, date ou nom qui ne figure ni dans l'article ni
  dans la consigne. « Vérifier et mettre à jour le prix » : oui. Donner le
  nouveau prix : non.
- Tu n'inventes aucune personne (auteur, expert, relecteur).
- Une demande trop vague pour être précisée à la lecture de l'article est rendue
  quand même, au plus près de ses mots.
- ${MAX_INSTRUCTIONS} instructions au plus. En français.

Format exact :
{"instructions":[{"extrait":"…","type":"…","cible":"…","ou":"…","quoi":"…","passages":[]}]}`;
};

/* ─────────────────────────── La réponse, vérifiée par le code ─────────────────────────── */

/** Motifs de refus d'une instruction, dits au rédacteur dans le journal du lot. */
export const MOTIFS_LECTURE = {
  vide: 'instruction sans texte',
  hors_consigne: 'ne vient pas des mots de la consigne',
  doublon: 'déjà dite',
};

/**
 * Garde les instructions exploitables, refuse les autres, et dit pourquoi.
 *
 * LE GARDE-FOU « HORS CONSIGNE » EST TOUT LE DISPOSITIF. La lecture a l'article
 * sous les yeux : elle est tentée d'y trouver d'autres choses à faire. Une
 * instruction dont l'« extrait » ne se retrouve pas dans la consigne n'est pas une
 * demande du rédacteur — elle ne part pas. (Ce que l'article mérite d'autre,
 * c'est l'audit qui le dit, dans sa part du mélange.)
 *
 * Les « passages » qui ne figurent pas dans l'article sont retirés un à un :
 * citer un passage inexistant enverrait la rédaction chercher ce qui n'existe pas.
 *
 * @param {object|Array|null} brut réponse du modèle, déjà passée par le parseur JSON
 * @returns {{instructions:Array<{type:string, cible:string, ou:string, quoi:string,
 *            extrait:string, passages:string[]}>, rejets:Object<string,number>, proposees:number}}
 */
export const lireInstructions = (brut, { consigne = '', sourceHtml = '' } = {}) => {
  const liste = Array.isArray(brut) ? brut : (Array.isArray(brut?.instructions) ? brut.instructions : []);
  const motsConsigne = new Set(motsDe(consigne));
  const root = racine(sourceHtml);
  const article = root ? normaliser(root.textContent) : '';
  const rejets = {};
  const refuser = (motif) => { rejets[motif] = (rejets[motif] || 0) + 1; };
  const vues = new Set();
  const instructions = [];

  liste.forEach((it) => {
    if (!it || typeof it !== 'object') return;
    const quoi = propre(it.quoi, MAX_CARS_QUOI);
    if (!quoi) { refuser('vide'); return; }
    const extrait = propre(it.extrait, MAX_CARS_QUOI);
    const mots = motsDe(extrait);
    const part = mots.length ? mots.filter((m) => motsConsigne.has(m)).length / mots.length : 0;
    if (part < SEUIL_EXTRAIT) { refuser('hors_consigne'); return; }
    const cle = normaliser(quoi);
    if (vues.has(cle)) { refuser('doublon'); return; }
    vues.add(cle);
    const type = TYPES.includes(String(it.type || '').trim().toLowerCase()) ? String(it.type).trim().toLowerCase() : 'autre';
    const cible = CIBLES_PLAN.includes(String(it.cible || '').trim().toLowerCase()) ? String(it.cible).trim().toLowerCase() : 'autre';
    const passages = (Array.isArray(it.passages) ? it.passages : [])
      .map((p) => propre(p, MAX_CARS_PASSAGE))
      .filter((p) => p && normaliser(p).length >= 3 && article.includes(normaliser(p)))
      .slice(0, MAX_PASSAGES);
    instructions.push({ type, cible, ou: propre(it.ou, MAX_CARS_OU), quoi, extrait, passages });
  });

  return { instructions: instructions.slice(0, MAX_INSTRUCTIONS), rejets, proposees: liste.length };
};

/* ───────────────────────── Ce que le code vérifiera après la rédaction ───────────────────────── */

/**
 * Les cibles MESURABLES que le plan désigne — mêmes clés que `detecterCibles`,
 * qu'il remplace quand la lecture a réussi : c'est l'IA, article en main, qui dit
 * si « ajoutes un nouveau H2 » est un ajout, plus une règle de mots-clés.
 * Le reste (paragraphes, tableau, FAQ…) part au modèle mais n'est pas mesuré.
 * @returns {Array<'titres'|'chapo'|'intro'|'ajout'>}
 */
export const ciblesDuPlan = (instructions = []) => {
  const out = new Set();
  (Array.isArray(instructions) ? instructions : []).forEach(({ type, cible } = {}) => {
    if (type === 'changer' && cible === 'titres_h2') out.add('titres');
    if (type === 'changer' && cible === 'chapo') out.add('chapo');
    if (type === 'changer' && cible === 'introduction') out.add('intro');
    // « ajoute un H2 » est rangé tantôt sous « section », tantôt sous « titres_h2 ».
    if (type === 'ajouter' && (cible === 'section' || cible === 'titres_h2')) out.add(CIBLE_AJOUT);
  });
  return ['titres', 'chapo', 'intro', CIBLE_AJOUT].filter((c) => out.has(c));
};

/* ───────────────────────── Les instructions, écrites pour la rédaction ───────────────────────── */

/** Une instruction sur une ligne lisible — même rédaction pour le modèle et pour le rédacteur. */
export const ligneInstruction = ({ type, cible, ou, quoi } = {}) => {
  const tete = [LIBELLE_TYPE[type] || LIBELLE_TYPE.autre, LIBELLE_CIBLE[cible] || ''].filter(Boolean).join(' — ');
  return `[${tete}] ${quoi}${ou ? ` (Où : ${ou})` : ''}`;
};

/**
 * Le détail numéroté, inséré par `rappelConsigne` sous le texte de la consigne,
 * à la fin du message de la rédaction.
 * @returns {string} '' sans instruction
 */
export const blocInstructions = (instructions = []) => {
  const liste = (Array.isArray(instructions) ? instructions : []).filter((i) => i && i.quoi);
  if (!liste.length) return '';
  return liste.map((i, n) => {
    const passages = (i.passages || []).length
      ? `\n   Passages visés dans l'article : ${i.passages.map((p) => `« ${p} »`).join(' ; ')}`
      : '';
    return `${n + 1}. ${ligneInstruction(i)}${passages}`;
  }).join('\n');
};

/* ─────────────────────────────── Le mélange 70 / 30 ─────────────────────────────── */

/**
 * Combien d'actions de l'audit pour N instructions : « 3 pour 7 », arrondi, et au
 * moins une — l'audit a toujours sa part quand il a quelque chose à dire.
 */
export const quotaAudit = (nInstructions) => (nInstructions > 0
  ? Math.max(1, Math.round((nInstructions * 3) / INSTRUCTIONS_POUR_3_ACTIONS))
  : 0);

const RANG_PRIORITE = { P1: 0, P2: 1, P3: 2 };
/**
 * Actions que la rédaction ne peut PAS exécuter : la règle 14 interdit d'inventer
 * un auteur, et Tonton n'a aucune donnée d'auteur. Les retenir gaspillerait une
 * place du mélange (c'était 1 action P1 sur 3 sur l'article mesuré).
 * Voir aussi `DATES_AFFICHEES`, juste en dessous.
 */
const HORS_PORTEE = /\b(?:auteur|auteure|autrice|signature)s?\b/i;
/**
 * AFFICHER LES DATES DE PUBLICATION ET DE MISE À JOUR : hors de portée aussi
 * (décision d'Andrianina, 21/12/2026). Ces dates sont posées par le thème du site,
 * hors du contenu de l'article : la rédaction ne peut rien y faire. Relevé au
 * premier lot en production (17/12/2026, refonte avec consigne) : c'était LA seule
 * action d'audit retenue par le mélange — la part de l'audit valait donc zéro.
 *
 * Motif étroit, exprès : il faut les DEUX, un verbe d'affichage et « date de
 * publication / de mise à jour / de modification ». « Mettre à jour les dates de
 * sortie » ou « corriger la date du décret » sont du contenu : elles restent.
 */
// La date DE LA PAGE, pas celle d'autre chose : « la date de publication du décret »
// est un fait de l'article. Suivie d'un complément, elle n'est retenue que si ce
// complément est l'article lui-même (« de l'article », « de la page »…).
const AUTRE_QUE_LA_PAGE = '(?!\\s+(?:du|des|de\\s+la|de\\s+l[’\']|d[’\']une?)\\s*(?!(?:article|page|contenu|billet|post|texte)s?\\b)[\\wÀ-ÿ])';
const DATE_DE_PAGE = `dates?\\s+(?:de\\s+|d[’'])(?:la\\s+)?(?:derni[eè]re\\s+)?(?:publication|parution|mise\\s+[àa]\\s+jour|maj|modification|r[ée]vision)\\b${AUTRE_QUE_LA_PAGE}`;
const VERBE_AFFICHAGE = '(?:affich\\w*|ajout\\w*|indiqu\\w*|mentionn\\w*|montr\\w*|faire\\s+appara[iî]tre|rendre\\s+visibles?|visibles?|apparentes?)';
const DATES_AFFICHEES = new RegExp(
  `\\b${VERBE_AFFICHAGE}\\b[^.;]{0,80}\\b${DATE_DE_PAGE}|\\b${DATE_DE_PAGE}[^.;]{0,60}\\b${VERBE_AFFICHAGE}\\b`,
  'i',
);
/** L'action est-elle de celles que la rédaction ne peut pas exécuter ? */
export const horsPortee = (a) => {
  const texte = `${(a && a.title) || ''} ${(a && a.action) || ''}`;
  return HORS_PORTEE.test(texte) || DATES_AFFICHEES.test(texte);
};

/**
 * LE MÉLANGE, FAIT PAR LE CODE. Toutes les instructions partent ; l'audit
 * complète avec `quotaAudit` actions, prises par priorité (P1 d'abord), dans
 * l'ordre de l'audit.
 *
 * Ce que le code NE juge PAS : si une action contredit la consigne. Il n'en a pas
 * les moyens, et un appel de plus pour le dire serait payé sur chaque article.
 * C'est la rédaction qui l'écarte — l'en-tête de l'audit le lui dit
 * (`enteteAudit`, agentQat.js).
 *
 * Rend une COPIE de l'audit, réduite aux actions retenues : c'est elle qui part à
 * la rédaction, par le filtre unique `filterAuditBySelection` (règle 12). L'audit
 * d'origine n'est pas touché — il est enregistré entier et affiché au rédacteur.
 *
 * @returns {null|{quota:number, total:number, actions:object[], priorites:string[], audit:object}}
 *   null : pas d'instruction, donc pas de mélange (le comportement d'avant s'applique).
 */
export const melangerAudit = (instructions = [], audit = null) => {
  const n = Array.isArray(instructions) ? instructions.length : 0;
  if (!n || !audit || typeof audit !== 'object') return null;
  const toutes = Array.isArray(audit.priority_actions) ? audit.priority_actions : [];
  const quota = quotaAudit(n);
  const retenues = toutes
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => a && typeof a === 'object'
      && Object.prototype.hasOwnProperty.call(RANG_PRIORITE, a.priority)
      && !horsPortee(a))
    .sort((x, y) => RANG_PRIORITE[x.a.priority] - RANG_PRIORITE[y.a.priority] || x.i - y.i)
    .slice(0, quota)
    .sort((x, y) => x.i - y.i)
    .map(({ a }) => a);
  return {
    quota,
    total: toutes.length,
    actions: retenues,
    priorites: ['P1', 'P2', 'P3'].filter((p) => retenues.some((a) => a.priority === p)),
    audit: { ...audit, priority_actions: retenues },
  };
};

/** Le texte d'une action d'audit, tel qu'on le montre : son titre, sinon son action. */
export const texteAction = (a) => propre((a && (a.title || a.action)) || '', 200);
