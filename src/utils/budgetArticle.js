/**
 * PLAFOND DE COÛT D'UN ARTICLE DE LOT — décision d'Andrianina, 21/12/2026.
 *
 * « Il faut que le prix de l'analyse ne dépasse pas 0,6 $ » — précisé avec elle :
 * le TOTAL d'un article (audit, rédaction, gras, obsolescence, style), plafond
 * strict, et « uniquement pour (MAJ ciblée, refonte) avec consigne ».
 *
 * Pourquoi ces lignes-là. Depuis le 15/12/2026, une ligne avec consigne peut
 * déclencher, en plus de la rédaction : la lecture de la consigne, jusqu'à deux
 * rédactions complètes de reprise, et deux tours de réécriture ciblée. Mesuré en
 * production le 17/12/2026 sur une refonte avec consigne : 1,03 $, dont 0,54 $ de
 * rédaction (trois générations et la passe), pour un corps encore calqué à 39 %.
 *
 * ── COMMENT LE PLAFOND EST TENU ──────────────────────────────────────────────
 * Le coût d'un appel n'est connu qu'APRÈS l'appel. Le plafond se tient donc à
 * l'avance, en deux gestes :
 *   1. une RÉSERVE pour les passes qui restent à faire et qu'on ne saute jamais
 *      (gras, obsolescence, style) — `RESERVES_USD` ;
 *   2. un GARDE-FOU devant chaque dépense FACULTATIVE (reprise complète de la
 *      rédaction, tour de réécriture ciblée) : elle ne part que si son coût
 *      ESTIMÉ tient dans ce qui reste, réserve déduite.
 * Ce qui n'est PAS derrière un garde-fou : l'audit, la première rédaction valide
 * (y compris un nouvel essai après une réponse illisible ou un lien externe
 * perdu — sans lui il n'y a pas d'article du tout), le gras, l'obsolescence, le
 * style. Un article très long, ou une rédaction qu'il faut refaire, peut donc
 * encore dépasser : le pipeline le DIT, avec le montant. Aucune étape n'est
 * sautée pour tenir le plafond.
 *
 * Module PUR : aucun appel réseau, aucun tarif. Le prix d'un token vient de
 * `calcCost` (agent.js), chez l'appelant.
 */

/** Le plafond, en dollars, tel qu'affiché sur la ligne du lot (`calcCost`). */
export const PLAFOND_ARTICLE_USD = 0.60;

/**
 * La ligne est-elle concernée ? MAJ ciblée ou Refonte CHOISIE sur la ligne, ET
 * une consigne saisie. Une ligne « Selon l'audit », ou sans consigne, ne l'est
 * pas : rien ne change pour elle (règle 7 du projet).
 * Comparaisons explicites : `majType` vient d'une colonne libre.
 */
export const lignePlafonnee = ({ consigne = '', majType = '' } = {}) => (
  !!String(consigne || '').trim() && (majType === 'ciblee' || majType === 'refonte')
);

/**
 * CE QUE COÛTERONT LES PASSES QUI RESTENT, raisonnement désactivé.
 *
 * Calibré sur l'historique des statistiques (3/11 → 17/12/2026, 43 articles),
 * tarifs enregistrés dans Tonton pour Sonnet 5 (2 $ / 10 $ le million de tokens) :
 *   • GRAS         — entrée 6 100 tokens au 9ᵉ décile (0,012 $) ; la réponse seule
 *                    fait 5 000 à 9 500 caractères (relevés du 19/08), soit au
 *                    plus 0,04 $ ;
 *   • OBSOLESCENCE — entrée 26 000 tokens au 9ᵉ décile (0,052 $), requêtes de
 *                    recherche 0,006 $, réponse estimée à 4 000 tokens au plus ;
 *   • STYLE        — entrée 2 200 tokens au 9ᵉ décile (0,005 $), réponse estimée
 *                    à 2 500 tokens au plus.
 * Les sorties sont ESTIMÉES : jusqu'ici ces trois passes tournaient avec le
 * raisonnement, compté dans la sortie (11 300 tokens en médiane pour
 * l'obsolescence, 9 400 pour le gras, 4 500 pour le style). À RECALIBRER sur les
 * premiers lots : une réserve trop large prive la réécriture ciblée de budget,
 * une réserve trop courte laisse dépasser le plafond.
 */
export const RESERVES_USD = Object.freeze({ gras: 0.05, obsolescence: 0.10, style: 0.03 });

/** Les passes encore à venir quand la rédaction commence, dans l'ordre. */
export const PASSES_APRES_REDACTION = Object.freeze(['gras', 'obsolescence', 'style']);

const centiemes = (n) => Math.round(n * 1e4) / 1e4;

/** La réserve à garder pour une liste de passes. Une passe inconnue ne compte pas. */
export const reservePour = (passes = PASSES_APRES_REDACTION) => centiemes((passes || [])
  .reduce((n, p) => n + (Object.prototype.hasOwnProperty.call(RESERVES_USD, p) ? RESERVES_USD[p] : 0), 0));

/**
 * Le budget remis à la rédaction : des nombres, rien d'autre.
 * @param {{depenseUsd?:number, plafondUsd?:number, passesRestantes?:string[]}} args
 *   `depenseUsd` : ce que l'article a déjà coûté (audit, lecture de la consigne).
 */
export const creerBudget = ({ depenseUsd = 0, plafondUsd = PLAFOND_ARTICLE_USD, passesRestantes = PASSES_APRES_REDACTION } = {}) => ({
  plafondUsd,
  depenseUsd: centiemes(Number(depenseUsd) || 0),
  reserveUsd: reservePour(passesRestantes),
});

/**
 * Ce qu'il reste à dépenser dans la phase en cours, réserve déduite.
 * Sans budget : l'infini — aucun garde-fou ne se ferme, tout se passe comme avant.
 */
export const resteUsd = (budget, depensePhaseUsd = 0) => (budget
  ? centiemes(budget.plafondUsd - budget.depenseUsd - budget.reserveUsd - (Number(depensePhaseUsd) || 0))
  : Infinity);

/**
 * ESTIMER AVANT DE PAYER. Sonnet 5 compte environ un token pour 2,4 caractères de
 * français. Relevé sur la lecture de la consigne du 17/12/2026, seul appel dont on
 * connaît à la fois le texte et le compte : 13 088 caractères envoyés (2 550 de
 * règles, 10 538 d'article) pour 5 412 tokens d'entrée. La marge couvre l'écart
 * d'un texte à l'autre : pour un plafond, mieux vaut surestimer.
 */
export const CARS_PAR_TOKEN = 2.4;
export const MARGE_ESTIMATION = 1.1;
export const tokensEstimes = (cars) => Math.ceil(Math.max(0, Number(cars) || 0) / CARS_PAR_TOKEN);

/** « 0,47 $ » — deux décimales, à la française : pour les messages du journal et de la phase 2. */
export const enDollars = (n) => `${(Number(n) || 0).toFixed(2).replace('.', ',')} $`;
