/**
 * agentReecriture.js — PASSE DE RÉÉCRITURE CIBLÉE, à la suite de la génération.
 *
 * Quand une refonte reste calquée sur l'article d'origine après ses reprises
 * (cas mesuré : article déjà refondu par Tonton — voir `reecritureCiblee.js`), le
 * code soumet au modèle les SEULS paragraphes fautifs, vérifie chaque paragraphe
 * rendu, puis le pose ou le refuse. Deux tours au plus.
 *
 * NON BLOQUANTE, comme la passe de gras : un appel en échec, une réponse
 * illisible ou un filet global rompu rendent le HTML d'entrée inchangé. On ne
 * perd jamais une génération payée pour une réécriture manquée.
 *
 * Le modèle et le coût sont ceux de la passe « refonte » du registre
 * (`MODEL_PASSES`) : c'est une reprise de la refonte, pas une tâche nouvelle.
 */
import { callClaudeWithProgress, selectModel } from './agent';
import { parseJsonLoose } from './agentQat';
import {
  preparerReecriture, promptReecriture, lirePropositions, appliquerReecriture,
  invariantsTenus, sousLeSeuil, tailleDuTour, MOTIFS, MAX_TOURS_REECRITURE, MAX_PARAGRAPHES_PAR_APPEL,
} from '../utils/reecritureCiblee';

/** Même marge que la passe de gras : un JSON tronqué est un appel payé pour rien (règle 11). */
const MAX_TOKENS_REECRITURE = 16000;
/** Libellé de l'appel — les tests s'en servent pour ne pas le compter comme une génération. */
export const LIBELLE_REECRITURE = 'Réécriture ciblée';

const SYSTEME = 'Tu es rédactrice web. Tu réécris des paragraphes sans rien changer à '
  + 'leurs faits ni à leurs liens. Tu réponds UNIQUEMENT par du JSON valide, sans '
  + 'aucun texte autour.';

const pourcent = (m) => Math.round((m ? m.part : 0) * 100);
const mesureNue = (m) => (m ? { phrases: m.phrases, reprises: m.reprises, part: Number(m.part.toFixed(2)) } : null);

/** Les paragraphes d'un appel : les plus calqués d'abord quand il y en a trop, rendus dans l'ordre du document. */
const choisirLot = (prep) => (prep.items.length > MAX_PARAGRAPHES_PAR_APPEL
  ? [...prep.items].sort((a, b) => b.calquees - a.calquees).slice(0, MAX_PARAGRAPHES_PAR_APPEL).sort((a, b) => a.id - b.id)
  : prep.items);

/**
 * Quand le budget ne couvre pas tout un appel : la moitié la plus calquée, et ainsi
 * de suite. Mieux vaut réécrire trente paragraphes que n'en réécrire aucun. Un lot
 * de ce nombre ou moins n'est plus divisé : en deçà, l'appel ne vaut plus son coût
 * fixe (règles et consigne système).
 */
const LOT_MINIMAL = 5;
const moitie = (lot) => [...lot].sort((a, b) => b.calquees - a.calquees || a.id - b.id)
  .slice(0, Math.ceil(lot.length / 2)).sort((a, b) => a.id - b.id);

/** Ce que pèse un appel de la passe : son message, plus la consigne système. */
const taille = (lot, opts) => {
  const t = tailleDuTour(promptReecriture(lot, opts), lot);
  return { ...t, carsEntree: t.carsEntree + SYSTEME.length };
};

/**
 * CE QUE COÛTERAIT LE PREMIER TOUR, SANS LE LANCER (21/12/2026). Sert au plafond de
 * coût d'un article : avant de payer une nouvelle rédaction complète, la génération
 * regarde si la passe — moins chère, et plus efficace sur un texte calqué — tient
 * encore dans le budget (voir `budgetArticle.js`).
 * @returns {null|{carsEntree:number, carsSortie:number, paragraphes:number}} null :
 *   la passe n'aurait rien à faire (texte trop court, ou déjà sous le seuil).
 */
export const estimerPremierTour = ({ sourceHtml = '', html = '', targetKeyword = '' } = {}) => {
  const prep = preparerReecriture(sourceHtml, html, { motCle: targetKeyword });
  if (!prep || sousLeSeuil(prep.mesure) || !prep.items.length) return null;
  const lot = choisirLot(prep);
  return { ...taille(lot, { motCle: targetKeyword }), paragraphes: lot.length };
};

/**
 * @param {{sourceHtml:string, html:string, targetKeyword?:string,
 *          modelSelections?:object|null, onStep?:function, onReplace?:function,
 *          peutLancer?:function}} args
 *   `peutLancer({tour, carsEntree, carsSortie, paragraphes, usages})` : appelé AVANT
 *   chaque tour, avec ce qu'il pèserait et les appels déjà faits par la passe. Rend
 *   `false` pour l'empêcher de partir (plafond de coût de l'article). Par défaut
 *   tout part, comme avant.
 * @returns {Promise<{html:string, usages:object[], rapport:null|{
 *   tours:number, soumis:number, appliques:number, ecartes:number,
 *   rejets:Object<string,number>, avant:object, apres:object, echec?:string,
 *   budget?:{arret:boolean, nonSoumis:number} }}>}
 *   `rapport` null : la passe n'avait rien à faire (texte trop court, ou déjà
 *   sous le seuil). `budget` : ce que le plafond de coût a empêché — `arret` quand
 *   un tour n'est pas parti du tout (`tours` vaut alors 0 si c'était le premier),
 *   `nonSoumis` paragraphes calqués restés hors de la passe. `usages` : un objet `usage` BRUT de
 *   l'API par appel — jamais pré-agrégé, `makeTokenTracker().track()` attend cette
 *   forme (voir agentBold).
 */
export const runReecritureCiblee = async ({
  sourceHtml = '',
  html = '',
  targetKeyword = '',
  modelSelections = null,
  onStep = () => {},
  onReplace = () => {},
  peutLancer = () => true,
} = {}) => {
  const usages = [];
  const rejets = {};
  const motifs = {};            // texte du paragraphe refusé → motif, redonné au tour suivant
  let courant = html;
  let avant = null;
  let apres = null;
  let tours = 0;
  let soumis = 0;
  let appliques = 0;
  let ecartes = 0;
  let echec = '';
  // Ce que le plafond de coût a empêché : `arret` (un tour n'est pas parti du
  // tout) et `nonSoumis` (paragraphes calqués restés hors de la passe). null : rien.
  let budget = null;

  for (let tour = 1; tour <= MAX_TOURS_REECRITURE; tour++) {
    const prep = preparerReecriture(sourceHtml, courant, { motCle: targetKeyword });
    if (!prep) break;
    if (!avant) avant = prep.mesure;
    apres = prep.mesure;
    ecartes = prep.ecartes;
    if (sousLeSeuil(prep.mesure) || !prep.items.length) break;

    // Les plus calqués d'abord quand il y en a trop pour un appel.
    const complet = choisirLot(prep);
    // PLAFOND DE COÛT : le tour ne part que si l'appelant le couvre — en entier,
    // sinon réduit aux paragraphes les plus calqués. AVANT de compter le tour :
    // un tour qui n'est pas parti n'a rien soumis.
    const couvert = (l) => peutLancer({ tour, ...taille(l, { motCle: targetKeyword, motifs }), paragraphes: l.length, usages: [...usages] });
    let lot = complet;
    let ok = couvert(lot);
    while (!ok && lot.length > LOT_MINIMAL) {
      lot = moitie(lot);
      ok = couvert(lot);
    }
    // L'état du DERNIER tour, pas un cumul : un paragraphe écarté au premier tour
    // et soumis au second n'est pas resté hors de la passe.
    budget = null;
    if (!ok) {
      budget = { arret: true, nonSoumis: complet.length };
      onStep(`💰 Réécriture ciblée (${tour}/${MAX_TOURS_REECRITURE}) non lancée : le plafond de coût de l'article est atteint — `
        + `${prep.mesure.reprises} phrase(s) sur ${prep.mesure.phrases} restent calquées sur l'original (${pourcent(prep.mesure)} %), à retravailler en relecture.`);
      break;
    }
    if (lot.length < complet.length) {
      budget = { arret: false, nonSoumis: complet.length - lot.length };
      onStep(`💰 Réécriture ciblée : le plafond de coût de l'article ne couvre que ${lot.length} paragraphe(s) sur ${complet.length} — les plus calqués d'abord.`);
    }
    tours = tour;
    soumis += lot.length;
    onStep(`🔁 Réécriture ciblée (${tour}/${MAX_TOURS_REECRITURE}) — ${prep.mesure.reprises} phrase(s) sur ${prep.mesure.phrases} `
      + `encore calquée(s) sur l'original (${pourcent(prep.mesure)} %) : ${lot.length} paragraphe(s) soumis à une passe dédiée...`);

    let propositions = [];
    try {
      const res = await callClaudeWithProgress(
        null,
        {
          system: SYSTEME,
          messages: [{ role: 'user', content: promptReecriture(lot, { motCle: targetKeyword, motifs }) }],
          max_tokens: MAX_TOKENS_REECRITURE,
          model: selectModel('refonte', modelSelections),
          thinking: { type: 'disabled' },
        },
        onStep, onReplace, LIBELLE_REECRITURE,
      );
      if (res && res.usage) usages.push(res.usage);
      const texte = (res && res.text) || '';
      propositions = lirePropositions(parseJsonLoose(texte));
      if (!propositions.length) {
        echec = `réponse illisible ou vide (${texte.length} car.)`;
        onStep(`⚠️ Réécriture ciblée : ${echec} — texte conservé tel quel.`);
        break;
      }
    } catch (e) {
      echec = `appel en échec (${e.message})`;
      onStep(`⚠️ Réécriture ciblée : ${echec} — texte conservé tel quel.`);
      break;
    }

    const { appliques: poses, rejetes } = appliquerReecriture(prep, propositions);
    rejetes.forEach((r) => { rejets[r.motif] = (rejets[r.motif] || 0) + 1; motifs[r.texte] = MOTIFS[r.motif] || r.motif; });
    if (!poses.length) break;                     // rien de posé : un tour de plus ne ferait pas mieux

    const suivant = prep.root.innerHTML;
    // FILET GLOBAL (règles 8 et 9) : un lien, une image ou un titre qui bouge, et
    // le tour entier est jeté. Ne devrait jamais arriver — c'est pour ça qu'on le vérifie.
    if (!invariantsTenus(courant, suivant)) {
      echec = 'liens, images ou titres modifiés par la passe';
      onStep(`⚠️ Réécriture ciblée : ${echec} — tour annulé, texte conservé tel quel.`);
      break;
    }
    courant = suivant;
    appliques += poses.length;
    const relu = preparerReecriture(sourceHtml, courant, { motCle: targetKeyword });
    if (relu) apres = relu.mesure;
    if (sousLeSeuil(apres)) break;
  }

  // Le texte a fini SOUS le seuil : ce que le budget a laissé de côté n'a rien
  // coûté au résultat. Le signaler ferait écrire « moins réécrit » à tort.
  if (tours && sousLeSeuil(apres)) budget = null;
  // Arrêtée par le budget avant son premier tour : rien n'a été fait, mais on le
  // DIT — sinon « pas de passe » se lirait « rien à réécrire ».
  if (!tours && budget) {
    return {
      html,
      usages,
      rapport: { tours: 0, soumis: 0, appliques: 0, ecartes, rejets, avant: mesureNue(avant), apres: mesureNue(apres), budget },
    };
  }
  if (!tours) return { html, usages, rapport: null };

  const refuses = Object.entries(rejets).map(([m, n]) => `${MOTIFS[m] || m} ×${n}`).join(', ');
  onStep(`${sousLeSeuil(apres) ? '✅' : 'ℹ️'} Réécriture ciblée : ${appliques} paragraphe(s) réécrit(s) sur ${soumis} soumis — `
    + `phrases calquées ${pourcent(avant)} % → ${pourcent(apres)} %`
    + `${sousLeSeuil(apres) ? '' : ' (encore au-dessus du seuil, à retravailler en relecture)'}`
    + `${refuses ? `. Refusés : ${refuses}` : ''}.`);

  return {
    html: courant,
    usages,
    rapport: {
      tours, soumis, appliques, ecartes, rejets,
      avant: mesureNue(avant), apres: mesureNue(apres),
      ...(echec ? { echec } : {}),
      ...(budget ? { budget } : {}),
    },
  };
};
