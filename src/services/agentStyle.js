/**
 * agentStyle.js — corrections de style proposées par l'IA (PHASE 4).
 *
 * Seconde moitié de l'option C. `utils/styleFixes.js` corrige ce qui est
 * calculable (tirets, adverbes) ; ici on traite ce qui demande de comprendre la
 * phrase : verbes interdits, participe présent, voix passive, phrases trop
 * longues, clichés, méta-commentaires.
 *
 * UN SEUL appel pour tout l'article. Envoyer 79 occurrences une par une coûterait
 * 79 appels pour un résultat moins cohérent.
 *
 * Déclenché par un BOUTON, jamais à l'ouverture de la phase : sans ça, chaque
 * passage en relecture déclencherait un appel payant, y compris quand la
 * rédactrice ne fait que relire.
 */
import { callClaudeWithProgress, makeTokenTracker, selectModel, calcCost } from './agent';
import { parseJsonLoose } from './agentQat';
import { langueOuDefaut } from '../utils/langues';
import {
  flattenAiOccurrences, buildStyleFixPrompt, normalizeStyleProposals,
} from '../utils/stylePrompt';

const SYSTEME_EN = 'You are a style editor for an English-language publication. '
  + 'You answer ONLY with valid JSON, with no text around it.';

const SYSTEME = 'Tu es correctrice de style pour un média francophone. '
  + 'Tu réponds UNIQUEMENT par du JSON valide, sans aucun texte autour.';

/**
 * @param {Array}    findings  anomalies renvoyées par detectStylePatterns
 * @returns {Promise<{ proposals:Array, occurrences:Array, tokenUsage:object|null }>}
 */
export const runStyleFixAgent = async ({
  findings = [],
  language = 'fr', // langue de l'article : pilote la consigne et les listes
  modelSelections = null, // choix de modèle par passe (settings.json) — null = défaut du registre
  modelPricing = null, // tarifs depuis settings.json — null = fallback hardcodé
  // PASSE ALLÉGÉE (21/12/2026) : `true` désactive le raisonnement, actif par défaut
  // sur Sonnet 5 et payé au prix de la sortie (4 500 tokens de sortie en médiane,
  // 0,05 $ par article, pour quelques phrases réécrites). `false` par défaut :
  // l'écran interactif et les lignes de lot hors plafond ne changent pas. Voir
  // `budgetArticle.js`.
  sansRaisonnement = false,
  onStep = () => {},
  onReplace = () => {},
} = {}) => {
  const occurrences = flattenAiOccurrences(findings);
  // Rien qui relève de l'IA : on ne paie pas un appel pour rien.
  if (!occurrences.length) return { proposals: [], occurrences: [], tokenUsage: null };

  const { acc, track } = makeTokenTracker();
  onStep(`Corrections de style — ${occurrences.length} passage(s) à réécrire...`);

  const res = await callClaudeWithProgress(
    null,
    {
      system: langueOuDefaut(language).code === 'fr' ? SYSTEME : SYSTEME_EN,
      messages: [{ role: 'user', content: buildStyleFixPrompt(occurrences, language) }],
      max_tokens: 8000,
      model: selectModel('style', modelSelections),
      ...(sansRaisonnement ? { thinking: { type: 'disabled' } } : {}),
    },
    onStep,
    onReplace,
    'Corrections de style',
  );

  track(res && res.usage, 'style');
  // `salvage` : une réponse coupée par la limite de tokens garde ses premières
  // propositions, plutôt que de tout perdre.
  const json = parseJsonLoose(String((res && res.text) || ''), { salvage: true });
  const proposals = normalizeStyleProposals(json, occurrences, language);

  // Sans costUsd, cette passe s'affichait toujours à $0.0000 à l'écran (fmtUsd
  // traite `undefined` comme 0) — un coût réel mais invisible, jamais compté
  // nulle part. Même calcul que les autres passes (calcCost sur tokenAcc.calls).
  const costUsd = calcCost(acc.calls, modelPricing);
  return { proposals, occurrences, tokenUsage: { ...acc, costUsd } };
};
