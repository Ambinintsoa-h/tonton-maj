/**
 * LA CONSIGNE NOMME DES PASSAGES : ON VÉRIFIE QU'ILS ONT VRAIMENT CHANGÉ.
 *
 * Mesuré en production le 23/11/2026 (article evenement.com, MAJ ciblée,
 * consigne « Change les H2 et le chapô et l'introduction »), trois essais après
 * le correctif du prompt : introduction à 0,44 / 0,54 / 0,14 de proximité avec
 * l'original, H2 changés 0 / 4 / 1 sur 9. Le bloc de prompt aide, mais le modèle
 * ne tient pas la consigne de façon stable. Un prompt n'est jamais une garantie :
 * on MESURE le résultat, et on relance une fois quand il est resté trop proche.
 *
 * Ce module est PUR et AUTONOME (aucun import) : il détecte ce que la consigne
 * vise, mesure la proximité de chaque cible avec l'original, et rédige la
 * reprise. L'appel IA et la décision de relancer vivent dans `agentQat.js`.
 *
 * On ne mesure QUE ce que la consigne nomme : une consigne qui ne parle pas des
 * titres ne déclenche jamais de contrôle sur les titres. Une cible niée
 * (« garde les H2 ») n'est jamais contrôlée non plus — sinon on forcerait le
 * modèle à changer ce que l'équipe a demandé de laisser.
 *
 * ── UNE REFONTE RÉÉCRIT LE CORPS : CIBLE `corps`, POSÉE PAR L'AMPLEUR ─────────
 * Seule cible qui ne vient PAS de la consigne : `agentQat.js` l'ajoute dès que
 * l'ampleur retenue est une refonte totale, consigne ou pas.
 *
 * Mesuré en production les 14 et 15/12/2026 sur quatre articles de lot lancés en
 * « Refonte » avec la consigne « change l'introduction, les H2 et les
 * paragraphes » — le rédacteur ne voyait « aucune modification ». Chiffres de
 * `mesurerCibles` sur l'article en ligne et sur le texte rendu :
 *   • charpentebois (brico dépôt) : 139 phrases du corps sur 160 reprises (87 %),
 *     2 H2 changés sur 11 ;
 *   • charpentebois (fermette)    : 117 sur 125 (94 %), introduction à 0,94,
 *     1 H2 changé sur 9 ;
 *   • fosseseptique (schéma)      : 28 sur 89 (31 %), introduction à 0,47,
 *     3 H2 changés sur 6 ;
 *   • fosseseptique (dissimuler)  : corps bien réécrit (3 %), mais introduction à
 *     0,61 et 4 H2 changés sur 7.
 * Les deux premiers avaient déjà été refondus par Tonton trois jours plus tôt :
 * le modèle relisait son propre texte, n'y trouvait rien à redire et le rendait.
 * Rien ne le voyait, parce que le contrôle ci-dessus ne tournait QUE pour une MAJ
 * ciblée, et que rien ne mesurait le corps. Sur les 13 refontes de l'historique
 * dont l'original est conservé, la médiane est de 1 % de phrases reprises (trois
 * quarts sous 2 %) : une refonte saine n'approche jamais le seuil.
 *
 * ── LE CALQUE PHRASE À PHRASE : MÊME PHRASE, QUELQUES SYNONYMES ───────────────
 * Le premier seuil (« identique ou à un ou deux mots près », 0,80) a été CONTOURNÉ
 * dès le premier lot relancé en production, le 15/12/2026 (fermette). La relance
 * disait « ni telle quelle ni à un ou deux mots près » : le modèle a changé trois
 * mots par phrase. « La ferme absorbe les charges et les transmet aux murs
 * porteurs » est devenu « La ferme encaisse les charges puis les transmet aux murs
 * porteurs » (0,67). Le compteur annonçait 13 % de phrases reprises ; 70 % des
 * phrases restaient alignables une à une sur l'original, et le rédacteur a
 * signalé de nouveau que « ça ne fonctionne pas ».
 * Une phrase est donc CALQUÉE dès qu'elle partage la moitié de ses mots avec une
 * phrase d'origine (0,50). Recalibré sur les mêmes 13 refontes : neuf sont à 3 %
 * ou moins, une à 14 %, et les trois recopiées à 45 %, 61 % et 96 %.
 * Leçon gardée : le modèle vise exactement le contrôle qu'on lui décrit. La
 * consigne et la relance énoncent donc la MÊME règle que la mesure, chiffrée.
 *
 * ── « AJOUTE UN NOUVEAU H2 » N'EST PAS « CHANGE LES H2 » — cible `ajout` ───────
 * Mesuré en production le 15/12/2026 (fosseseptique, MAJ ciblée, consigne
 * « Enlèves les infos obsolètes et ajoutes un nouveau H2 »). « nouveau » comptait
 * parmi les verbes de changement et « H2 » parmi les cibles : le code a compris
 * « change les titres H2 », a jugé que 4 titres changés sur 7 ne suffisaient pas
 * et a RELANCÉ la rédaction pour les réécrire. Résultat : 7 titres sur 7 réécrits
 * sans que personne l'ait demandé, 65 phrases du corps sur 66 modifiées dans
 * une MAJ dite ciblée — et AUCUN H2 ajouté (8 avant, 8 après). La consigne était
 * à la fois mal lue et non vérifiée.
 * Un ajout de section est donc une cible À PART : il ne demande pas de toucher
 * aux titres existants, et il se vérifie en comptant — l'article doit compter au
 * moins un titre H2 de plus qu'à l'origine. Mesurée seulement en MAJ ciblée
 * (`agentQat.js`) : une refonte refait son plan, le compte n'y prouve rien.
 *
 * ── LA CONSIGNE EST RELUE À LA FIN DU MESSAGE — `rappelConsigne` ──────────────
 * Elle n'était écrite qu'à la fin du prompt SYSTÈME, avant l'article, l'audit et
 * les sources : des dizaines de milliers de caractères la séparaient de la
 * rédaction. Même leçon de place que `consigneRefonte` ci-dessous — ce qui est
 * écrit loin de la fin du message n'est pas lu.
 */

/**
 * Relances maximales quand une cible reste trop proche. Mesuré le 24/11/2026 (3
 * articles réels, 1 relance) : 2 sur 3 conformes, le 3e gardait une introduction à
 * 0,63. Chaque relance coûte une génération (~1 min) : deux, pas plus.
 */
export const MAX_RELANCES_CONSIGNE = 2;
/** Au-dessus, un chapô ou une introduction est jugé reformulé à la marge. */
export const SEUIL_PROXIMITE_PARAGRAPHE = 0.40;
/** Au-dessus, un titre est jugé inchangé (apostrophes, accents, casse ignorés). */
export const SEUIL_TITRE_INCHANGE = 0.80;
/** Part minimale des titres H2 éligibles qui doivent avoir réellement changé. */
export const PART_MIN_TITRES_CHANGES = 0.6;
/** Un paragraphe plus court n'est ni un chapô ni une introduction (« Suivez … »). */
const MIN_CARS_PARAGRAPHE = 80;

/** Le corps du texte : cible posée par l'ampleur (refonte), jamais par la consigne. */
export const CIBLE_CORPS = 'corps';
/** Une section H2 à AJOUTER : la consigne demande du neuf, pas de changer l'existant. */
export const CIBLE_AJOUT = 'ajout';
/**
 * Part des phrases du corps au-dessus de laquelle une refonte a recopié l'article
 * au lieu de le réécrire. Un quart : très au-dessus d'une refonte saine (3 % ou
 * moins, 14 % au pire), très en dessous d'une refonte recopiée (45 % et plus).
 */
export const SEUIL_PART_PHRASES_REPRISES = 0.25;
/**
 * À partir de là, une phrase est jugée CALQUÉE sur une phrase d'origine : elle en
 * partage la moitié des mots. 0,80 jusqu'au 15/12/2026 — voir l'en-tête : ce seuil
 * ne voyait que la copie, pas la même phrase habillée de synonymes.
 */
export const SEUIL_PHRASE_REPRISE = 0.50;
/** Une phrase plus courte n'est pas jugée (puce de trois mots, « Voir aussi »). */
const MIN_MOTS_PHRASE = 6;
/** Sous ce nombre de phrases, d'un côté ou de l'autre, on ne tranche pas. */
const MIN_PHRASES_CORPS = 12;
/** Phrases citées dans la reprise : assez pour montrer le défaut, pas tout l'article. */
const MAX_EXEMPLES_REPRISE = 8;
/**
 * Part des mots d'un bloc portés par ses liens au-dessus de laquelle c'est un
 * RENVOI (« À lire aussi : … », entrée de sommaire) et non de la prose. La règle 9
 * impose de reproduire chaque ancre à l'identique : compter ces blocs ferait
 * reprocher au modèle d'avoir obéi.
 */
const PART_ANCRE_RENVOI = 0.6;
/** Propos rapportés entre guillemets : une citation se reproduit mot pour mot. */
export const CITATION = /[«“"][^»”"]{25,}[»”"]/;

/** Titres qui ne sont pas du contenu rédactionnel : on ne demande pas de les changer. */
const TITRE_STRUCTUREL = /^(faq|foire aux questions|questions? fr[ée]quentes?|en r[ée]sum[ée]|tl;?\s?dr|sommaire|table des mati[èe]res|conclusion)\b/i;

const sansAccents = (s = '') => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Minuscules, sans accents, apostrophes en espaces, sans ponctuation — dans l'ordre. */
const listeMots = (s = '') => sansAccents(s).toLowerCase().replace(/[’'`]/g, ' ')
  .replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);

/** Les mêmes mots, en ensemble. */
const motsDe = (s = '') => new Set(listeMots(s));

/** Indice de Jaccard sur les ensembles de mots : 0 = rien en commun, 1 = identique. */
export const proximite = (a, b) => {
  const A = motsDe(a);
  const B = motsDe(b);
  if (!A.size && !B.size) return 1;
  let commun = 0;
  A.forEach((m) => { if (B.has(m)) commun += 1; });
  return commun / (A.size + B.size - commun);
};

/* ───────────────────────── Détection dans la consigne ───────────────────────── */

const NEGATION = /\b(?:garde\w*|conserve\w*|laisse\w*|inchang\w*|ne\s+touche\w*|sans\s+toucher|ne\s+\w+\s+(?:pas|plus|jamais)|n\s+\w+\s+(?:pas|plus|jamais))\b/;
const VERBE_CHANGE = /\b(?:chang\w*|modifi\w*|reecri\w*|reformul\w*|refai\w*|renouvel\w*|retravaill\w*|repens\w*|actualis\w*|mets?\s+a\s+jour|mettez\s+a\s+jour|rend\w*|rework\w*|nouveau\w*|nouvelle\w*|different\w*)\b/;

/** Une cible par motif ; « titre SEO » / « meta titre » ne visent pas les H2. */
const CIBLES = [
  { cle: 'titres', re: /\b(?:h2|h3|intertitres?|sous\s+titres?|titres?)\b/ },
  { cle: 'chapo', re: /\b(?:chapo|chapeau)\b/ },
  { cle: 'intro', re: /\b(?:intro|introduction)\b/ },
];

/* ── Une section à AJOUTER : « ajoute un nouveau H2 », « crée une section sur… » ──
 * Le motif est ÉTROIT, exprès : un verbe d'ajout dont le complément direct est
 * une section. « Ajoute le mot-clé dans les H2 » n'en est pas un — les H2 y sont
 * le lieu, pas l'objet : la consigne demande bien de toucher aux titres. */
const VERBE_AJOUT = /\b(?:ajout\w*|rajout\w*|inser\w*|cree\w*)\b/;
// Des mots de niveau H2 seulement : c'est en H2 que l'ajout se compte. « Ajoute des
// sous-titres » peut vouloir des H3 — non vérifiable ici, donc non retenu.
const UNE_SECTION = '(?:un|une|des|de|d|deux|trois|quatre|quelques|plusieurs|\\d+)\\s+'
  + '(?:(?:nouveau|nouvel|nouvelle|nouveaux|nouvelles|autre|autres)\\s+)?'
  + '(?:(?:titres?\\s+)?h2|sections?|parties?|chapitres?)\\b';
const AJOUT_SECTION = new RegExp(`${VERBE_AJOUT.source}\\s+${UNE_SECTION}`);
/** Suite d'une énumération : « ajoute un tableau ET un nouveau H2 ». */
const SUITE_SECTION = new RegExp(`^\\s*${UNE_SECTION}`);
/** Un vrai verbe de changement — sans « nouveau », « différent », qui qualifient aussi un ajout. */
const VERBE_CHANGE_NET = /\b(?:chang\w*|modifi\w*|reecri\w*|reformul\w*|refai\w*|renouvel\w*|retravaill\w*|repens\w*|actualis\w*|mets?\s+a\s+jour|mettez\s+a\s+jour|rework\w*)\b/;

/**
 * Ce que la consigne demande parmi : CHANGER les titres H2, le chapô,
 * l'introduction ; AJOUTER une section H2 (`CIBLE_AJOUT`).
 * Les négations (« garde les H2 », « ne change pas l'intro ») retirent la cible.
 * Un ajout de section ne vise JAMAIS les titres existants : « ajoute un nouveau
 * H2 » rend `['ajout']`, pas `['titres']` (voir l'en-tête, 15/12/2026).
 * @returns {Array<'titres'|'chapo'|'intro'|'ajout'>}
 */
export const detecterCibles = (consigne = '') => {
  const texte = sansAccents(String(consigne || '')).toLowerCase()
    .replace(/[’'`]/g, ' ')
    // « titre SEO », « meta titre », « title » : le titre de la page, pas un H2.
    .replace(/\b(?:meta\s+)?titre\s+(?:seo|de\s+la\s+page|h1)\b/g, ' ')
    .replace(/\bh1\b/g, ' ');
  const trouvees = new Set();
  texte.split(/[.;\n]|\bmais\b/).forEach((phrase) => {
    // « ajoute un tableau, un nouveau H2 » : l'ajout court dans la phrase jusqu'au
    // prochain verbe de changement ou à la prochaine négation.
    let ajoutEnCours = false;
    phrase.split(',').forEach((proposition) => {
      let nie = false;
      proposition.split(/\bet\b/).forEach((segment) => {
        const verbeAjout = VERBE_AJOUT.test(segment);
        if (NEGATION.test(segment) || VERBE_CHANGE_NET.test(segment)) ajoutEnCours = false;
        const section = AJOUT_SECTION.test(segment)
          || (ajoutEnCours && !verbeAjout && SUITE_SECTION.test(segment));
        if (verbeAjout) ajoutEnCours = true;

        if (NEGATION.test(segment)) nie = true;
        else if (VERBE_CHANGE.test(segment)) nie = false;
        // Niée ICI seulement : « garde les H2 et ajoute une section » demande bien
        // la section, alors que la négation des H2 court encore sur la proposition.
        if (section && !NEGATION.test(segment)) trouvees.add(CIBLE_AJOUT);
        CIBLES.forEach(({ cle, re }) => {
          // La section à ajouter n'est pas un titre à changer.
          if (section && cle === 'titres') return;
          if (re.test(segment) && !nie) trouvees.add(cle);
        });
      });
    });
  });
  return ['titres', 'chapo', 'intro', CIBLE_AJOUT].filter((c) => trouvees.has(c));
};

/* ─────────────────────────── Extraction dans le HTML ─────────────────────────── */

const racine = (html) => {
  if (!html || typeof document === 'undefined') return null;
  const d = document.createElement('div');
  d.innerHTML = html;
  return d;
};

const titresH2 = (root) => [...root.querySelectorAll('h2')]
  .map((h) => h.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);

/** Titres de résumé : un « En bref » ajouté n'est pas la section que la consigne demande. */
const TITRE_RESUME = /^(?:en bref|a retenir|l essentiel|ce qu il faut retenir|points? cles?|resume)\b/;

/**
 * Les titres H2 qui portent une vraie section : ni FAQ, ni sommaire, ni résumé.
 * C'est sur eux que se compte un ajout (`CIBLE_AJOUT`) — une FAQ ou un TL;DR
 * posés par les standards d'une MAJ ne sont pas « le nouveau H2 » de la consigne.
 */
const titresDeFond = (root) => titresH2(root).filter((t) => {
  const n = sansAccents(t).toLowerCase().replace(/[’'`]/g, ' ').trim();
  return !TITRE_STRUCTUREL.test(n) && !TITRE_RESUME.test(n);
});

/**
 * Les deux premiers paragraphes rédigés avant le premier H2 : chapô puis
 * introduction. Les paragraphes courts (« Suivez … », boutons) et ceux qui
 * vivent dans une figure, un tableau, une liste ou une citation sont écartés.
 * @returns {{chapo:string|null, intro:string|null}}
 */
const chapoEtIntro = (root) => {
  const premierH2 = root.querySelector('h2');
  const retenus = [];
  root.querySelectorAll('p').forEach((p) => {
    // 4 = DOCUMENT_POSITION_FOLLOWING : p vient APRÈS le premier H2 → écarté.
    if (premierH2 && (premierH2.compareDocumentPosition(p) & 4)) return;
    if (p.closest('figure, table, ul, ol, blockquote, details, aside, nav')) return;
    const t = p.textContent.replace(/\s+/g, ' ').trim();
    if (t.length >= MIN_CARS_PARAGRAPHE) retenus.push(t);
  });
  return { chapo: retenus[0] || null, intro: retenus[1] || null };
};

/**
 * Coupe un bloc de texte en phrases, après un point, un point d'exclamation ou
 * d'interrogation SUIVI d'une espace : « NF DTU 64.1 » et « 2,5 m » restent entiers.
 */
const decouperEnPhrases = (texte) => {
  const out = [];
  const fin = /[.!?…]+\s+/g;
  let debut = 0;
  let m;
  while ((m = fin.exec(texte))) {
    out.push(texte.slice(debut, m.index + m[0].length).trim());
    debut = m.index + m[0].length;
  }
  const reste = texte.slice(debut).trim();
  if (reste) out.push(reste);
  return out;
};

/**
 * Les phrases RÉDIGÉES du corps : paragraphes et puces. Sont écartés, parce qu'il
 * est NORMAL de les retrouver tels quels et que les compter ferait relancer une
 * refonte qui a bien réécrit son texte — ou pousserait le modèle à déformer ce
 * qu'il doit garder :
 *   • tableaux, FAQ en accordéon, blocs de citation, légendes, encarts ;
 *   • les renvois, faits de leur ancre (`PART_ANCRE_RENVOI`) ;
 *   • les propos rapportés entre guillemets (`CITATION`).
 * @returns {Array<{texte:string, mots:string[]}>}
 */
const phrasesDuCorps = (root) => {
  const out = [];
  root.querySelectorAll('p, li').forEach((el) => {
    if (el.closest('table, figure, blockquote, details, aside, nav')) return;
    if (el.querySelector('p, li')) return;   // conteneur : ses enfants sont lus à part
    const bloc = el.textContent.replace(/\s+/g, ' ').trim();
    const motsLies = [...el.querySelectorAll('a')]
      .reduce((n, a) => n + listeMots(a.textContent).length, 0);
    if (motsLies && motsLies >= PART_ANCRE_RENVOI * listeMots(bloc).length) return;
    decouperEnPhrases(bloc).forEach((texte) => {
      if (CITATION.test(texte)) return;
      const mots = listeMots(texte);
      if (mots.length >= MIN_MOTS_PHRASE) out.push({ texte, mots, el });
    });
  });
  return out;
};

/** Les phrases d'origine, prêtes à être comparées. */
const indexer = (avant) => {
  const ensembles = avant.map((p) => ({ texte: p.texte, cle: p.mots.join(' '), mots: new Set(p.mots) }));
  return { ensembles, exactes: new Map(ensembles.map((a) => [a.cle, a.texte])) };
};

/**
 * Chaque phrase de `apres` identique à une phrase d'origine, ou CALQUÉE sur elle
 * (`SEUIL_PHRASE_REPRISE`), en regard de la phrase d'origine la plus proche.
 * `el` (le bloc qui porte la phrase) suit quand il est connu.
 */
const trouverReprises = ({ ensembles, exactes }, apres) => {
  const reprises = [];
  apres.forEach((p) => {
    const identique = exactes.get(p.mots.join(' '));
    if (identique) { reprises.push({ avant: identique, apres: p.texte, el: p.el }); return; }
    const B = new Set(p.mots);
    let meilleure = 0;
    let modele = '';
    ensembles.forEach((a) => {
      const A = a.mots;
      // Deux phrases de longueurs trop différentes ne peuvent pas atteindre le seuil.
      if (A.size < B.size * SEUIL_PHRASE_REPRISE || B.size < A.size * SEUIL_PHRASE_REPRISE) return;
      let commun = 0;
      B.forEach((mot) => { if (A.has(mot)) commun += 1; });
      const j = commun / (A.size + B.size - commun);
      if (j > meilleure) { meilleure = j; modele = a.texte; }
    });
    if (meilleure >= SEUIL_PHRASE_REPRISE) reprises.push({ avant: modele, apres: p.texte, el: p.el });
  });
  return reprises;
};

/**
 * Part des phrases du NOUVEAU texte reprises de l'original : identiques, ou
 * CALQUÉES — la moitié des mots d'une phrase d'origine (`SEUIL_PHRASE_REPRISE`).
 * On part du nouveau texte et non de l'ancien : une refonte qui ajoute trois
 * sections neuves à un article recopié reste une refonte qui n'a pas réécrit, et
 * la part doit le dire.
 * @returns {{phrases:number, reprises:number, part:number,
 *            exemples:Array<{avant:string, apres:string}>}|null}
 *   null quand l'un des deux textes est trop court pour conclure. `exemples` met
 *   chaque phrase rendue en regard de la phrase d'origine qu'elle calque : c'est
 *   la paire, et non la phrase seule, qui montre au modèle ce qui est refusé.
 */
const mesurerCorps = (o, n) => {
  const avant = phrasesDuCorps(o);
  const apres = phrasesDuCorps(n);
  if (avant.length < MIN_PHRASES_CORPS || apres.length < MIN_PHRASES_CORPS) return null;
  const reprises = trouverReprises(indexer(avant), apres);
  // Exemples pris à intervalles réguliers : les huit premières phrases reprises
  // viendraient toutes de l'introduction, et la reprise ne viserait qu'elle.
  const pas = Math.max(1, Math.ceil(reprises.length / MAX_EXEMPLES_REPRISE));
  return {
    phrases: apres.length,
    reprises: reprises.length,
    part: reprises.length / apres.length,
    exemples: reprises.filter((_, i) => i % pas === 0).slice(0, MAX_EXEMPLES_REPRISE)
      .map(({ avant: a, apres: b }) => ({ avant: a, apres: b })),
  };
};

/**
 * LES PHRASES CALQUÉES, RATTACHÉES À LEUR PARAGRAPHE — pour la passe de
 * réécriture ciblée (`reecritureCiblee.js`). Même découpe, mêmes exclusions et
 * même seuil que `mesurerCorps` : c'est la MÊME mesure, rendue phrase par phrase
 * au lieu d'un total. Une seconde mesure, écrite à part, finirait par diverger de
 * la première — et la passe corrigerait autre chose que ce que le constat compte.
 *
 * @returns {null | {
 *   root: Element,                       // l'arbre du nouveau texte : la passe le modifie
 *   phrases: number,
 *   reprises: Array<{avant:string, apres:string, el:Element}>,
 *   juger: (texte:string) => Array<{avant:string, apres:string}>,  // un texte quelconque, contre l'original
 * }} null quand l'un des deux textes est trop court pour conclure.
 */
export const reprisesDuCorps = (originalHtml, nouveauHtml) => {
  const o = racine(originalHtml);
  const n = racine(nouveauHtml);
  if (!o || !n) return null;
  const avant = phrasesDuCorps(o);
  const apres = phrasesDuCorps(n);
  if (avant.length < MIN_PHRASES_CORPS || apres.length < MIN_PHRASES_CORPS) return null;
  const modeles = indexer(avant);
  const phrasesDe = (texte) => decouperEnPhrases(String(texte || '').replace(/\s+/g, ' ').trim())
    .filter((t) => !CITATION.test(t))
    .map((t) => ({ texte: t, mots: listeMots(t) }))
    .filter((ph) => ph.mots.length >= MIN_MOTS_PHRASE);
  return {
    root: n,
    phrases: apres.length,
    reprises: trouverReprises(modeles, apres),
    juger: (texte) => trouverReprises(modeles, phrasesDe(texte)).map(({ avant: a, apres: b }) => ({ avant: a, apres: b })),
  };
};

/* ─────────────────────────────────── Mesure ─────────────────────────────────── */

/**
 * Compare l'article généré à l'original pour les seules cibles demandées.
 *
 * @returns {{
 *   cibles: string[],
 *   mesures: {chapo?:number, intro?:number, titres?:{eligibles:number, changes:number},
 *             ajout?:{avant:number, apres:number},
 *             corps?:{phrases:number, reprises:number, part:number}},
 *   insuffisantes: string[],
 *   originaux: {chapo?:string, intro?:string, titres?:string[], ajout?:string[],
 *               corps?:Array<{avant:string, apres:string}>},
 *   score: number
 * }} `score` : plus il est bas, mieux la génération répond à ce qui est mesuré
 * (elle s'éloigne de l'original, ou porte la section demandée) — il sert à choisir
 * entre deux générations.
 */
export const mesurerCibles = (originalHtml, nouveauHtml, cibles = []) => {
  const vide = { cibles: [], mesures: {}, insuffisantes: [], originaux: {}, score: 0 };
  if (!cibles.length) return vide;
  const o = racine(originalHtml);
  const n = racine(nouveauHtml);
  if (!o || !n) return vide;

  const res = { cibles: [...cibles], mesures: {}, insuffisantes: [], originaux: {}, score: 0 };

  if (cibles.includes('chapo') || cibles.includes('intro')) {
    const po = chapoEtIntro(o);
    const pn = chapoEtIntro(n);
    ['chapo', 'intro'].forEach((cle) => {
      if (!cibles.includes(cle) || !po[cle] || !pn[cle]) return; // ambigu : on ne tranche pas
      const p = proximite(po[cle], pn[cle]);
      res.mesures[cle] = Number(p.toFixed(2));
      res.originaux[cle] = po[cle];
      res.score += p;
      if (p > SEUIL_PROXIMITE_PARAGRAPHE) res.insuffisantes.push(cle);
    });
  }

  if (cibles.includes('titres')) {
    const to = titresH2(o).filter((t) => !TITRE_STRUCTUREL.test(sansAccents(t).trim()));
    const tn = titresH2(n);
    if (to.length >= 3 && tn.length) {
      const changes = to.filter((t) => !tn.some((x) => proximite(t, x) >= SEUIL_TITRE_INCHANGE)).length;
      res.mesures.titres = { eligibles: to.length, changes };
      res.originaux.titres = to;
      res.score += 1 - changes / to.length;
      if (changes / to.length < PART_MIN_TITRES_CHANGES) res.insuffisantes.push('titres');
    }
  }

  // Une section à AJOUTER : l'article compte au moins un titre H2 de fond de plus.
  // Des titres seulement renommés laissent le compte inchangé — c'est le cas mesuré.
  if (cibles.includes(CIBLE_AJOUT)) {
    const avant = titresDeFond(o);
    const apres = titresDeFond(n);
    const manque = apres.length <= avant.length;
    res.mesures.ajout = { avant: avant.length, apres: apres.length };
    res.originaux.ajout = avant;
    res.score += manque ? 1 : 0;
    if (manque) res.insuffisantes.push(CIBLE_AJOUT);
  }

  if (cibles.includes(CIBLE_CORPS)) {
    const c = mesurerCorps(o, n);
    if (c) {                                     // null = trop court : on ne tranche pas
      res.mesures.corps = { phrases: c.phrases, reprises: c.reprises, part: Number(c.part.toFixed(2)) };
      res.originaux.corps = c.exemples;
      res.score += c.part;
      if (c.part > SEUIL_PART_PHRASES_REPRISES) res.insuffisantes.push(CIBLE_CORPS);
    }
  }
  return res;
};

/* ─────────────────────────────── Reprise du prompt ─────────────────────────────── */

const LIBELLE = { chapo: 'le CHAPÔ', intro: "l'INTRODUCTION", titres: 'les TITRES H2' };

/**
 * LA RÈGLE DE RÉÉCRITURE, telle que le code la mesure. Une seule rédaction, lue
 * par le modèle AVANT d'écrire (`consigneRefonte`) et répétée s'il est relancé
 * (`repriseCorps`). Le modèle vise exactement le contrôle qu'on lui décrit — une
 * règle plus vague que la mesure est donc une règle qu'il contourne (15/12/2026).
 */
const REGLE_REECRITURE = `Chaque phrase de ton article est comparée aux phrases de l'article d'origine.
Une phrase qui partage la MOITIÉ de ses mots, ou plus, avec une phrase d'origine
compte comme RECOPIÉE : garder la phrase en changeant trois mots (« absorbe »
devient « encaisse », « évalue » devient « pèse ») ne change rien au compte.
Au-delà d'un QUART de phrases recopiées, la génération est rejetée et relancée.
Ne suis donc pas l'original phrase à phrase. Pour chaque section, relève les
FAITS (chiffres, normes, dates, noms propres), puis écris des paragraphes NEUFS :
autre entrée en matière, autre ordre des idées, phrases fusionnées ou scindées,
autres constructions. Une phrase ne doit pas pouvoir se superposer à une phrase
d'origine.
Se reproduisent à l'identique, et RIEN d'autre : les liens (href et texte
d'ancre), les médias, les propos rapportés entre guillemets, les données des
tableaux. La phrase qui porte un lien est neuve ; seule son ancre est gardée.`;

const NOM_CIBLE = { chapo: 'le chapô', intro: "l'introduction", titres: 'les titres H2' };

/**
 * Bloc placé À LA FIN du message utilisateur d'une refonte, dès le PREMIER essai.
 *
 * Mesuré le 15/12/2026 : la même consigne, écrite dans le bloc d'ampleur du
 * prompt système (une ligne parmi des dizaines), a laissé la première génération
 * à 72 % de phrases reprises ; répétée en fin de message à la relance, elle l'a
 * fait tomber à 13 %. Ce n'est pas le contenu qui manquait, c'est la place. On
 * l'écrit donc là où elle a marché, sans attendre de payer une relance.
 *
 * @param {string[]} [ciblesNommees] passages que la consigne de l'équipe nomme
 *   (titres, chapô, introduction) : contrôlés eux aussi, donc annoncés ici.
 */
export const consigneRefonte = (ciblesNommees = []) => {
  const nommes = ciblesNommees.filter((c) => NOM_CIBLE[c]).map((c) => NOM_CIBLE[c]);
  const blocNommes = nommes.length ? `
La consigne de l'équipe demande de changer ${nommes.join(', ')} : ils sont
contrôlés aussi. Un chapô ou une introduction doit partager moins de ${Math.round(SEUIL_PROXIMITE_PARAGRAPHE * 100)} % de ses
mots avec celui d'origine ; ${Math.round(PART_MIN_TITRES_CHANGES * 10)} titres H2 sur dix, au moins, doivent être neufs.` : '';
  return `

## ═══ CONTRÔLE DE RÉÉCRITURE — appliqué par le code à ta réponse ═══
${REGLE_REECRITURE}${blocNommes}`;
};

/**
 * Bloc de relance d'une REFONTE qui a recopié l'article. Il chiffre le défaut,
 * met chaque phrase refusée en regard de la phrase d'origine qu'elle calque, et
 * répète la règle exacte de la mesure.
 */
const repriseCorps = (mesure) => {
  const { phrases, reprises, part } = mesure.mesures.corps;
  return `

## ═══ REPRISE — LA REFONTE N'A PAS RÉÉCRIT L'ARTICLE ═══
La génération précédente a été REJETÉE : l'ampleur retenue est une REFONTE
TOTALE, et ${reprises} phrase(s) du corps sur ${phrases} (${Math.round(part * 100)} %) sont recopiées ou
calquées sur l'article d'origine. Exemples — la phrase d'origine, puis la tienne :
${(mesure.originaux.corps || []).map((e) => `    « ${e.avant} »\n      → « ${e.apres} »`).join('\n')}

Reprends la rédaction. La règle, telle que le code la mesure :
${REGLE_REECRITURE}
Que l'article d'origine soit déjà bien écrit ou récemment mis à jour ne change
rien. Les autres règles restent les mêmes.`;
};

/**
 * Bloc de relance quand la consigne demandait d'AJOUTER une section et que
 * l'article n'en compte pas une de plus. Il ne dit jamais « réécris » : le cas
 * mesuré (15/12/2026) est justement une relance qui a fait réécrire tous les
 * titres d'une MAJ ciblée sans rien ajouter.
 */
const repriseAjout = (mesure) => {
  const { avant, apres } = mesure.mesures.ajout;
  const titres = (mesure.originaux.ajout || []).map((t) => `    « ${t} »`).join('\n');
  return `

## ═══ REPRISE — LA SECTION DEMANDÉE PAR LA CONSIGNE N'A PAS ÉTÉ AJOUTÉE ═══
La génération précédente a été REJETÉE : la consigne de l'équipe demandait
d'AJOUTER une section H2, et l'article en compte ${apres} contre ${avant} à l'origine — pas une
de plus. Renommer ou réécrire un titre existant n'est pas un ajout.
Reprends la rédaction et AJOUTE une section H2 NEUVE : un titre qui ne figure pas
dans la liste ci-dessous, suivi de ses paragraphes, à l'endroit le plus logique.
Les sections d'origine restent toutes là : la nouvelle s'y AJOUTE, elle n'en
remplace aucune.${titres ? ` Titres H2 d'origine :\n${titres}` : ''}
Le reste de l'article suit les mêmes règles qu'avant.`;
};

/**
 * Bloc ajouté au message utilisateur de la relance : il nomme ce qui est resté
 * trop proche, donne le texte d'origine à NE PAS reprendre, et rappelle que le
 * reste de la génération (liens, structure) ne bouge pas.
 */
export const repriseConsigne = (mesure) => {
  const insuffisantes = mesure.insuffisantes || [];
  // Les passages NOMMÉS par la consigne et le CORPS d'une refonte n'ont pas la même
  // origine : deux blocs, pour ne jamais écrire « la consigne demandait » à propos
  // d'une refonte lancée sans consigne. Une section à AJOUTER a le sien aussi : lui
  // écrire « RÉÉCRIS POUR DE BON » ferait réécrire ce que personne n'a demandé.
  const lignes = insuffisantes.filter((cle) => cle !== CIBLE_CORPS && cle !== CIBLE_AJOUT).map((cle) => {
    if (cle === 'titres') {
      const { eligibles, changes } = mesure.mesures.titres;
      return `- les TITRES H2 : seulement ${changes} titre(s) sur ${eligibles} ont changé. Titres d'origine à ne PAS reprendre :\n${mesure.originaux.titres.map((t) => `    « ${t} »`).join('\n')}`;
    }
    return `- ${LIBELLE[cle]} : trop proche de l'original (${Math.round(mesure.mesures[cle] * 100)} % de mots communs). Texte d'origine à ne PAS reprendre :\n    « ${mesure.originaux[cle]} »`;
  });
  const blocConsigne = lignes.length ? `

## ═══ REPRISE — LA CONSIGNE DE L'ÉQUIPE N'A PAS ÉTÉ APPLIQUÉE ═══
La génération précédente a été REJETÉE : la consigne demandait de changer des
passages précis, et ils sont restés quasiment identiques à l'original.
Reprends la rédaction et RÉÉCRIS POUR DE BON :
${lignes.join('\n')}

Réécrire, ce n'est pas remplacer quelques mots par des synonymes : nouvelle
formulation, nouvelle accroche, nouvelles phrases, nouvel angle (les faits, les
chiffres et les liens restent exacts). Le reste de l'article suit les mêmes
règles qu'avant.` : '';
  return `${blocConsigne}${insuffisantes.includes(CIBLE_AJOUT) ? repriseAjout(mesure) : ''}${insuffisantes.includes(CIBLE_CORPS) ? repriseCorps(mesure) : ''}`;
};

/* ───────────────────── La consigne, relue à la fin du message ───────────────────── */

/** Ce que la consigne ne change PAS à l'ampleur retenue, dit dans les mots de chacune. */
const PORTEE_CONSIGNE = {
  ciblee: `C'est une MAJ CIBLÉE : en dehors de ce que la consigne demande et des corrections
prévues plus haut (données périmées ou fausses, standards d'une mise à jour), le
texte d'origine reste tel quel — titres compris.`,
  refonte: `C'est une REFONTE : la consigne S'AJOUTE à la réécriture complète de l'article,
elle ne la limite pas aux passages qu'elle nomme.`,
  restructuration: `C'est une RESTRUCTURATION : la consigne s'applique en plus du nouveau plan.`,
};

/**
 * Bloc placé À LA FIN du message utilisateur quand une ligne de lot porte une
 * consigne : son texte, mot pour mot, puis la façon de l'exécuter.
 *
 * La consigne n'était écrite qu'à la fin du prompt SYSTÈME — avant l'article
 * d'origine, les liens, l'audit et les sources. Constat du 15/12/2026, relayé par
 * l'équipe : « la consigne ne pèse pas lourd », en MAJ ciblée comme en refonte.
 * Le cas mesuré est dans l'en-tête (« ajoutes un nouveau H2 » : aucun H2 ajouté).
 * Trois choses y sont dites, parce que chacune a manqué :
 *   • une demande par verbe, et TOUTES sont exécutées ;
 *   • ajouter n'est pas renommer ; changer n'est pas remplacer trois mots ;
 *   • ce que la consigne ne change pas à l'ampleur (une MAJ ciblée garde le reste,
 *     une refonte réécrit tout de même tout).
 * Le compte rendu demandé dans `notes_redaction` est affiché au rédacteur : il
 * voit ce que le modèle dit avoir fait, demande par demande.
 * Aucun appel de plus : c'est du texte dans le message de la rédaction.
 *
 * LES INSTRUCTIONS TIRÉES DE LA CONSIGNE (`detail`, 15/12/2026). Quand la lecture
 * de la consigne a réussi (`consignePlan.js`), ses instructions numérotées sont
 * écrites ici, sous le texte du rédacteur : le modèle n'a plus à la découper
 * lui-même. La consigne reste l'autorité — c'est dit — et sans `detail` le bloc
 * est celui d'avant, à l'octet près.
 *
 * @param {string} consigne texte saisi sur la ligne (déjà borné par l'appelant)
 * @param {'ciblee'|'refonte'|'restructuration'|string} [depth] ampleur retenue
 * @param {string} [detail] instructions numérotées (`blocInstructions`), ou ''
 * @returns {string} '' quand il n'y a pas de consigne
 */
export const rappelConsigne = (consigne = '', depth = '', detail = '') => {
  const texte = String(consigne || '').trim();
  if (!texte) return '';
  // `hasOwnProperty`, pas un simple accès : `{…}['constructor']` rend une FONCTION.
  const portee = Object.prototype.hasOwnProperty.call(PORTEE_CONSIGNE, depth) ? `\n${PORTEE_CONSIGNE[depth]}` : '';
  const instructions = String(detail || '').trim();
  const execution = instructions
    ? `Un rédacteur a écrit cette consigne pour CET article : c'est ce qu'il vérifiera
en premier. Elle a été lue à la lumière de l'article : les instructions numérotées
ci-dessous en sont le détail. Exécute CHACUNE. En faire une ne dispense pas des
autres. En cas d'écart entre une instruction et la consigne, la consigne l'emporte.
${instructions}
`
    : `Un rédacteur a écrit cette consigne pour CET article : c'est ce qu'il vérifiera
en premier. Découpe-la en demandes — une par verbe — et exécute CHACUNE. En
faire une ne dispense pas des autres.`;
  const compteRendu = instructions
    ? `Dans notes_redaction, commence par une ligne « Consigne : » qui dit, numéro par
numéro, ce que tu as fait (par exemple : 1. H2 ajouté « … »). Une instruction que
tu n'as pas pu exécuter y est dite, avec la raison.`
    : `Dans notes_redaction, commence par une ligne « Consigne : » qui dit, demande par
demande, ce que tu as fait (par exemple : H2 ajouté « … »). Une demande que tu
n'as pas pu exécuter y est dite, avec la raison.`;
  return `

## ═══ CONSIGNE DE L'ÉQUIPE — À EXÉCUTER DEMANDE PAR DEMANDE ═══
${texte}

${execution}
- AJOUTER (un H2, une section, un paragraphe, un tableau…) : l'élément est NEUF et
  vient EN PLUS de ceux de l'article d'origine. Renommer ou réécrire un élément
  existant n'est pas un ajout.
- CHANGER, RÉÉCRIRE (les titres, l'introduction, des paragraphes…) : de nouvelles
  phrases, pas les mêmes habillées de synonymes.
- RETIRER, ENLEVER (une information périmée, un passage…) : cela disparaît de
  l'article, partout où cela figure.${portee}
Seul le verrou des liens passe avant elle.
${compteRendu}`;
};
