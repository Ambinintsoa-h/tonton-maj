/**
 * agentConsigne.js — LECTURE DE LA CONSIGNE, avant l'audit.
 *
 * Décision d'Andrianina, 15/12/2026 (voir `consignePlan.js`) : la consigne d'une
 * ligne de lot est lue À LA LUMIÈRE DE L'ARTICLE et transformée en instructions
 * claires, avant même l'audit ; le code mélange ensuite instructions et audit
 * (70 / 30) pour la rédaction.
 *
 * UN APPEL COURT, lancé par le pipeline EN MÊME TEMPS que l'audit : il n'allonge
 * pas la durée d'un article. Modèle de la passe « query_extraction » du registre
 * — celle qui sert déjà la consigne (`gatherConsigneSources`) — donc aucune
 * entrée ajoutée à `MODEL_PASSES`, et le choix de modèle des réglages s'applique.
 *
 * NON BLOQUANTE, comme la passe de gras et la réécriture ciblée : un appel en
 * échec ou une réponse illisible rendent une liste vide, et la mise à jour se
 * déroule comme avant cette lecture (consigne seule). On ne perd jamais un
 * article pour une lecture manquée — et on le DIT dans le journal du lot.
 */
import { callClaudeWithProgress, selectModel, getDateContext } from './agent';
import { parseJsonLoose } from './agentQat';
import {
  promptLecture, lireInstructions, ligneInstruction, SYSTEME_LECTURE, MOTIFS_LECTURE,
} from '../utils/consignePlan';

/**
 * Dix instructions d'une à deux phrases tiennent en quelques centaines de tokens.
 * Large exprès : un JSON coupé est un appel payé pour rien (règle 11).
 */
const MAX_TOKENS_LECTURE = 3000;
/** Libellé de l'appel — les tests s'en servent pour le distinguer des autres. */
export const LIBELLE_LECTURE = 'Lecture de la consigne';
/** Passe du registre : modèle et ventilation des coûts. */
export const PASSE_LECTURE = 'query_extraction';

/**
 * @param {{consigne:string, sourceHtml:string, targetKeyword?:string,
 *          modelSelections?:object|null, onStep?:function, onReplace?:function}} args
 * @returns {Promise<{instructions:object[], usages:object[], rapport:null|{
 *   proposees:number, retenues:number, rejets:Object<string,number>, echec?:string }}>}
 *   `rapport` null : rien à lire (pas de consigne ou pas d'article), aucun appel.
 *   `usages` : un objet `usage` BRUT de l'API par appel — jamais pré-agrégé,
 *   `makeTokenTracker().track()` attend cette forme (voir agentBold).
 */
export const runLectureConsigne = async ({
  consigne = '',
  sourceHtml = '',
  targetKeyword = '',
  modelSelections = null,
  onStep = () => {},
  onReplace = () => {},
} = {}) => {
  const prompt = promptLecture({
    consigne, sourceHtml, motCle: targetKeyword, dateFr: getDateContext().fr,
  });
  if (!prompt) return { instructions: [], usages: [], rapport: null };

  const usages = [];
  // `detail` : ce que la réponse contenait quand elle a pu être lue — c'est ce qui
  // dit POURQUOI rien n'est gardé (refus « hors consigne », par exemple).
  const echouer = (echec, detail = {}) => {
    onStep(`⚠️ Lecture de la consigne : ${echec} — la consigne part telle quelle, comme avant.`);
    return { instructions: [], usages, rapport: { proposees: 0, retenues: 0, rejets: {}, ...detail, echec } };
  };

  onStep('Lecture de la consigne à la lumière de l\'article...');
  let texte = '';
  try {
    const res = await callClaudeWithProgress(
      null,
      {
        system: SYSTEME_LECTURE,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: MAX_TOKENS_LECTURE,
        model: selectModel(PASSE_LECTURE, modelSelections),
        // Explicite : sur Sonnet 5, ne rien passer ACTIVE le raisonnement, qui
        // partagerait ce plafond avec le JSON rendu (règle 11).
        thinking: { type: 'disabled' },
      },
      onStep, onReplace, LIBELLE_LECTURE,
    );
    if (res && res.usage) usages.push(res.usage);
    texte = (res && res.text) || '';
  } catch (e) {
    return echouer(`appel en échec (${e.message})`);
  }

  const { instructions, rejets, proposees } = lireInstructions(parseJsonLoose(texte), { consigne, sourceHtml });
  if (!instructions.length) {
    return echouer(
      proposees ? 'aucune instruction exploitable dans la réponse' : `réponse illisible ou vide (${texte.length} car.)`,
      { proposees, rejets },
    );
  }

  const refuses = Object.entries(rejets).map(([m, n]) => `${MOTIFS_LECTURE[m] || m} ×${n}`).join(', ');
  onStep(`Consigne lue : ${instructions.length} instruction(s) pour la rédaction${refuses ? ` (écartées : ${refuses})` : ''}.`);
  instructions.forEach((i, n) => onStep(`   ${n + 1}. ${ligneInstruction(i)}`));

  return {
    instructions,
    usages,
    rapport: { proposees, retenues: instructions.length, rejets },
  };
};
