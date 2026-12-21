/**
 * src/server/pipeline.js — orchestrateur HEADLESS du pipeline QAT complet.
 *
 * Rejoue exactement ce que fait `ArticleResult.jsx` en cliquant Audit →
 * Génération → Obsolescence → Relecture, SANS AUCUN clic — pour un traitement
 * par lot (Google Sheet, à venir) sans navigateur ouvert.
 *
 * PRINCIPE : ce fichier ne réimplémente RIEN du métier IA. Il appelle les MÊMES
 * fonctions que l'UI (`runQatAudit`, `runQatRewrite`, `runReviewAgent`,
 * `runStyleFixAgent`) et les MÊMES fonctions de décision automatique
 * (`scopeProposedByAudit`, `defaultAuditSelection`, `auditSuggestedLinkRows`)
 * — jamais une réécriture parallèle qui dériverait du comportement réel de
 * l'UI avec le temps. Voir .claude/CLAUDE.md : « une seule source de vérité ».
 *
 * PLACÉ SOUS `src/` pour hériter du test runner (`react-scripts test` ne
 * découvre que `src/**`), mais N'EST JAMAIS IMPORTÉ PAR L'APP REACT — aucun
 * fichier de `index.js`/`App.js` ne le référence, donc webpack ne l'inclut
 * jamais dans le bundle client (CRA ne bundle que ce qui est réellement
 * importé depuis le point d'entrée).
 *
 * Ce module est PUR côté logique : aucune lecture de `document`/`window`/
 * `sessionStorage` ici. Ces globales n'existent QUE parce que les modules
 * importés ci-dessous (agentQat.js → diff.js/internalWeave.js, agent.js) les
 * utilisent en interne — c'est `pipelineCli.js` (racine du repo) qui les
 * simule avant d'appeler ce fichier depuis un process Node nu (jamais depuis
 * proxy.js lui-même, pour ne jamais polluer son axios partagé — voir le
 * commentaire de pipelineCli.js).
 *
 * Sous Jest, ces globales existent déjà (jest-environment-jsdom, config CRA
 * par défaut) : aucune simulation n'est nécessaire pour les tests.
 */

const axios = require('axios');
const { runQatAudit, runQatRewrite } = require('../services/agentQat');
const { LANGUE_DEFAUT } = require('../utils/langues');
const { runReviewAgent, calcCost, aggregateCallsByPass, makeTokenTracker } = require('../services/agent');
const { runLectureConsigne, PASSE_LECTURE } = require('../services/agentConsigne');
const { melangerAudit, texteAction } = require('../utils/consignePlan');
const { lignePlafonnee, creerBudget, enDollars } = require('../utils/budgetArticle');
const { runStyleFixAgent } = require('../services/agentStyle');
const { detectStylePatterns } = require('../utils/stylePatterns');
const { defaultAuditSelection } = require('../utils/auditSelection');
const { auditSuggestedLinkRows } = require('../utils/auditSuggestions');
const { cleanLinkRows } = require('../constants/majMode');
const { stripNonEditorialLinks } = require('../utils/scrapeClean');
const { SCRAPE_RETRY_DELAYS_MS, avecReessaiScrape } = require('../utils/scrapeRetry');
const { buildGenerationPrompt, DEFAULT_VERIFICATION_TEMPLATE } = require('../utils/generationPrompt');
const { SCOPE_SIMPLE, SCOPE_REFONTE, scopeProposedByAudit } = require('../constants/majPhases');
const statsReducer = require('../store/slices/statsSlice').default;
const { addArticleStat } = require('../store/slices/statsSlice');

/**
 * Fusionne deux accumulateurs de tokens EXACTEMENT comme `mergedTokenUsage`
 * dans ArticleResult.jsx : le total AFFICHÉ (miroir de l'écran) cumule toutes
 * les phases, mais CHAQUE dispatch de stats ne porte que sa PROPRE phase (voir
 * le commentaire de `dispatchPhaseStat` plus bas) — sinon audit_qat et
 * query_extraction seraient comptés deux fois dans totalByPass.
 */
const mergeTokenUsage = (a, b) => ({
  input: (a?.input || 0) + (b?.input || 0),
  output: (a?.output || 0) + (b?.output || 0),
  costUsd: (a?.costUsd || 0) + (b?.costUsd || 0),
  calls: [...(a?.calls || []), ...(b?.calls || [])],
});

/**
 * PUT /api/data/stats — lit l'état courant, applique le MÊME reducer Redux
 * que le client (aucune logique de fusion dupliquée), écrit le résultat.
 * Non bloquant : une panne stats ne doit jamais faire échouer un article dont
 * le contenu a déjà coûté de l'argent à produire.
 */
const dispatchPhaseStat = async (http, { articleId, title, tokenUsage, pass, modelPricing }) => {
  if (!articleId || !tokenUsage) return;
  try {
    const current = (await http.get('/data/stats')).data || {};
    const next = statsReducer(current, addArticleStat({
      id: articleId,
      title,
      inputTokens: tokenUsage.input,
      outputTokens: tokenUsage.output,
      costUsd: tokenUsage.costUsd,
      createdAt: new Date().toISOString(),
      pass,
      byPass: aggregateCallsByPass(tokenUsage.calls, modelPricing || null),
    }));
    await http.put('/data/stats', next);
  } catch (e) {
    console.warn(`[runner] échec dispatch stats (pass ${pass}) — coût réel non affecté :`, e.message);
  }
};

/**
 * Suivi de position Haloscan — initialisation + relevé « avant » (J+0).
 *
 * MIROIR EXACT du parcours interactif (`Articles.jsx`, `handleRun`) : même
 * paire d'appels, même moment (fin de génération, AVANT toute publication —
 * la position relevée est donc bien celle de l'ancienne version en ligne),
 * même caractère non bloquant. Rien de nouveau n'est inventé ici : ce chemin
 * rattrape un appel qu'il n'a jamais eu.
 *
 * Car `initArticleSeoTracking` n'était appelé QUE depuis `Articles.jsx`.
 * Mesuré sur la prod le 09/11/2026 : 256 MAJ en octobre, 143 en novembre,
 * AUCUNE suivie — sans un log ni une erreur. Le suivi de position s'est
 * éteint quand l'équipe est passée aux lots (dernier suivi créé fin
 * septembre 2026, les 333 suivis en base s'arrêtent là). Même classe de panne
 * silencieuse que le cron Firestore d'août : la fonctionnalité marche, son
 * appelant a disparu.
 *
 * NON BLOQUANT, et dans les deux sens :
 *   - l'init échoue → pas de suivi, mais l'article (déjà payé) part quand même ;
 *   - le relevé « avant » échoue (clé Haloscan absente → 503, SERP muet,
 *     timeout) → le suivi RESTE créé, et le cron prendra J+7 puis J+30. On perd
 *     le point de départ, jamais la série.
 */
const captureSeoBaseline = async (http, { articleId, articleUrl, targetKeyword, onStep }) => {
  const keywords = [targetKeyword].filter(Boolean);
  if (!articleId || !articleUrl || !keywords.length) return { tracked: false, baseline: false };

  try {
    await http.post(`/data/articles/${encodeURIComponent(articleId)}/seo/init`, { keywords, articleUrl });
  } catch (e) {
    onStep(`Suivi de position non initialisé — ${e.message}`);
    return { tracked: false, baseline: false };
  }

  try {
    // Marge de timeout explicite : `/haloscan/check` laisse 25 s à l'API
    // Haloscan PAR mot-clé, quand l'instance axios du runner n'en accorde que
    // 30 au total. Sans cette marge, le client abandonnerait avant le serveur
    // et le relevé « avant » manquerait précisément sur les mots-clés lents.
    const resp = await http.post('/haloscan/check', { keywords, articleUrl }, { timeout: 40000 });
    if (resp.data?.success) {
      await http.post(`/data/articles/${encodeURIComponent(articleId)}/seo/snapshot`, {
        type: 'before', capturedAt: Date.now(), results: resp.data.results || [],
      });
      onStep('Suivi de position initialisé — position de départ relevée.');
      return { tracked: true, baseline: true };
    }
  } catch (e) {
    onStep(`Suivi de position initialisé, position de départ non relevée — ${e.message}`);
    return { tracked: true, baseline: false };
  }
  onStep('Suivi de position initialisé, position de départ non relevée.');
  return { tracked: true, baseline: false };
};

/**
 * Exécute le pipeline complet (Audit → Génération → Obsolescence → Style) sur
 * UN article, du scraping à la persistance, avec les défauts déterministes
 * qui remplacent les clics manuels de l'UI (voir Phase 1 du chantier batch) :
 *   - sélection des cases d'audit  → `defaultAuditSelection(scope)`
 *   - liens internes               → `auditSuggestedLinkRows(audit)` tels quels
 *   - ampleur / depth              → `scopeProposedByAudit(audit)`, jamais 'auto'
 *     (sauf une ligne de lot marquée « refonte » ou « ciblee », qui l'impose)
 *     manuel : ce sont EXACTEMENT les valeurs que l'UI calcule elle-même avant
 *     de les proposer au rédacteur (ArticleResult.jsx:2301) — pas une nouvelle
 *     règle inventée pour le runner.
 *
 * S'ARRÊTE À LA RELECTURE. Ne publie jamais : la relecture humaine reste le
 * dernier geste avant `handlePublish`, exactement comme pour un article lancé
 * depuis l'UI (voir la question de conception posée avant ce chantier).
 *
 * @param {object} input
 * @param {string} input.articleUrl
 * @param {string} input.targetKeyword
 * @param {string} [input.instruction]      consigne libre (future colonne GSheet) —
 *   si absente, reconstruite via `buildGenerationPrompt` comme le fait l'UI par défaut
 * @param {object} [input.modelSelections]
 * @param {object} [input.modelPricing]
 * @param {number} [input.maxEssaisIA]  nb max d'essais par appel IA (audit + rédaction) --
 *   undefined = défaut agentQat.js (MAX_ESSAIS_IA)
 * @param {Array}  [input.skills]           déjà chargés par l'appelant (GET /api/data/skills)
 * @param {Array}  [input.knowledge]        déjà chargés par l'appelant (GET /api/data/knowledge)
 * @param {Array}  [input.wpSites]
 * @param {string} input.launchedByUid      identité de l'auteur du batch → assigneeId/lastModifiedBy
 * @param {string} input.launchedByName     nom affiché → lastModifiedBy
 * @param {string} input.apiBaseUrl         ex. http://127.0.0.1:3001/api
 * @param {string} input.authToken          JWT interne miné par l'appelant (proxy.js), jamais par ce fichier
 * @param {function} [input.onStep]         log de progression (une ligne par étape)
 */
const runArticlePipeline = async (input) => {
  const {
    articleUrl, targetKeyword, instruction = '',
    // Choix de la ligne du lot (« maj » = selon l'audit | « ciblee » | « refonte »).
    // Voir le calcul de `scope` plus bas.
    majType = '',
    // Langue de rédaction du LOT (`batches.data.language`). Absente = français,
    // comportement inchangé.
    language = LANGUE_DEFAUT,
    modelSelections = null, modelPricing = null,
    // Réglages "traitement en lot" (Paramètres -> settings.json batchTuning) --
    // undefined quand l'appelant ne les fournit pas (flux manuel /run-article-pipeline,
    // ou ancien appelant) : runQatAudit/runQatRewrite retombent alors sur leur
    // propre défaut (MAX_ESSAIS_IA, agentQat.js), comportement inchangé.
    maxEssaisIA,
    skills: skillsInput = null, knowledge: knowledgeInput = null,
    wpSites = [], existingWpData = null,
    launchedByUid = null, launchedByName = 'Batch',
    apiBaseUrl, authToken,
    onStep = () => {},
  } = input;

  if (!articleUrl) throw new Error('articleUrl requis');
  if (!targetKeyword) throw new Error('targetKeyword requis');
  if (!apiBaseUrl || !authToken) throw new Error('apiBaseUrl et authToken requis (transport HTTP interne)');

  const http = axios.create({
    baseURL: apiBaseUrl,
    headers: { Authorization: `Bearer ${authToken}` },
    timeout: 30000,
  });

  // Skills/knowledge sont chargés UNE FOIS par l'appelant du batch (identiques
  // pour tous les articles du lot) ; en Phase 1 (vérification manuelle), on
  // les charge ici directement — même endpoint que le bootstrap Redux de l'UI.
  //
  // /skills et /knowledge n'existent QUE sous /data (data-api.js) -- jamais à
  // la racine /api. Sans le préfixe, la requête tombait sur le catch-all SPA
  // de proxy.js qui renvoie du HTML (200, donc jamais rejeté), et ce HTML
  // (une chaîne, tronquée par `?? []` seulement si null/undefined -- pas si
  // "juste truthy") finissait tel quel dans getBrainSkills() :
  // `(skills || []).filter is not a function`. Constaté sur 3/3 articles
  // réels le 30 août 2026, jamais vu avant faute d'avoir déjà atteint ce
  // point du pipeline en prod (les deux pannes précédentes bloquaient plus
  // tôt). La vérification `Array.isArray` fait échouer fort toute nouvelle
  // dérive de ces routes, plutôt que de continuer sans skills en silence.
  const fetchDataArray = async (path) => {
    const { data } = await http.get(path);
    if (!Array.isArray(data)) {
      throw new Error(`GET ${path} n'a pas renvoyé un tableau (reçu ${typeof data}) -- route API cassée ou déplacée`);
    }
    return data;
  };
  const skills = skillsInput ?? (await fetchDataArray('/data/skills'));
  const knowledge = knowledgeInput ?? (await fetchDataArray('/data/knowledge'));

  // ── Étape 0 — récupération du contenu, MÊME endpoint que l'UI (Articles.jsx)
  // et MÊME politique de réessai qu'elle (utils/scrapeRetry.js) -- avant le 24
  // septembre 2026, ce chemin headless appelait /scrape en direct, sans
  // repasser par ce réessai : constaté en prod sur un lot réel où 3 articles
  // sont morts en ~2 s sur un simple 503 transitoire du site source, sans la
  // moindre tentative de rattrapage. `timeout: 50000` aligné sur le budget
  // serveur de la route (45 s, proxy.js) -- au-dessus, jamais en dessous, sans
  // quoi le client abandonnerait avant que le serveur ait fini d'essayer.
  onStep('Récupération du contenu de l\'article...');
  let essaiScrape = 0;
  const scraped = (await avecReessaiScrape(
    () => http.post('/scrape', { url: articleUrl }, { timeout: 50000 }),
    {
      onRetry: (err, delayMs) => {
        essaiScrape += 1;
        onStep(`⚠️ Récupération de l'article — échec transitoire (${err.response?.status}), nouvel essai dans ${delayMs / 1000}s (${essaiScrape}/${SCRAPE_RETRY_DELAYS_MS.length})...`);
      },
    },
  )).data;
  const scrapedHtml = scraped?.content || scraped?.html || '';
  if (!scrapedHtml.trim()) throw new Error('Contenu de l\'article vide après scraping');
  const title = scraped?.title || '';
  // Encart ajouté par le thème (ex. « Nous recommandons Philibert ») : déjà retiré
  // par /api/scrape, avec ses copies d'une MAJ précédente. On le DIT à l'étape.
  const injected = scraped?.injected;
  if (injected && (injected.retires?.length || injected.copies?.length)) {
    onStep(`Bloc(s) ajouté(s) par le thème exclu(s) de la MAJ : ${injected.retires.map((b) => `« ${b.extrait.slice(0, 40)}… »`).join(', ')}${injected.copies.length ? ` — ${injected.copies.length} copie(s) d'une MAJ précédente retirée(s)` : ''}`);
  }

  // Même point de nettoyage que le flux interactif (Articles.jsx, "point de
  // passage unique" des trois sources) -- jamais appliqué ici jusqu'à
  // présent : les boutons de suivi Google captés par le scraping (Discover,
  // "Ajouter comme source préférée") passaient tels quels dans sourceHtml
  // pour tout article de LOT, le verrou liens externes forçant alors l'IA à
  // les reproduire dans la prose ou à rejeter la génération. `document` est
  // simulé par pipelineCli.js avant ce require -- la fonction fonctionne
  // hors navigateur exactement comme sous Jest.
  const ingestion = stripNonEditorialLinks(scrapedHtml);
  if (ingestion.removed.length) {
    onStep(`${ingestion.removed.length} bouton(s) de suivi Google retiré(s) du contenu scrapé`);
  }
  const contentHtml = ingestion.html;

  let tokenUsage = { input: 0, output: 0, costUsd: 0, calls: [] };
  let articleId = null;

  // ── Étape 0 — LECTURE DE LA CONSIGNE, AVANT L'AUDIT (15/12/2026) ──────────
  // Décision d'Andrianina : « faire une analyse / compréhension de la consigne en
  // lisant l'article donné, et ensuite générer des instructions bien claires avant
  // même de faire l'audit ». Voir `consignePlan.js`.
  //
  // LANCÉE ici, ATTENDUE après l'audit : l'appel est court et l'audit dure des
  // minutes, donc la lecture n'allonge pas le traitement de l'article. Elle ne
  // dépend pas de l'audit et l'audit ne dépend pas d'elle — c'est le MÉLANGE,
  // plus bas, qui les réunit.
  // NON BLOQUANTE : le service rend une liste vide sur tout échec, et le `catch`
  // ci-dessous couvre l'imprévu — un audit qui échoue ne doit pas laisser derrière
  // lui une promesse rejetée et non écoutée.
  const consigne = String(instruction || '').trim();
  const lectureEnCours = consigne
    ? Promise.resolve()
      .then(() => runLectureConsigne({
        consigne, sourceHtml: contentHtml, targetKeyword, modelSelections, onStep, onReplace: onStep,
      }))
      .catch((e) => {
        onStep(`⚠️ Lecture de la consigne impossible (${e && e.message}) — la consigne part telle quelle.`);
        return null;
      })
    : null;

  // ── Étape 1 — Audit QAT ──────────────────────────────────────────────────
  onStep('Audit QAT...');
  const auditRes = await runQatAudit({
    content: contentHtml,
    contentHtml,
    skills, knowledge, articleUrl, targetKeyword,
    language,
    wpSites, existingWpData,
    modelPricing, modelSelections, maxEssaisIA,
    onStep,
  });
  if (!auditRes.audit) {
    throw new Error(`Audit illisible ou échoué${auditRes.apiError ? ` — ${auditRes.apiError}` : ''}`);
  }
  const auditJson = auditRes.audit;
  tokenUsage = mergeTokenUsage(tokenUsage, auditRes.tokenUsage);

  // La lecture de la consigne est terminée depuis longtemps : on la récupère.
  // Son coût est compté AVEC la phase d'audit (pass 1) — elle a tourné pendant
  // lui, et un coût qu'on ne ventile nulle part est un coût qui disparaît de la
  // facture (leçon de la passe de gras, règle 10).
  const lecture = lectureEnCours ? await lectureEnCours : null;
  const planConsigne = (lecture && Array.isArray(lecture.instructions)) ? lecture.instructions : [];
  let phaseAuditTokens = auditRes.tokenUsage;
  if (lecture && Array.isArray(lecture.usages) && lecture.usages.length) {
    const { acc, track } = makeTokenTracker();
    lecture.usages.forEach((u) => track(u, PASSE_LECTURE));
    const lectureTokens = { ...acc, costUsd: calcCost(acc.calls, modelPricing || null) };
    tokenUsage = mergeTokenUsage(tokenUsage, lectureTokens);
    phaseAuditTokens = mergeTokenUsage(auditRes.tokenUsage, lectureTokens);
  }

  // ── Défauts déterministes (remplacent les clics manuels de la phase 2) ──
  // ── AMPLEUR : le choix de la ligne PRIME sur l'audit ────────────────────────
  // La colonne `maj_type` existe depuis la création des lots mais aucun code ne la
  // lisait : l'ampleur venait de l'audit seul, quoi qu'on ait choisi.
  //
  // Trois valeurs, et le défaut ne change PAS :
  //   • « refonte » → réécriture complète, quoi que recommande l'audit ;
  //   • « ciblee »  → MAJ ciblée, quoi que recommande l'audit (décision
  //                   d'Andrianina, 17/11/2026 : en lot, on ne pouvait pas obtenir
  //                   une vraie MAJ ciblée, l'audit recommandant une refonte pour
  //                   la quasi-totalité des articles — 0 sur 1 000 en MAJ ciblée) ;
  //   • « maj » ou rien → l'audit décide, comme avant.
  //
  // « maj » reste « selon l'audit » PARCE QUE c'est la valeur par défaut de toute
  // ligne, et celle que l'import GSheet pose sur toute cellule sans étiquette ET
  // sur `[MAJ]` : on ne peut pas distinguer « ciblée choisie » de « rien choisi ».
  // La forcer ferait passer en MAJ ciblée tous les lots existants, y compris les
  // articles que l'audit juge à refaire. D'où une valeur NEUVE, « ciblee » : une
  // MAJ ciblée ne s'obtient que par un choix explicite.
  //
  // `scope` unique : l'ampleur, la sélection des cases d'audit et le prompt de
  // génération en dérivent tous. Forcer seulement `depth` laisserait la sélection
  // d'une refonte (factuel + P1) avec une MAJ ciblée, ou l'inverse.
  const scopeAudit = scopeProposedByAudit(auditJson);
  // Comparaisons explicites, pas une table indexée par `majType` : la valeur vient
  // d'une colonne libre (VARCHAR) et `{…}['constructor']` rendrait une FONCTION.
  const scopeImpose = majType === 'refonte' ? SCOPE_REFONTE
    : majType === 'ciblee' ? SCOPE_SIMPLE
    : null;
  const scope = scopeImpose || scopeAudit;
  if (scope !== scopeAudit) {
    onStep(scope === SCOPE_REFONTE
      ? 'Refonte imposée par le lot — l\'audit recommandait une MAJ ciblée.'
      : 'MAJ ciblée imposée par le lot — l\'audit recommandait une refonte.');
  }
  const depth = scope === SCOPE_SIMPLE ? 'ciblee' : 'refonte';
  const internalLinks = cleanLinkRows(auditSuggestedLinkRows(auditJson), articleUrl);
  // ── CONSIGNE = FIL CONDUCTEUR DE LA MAJ ─────────────────────────────────────
  // Décision d'Andrianina, 17/11/2026 : « dès qu'une instruction est renseignée,
  // elle sert de fil conducteur. L'audit vient compléter uniquement le
  // nécessaire ou les standards des MAJ, mais la consigne est le fil conducteur. »
  //
  // Trois effets, tous conditionnés à une consigne RÉELLEMENT saisie :
  //   1. elle REMPLACE les directives rédigées à partir de l'audit
  //      (`buildGenerationPrompt`) — elle ne s'y ajoute pas ;
  //   2. la sélection des cases d'audit se réduit au MINIMUM : celle d'une MAJ
  //      simple (`recent_context`, les données à jour). Les actions prioritaires
  //      et les écarts SEO/GEO sont des directives CONCURRENTES de la consigne ;
  //      les standards d'une MAJ (20 mots, gras, FAQ, liens) n'en dépendent pas,
  //      ils sont tenus en dur dans le prompt de rédaction ;
  //   3. `consigneFilConducteur` renverse le cadrage dans le prompt : l'audit n'y
  //      « pilote » plus la réécriture, il la complète.
  // Le factuel écarté (`a_supprimer`, `sources_check`) n'est pas perdu en silence :
  // la sélection est enregistrée dans `qatBrief`, et la publication redemande
  // confirmation (`unselectedFactualFields`, ArticleResult.jsx).
  //
  // L'AMPLEUR, elle, reste pilotée par le menu de la ligne : une consigne ne
  // décide pas de ciblée ou de refonte.
  // Sans consigne, rien ne change : sélection d'après l'ampleur, directives
  // rédigées par `buildGenerationPrompt`.
  //
  // ── EXCEPTION : « REFONTE » CHOISIE SUR LA LIGNE + CONSIGNE ─────────────────
  // Décision d'Andrianina, 15/12/2026. Sur une ligne dont le menu impose la
  // refonte, les actions prioritaires de l'audit (P1, comme une refonte sans
  // consigne) partent AUSSI. Le point 2 ci-dessus les écartait comme
  // « concurrentes de la consigne » : vrai pour une MAJ ciblée, mais une refonte
  // menée par une consigne courte (« change l'introduction, les H2 et les
  // paragraphes ») n'avait alors plus rien pour savoir QUOI refaire — quatre
  // articles sont revenus quasi identiques à l'original (règle 13).
  //   • Le reste du minimum ne bouge pas : le factuel reste écarté (et confirmé à
  //     la publication), les écarts SEO/GEO et le TL;DR aussi — une refonte sans
  //     consigne ne les envoie pas davantage.
  //   • `majType`, pas `scope` : une ligne « Selon l'audit » dont l'audit conclut
  //     à une refonte garde le minimum. L'exception vaut pour un CHOIX explicite.
  //   • La consigne reste le fil conducteur : elle remplace toujours les
  //     directives rédigées, et prime sur une action qui la contredit (l'en-tête
  //     de l'audit le dit au modèle, voir `enteteAudit` dans agentQat.js).
  //
  // ── MÉLANGE 70 / 30 : INSTRUCTIONS DE LA CONSIGNE + PART DE L'AUDIT ─────────
  // Décision d'Andrianina, 15/12/2026 : « mixer l'instruction et l'audit (70 %
  // instruction et 30 % audit) avant la génération », traduit avec elle par
  // « 3 actions de l'audit pour 7 instructions ». Fait par le CODE
  // (`melangerAudit`), sans appel IA :
  //   • toutes les instructions partent, à la fin du message de la rédaction ;
  //   • l'audit complète par `quota` actions, P1 d'abord — plus les données à
  //     jour (`recent_context`), déjà dans le minimum.
  // Vaut pour TOUTE ligne avec consigne, ciblée comme refonte : le mélange
  // REMPLACE les deux cas ci-dessus (minimum seul / minimum + toutes les P1).
  // L'audit réduit aux actions retenues part à la rédaction ; l'audit ENTIER reste
  // enregistré et affiché. Le factuel reste écarté et confirmé à la publication.
  //
  // REPLI : si la lecture n'a rien rendu (échec, réponse illisible, tout refusé),
  // `melange` est null et les deux cas d'avant s'appliquent, à l'identique.
  const melange = (consigne && planConsigne.length) ? melangerAudit(planConsigne, auditJson) : null;
  const auditSelection = !consigne
    ? defaultAuditSelection(scope)
    : melange
      ? { ...defaultAuditSelection(SCOPE_SIMPLE), priority_actions: melange.priorites }
      : majType === 'refonte'
        ? { ...defaultAuditSelection(SCOPE_SIMPLE), priority_actions: defaultAuditSelection(SCOPE_REFONTE).priority_actions }
        : defaultAuditSelection(SCOPE_SIMPLE);
  if (melange) {
    onStep(`Mélange consigne / audit : ${planConsigne.length} instruction(s) tirée(s) de la consigne, `
      + `${melange.actions.length} action(s) de l'audit en complément (sur ${melange.total}).`);
    melange.actions.forEach((a) => onStep(`   + [${a.priority}] ${texteAction(a)}`));
  } else if (consigne && majType === 'refonte') {
    const retenues = auditSelection.priority_actions;
    const nombre = (Array.isArray(auditJson.priority_actions) ? auditJson.priority_actions : [])
      .filter((a) => retenues.includes(a && a.priority)).length;
    if (nombre) onStep(`Refonte avec consigne : ${nombre} action(s) prioritaire(s) de l'audit transmise(s) en complément.`);
  }
  const finalInstruction = consigne || buildGenerationPrompt({
    audit: auditJson, scope, targetKeyword, selection: auditSelection,
  });

  // ── PLAFOND DE COÛT DE L'ARTICLE (21/12/2026, `budgetArticle.js`) ───────────
  // Décision d'Andrianina : le total d'un article ne dépasse pas 0,60 $, « uniquement
  // pour (MAJ ciblée, refonte) avec consigne » — les lignes où la lecture de la
  // consigne, les reprises et la réécriture ciblée s'ajoutent à la rédaction
  // (1,03 $ mesuré le 17/12/2026 sur une refonte avec consigne).
  // Deux effets, sur ces lignes seulement :
  //   1. la rédaction reçoit un BUDGET — ce que l'article a déjà coûté (audit,
  //      lecture de la consigne), le plafond, la réserve des passes qui suivent —
  //      et ne lance une reprise complète ou un tour de réécriture ciblée que s'il
  //      le couvre ;
  //   2. l'obsolescence et le style tournent SANS raisonnement (le gras aussi,
  //      mais pour tous les articles : voir agentBold.js).
  // Toute autre ligne : `budget` est null, rien ne change.
  const plafonne = lignePlafonnee({ consigne, majType });
  const budget = plafonne ? creerBudget({ depenseUsd: tokenUsage.costUsd }) : null;
  if (budget) {
    onStep(`Plafond de coût : ${enDollars(budget.plafondUsd)} pour l'article — ${enDollars(budget.depenseUsd)} déjà dépensés (audit), `
      + `${enDollars(budget.reserveUsd)} réservés au gras, à l'obsolescence et au style.`);
  }

  // ── Étape 2 — Génération (inclut la passe de gras, voir agentQat.js) ─────
  onStep('Génération de l\'article...');
  const genRes = await runQatRewrite({
    content: contentHtml, contentHtml,
    // Avec un mélange : l'audit réduit à sa part (les actions retenues).
    audit: melange ? melange.audit : auditJson,
    skills, knowledge, articleUrl, targetKeyword,
    internalLinks, auditSelection, depth,
    language,
    instruction: finalInstruction,
    consigneFilConducteur: !!consigne,
    planConsigne,
    ...(budget ? { budget } : {}),
    modelPricing, modelSelections, maxEssaisIA,
    onStep, onReplace: onStep,
  });
  const rawHtml = genRes.article?.html || '';
  if (!rawHtml.trim()) throw new Error('Article vide renvoyé par la génération');
  tokenUsage = mergeTokenUsage(tokenUsage, genRes.tokenUsage);

  // ── Persistance — MÊME appel que ArticleResult.jsx (saveArticle) ────────
  // /articles n'existe QUE sous /data (data-api.js) -- jamais à la racine
  // /api, exactement comme /skills et /knowledge plus haut (même bug, même
  // symptôme : la requête tombait sur le catch-all SPA de proxy.js, qui
  // répond 200 avec du HTML, donc jamais rejetée par axios -- `saved.id`
  // valait `undefined` en silence. Conséquence réelle : AUCUN article batch
  // n'était jamais enregistré, malgré un statut "Fait" -- rien à relire.
  // Repéré le 31 août 2026 en cherchant pourquoi aucun lien de relecture
  // n'était possible depuis /lots ni depuis l'email de fin de lot.
  onStep('Enregistrement de l\'article...');
  const saved = (await http.post('/data/articles', {
    title: title || genRes.article.titreSeo || targetKeyword,
    url: articleUrl,
    updatedContent: rawHtml,
    assigneeId: launchedByUid,
    lastModifiedBy: launchedByName,
    majMode: 'qat',
    auditJson,
    // Même transformation que ArticleResult.jsx (`qatArticle.html` est retiré :
    // c'est déjà `updatedContent`) -- SANS ce champ, derivePhaseStatus()
    // (src/constants/majPhases.js) ne peut pas savoir que la génération a eu
    // lieu : elle ne marque la phase 2 "terminée" que sur qatArticle ou des
    // diffs, jamais sur updatedContent seul (qui porte aussi l'article
    // D'ORIGINE juste après l'audit). Constaté le 31 août 2026 : un article
    // batch réellement généré rouvrait sur "Audit terminé, Génération à
    // faire", alors que le contenu réécrit était bien là.
    // `planConsigne` : la consigne de la ligne, les instructions que Tonton en a
    // tirées, et les actions d'audit retenues en complément. Sans cela, le
    // rédacteur voit un article réécrit sans savoir CE QUI A ÉTÉ DEMANDÉ en son
    // nom — et les messages `onStep` meurent avec le lot (leçon du gras, règle 10).
    // Enregistré aussi quand la lecture a ÉCHOUÉ : le rapport dit pourquoi.
    qatArticle: {
      ...(({ html: _html, ...rest }) => rest)(genRes.article),
      ...(consigne && lecture && lecture.rapport ? {
        planConsigne: {
          consigne,
          instructions: planConsigne,
          rapport: lecture.rapport,
          audit: melange
            ? { quota: melange.quota, total: melange.total, actions: melange.actions.map((a) => ({ priority: a.priority, texte: texteAction(a) })) }
            : null,
        },
      } : {}),
    },
    qatBrief: { targetKeyword, internalLinks, auditSelection, language },
    majDepth: depth,
  })).data;
  articleId = saved?.id;
  // Même garde-fou que fetchDataArray() ci-dessus (forme de réponse) : sans
  // lui, un id manquant continuait la pipeline en silence jusqu'à "Fait" --
  // un article payé, généré, jamais réellement enregistré ni relisable.
  if (!articleId) {
    throw new Error(`POST /data/articles n'a pas renvoyé d'id (reçu ${JSON.stringify(saved).slice(0, 200)}) -- article non enregistré`);
  }

  await dispatchPhaseStat(http, {
    articleId, title,
    tokenUsage: phaseAuditTokens, pass: 1, modelPricing,
  });
  await dispatchPhaseStat(http, {
    articleId, title,
    tokenUsage: genRes.tokenUsage, pass: 2, modelPricing,
  });

  // ── Étape 3 — Obsolescence (même moteur que la "passe 2" historique) ────
  onStep('Vérification de l\'obsolescence...');
  let currentHtml = rawHtml;
  const obsoRes = await runReviewAgent({
    content: currentHtml,
    firstPassUpdates: [],
    firstPassAnalysis: '',
    skills, knowledge,
    modelPricing, modelSelections,
    depth,
    instruction: DEFAULT_VERIFICATION_TEMPLATE,
    articleUrl,
    // Ligne sous plafond de coût : passe sans raisonnement (voir plus haut).
    ...(plafonne ? { sansRaisonnement: true } : {}),
    onStep,
  });
  tokenUsage = mergeTokenUsage(tokenUsage, obsoRes.tokenUsage);
  // Même forme que le dispatch normal (ArticleResult.jsx, ligne ~2068) --
  // sans elle, derivePhaseStatus() ne marque jamais la phase 3 "terminée"
  // (aUneVerif ne regarde que rec.obsolescenceReport), et les suggestions
  // payées par cette passe étaient jusqu'ici invisibles au relecteur : nulle
  // part enregistrées, malgré le coût réel engagé pour les produire.
  // POST /data/articles avec un id existant fait un MERGE (voir data-api.js),
  // jamais un écrasement des autres champs déjà posés au premier appel.
  await http.post('/data/articles', {
    id: articleId,
    obsolescenceReport: {
      suggestions: Array.isArray(obsoRes.updates) ? obsoRes.updates : [],
      texteVerifie: currentHtml,
      at: Date.now(),
    },
  });
  await dispatchPhaseStat(http, {
    articleId, title,
    tokenUsage: obsoRes.tokenUsage, pass: 3, modelPricing,
  });

  // ── Étape 4 — Style (Relecture) ──────────────────────────────────────────
  onStep('Correction de style...');
  const { findings } = detectStylePatterns(currentHtml);
  let styleRes = { tokenUsage: null };
  if (findings.length) {
    styleRes = await runStyleFixAgent({
      findings, modelSelections, modelPricing, onStep,
      ...(plafonne ? { sansRaisonnement: true } : {}),
    });
    if (styleRes.tokenUsage) tokenUsage = mergeTokenUsage(tokenUsage, styleRes.tokenUsage);
  }
  await dispatchPhaseStat(http, {
    articleId, title,
    tokenUsage: styleRes.tokenUsage, pass: 4, modelPricing,
  });

  // ── Mise à jour finale du HTML (verrou identique à updateArticleHtml) ───
  if (currentHtml !== rawHtml) {
    await http.put(`/data/articles/${encodeURIComponent(articleId)}/html`, {
      updatedContent: currentHtml,
      editorMeta: launchedByName,
    });
  }

  // Suivi de position — DERNIER geste, une fois le HTML définitif écrit : un
  // échec Haloscan ne doit jamais remettre en cause un article enregistré.
  const seo = await captureSeoBaseline(http, { articleId, articleUrl, targetKeyword, onStep });

  // ── PLAFOND DE COÛT : LE COMPTE FINAL, DIT ──────────────────────────────────
  // Le plafond se tient à l'avance, par une réserve et des estimations : seul ce
  // total dit s'il a tenu. Un dépassement n'est jamais silencieux — c'est lui qui
  // dira s'il faut resserrer les réserves (`RESERVES_USD`) ou si une rédaction a
  // dû être refaite (réponse illisible, lien externe perdu : jamais sous garde-fou).
  const coutTotal = Number((tokenUsage.costUsd || 0).toFixed(4));
  const bilanBudget = budget
    ? { plafondUsd: budget.plafondUsd, coutUsd: coutTotal, depasse: coutTotal > budget.plafondUsd }
    : null;
  if (bilanBudget) {
    onStep(bilanBudget.depasse
      ? `⚠️ Plafond de coût DÉPASSÉ : ${enDollars(coutTotal)} pour ${enDollars(budget.plafondUsd)}. Aucune étape n'a été sautée — `
        + 'les étapes obligatoires (audit, rédaction, gras, obsolescence, style) ont coûté plus que prévu.'
      : `Coût de l'article : ${enDollars(coutTotal)} (plafond ${enDollars(budget.plafondUsd)}).`);
  }

  onStep('Terminé — en attente de relecture humaine.');
  return {
    articleId,
    articleUrl,
    scope, depth,
    tokenUsage,
    // null hors plafond. Remonté au lot pour que le dépassement se lise dans le
    // journal sans refaire l'addition.
    budget: bilanBudget,
    // Remontés au lot pour que « aucun suivi créé » soit visible dans le
    // journal plutôt que déductible : c'est l'absence de signal qui a laissé
    // la panne durer six semaines.
    seoTracked: seo.tracked,
    seoBaseline: seo.baseline,
    obsolescenceSuggestions: Array.isArray(obsoRes?.updates) ? obsoRes.updates : [],
    styleFindingsCount: findings.length,
    stylePropositionsCount: (styleRes.proposals || []).length,
  };
};

module.exports = { runArticlePipeline, mergeTokenUsage, captureSeoBaseline };
