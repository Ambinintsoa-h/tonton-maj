/**
 * PhaseGeneration — panneau de la PHASE 2.
 *
 * L'audit a proposé une ampleur ; c'est ici que le rédacteur tranche, puis lance
 * la génération. Purement présentationnel : la génération elle-même vit dans
 * ArticleResult, qui appelle runQatRewrite.
 *
 * Principe tenu à chaque phase : ne rien affirmer sans le montrer. Le bilan de
 * longueur affiché après génération est CALCULÉ sur le texte produit
 * (wordsAddedReport), pas repris d'une déclaration de l'IA.
 *
 * L'éditeur de prompt (la vision du rédacteur fusionnée avec l'audit) arrive en
 * PR 3 ; ici la consigne libre existante en tient lieu.
 */
import { motion } from 'framer-motion';
import { useState } from 'react';
import { Sparkles, Loader2, Check, AlertTriangle, ArrowRight, FileText, RotateCcw, Save, ChevronUp, ChevronDown } from 'lucide-react';
import {
  MAJ_SCOPES, SCOPE_SIMPLE, scopeProposedByAudit, scopeRecommendationSource, wordsAddedReport,
  auditAmpleurDecision,
} from '../../constants/majPhases';
import { cleanLinkRows } from '../../constants/majMode';
// Plafond RÉEL de l'instruction : `runQatRewrite` tronque à cette longueur.
// Le compteur et le blocage de saisie s'appuient donc sur le même littéral que
// l'envoi — un compteur qui mentirait sur la limite serait pire que rien.
import { MAX_INSTRUCTION_CHARS } from '../../utils/generationPrompt';
// Les MÊMES littéraux que la consigne de génération et que la détection de la
// phase 4 : trois copies d'un seuil, ce serait trois occasions de divergence.
import { MOTS_MAX_PHRASE, MAX_H2_AVEC_MOT_CLE } from '../../utils/stylePatterns';
import { FAQ_MIN_QUESTIONS, FAQ_MAX_QUESTIONS } from '../../utils/faq';
import { CIBLE_CORPS, CIBLE_AJOUT } from '../../utils/consigneCibles';
import { ligneInstruction } from '../../utils/consignePlan';
import InternalLinksField from './InternalLinksField';
import AuditChecklist from './AuditChecklist';
import { LANGUES } from '../../utils/langues';

const LIBELLE_DECISION = {
  maj_ciblee:      'MAJ ciblée',
  restructuration: 'restructuration (plan refait, fond conservé)',
  refonte_totale:  'refonte totale',
};

export default function PhaseGeneration({
  audit,
  scope,
  onScopeChange,
  onGenerate,
  // Langue de rédaction de cette mise à jour (choisie à chaque MAJ).
  langue = 'fr',
  generating = false,
  step = '',
  progress = 0,
  originalHtml = '',
  generatedHtml = '',
  qatArticle = null,
  // Prompt de génération — pré-rempli par Tonton, éditable par le rédacteur
  prompt = '',
  onPromptChange,
  onResetPrompt,
  onSaveTemplate,
  savingTemplate = false,
  // Maillage interne — saisissable ICI, et pas seulement à l'écran de lancement.
  // C'est le seul point de passage commun à TOUS les articles : ceux ouverts
  // depuis « MAJ en attente » n'ont jamais vu le formulaire de lancement et
  // partaient donc avec un brief vide.
  linkRows = [],
  onLinkRowsChange,
  articleUrl = '',
  // Nombre de paires proposées par l'audit et versées dans le champ. Affiché
  // pour que le rédacteur sache d'où viennent les lignes pré-remplies — sinon
  // il ne peut pas distinguer sa propre saisie d'une proposition à relire.
  auditSuggestionsCount = 0,
  // Cases de l'audit — colonne GAUCHE, face aux directives. La sélection filtre
  // les DEUX canaux d'envoi ; sans elle, décocher n'aurait aucun effet réel.
  auditSelection = null,
  onAuditSelectionChange,
  // Mode affiliation — décoché par défaut, jamais deviné.
  affiliation = false,
  onAffiliationChange,
}) {
  const propose  = scopeProposedByAudit(audit);
  const source   = scopeRecommendationSource(audit);
  // DEUX LECTURES DU MÊME CHAMP NE PEUVENT PAS SE CONTREDIRE (constaté en
  // production le 19 août 2026 : « L'audit recommande une . », libellé vide).
  // `scopeRecommendationSource` choisit la branche avec `auditAmpleurDecision`,
  // TOLÉRANT au texte libre ; l'affichage lisait `audit.ampleur.decision` en
  // BRUT. Quand l'audit rend `ampleur` en texte libre — forme dégradée documentée
  // le 17/08 — la branche « l'audit a tranché » s'affichait avec un libellé vide.
  // Un seul lecteur pour les deux, sinon le désaccord revient.
  const decision = auditAmpleurDecision(audit);
  // La justification vit dans `.justification` en forme normale, et EST le champ
  // lui-même en forme dégradée. Sans ce repli, la phrase perdait aussi le
  // « pourquoi » : `'chaîne'.justification` vaut undefined, sans erreur, donc en
  // silence.
  const justification = typeof (audit && audit.ampleur) === 'string'
    ? audit.ampleur
    : (audit && audit.ampleur && audit.ampleur.justification) || '';
  const retenu   = scope || propose;
  const contredit = !!scope && scope !== propose;
  const dejaGenere = !!generatedHtml && !!qatArticle;
  const bilan = dejaGenere ? wordsAddedReport(originalHtml, generatedHtml, retenu) : null;

  // ── LES TROIS CONSTATS DE LA GÉNÉRATION ───────────────────────────────────
  // Lus sur `qatArticle`, où ils sont désormais persistés (agentQat.js). Aucune
  // nouvelle prop : ils voyagent avec l'article, comme `constatGras`.
  // Une mesure à ZÉRO n'est pas affichée : une ligne « 0 élision orpheline » à
  // chaque génération apprendrait au rédacteur à ne plus lire ce bloc, et le
  // jour où le chiffre monte il ne le verrait pas.
  const constats = [];
  if (qatArticle?.phrasesLongues?.length) {
    const plus = qatArticle.phrasesLongues[0]?.mots;
    constats.push({
      cle: 'phrases', icone: '✏️',
      texte: `${qatArticle.phrasesLongues.length} phrase(s) de plus de ${MOTS_MAX_PHRASE} mots`
        + `${plus ? ` — la plus longue en compte ${plus}` : ''}. À couper en relecture.`,
    });
  }
  if (qatArticle?.suroptimisation?.excesH2 > 0) {
    const s = qatArticle.suroptimisation;
    constats.push({
      cle: 'suropt', icone: '🔍',
      texte: `Mot-clé exact dans ${s.h2AvecMotCle} titres H2 sur ${s.h2Total} `
        + `(maximum ${MAX_H2_AVEC_MOT_CLE}) — suroptimisation à corriger.`,
    });
  }
  if (qatArticle?.elisions?.length) {
    constats.push({
      cle: 'elisions', icone: '⚠️',
      texte: `${qatArticle.elisions.length} élision(s) orpheline(s) — `
        + `« ${qatArticle.elisions.slice(0, 2).join(' », « ')} ». À corriger à la main.`,
    });
  }
  // FAQ — le SEUL constat affiché même à zéro, et c'est voulu : « 0 FAQ » n'est
  // pas une mesure à zéro qu'on peut taire, c'est l'absence d'un bloc obligatoire.
  // Quatre articles sont partis en ligne sans FAQ en septembre 2026 précisément
  // parce que rien ne la comptait. `constatFaq` absent = article généré AVANT
  // cette mesure : on n'affiche rien plutôt que d'annoncer à tort une FAQ absente.
  if (qatArticle?.constatFaq) {
    const f = qatArticle.constatFaq;
    if (!f.presente) {
      constats.push({
        cle: 'faq', icone: '❓',
        texte: `FAQ ABSENTE — ${FAQ_MIN_QUESTIONS} à ${FAQ_MAX_QUESTIONS} questions sont attendues en fin d'article. À rédiger en relecture.`,
      });
    } else if (f.tropCourte) {
      constats.push({
        cle: 'faq', icone: '❓',
        texte: `FAQ de ${f.questions} question(s) — ${FAQ_MIN_QUESTIONS} au minimum. À compléter en relecture.`,
      });
    } else if (f.tropLongue) {
      constats.push({
        cle: 'faq', icone: '❓',
        texte: `FAQ de ${f.questions} questions — ${FAQ_MAX_QUESTIONS} au maximum. À élaguer en relecture.`,
      });
    }
  }
  // LA CONSIGNE NOMMAIT DES PASSAGES (chapô, introduction, H2) ET ILS SONT RESTÉS
  // TROP PROCHES de l'original malgré les relances. Affiché seulement dans ce cas :
  // une consigne suivie, avec ou sans relance, n'est pas une anomalie (même règle
  // que les mesures à zéro ci-dessus). Sans cette ligne, le rédacteur croirait
  // « l'introduction a changé » alors qu'elle n'est que reformulée à la marge.
  const cc = qatArticle?.constatConsigne;
  // La consigne de la ligne de lot, telle que Tonton l'a lue (voir le bloc en bas).
  const planConsigne = qatArticle?.planConsigne && qatArticle.planConsigne.consigne ? qatArticle.planConsigne : null;
  const instructionsConsigne = Array.isArray(planConsigne?.instructions) ? planConsigne.instructions.filter((i) => i && i.quoi) : [];
  // `corps` n'est pas une cible de la consigne : c'est l'ampleur (refonte) qui la
  // pose. Elle a sa propre ligne ci-dessous — écrire « la consigne demandait » à
  // propos d'une refonte lancée sans consigne serait faux.
  // `ajout` non plus : une section à AJOUTER n'est pas un passage « resté trop
  // proche de l'original ». Elle a sa ligne juste en dessous.
  const ciblesNommees = (cc?.apres?.insuffisantes || []).filter((c) => c !== CIBLE_CORPS && c !== CIBLE_AJOUT);
  // LA CONSIGNE DEMANDAIT UNE SECTION DE PLUS ET ELLE N'Y EST PAS (15/12/2026).
  // Cas mesuré : « ajoutes un nouveau H2 » en MAJ ciblée, 8 titres avant, 8 après,
  // et rien ne le disait. Affiché seulement quand le manque subsiste après les
  // reprises automatiques.
  const ajout = cc?.apres?.insuffisantes?.includes(CIBLE_AJOUT) ? cc.apres.mesures?.ajout : null;
  if (ajout) {
    constats.push({
      cle: 'consigne-ajout', icone: '🎯',
      texte: `La consigne demandait d'ajouter une section H2 : l'article en compte ${ajout.apres} contre ${ajout.avant} à l'origine`
        + `${cc.relances ? `, malgré ${cc.relances} reprise(s) automatique(s)` : ''}. À ajouter en relecture.`,
    });
  }
  if (ciblesNommees.length) {
    const noms = ciblesNommees
      .map((c) => ({ chapo: 'le chapô', intro: "l'introduction", titres: 'les titres H2' }[c] || c)).join(', ');
    constats.push({
      cle: 'consigne', icone: '🎯',
      texte: `La consigne demandait de changer ${noms} : resté(s) trop proche(s) de l'original`
        + `${cc.relances ? ` malgré ${cc.relances} reprise(s) automatique(s)` : ''}. À réécrire en relecture.`,
    });
  }
  // UNE REFONTE QUI A RECOPIÉ L'ARTICLE (15/12/2026). Quatre articles de lot sont
  // arrivés en relecture étiquetés « refonte » avec jusqu'à 94 % de phrases
  // reprises de l'original, et rien ne le disait : le rédacteur l'a découvert en
  // comparant à la main avec le site. Affiché seulement quand la part reste trop
  // haute après les reprises automatiques — une refonte qui réécrit n'affiche rien.
  const corps = cc?.apres?.insuffisantes?.includes(CIBLE_CORPS) ? cc.apres.mesures?.corps : null;
  if (corps) {
    constats.push({
      cle: 'refonte', icone: '♻️',
      texte: `Refonte peu réécrite : ${corps.reprises} phrase(s) sur ${corps.phrases} (${Math.round(corps.part * 100)} %) `
        + `sont recopiées ou calquées sur l'article d'origine`
        + `${cc.relances ? ` malgré ${cc.relances} reprise(s) automatique(s)` : ''}`
        // `tours` vaut 0 quand le plafond de coût a empêché la passe de partir :
        // écrire « malgré la passe » serait faux. (Avant ce plafond, un rapport
        // de passe avait toujours au moins un tour.)
        + `${cc.reecriture && cc.reecriture.tours !== 0 ? ' et la passe de réécriture ciblée' : ''}. À réécrire en relecture.`,
    });
  }
  // PASSE DE RÉÉCRITURE CIBLÉE (15/12/2026). Quand les reprises laissent le texte
  // calqué — cas mesuré : article déjà refondu par Tonton —, une passe dédiée
  // réécrit les seuls paragraphes fautifs. Le code a vérifié liens, chiffres et
  // noms propres ; personne n'a relu le SENS. La ligne le dit, même quand tout
  // s'est bien passé : ces paragraphes n'ont été vus que par le code.
  const re = cc?.reecriture;
  if (re?.appliques > 0) {
    const pct = (m) => Math.round((m?.part || 0) * 100);
    constats.push({
      cle: 'reecriture', icone: '🔁',
      texte: `Réécriture ciblée : ${re.appliques} paragraphe(s) encore calqué(s) sur l'article d'origine ont été `
        + `réécrits par une passe dédiée — phrases calquées ${pct(re.avant)} % → ${pct(re.apres)} %. `
        + 'Liens, chiffres et noms propres vérifiés par le code ; le sens est à relire.',
    });
  }
  // PLAFOND DE COÛT DE L'ARTICLE (21/12/2026, budgetArticle.js). Sur une ligne de
  // lot MAJ ciblée ou Refonte avec consigne, une reprise complète ou un tour de
  // réécriture ciblée ne part que si le budget de l'article le couvre. Quand le
  // plafond a empêché quelque chose, le texte est MOINS réécrit qu'il ne l'aurait
  // été : le rédacteur doit savoir que ce n'est ni un oubli ni une panne. Rien
  // d'affiché quand le plafond n'a rien empêché.
  const cb = qatArticle?.constatBudget;
  const arrets = Array.isArray(cb?.arrets) ? cb.arrets : [];
  if (arrets.length) {
    const dollars = (n) => `${(Number(n) || 0).toFixed(2).replace('.', ',')} $`;
    const faits = [];
    if (arrets.some((a) => a.quoi === 'reprise' && a.motif === 'passe_dabord')) {
      faits.push('pas de nouvelle rédaction complète (la réécriture ciblée, moins chère, est passée d\'abord)');
    }
    if (arrets.some((a) => a.quoi === 'reprise' && a.motif !== 'passe_dabord')) {
      faits.push('la reprise de la consigne n\'a pas été lancée');
    }
    if (arrets.some((a) => a.quoi === 'reprise_exclusion')) {
      faits.push('pas de nouvelle rédaction pour les passages sur d\'autres saisons');
    }
    const passe = arrets.find((a) => a.quoi === 'reecriture');
    if (passe) {
      faits.push(passe.arret
        ? `un tour de réécriture ciblée n'est pas parti (${passe.nonSoumis} paragraphe(s) calqué(s) non soumis)`
        : `la réécriture ciblée n'a pris que les paragraphes les plus calqués (${passe.nonSoumis} non soumis)`);
    }
    constats.push({
      cle: 'budget', icone: '💰',
      texte: `Plafond de coût (${dollars(cb.plafondUsd)} par article) : ${faits.join(' ; ')}. `
        + 'Le texte est moins réécrit qu\'il ne l\'aurait été sans plafond — à reprendre en relecture si besoin.',
    });
  }
  // SIGNATURES D'AUTEUR INVENTÉES. Le modèle en écrivait pour répondre à l'action
  // « Ajouter un auteur expert identifiable » de l'audit : un nom, un titre, une
  // certification — personne de réel. Le code les retire désormais à la génération
  // (signatureAuteur.js) ; la ligne le DIT, avec le nom, pour que le rédacteur sache
  // qu'une phrase a disparu et pourquoi. Une signature laissée en place (son
  // paragraphe porte un lien, que le code ne touche jamais) est signalée à part.
  const cs = qatArticle?.constatSignature;
  if (cs?.retirees?.length) {
    const noms = cs.retirees.map((x) => x.nom).filter(Boolean);
    constats.push({
      cle: 'signature', icone: '✂️',
      texte: `${cs.retirees.length} signature(s) d'auteur inventée(s) retirée(s) par le code`
        + `${noms.length ? ` (« ${noms.slice(0, 2).join(' », « ')} »)` : ''} : `
        + 'personne de ce nom dans l\'article d\'origine ni dans les consignes. '
        + 'Pour signer l\'article, donnez le nom réel dans la consigne.',
    });
  }
  if (cs?.signalees?.length) {
    constats.push({
      cle: 'signature-signalee', icone: '⚠️',
      texte: `Signature d'auteur absente de l'article d'origine, non retirée (son paragraphe porte un lien) : `
        + `« ${String(cs.signalees[0].phrase || '').slice(0, 120)} ». À supprimer à la main si elle est inventée.`,
    });
  }
  // LA CONSIGNE EXCLUAIT LES AUTRES SAISONS ET DES PASSAGES EN PARLENT ENCORE après
  // la reprise. Même règle d'affichage : rien si c'est conforme. Les passages sont
  // cités pour que le rédacteur les retrouve (Ctrl+F) sans relire tout l'article.
  const ce = qatArticle?.constatExclusion;
  const restants = ce?.apres ?? ce?.avant;
  if (ce?.actif && restants > 0 && Array.isArray(ce.passages) && ce.passages.length) {
    constats.push({
      cle: 'exclusion', icone: '🎯',
      texte: `La consigne excluait les autres saisons : ${ce.passages.length} passage(s) en parlent encore`
        + `${ce.relance ? ' malgré une reprise automatique' : ''}. À retirer en relecture : `
        + `${ce.passages.slice(0, 3).map((p) => `« ${p.length > 90 ? `${p.slice(0, 90)}…` : p} »`).join(' · ')}`
        + `${ce.passages.length > 3 ? '…' : ''}`,
    });
  }
  // MODE AFFILIATION — le compte rendu de ce qui a été appliqué ET de ce qui ne
  // l'a pas été. Un bloc non appliqué garde son texte d'origine : sans ce
  // constat, le rédacteur croirait tout l'article à jour alors qu'une partie
  // n'a pas bougé. Affiché MÊME quand tout s'est bien passé — ici le total est
  // l'information, pas l'anomalie.
  if (qatArticle?.affiliation) {
    const a = qatArticle.affiliation;
    constats.push({
      cle: 'affil', icone: '🔒',
      texte: `Mode affiliation : ${a.appliques} bloc(s) de texte mis à jour sur ${a.blocsTotal}. `
        + 'URL, images et encarts inchangés.',
    });
    if (a.rejetes?.length) {
      constats.push({
        cle: 'affil-rejets', icone: '⚠️',
        texte: `${a.rejetes.length} bloc(s) NON appliqué(s), texte d'origine conservé — `
          + `${a.rejetes.slice(0, 2).map((r) => r.motif).join(' · ')}${a.rejetes.length > 2 ? '…' : ''}`,
      });
    }
    if (a.marqueursInventes) {
      constats.push({
        cle: 'affil-reperes', icone: '🧹',
        texte: `${a.marqueursInventes} repère(s) inventé(s) par l'IA retiré(s) du texte — les mots sont conservés, `
          + "aucun lien n'était concerné.",
      });
    }
    if (a.ancresModifiees?.length) {
      constats.push({
        cle: 'affil-ancres', icone: '🔗',
        texte: `${a.ancresModifiees.length} texte(s) de lien reformulé(s) — le lien reste bon, la formulation est à relire : `
          + a.ancresModifiees.slice(0, 2).map((x) => `« ${x.avant} » → « ${x.apres} »`).join(', '),
      });
    }
  }
  // R5 — le gras d'origine non replacé. Un CONSTAT, jamais une réparation : un
  // lien perdu n'est jamais un choix, un gras retiré peut l'être.
  if (qatArticle?.missingBold?.length) {
    constats.push({
      cle: 'gras', icone: '🅱️',
      texte: `${qatArticle.missingBold.length} terme(s) en gras d'origine non replacé(s) — `
        + 'les mots ne figurent plus dans le texte réécrit.',
    });
  }
  const reste = Math.max(0, MAX_INSTRUCTION_CHARS - (prompt || '').length);
  const simple = retenu === SCOPE_SIMPLE;
  // DÉPLIABLE, DÉPLIÉ PAR DÉFAUT (demande d'Andrianina, 19/08). L'ampleur et son
  // sélecteur occupent le haut de la phase 2 ; les replier fait remonter les cases
  // de l'audit et les directives, donc la vue diff. Déplié par défaut : c'est la
  // décision qui pilote toute la génération, on ne la cache pas d'office.
  const [ouvert, setOuvert] = useState(true);

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="glass-card p-5 space-y-4">

      {/* Ce que l'audit recommande */}
      <div className="space-y-1">
        <button
          type="button"
          onClick={() => setOuvert((v) => !v)}
          className="flex items-center gap-2 group"
          title={ouvert ? 'Replier' : 'Déplier'}
        >
          <Sparkles size={14} className="text-sage-500" />
          <h3 className="text-sm font-semibold text-gray-800">Ampleur de la mise à jour</h3>
          {ouvert
            ? <ChevronUp size={14} className="text-gray-400 group-hover:text-gray-700" />
            : <ChevronDown size={14} className="text-gray-400 group-hover:text-gray-700" />}
        </button>
        {/* La justification dit sur QUOI elle repose : une déduction ne doit jamais
            être présentée comme une décision de l'audit. */}
        {!ouvert ? null : source === 'ampleur' ? (
          <p className="text-[11px] text-gray-500">
            L'audit recommande une <strong className="text-gray-700">{LIBELLE_DECISION[decision] || decision}</strong>.
            {justification ? ` ${justification}` : ''}
          </p>
        ) : source === 'scores' ? (
          <p className="text-[11px] text-gray-500">
            L'audit n'a pas tranché l'ampleur. D'après son <strong className="text-gray-700">score global de {audit.scores.global}/10</strong>,
            {' '}<strong className="text-gray-700">{MAJ_SCOPES[propose]?.label}</strong> est présélectionnée — à vous de confirmer.
          </p>
        ) : (
          <p className="text-[11px] text-gray-400 italic">
            Ni ampleur ni score exploitable dans l'audit — la refonte est présélectionnée par prudence.
          </p>
        )}
      </div>

      {/* Le rédacteur tranche — masqué avec le bloc, mais l'ampleur RETENUE reste
          visible dans l'en-tête replié : on ne cache jamais la décision, seulement
          les moyens de la changer. */}
      {ouvert && (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {Object.entries(MAJ_SCOPES).map(([cle, m]) => {
            const actif = retenu === cle;
            return (
              <button
                key={cle}
                type="button"
                disabled={generating}
                onClick={() => onScopeChange?.(cle)}
                className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border transition-all disabled:opacity-50 ${
                  actif ? 'bg-black text-white border-black shadow-sm' : 'bg-white text-gray-600 border-gray-200 hover:border-gray-300'
                }`}
              >
                {m.label}
                <span className={`text-[10px] ${actif ? 'text-white/60' : 'text-gray-400'}`}>{m.hint}</span>
                {cle === propose && !actif && (
                  <span className="text-[9px] uppercase tracking-wide text-sage-600 font-bold">audit</span>
                )}
              </button>
            );
          })}
        </div>
        <p className="text-[11px] text-gray-400">{MAJ_SCOPES[retenu]?.description}</p>
        {contredit && (
          <p className="text-[11px] text-amber-600 flex items-center gap-1">
            <AlertTriangle size={11} />
            Votre choix s'écarte de la recommandation de l'audit — c'est vous qui décidez, l'écart est simplement tracé.
          </p>
        )}
        {retenu === SCOPE_SIMPLE && (
          <p className="text-[11px] text-gray-400">
            Une MAJ simple doit ajouter <strong className="text-gray-600">200 mots au minimum</strong>. Le décompte réel
            sera affiché ici après la génération.
          </p>
        )}
      </div>
      )}

      {/* ── DEUX COLONNES : l'audit se coche à gauche, la vision s'écrit à droite ──
          La largeur suit l'AMPLEUR, elle n'est pas figée à 50/50 : en refonte
          l'audit porte l'essentiel du travail, en MAJ simple c'est la directive
          écrite à la main qui décide (200 mots, un H2). On donne la place à la
          colonne qui tranche. */}
      <div className={`grid gap-4 lg:grid-cols-5`}>
        <div className={simple ? 'lg:col-span-2' : 'lg:col-span-3'}>
          <AuditChecklist
            audit={audit}
            selection={auditSelection}
            onChange={onAuditSelectionChange}
            scope={retenu}
            disabled={generating}
          />
        </div>

        <div className={`space-y-1.5 ${simple ? 'lg:col-span-3' : 'lg:col-span-2'}`}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <label className="flex items-center gap-1.5 text-sm font-medium text-gray-700">
            <FileText size={13} className="text-gray-400" />
            Directives envoyées à TONTON
          </label>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={generating}
              onClick={() => onResetPrompt?.()}
              title="Reconstruire le prompt depuis mon modèle et l'audit — annule mes retouches"
              className="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-gray-500 hover:text-gray-800 hover:bg-black/5 transition-colors disabled:opacity-40"
            >
              <RotateCcw size={11} /> Reconstruire
            </button>
            <button
              type="button"
              disabled={generating || savingTemplate || !prompt.trim()}
              onClick={() => onSaveTemplate?.()}
              title="Garder ces directives comme mon modèle par défaut, réutilisé sur mes prochains articles"
              className="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-gray-500 hover:text-gray-800 hover:bg-black/5 transition-colors disabled:opacity-40"
            >
              {savingTemplate ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
              Enregistrer comme mon modèle
            </button>
          </div>
        </div>
        <textarea
          value={prompt}
          onChange={(e) => onPromptChange?.(e.target.value.slice(0, MAX_INSTRUCTION_CHARS))}
          disabled={generating}
          rows={12}
          spellCheck={false}
          maxLength={MAX_INSTRUCTION_CHARS}
          className="input-glass text-[12px] leading-relaxed font-mono resize-y w-full disabled:opacity-60"
          placeholder="Directives de génération…"
        />
        {/* COMPTEUR BLOQUANT. Le texte était coupé à 1 500 caractères au moment de
            l'envoi, en silence et au milieu d'une phrase. La saisie s'arrête
            maintenant AVANT, et le rédacteur voit venir la limite. */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <p className="text-[11px] text-gray-400 flex-1 min-w-0">
            Pré-rempli avec vos directives permanentes et ce que l'audit demande de corriger. Ajustez-le pour CET
            article — c'est ce texte exact qui part à l'IA.
          </p>
          <span
            title={`Plafond réel de l'instruction envoyée à l'IA : ${MAX_INSTRUCTION_CHARS} caractères`}
            className={`text-[10px] font-semibold shrink-0 tabular-nums ${
              reste === 0 ? 'text-red-500'
              : reste <= 120 ? 'text-amber-500'
              : 'text-gray-400'
            }`}
          >
            {prompt.length}/{MAX_INSTRUCTION_CHARS}
          </span>
        </div>
        {reste === 0 && (
          <p className="text-[11px] text-red-600 flex items-center gap-1">
            <AlertTriangle size={11} className="shrink-0" />
            Plafond atteint : la saisie est bloquée. Raccourcissez une consigne pour en ajouter une autre — au-delà,
            le texte serait coupé à l'envoi.
          </p>
        )}
        </div>
      </div>

      {/* ── Maillage interne — dernière occasion de le renseigner ─────────────
          Rendu ici parce que c'est le seul écran que TOUS les articles
          traversent avant la génération. Les paires saisies sont placées à
          100 % par le code (weaveBriefLinks) : sans ce bloc, un article venu de
          la file d'attente ne pouvait recevoir aucun lien interne nouveau. */}
      <div className="border border-indigo-100 bg-indigo-50/40 rounded-xl p-4 space-y-3">
        {auditSuggestionsCount > 0 && (
          <div className="flex items-start gap-2 bg-white/70 border border-indigo-200 rounded-lg px-3 py-2 text-[11px] text-indigo-800">
            <Check size={13} className="shrink-0 mt-0.5" />
            <span>
              Pré-rempli avec les <strong>{auditSuggestionsCount} lien{auditSuggestionsCount > 1 ? 's' : ''} suggéré{auditSuggestionsCount > 1 ? 's' : ''} par l'audit</strong>.
              Corrigez une ancre, supprimez une ligne ou ajoutez les vôtres — c'est cette liste exacte qui sera placée.
            </span>
          </div>
        )}
        <InternalLinksField
          linkRows={linkRows}
          setLinkRows={onLinkRowsChange}
          articleUrl={articleUrl}
          disabled={generating}
        />
        {/* Le silence était le vrai défaut : un brief vide produisait une MAJ sans
            AUCUN lien interne nouveau, sans que rien ne le signale. */}
        {cleanLinkRows(linkRows).length === 0 && (
          <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-[11px] text-amber-800">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" />
            <span>
              Aucune paire saisie : cette mise à jour ne recevra <strong>aucun lien interne nouveau</strong>.
              Les liens déjà présents dans l'article d'origine sont repris quoi qu'il arrive.
            </span>
          </div>
        )}
      </div>

      {/* Langue de la mise à jour : choisie AU LANCEMENT, affichée seulement ici. */}
      {!generating && (
        <div className="flex items-center gap-2 text-xs text-gray-600">
          <span className="font-semibold">Langue de la mise à jour :</span>
          <span>{LANGUES[langue]?.libelle || langue}</span>
        </div>
      )}

      {/* Lancement */}
      {!generating && (
        <button
          type="button"
          onClick={() => onGenerate?.(retenu)}
          className="flex items-center gap-2 px-4 py-2.5 bg-black text-white rounded-xl text-sm font-semibold hover:bg-gray-800 transition-colors shadow-sm"
        >
          <Sparkles size={14} />
          {dejaGenere ? 'Relancer la génération' : 'Générer la mise à jour'}
          <ArrowRight size={14} />
        </button>
      )}

      {/* En cours */}
      {generating && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-xs text-gray-600">
            <Loader2 size={13} className="animate-spin text-sage-500" />
            <span className="truncate">{step || 'Génération en cours…'}</span>
          </div>
          <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
            <div className="h-full bg-sage-500 transition-all duration-500" style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} />
          </div>
        </div>
      )}

      {/* Bilan CALCULÉ sur le texte produit */}
      {bilan && !generating && (
        <div className={`rounded-xl border p-3 space-y-1.5 ${bilan.conforme ? 'bg-emerald-50/70 border-emerald-200' : 'bg-amber-50/70 border-amber-200'}`}>
          <p className={`text-xs font-semibold flex items-center gap-1.5 ${bilan.conforme ? 'text-emerald-800' : 'text-amber-800'}`}>
            {bilan.conforme ? <Check size={12} /> : <AlertTriangle size={12} />}
            {bilan.conforme ? 'Longueur conforme' : `Minimum non atteint — il manque ${bilan.manque} mots`}
          </p>
          <p className="text-[11px] text-gray-600">
            <strong>{bilan.before}</strong> mots avant · <strong>{bilan.after}</strong> après ·{' '}
            <strong className={bilan.added >= 0 ? 'text-emerald-700' : 'text-amber-700'}>
              {bilan.added >= 0 ? '+' : ''}{bilan.added}
            </strong>
            {bilan.minimum !== null && <> · minimum requis <strong>{bilan.minimum}</strong></>}
          </p>
          {qatArticle?.strippedExternalLinks?.length > 0 && (
            <p className="text-[11px] text-amber-700">
              🔒 {qatArticle.strippedExternalLinks.length} lien(s) externe(s) ajouté(s) par l'IA ont été retiré(s) — règle liens externes.
            </p>
          )}
        </div>
      )}

      {/* ── CE QUE LA GÉNÉRATION A RÉELLEMENT PRODUIT ────────────────────────
          Les trois mesures étaient calculées, dites une fois en `onStep`, puis
          perdues : les étapes se replient et rien n'est conservé. Le plafond de
          20 mots est au moins recalculable en phase 4 ; la suroptimisation et les
          élisions étaient perdues pour de bon.

          Même ton que le bilan de longueur : un CHIFFRE, pas un jugement. Rien
          n'est réparé ici — une élision orpheline demande le genre du mot suivant,
          et un code qui devine écrit « le toiture ». On dit, le rédacteur tranche. */}
      {/* ── MODE AFFILIATION ────────────────────────────────────────────────
          Placé juste avant le lancement : c'est la dernière décision que prend
          le rédacteur, et elle change tout ce qui suit.

          Pourquoi ce mode existe : un comparatif d'affiliation est fait
          d'encarts, pas de prose — 1 714 mots de texte pour 113 Ko de HTML et 32
          liens d'affiliation sur l'article qui a motivé ce chantier. La refonte
          normale demande au modèle de RENVOYER l'article entier : elle échoue
          par construction, le verrou liens externes rejetant la génération au
          premier href manquant. Ici le modèle ne voit aucune balise. */}
      <label className="flex items-start gap-2.5 p-3 rounded-xl border border-amber-200 bg-amber-50/60 cursor-pointer">
        <input
          type="checkbox"
          checked={!!affiliation}
          onChange={(e) => onAffiliationChange?.(e.target.checked)}
          className="mt-0.5 w-4 h-4 rounded accent-amber-600"
        />
        <span className="flex-1">
          <span className="text-xs font-semibold text-gray-800">Article d'AFFILIATION</span>
          <span className="block text-[11px] text-gray-600 leading-snug mt-0.5">
            Met à jour <strong>uniquement les textes</strong>. Les URL, les images, les
            encarts comparatifs et la structure restent identiques au caractère près —
            le modèle ne reçoit aucune balise, c'est le code qui replace les liens.
          </span>
          {affiliation && (
            <span className="block text-[11px] text-amber-800 leading-snug mt-1.5">
              Dans ce mode : aucune section ajoutée, pas de FAQ, pas de TL;DR, et
              <strong> aucun lien interne ajouté</strong> — le maillage à 100 % est suspendu.
              Les paragraphes qui portent un lien sont réécrits, le lien est recollé à
              l'identique ; si le modèle abîme un repère, le paragraphe reste tel quel et
              c'est signalé.
            </span>
          )}
        </span>
      </label>

      {/* CE QUE TONTON A COMPRIS DE LA CONSIGNE DE LA LIGNE (15/12/2026).
          La consigne d'un lot est lue par l'IA, article en main, et transformée en
          instructions avant l'audit ; le code y ajoute la part de l'audit (« 3
          actions pour 7 instructions »). Le rédacteur n'a pas saisi ces
          instructions : il doit pouvoir les LIRE, sinon un texte a été réécrit en
          son nom sur des demandes qu'il n'a jamais vues. Affiché aussi quand la
          lecture a échoué — « la consigne est partie telle quelle » est une
          information, pas un silence. */}
      {dejaGenere && !generating && planConsigne && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3 space-y-1">
          <p className="text-xs font-semibold text-indigo-900">Consigne de la ligne — ce que Tonton en a compris</p>
          <p className="text-[11px] text-indigo-900/80 italic">« {planConsigne.consigne} »</p>
          {instructionsConsigne.length > 0 ? (
            <ol className="list-decimal pl-5 space-y-0.5">
              {instructionsConsigne.map((i, n) => (
                // eslint-disable-next-line react/no-array-index-key
                <li key={n} className="text-[11px] text-gray-700">{ligneInstruction(i)}</li>
              ))}
            </ol>
          ) : (
            <p className="text-[11px] text-amber-800">
              La lecture de la consigne n&apos;a rien rendu d&apos;exploitable
              {planConsigne.rapport?.echec ? ` (${planConsigne.rapport.echec})` : ''} :
              la consigne est partie telle quelle à la rédaction.
            </p>
          )}
          {planConsigne.audit && (
            <p className="text-[11px] text-gray-700">
              Audit en complément : {planConsigne.audit.actions.length} action(s) sur {planConsigne.audit.total}
              {planConsigne.audit.actions.length > 0
                ? ` — ${planConsigne.audit.actions.map((a) => `« ${a.texte} »`).join(' ; ')}.`
                : '.'}
            </p>
          )}
          {instructionsConsigne.length > 0 && (
            <p className="text-[10px] text-gray-400">
              Instructions écrites par l&apos;IA à partir de la consigne, puis transmises à la rédaction.
              À vérifier : elles ne doivent rien demander que la consigne ne demande pas.
            </p>
          )}
        </div>
      )}

      {dejaGenere && !generating && (constats.length > 0) && (
        <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3 space-y-1">
          <p className="text-xs font-semibold text-gray-700">Sur le texte produit</p>
          {constats.map((c) => (
            <p key={c.cle} className="text-[11px] text-gray-600">
              {c.icone} {c.texte}
            </p>
          ))}
          <p className="text-[10px] text-gray-400">
            Mesuré à la génération. Recomptable sur le texte courant en phase 4.
          </p>
        </div>
      )}
    </motion.div>
  );
}
