/* eslint-env jest */
/**
 * pipeline.test.js — le runner headless doit rejouer EXACTEMENT les défauts
 * automatiques que l'UI calcule elle-même (scope/depth/sélection/liens), et
 * ne jamais appeler une passe IA que son propre résultat ne justifie pas
 * (ex. la passe de style quand `detectStylePatterns` ne trouve rien).
 *
 * Seules les fonctions qui APPELLENT CLAUDE et le transport HTTP sont
 * mockées — tout le reste (scopeProposedByAudit, defaultAuditSelection,
 * auditSuggestedLinkRows, cleanLinkRows, buildGenerationPrompt,
 * detectStylePatterns, le reducer statsSlice) est le VRAI code : c'est
 * justement leur enchaînement correct qu'on vérifie.
 */
jest.mock('../services/agentQat', () => ({
  runQatAudit: jest.fn(),
  runQatRewrite: jest.fn(),
}));
jest.mock('../services/agent', () => {
  const actual = jest.requireActual('../services/agent');
  return { ...actual, runReviewAgent: jest.fn() };
});
jest.mock('../services/agentStyle', () => ({
  runStyleFixAgent: jest.fn(),
}));
// La lecture de la consigne APPELLE CLAUDE : mockée comme les autres passes.
jest.mock('../services/agentConsigne', () => ({
  runLectureConsigne: jest.fn(),
  PASSE_LECTURE: 'query_extraction',
}));
jest.mock('axios');

// eslint-disable-next-line import/first
const axios = require('axios');
// eslint-disable-next-line import/first
const { runQatAudit, runQatRewrite } = require('../services/agentQat');
// eslint-disable-next-line import/first
const { runReviewAgent } = require('../services/agent');
// eslint-disable-next-line import/first
const { runStyleFixAgent } = require('../services/agentStyle');
// eslint-disable-next-line import/first
const { runLectureConsigne } = require('../services/agentConsigne');
// eslint-disable-next-line import/first
const { runArticlePipeline } = require('./pipeline');

const usage = (input, output, pass) => ({
  input, output, costUsd: input / 1e6 + output / 1e6,
  calls: [{ model: 'claude-sonnet-5', pass, input, output }],
});

// Audit MAJ CIBLÉE (`maj_ciblee`) → scope SIMPLE → depth 'ciblee'. Une seule
// paire de maillage suggérée, pour vérifier qu'elle est reprise TELLE QUELLE.
const AUDIT_SIMPLE = {
  ampleur: { decision: 'maj_ciblee' },
  scores: { global: 8 },
  internal_linking: { liens_entrants: [{ ancre: 'guide complet', url: 'https://site.fr/guide' }] },
};

const fakeHttp = () => ({
  get: jest.fn(async (url) => {
    if (url === '/data/skills') return { data: [{ id: 's1', brainMode: true }] };
    if (url === '/data/knowledge') return { data: [] };
    if (url === '/data/stats') return { data: { totalArticles: 0, history: [], totalByPass: {} } };
    throw new Error(`GET inattendu: ${url}`);
  }),
  post: jest.fn(async (url) => {
    if (url === '/scrape') return { data: { content: '<p>Article original.</p>', title: 'Titre original' } };
    if (url === '/data/articles') return { data: { id: 'art-123' } };
    // Suivi de position Haloscan (J+0) -- mêmes routes que le parcours interactif.
    if (url === '/haloscan/check') return { data: { success: true, results: [{ keyword: 'mot cle', position: 12 }] } };
    if (/^\/data\/articles\/[^/]+\/seo\/(init|snapshot)$/.test(url)) return { data: { ok: true } };
    throw new Error(`POST inattendu: ${url}`);
  }),
  put: jest.fn(async () => ({ data: { ok: true } })),
});

const baseInput = () => ({
  articleUrl: 'https://site.fr/article',
  targetKeyword: 'mot cle',
  launchedByUid: 'uid-1',
  launchedByName: 'Andrianina',
  apiBaseUrl: 'http://127.0.0.1:3001/api',
  authToken: 'jwt-de-test',
});

describe('runArticlePipeline — validation d\'entrée', () => {
  test('rejette sans articleUrl', async () => {
    await expect(runArticlePipeline({ ...baseInput(), articleUrl: '' }))
      .rejects.toThrow('articleUrl');
  });

  test('rejette sans targetKeyword', async () => {
    await expect(runArticlePipeline({ ...baseInput(), targetKeyword: '' }))
      .rejects.toThrow('targetKeyword');
  });

  test('rejette sans apiBaseUrl/authToken — jamais de requête HTTP à l\'aveugle', async () => {
    await expect(runArticlePipeline({ ...baseInput(), authToken: '' }))
      .rejects.toThrow('apiBaseUrl et authToken');
  });
});

describe('runArticlePipeline — chemin complet', () => {
  let http;

  beforeEach(() => {
    jest.clearAllMocks();
    http = fakeHttp();
    axios.create = jest.fn(() => http);

    runQatAudit.mockResolvedValue({ audit: AUDIT_SIMPLE, tokenUsage: usage(1000, 500, 'audit_qat') });
    runQatRewrite.mockResolvedValue({
      article: { html: '<p>Article réécrit, correct et sobre.</p>', titreSeo: 'Titre SEO' },
      tokenUsage: usage(2000, 1000, 'refonte'),
    });
    runReviewAgent.mockResolvedValue({ updates: [], tokenUsage: usage(500, 200, 'obsolescence') });
    // Par défaut la lecture de la consigne ne rend RIEN : tous les tests d'avant
    // décrivent alors le repli — le comportement d'avant elle, à l'identique.
    runLectureConsigne.mockResolvedValue({ instructions: [], usages: [], rapport: null });
  });

  test('la passe d\'obsolescence reçoit l\'URL de l\'article (liens externes des propositions en nofollow)', async () => {
    await runArticlePipeline(baseInput());
    expect(runReviewAgent).toHaveBeenCalledTimes(1);
    expect(runReviewAgent.mock.calls[0][0].articleUrl).toBe(baseInput().articleUrl);
  });

  test('déduit scope=simple / depth=ciblee depuis un audit "maj_ciblee", et reprend le maillage suggéré tel quel', async () => {
    await runArticlePipeline(baseInput());

    expect(runQatRewrite).toHaveBeenCalledTimes(1);
    const args = runQatRewrite.mock.calls[0][0];
    expect(args.depth).toBe('ciblee');
    expect(args.internalLinks).toEqual([{ anchor: 'guide complet', url: 'https://site.fr/guide' }]);
    // MAJ simple → sélection = recent_context seul (defaultAuditSelection).
    expect(args.auditSelection).toMatchObject({ recent_context: true, a_supprimer: false, sources_check: false });
  });

  // ── CONSIGNE = DIRECTIVE MAJEURE (décision d'Andrianina, 17/11/2026) ────────
  // « L'audit ajoute les essentiels, mais la consigne sert de directive majeure. »
  // Deux choses à verrouiller ENSEMBLE : la consigne REMPLACE les directives
  // rédigées par l'audit, ET l'audit part quand même (c'est lui qui fournit les
  // essentiels) — sans quoi une consigne ferait perdre tout l'audit.
  describe('la consigne du lot', () => {
    test('REMPLACE les directives rédigées par l\'audit : elle part telle quelle, sans ajout', async () => {
      await runArticlePipeline({ ...baseInput(), instruction: 'Ajoute une section sur le prix au m2.' });
      const args = runQatRewrite.mock.calls[0][0];
      expect(args.instruction).toBe('Ajoute une section sur le prix au m2.');
    });

    test('l\'audit PART QUAND MÊME : conclusions et sélection transmises, indépendamment de la consigne', async () => {
      await runArticlePipeline({ ...baseInput(), instruction: 'Ajoute une section sur le prix au m2.' });
      const args = runQatRewrite.mock.calls[0][0];
      expect(args.audit).toBe(AUDIT_SIMPLE);
      expect(args.auditSelection).toMatchObject({ recent_context: true });
      expect(args.depth).toBe('ciblee');
    });

    // ── FIL CONDUCTEUR (décision d'Andrianina, 17/11/2026) ──────────────────
    // « Dès qu'une instruction est renseignée, elle sert de fil conducteur.
    // L'audit complète uniquement le nécessaire ou les standards des MAJ. »
    const AUDIT_REFONTE_LOCAL = { ampleur: { decision: 'refonte_totale' }, scores: { global: 4 } };

    test('une consigne est annoncée au rédacteur comme FIL CONDUCTEUR', async () => {
      await runArticlePipeline({ ...baseInput(), instruction: 'Ajoute une section sur le prix au m2.' });
      expect(runQatRewrite.mock.calls[0][0].consigneFilConducteur).toBe(true);
    });

    test('l\'audit se réduit au NÉCESSAIRE : les actions prioritaires et le factuel ne concurrencent plus la consigne', async () => {
      // Audit qui recommande une refonte : sans consigne, la sélection serait
      // factuel + P1 — soit les directives qui entreraient en concurrence.
      runQatAudit.mockResolvedValue({ audit: AUDIT_REFONTE_LOCAL, tokenUsage: usage(1000, 500, 'audit_qat') });
      await runArticlePipeline({ ...baseInput(), instruction: 'Ajoute une section sur le prix au m2.' });
      const args = runQatRewrite.mock.calls[0][0];
      expect(args.auditSelection).toMatchObject({
        recent_context: true, a_supprimer: false, sources_check: false, priority_actions: [],
      });
    });

    test('…sans toucher à l\'ampleur : une consigne ne décide pas de ciblée ou de refonte', async () => {
      runQatAudit.mockResolvedValue({ audit: AUDIT_REFONTE_LOCAL, tokenUsage: usage(1000, 500, 'audit_qat') });
      await runArticlePipeline({ ...baseInput(), instruction: 'Ajoute une section sur le prix au m2.' });
      expect(runQatRewrite.mock.calls[0][0].depth).toBe('refonte');
    });

    test('SANS consigne : rien ne change — pas de fil conducteur, sélection d\'après l\'ampleur', async () => {
      runQatAudit.mockResolvedValue({ audit: AUDIT_REFONTE_LOCAL, tokenUsage: usage(1000, 500, 'audit_qat') });
      await runArticlePipeline(baseInput());
      const args = runQatRewrite.mock.calls[0][0];
      expect(args.consigneFilConducteur).toBe(false);
      expect(args.auditSelection).toMatchObject({ a_supprimer: true, sources_check: true, priority_actions: ['P1'] });
    });

    test('une consigne faite d\'espaces n\'en est pas une : directives de l\'audit, pas de fil conducteur', async () => {
      await runArticlePipeline({ ...baseInput(), instruction: '   \n  ' });
      const args = runQatRewrite.mock.calls[0][0];
      expect(args.consigneFilConducteur).toBe(false);
      expect(args.instruction.trim().length).toBeGreaterThan(0);
    });

    test('la consigne part TRIMÉE', async () => {
      await runArticlePipeline({ ...baseInput(), instruction: '  Ajoute une section sur le prix au m2.  \n' });
      expect(runQatRewrite.mock.calls[0][0].instruction).toBe('Ajoute une section sur le prix au m2.');
    });

    test('sans consigne : les directives sont rédigées à partir de l\'audit, non vides', async () => {
      await runArticlePipeline(baseInput());
      const args = runQatRewrite.mock.calls[0][0];
      expect(typeof args.instruction).toBe('string');
      expect(args.instruction.trim().length).toBeGreaterThan(0);
    });

    // ── EXCEPTION : « REFONTE » CHOISIE SUR LA LIGNE + CONSIGNE (15/12/2026) ──
    // Décision d'Andrianina. Quatre articles lancés en « Refonte » avec la consigne
    // « change l'introduction, les H2 et les paragraphes » sont revenus quasi
    // identiques à l'original (règle 13) : la consigne réduisait l'audit au minimum
    // d'une MAJ simple, et une refonte n'avait plus rien pour savoir QUOI refaire.
    // Les actions prioritaires partent donc aussi — sur un CHOIX explicite de la
    // ligne seulement, et sans rien changer au reste du minimum.
    describe('ligne « Refonte » avec consigne : les actions prioritaires de l\'audit partent aussi', () => {
      const CONSIGNE = 'Change l\'introduction, les H2 et les paragraphes';
      const AUDIT_ACTIONS = {
        ampleur: { decision: 'refonte_totale' },
        scores: { global: 4 },
        priority_actions: [
          { priority: 'P1', action: 'Ajouter une section sur le dimensionnement' },
          { priority: 'P1', action: 'Densifier jusqu\'à 2 500 mots' },
          { priority: 'P2', action: 'Ajouter un bloc auteur' },
        ],
      };
      const MINIMUM = {
        a_supprimer: false, sources_check: false, recent_context: true, priority_actions: [],
        seo_geo_gaps: false, eeat_recommendations: false, strategic_recommendation: false, tldr: false,
      };
      beforeEach(() => {
        runQatAudit.mockResolvedValue({ audit: AUDIT_ACTIONS, tokenUsage: usage(1000, 500, 'audit_qat') });
      });

      test('les actions P1 sont cochées ; le reste du minimum ne bouge pas', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE });
        expect(runQatRewrite.mock.calls[0][0].auditSelection).toEqual({ ...MINIMUM, priority_actions: ['P1'] });
      });

      test('la consigne reste le FIL CONDUCTEUR : elle remplace toujours les directives rédigées', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE });
        const args = runQatRewrite.mock.calls[0][0];
        expect(args.instruction).toBe(CONSIGNE);
        expect(args.consigneFilConducteur).toBe(true);
        expect(args.depth).toBe('refonte');
      });

      test('la sélection ENREGISTRÉE est celle qui a été envoyée', async () => {
        // La phase 2 et le filet de publication relisent le qatBrief (règle 12).
        await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE });
        const [, payload] = http.post.mock.calls.find(([url]) => url === '/data/articles');
        expect(payload.qatBrief.auditSelection).toEqual({ ...MINIMUM, priority_actions: ['P1'] });
      });

      test('c\'est dit dans le journal du lot, avec le nombre d\'actions réellement transmises', async () => {
        const onStep = jest.fn();
        await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE, onStep });
        // Deux P1 sur trois actions : la P2 ne part pas, elle n'est pas comptée.
        expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/Refonte avec consigne : 2 action\(s\) prioritaire\(s\)/));
      });

      test('audit sans action P1 : rien n\'est annoncé', async () => {
        runQatAudit.mockResolvedValue({
          audit: { ...AUDIT_ACTIONS, priority_actions: [{ priority: 'P2', action: 'Ajouter un bloc auteur' }] },
          tokenUsage: usage(1000, 500, 'audit_qat'),
        });
        const onStep = jest.fn();
        await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE, onStep });
        expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/Refonte avec consigne/));
      });

      test('ligne « Selon l\'audit » dont l\'audit conclut à une refonte : le minimum, comme avant', async () => {
        // L'exception vaut pour un CHOIX explicite de la ligne, pas pour toute refonte.
        await runArticlePipeline({ ...baseInput(), majType: 'maj', instruction: CONSIGNE });
        const args = runQatRewrite.mock.calls[0][0];
        expect(args.depth).toBe('refonte');
        expect(args.auditSelection).toEqual(MINIMUM);
      });

      test('ligne « MAJ ciblée » avec consigne : le minimum, comme avant', async () => {
        const onStep = jest.fn();
        await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE, onStep });
        expect(runQatRewrite.mock.calls[0][0].auditSelection).toEqual(MINIMUM);
        expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/Refonte avec consigne/));
      });

      test('ligne « Refonte » SANS consigne : la sélection d\'une refonte, comme avant', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'refonte' });
        const args = runQatRewrite.mock.calls[0][0];
        expect(args.consigneFilConducteur).toBe(false);
        expect(args.auditSelection).toMatchObject({ a_supprimer: true, sources_check: true, priority_actions: ['P1'] });
      });
    });

    // ── LA CONSIGNE EST LUE AVANT L'AUDIT, PUIS MÉLANGÉE À LUI (15/12/2026) ────
    // Décision d'Andrianina : « faire une analyse / compréhension de la consigne en
    // lisant l'article donné, et ensuite générer des instructions bien claires avant
    // même de faire l'audit. Ensuite mixer l'instruction et l'audit (70 %
    // instruction et 30 % audit) avant la génération » — traduit avec elle par
    // « 3 actions de l'audit pour 7 instructions ».
    describe('la consigne est lue avant l\'audit, puis mélangée à lui (70 / 30)', () => {
      const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
      const I_RETIRER = { type: 'retirer', cible: 'paragraphes', ou: 'tout l\'article', quoi: 'Retirer les mentions datées.', extrait: 'Enlèves les infos obsolètes', passages: [] };
      const I_AJOUTER = { type: 'ajouter', cible: 'section', ou: 'avant la FAQ', quoi: 'Ajouter une section H2 sur le coût.', extrait: 'ajoutes un nouveau H2', passages: [] };
      const PLAN = [I_RETIRER, I_AJOUTER];
      const AUDIT = {
        ampleur: { decision: 'refonte_totale' },
        scores: { global: 4 },
        priority_actions: [
          { priority: 'P1', title: 'Identifier un auteur expert avec date de mise à jour' },
          { priority: 'P2', title: 'Corriger le fragment de phrase mal balisé' },
          { priority: 'P1', title: 'Ajouter un TL;DR après l\'intro' },
          { priority: 'P1', title: 'Étoffer l\'article à 2 500 mots' },
          { priority: 'P3', title: 'Ajouter un tableau comparatif' },
        ],
      };
      const MINIMUM = {
        a_supprimer: false, sources_check: false, recent_context: true, priority_actions: [],
        seo_geo_gaps: false, eeat_recommendations: false, strategic_recommendation: false, tldr: false,
      };
      const USAGE_API = { model: 'claude-sonnet-5', input_tokens: 5000, output_tokens: 400 };
      const lue = (instructions = PLAN) => ({
        instructions, usages: [USAGE_API], rapport: { proposees: instructions.length, retenues: instructions.length, rejets: {} },
      });
      beforeEach(() => {
        runQatAudit.mockResolvedValue({ audit: AUDIT, tokenUsage: usage(1000, 500, 'audit_qat') });
        runLectureConsigne.mockResolvedValue(lue());
      });

      test('la lecture reçoit la consigne, l\'article et le mot-clé — et elle est LANCÉE AVANT la fin de l\'audit', async () => {
        const ordre = [];
        let finirAudit;
        runQatAudit.mockImplementation(() => new Promise((resolve) => {
          ordre.push('audit:début');
          finirAudit = () => { ordre.push('audit:fin'); resolve({ audit: AUDIT, tokenUsage: usage(1000, 500, 'audit_qat') }); };
        }));
        runLectureConsigne.mockImplementation(async () => { ordre.push('lecture'); return lue(); });
        const fini = runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: `  ${CONSIGNE}  ` });
        // Laisse le pipeline atteindre l'audit, puis le termine : la lecture doit déjà être partie.
        for (let i = 0; i < 50 && !finirAudit; i += 1) await new Promise((r) => setTimeout(r, 5)); // eslint-disable-line no-await-in-loop
        for (let i = 0; i < 20 && !ordre.includes('lecture'); i += 1) await new Promise((r) => setTimeout(r, 5)); // eslint-disable-line no-await-in-loop
        expect(ordre).toContain('lecture');
        expect(ordre).not.toContain('audit:fin');
        finirAudit();
        await fini;
        const args = runLectureConsigne.mock.calls[0][0];
        expect(args.consigne).toBe(CONSIGNE);
        expect(args.sourceHtml).toContain('Article original.');
        expect(args.targetKeyword).toBe('mot cle');
      });

      test('SANS consigne : la lecture n\'est JAMAIS appelée — aucun coût ajouté aux lots sans consigne', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'refonte' });
        await runArticlePipeline({ ...baseInput(), instruction: '   ' });
        expect(runLectureConsigne).not.toHaveBeenCalled();
      });

      test('les instructions partent à la rédaction, et la consigne reste le texte du rédacteur', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE });
        const args = runQatRewrite.mock.calls[0][0];
        expect(args.planConsigne).toEqual(PLAN);
        expect(args.instruction).toBe(CONSIGNE);
        expect(args.consigneFilConducteur).toBe(true);
        expect(args.depth).toBe('ciblee');
      });

      test('MÉLANGE : 2 instructions → 1 action de l\'audit, la première P1 que la rédaction PEUT exécuter', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE });
        const args = runQatRewrite.mock.calls[0][0];
        // « Identifier un auteur expert » est P1 et vient en tête, mais la règle 14
        // interdit de l'exécuter : elle ne prend pas la place.
        expect(args.audit.priority_actions).toEqual([{ priority: 'P1', title: 'Ajouter un TL;DR après l\'intro' }]);
        expect(args.auditSelection).toEqual({ ...MINIMUM, priority_actions: ['P1'] });
      });

      test('MÉLANGE : 7 instructions → 3 actions, P1 d\'abord puis P2, rendues dans l\'ordre de l\'audit', async () => {
        const sept = Array.from({ length: 7 }, (_, i) => ({ ...I_AJOUTER, quoi: `Instruction ${i + 1}.` }));
        runLectureConsigne.mockResolvedValue(lue(sept));
        await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE });
        const args = runQatRewrite.mock.calls[0][0];
        expect(args.audit.priority_actions.map((a) => a.title)).toEqual([
          'Corriger le fragment de phrase mal balisé', 'Ajouter un TL;DR après l\'intro', 'Étoffer l\'article à 2 500 mots',
        ]);
        expect(args.auditSelection).toEqual({ ...MINIMUM, priority_actions: ['P1', 'P2'] });
      });

      test('le mélange vaut en REFONTE comme en MAJ ciblée : même part de l\'audit, plus « toutes les P1 »', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE });
        const args = runQatRewrite.mock.calls[0][0];
        expect(args.depth).toBe('refonte');
        expect(args.audit.priority_actions).toHaveLength(1);
        expect(args.auditSelection).toEqual({ ...MINIMUM, priority_actions: ['P1'] });
      });

      test('l\'audit ENREGISTRÉ reste entier ; la sélection enregistrée est celle qui a été envoyée', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE });
        const [, payload] = http.post.mock.calls.find(([url]) => url === '/data/articles');
        expect(payload.auditJson.priority_actions).toHaveLength(5);
        expect(payload.qatBrief.auditSelection).toEqual({ ...MINIMUM, priority_actions: ['P1'] });
      });

      test('ce que Tonton a compris est ENREGISTRÉ : consigne, instructions, actions d\'audit retenues', async () => {
        await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE });
        const [, payload] = http.post.mock.calls.find(([url]) => url === '/data/articles');
        expect(payload.qatArticle.planConsigne).toEqual({
          consigne: CONSIGNE,
          instructions: PLAN,
          rapport: { proposees: 2, retenues: 2, rejets: {} },
          audit: { quota: 1, total: 5, actions: [{ priority: 'P1', texte: 'Ajouter un TL;DR après l\'intro' }] },
        });
        // …sans rien retirer de ce que la génération a rendu.
        expect(payload.qatArticle.titreSeo).toBe('Titre SEO');
        expect(payload.qatArticle.html).toBeUndefined();
      });

      test('c\'est dit dans le journal du lot : combien d\'instructions, combien d\'actions, lesquelles', async () => {
        const onStep = jest.fn();
        await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE, onStep });
        expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/Mélange consigne \/ audit : 2 instruction\(s\) tirée\(s\) de la consigne, 1 action\(s\) de l'audit en complément \(sur 5\)/));
        expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/\+ \[P1\] Ajouter un TL;DR/));
        expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/Refonte avec consigne/));
      });

      test('le coût de la lecture est COMPTÉ : dans le total, et dans la statistique de la phase d\'audit', async () => {
        const r = await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE });
        // Total : audit (1000) + lecture (5000) + génération (2000) + obsolescence (500).
        expect(r.tokenUsage.input).toBe(8500);
        expect(r.tokenUsage.calls.some((c) => c.pass === 'query_extraction' && c.input === 5000)).toBe(true);
        const [, stats] = http.put.mock.calls.find(([url]) => url === '/data/stats');
        const phaseAudit = stats.history.find((h) => h.pass === 1);
        expect(phaseAudit.inputTokens).toBe(6000);          // audit 1000 + lecture 5000
        expect(Object.keys(phaseAudit.byPass).sort()).toEqual(['audit_qat', 'query_extraction']);
      });

      describe('repli : la lecture ne rend rien', () => {
        test('aucune instruction → comportement d\'avant, ligne « Refonte » : toutes les P1, audit entier', async () => {
          runLectureConsigne.mockResolvedValue({ instructions: [], usages: [USAGE_API], rapport: { proposees: 0, retenues: 0, rejets: {}, echec: 'réponse illisible ou vide (0 car.)' } });
          const onStep = jest.fn();
          await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE, onStep });
          const args = runQatRewrite.mock.calls[0][0];
          expect(args.planConsigne).toEqual([]);
          expect(args.audit.priority_actions).toHaveLength(5);
          expect(args.auditSelection).toEqual({ ...MINIMUM, priority_actions: ['P1'] });
          expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/Refonte avec consigne : 3 action\(s\) prioritaire\(s\)/));
          expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/Mélange consigne/));
        });

        test('aucune instruction → ligne « MAJ ciblée » : le minimum, comme avant', async () => {
          runLectureConsigne.mockResolvedValue({ instructions: [], usages: [], rapport: { proposees: 0, retenues: 0, rejets: {}, echec: 'appel en échec (529)' } });
          await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE });
          expect(runQatRewrite.mock.calls[0][0].auditSelection).toEqual(MINIMUM);
        });

        test('l\'échec est ENREGISTRÉ avec son motif : le rédacteur saura que la consigne est partie telle quelle', async () => {
          runLectureConsigne.mockResolvedValue({ instructions: [], usages: [], rapport: { proposees: 0, retenues: 0, rejets: {}, echec: 'appel en échec (529)' } });
          await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE });
          const [, payload] = http.post.mock.calls.find(([url]) => url === '/data/articles');
          expect(payload.qatArticle.planConsigne).toMatchObject({ consigne: CONSIGNE, instructions: [], audit: null, rapport: { echec: 'appel en échec (529)' } });
        });

        test('une lecture qui LÈVE ne fait pas échouer l\'article : la consigne part telle quelle', async () => {
          runLectureConsigne.mockRejectedValue(new Error('réseau coupé'));
          const onStep = jest.fn();
          const r = await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE, onStep });
          expect(r.articleId).toBe('art-123');
          expect(runQatRewrite.mock.calls[0][0].planConsigne).toEqual([]);
          expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/Lecture de la consigne impossible \(réseau coupé\)/));
        });

        test('un audit en échec ne laisse pas une lecture rejetée sans écoute', async () => {
          runQatAudit.mockResolvedValue({ audit: null, apiError: 'quota' });
          runLectureConsigne.mockRejectedValue(new Error('réseau coupé'));
          await expect(runArticlePipeline({ ...baseInput(), instruction: CONSIGNE })).rejects.toThrow(/Audit illisible/);
        });

        test('sans consigne, rien n\'est enregistré à son sujet', async () => {
          await runArticlePipeline({ ...baseInput(), majType: 'refonte' });
          const [, payload] = http.post.mock.calls.find(([url]) => url === '/data/articles');
          expect(payload.qatArticle.planConsigne).toBeUndefined();
        });
      });
    });
  });

  // ── PLAFOND DE COÛT DE L'ARTICLE (21/12/2026, budgetArticle.js) ─────────────
  // Décision d'Andrianina : le total d'un article ne dépasse pas 0,60 $, « uniquement
  // pour (MAJ ciblée, refonte) avec consigne ». Sur ces lignes : la rédaction reçoit
  // un budget, l'obsolescence et le style tournent sans raisonnement. Toute autre
  // ligne reçoit EXACTEMENT les mêmes appels qu'avant.
  describe('plafond de coût : lignes MAJ ciblée / Refonte avec consigne', () => {
    const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
    const LONGUE = '<p>Cette phrase est volontairement bien plus longue que vingt mots afin de déclencher une détection réelle du motif de longueur excessive par le détecteur de style existant du projet.</p>';
    const avecStyle = () => {
      runQatRewrite.mockResolvedValue({ article: { html: LONGUE, titreSeo: 'T' }, tokenUsage: usage(2000, 1000, 'refonte') });
      runStyleFixAgent.mockResolvedValue({ proposals: [], occurrences: [], tokenUsage: usage(50, 20, 'style') });
    };
    const cout = (usd, pass) => ({ input: 1, output: 1, costUsd: usd, calls: [{ model: 'claude-sonnet-5', pass, input: 1, output: 1 }] });

    test.each(['ciblee', 'refonte'])('ligne « %s » avec consigne : la rédaction reçoit le budget — plafond, déjà dépensé, réserve', async (majType) => {
      runQatAudit.mockResolvedValue({ audit: AUDIT_SIMPLE, tokenUsage: cout(0.1376, 'audit_qat') });
      await runArticlePipeline({ ...baseInput(), majType, instruction: CONSIGNE });
      expect(runQatRewrite.mock.calls[0][0].budget).toEqual({ plafondUsd: 0.6, depenseUsd: 0.1376, reserveUsd: 0.18 });
    });

    test('le coût de la lecture de la consigne compte dans le « déjà dépensé »', async () => {
      runQatAudit.mockResolvedValue({ audit: AUDIT_SIMPLE, tokenUsage: cout(0.1376, 'audit_qat') });
      runLectureConsigne.mockResolvedValue({
        instructions: [{ type: 'ajouter', cible: 'section', quoi: 'Ajouter une section H2', extrait: 'ajoutes un nouveau H2' }],
        usages: [{ model: 'claude-sonnet-5', input_tokens: 7000, output_tokens: 400 }],
        rapport: { proposees: 1, retenues: 1, rejets: {} },
      });
      await runArticlePipeline({
        ...baseInput(), majType: 'ciblee', instruction: CONSIGNE,
        modelPricing: { 'claude-sonnet-5': { input: 2, output: 10 } },
      });
      // 0,1376 $ d'audit + 7 000 × 2 $ + 400 × 10 $ par million = 0,018 $ de lecture.
      expect(runQatRewrite.mock.calls[0][0].budget.depenseUsd).toBeCloseTo(0.1556, 4);
    });

    test('…l\'obsolescence et le style tournent SANS raisonnement', async () => {
      avecStyle();
      await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE });
      expect(runReviewAgent.mock.calls[0][0].sansRaisonnement).toBe(true);
      expect(runStyleFixAgent).toHaveBeenCalledTimes(1);
      expect(runStyleFixAgent.mock.calls[0][0].sansRaisonnement).toBe(true);
    });

    test('…et le plafond est annoncé dans le journal du lot, avec ce qui est déjà dépensé et réservé', async () => {
      runQatAudit.mockResolvedValue({ audit: AUDIT_SIMPLE, tokenUsage: cout(0.1376, 'audit_qat') });
      const onStep = jest.fn();
      await runArticlePipeline({ ...baseInput(), majType: 'ciblee', instruction: CONSIGNE, onStep });
      expect(onStep).toHaveBeenCalledWith('Plafond de coût : 0,60 $ pour l\'article — 0,14 $ déjà dépensés (audit), 0,18 $ réservés au gras, à l\'obsolescence et au style.');
    });

    // RÈGLE 7 : hors de ces lignes, rien ne bouge — pas même une clé de plus dans un appel.
    test.each([
      ['« Selon l\'audit » avec consigne', { majType: 'maj', instruction: 'Ajoute un H2' }],
      ['« Refonte » SANS consigne', { majType: 'refonte' }],
      ['« MAJ ciblée » SANS consigne', { majType: 'ciblee' }],
      ['consigne faite d\'espaces', { majType: 'refonte', instruction: '   ' }],
      ['ancien appelant, sans majType ni consigne', {}],
    ])('ligne %s : aucun budget, aucune passe allégée, aucun message', async (_nom, ligne) => {
      avecStyle();
      const onStep = jest.fn();
      const r = await runArticlePipeline({ ...baseInput(), ...ligne, onStep });
      expect(runQatRewrite.mock.calls[0][0]).not.toHaveProperty('budget');
      expect(runReviewAgent.mock.calls[0][0]).not.toHaveProperty('sansRaisonnement');
      expect(runStyleFixAgent.mock.calls[0][0]).not.toHaveProperty('sansRaisonnement');
      expect(r.budget).toBeNull();
      expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/Plafond de coût|Coût de l'article/));
    });

    describe('le compte final', () => {
      test('sous le plafond : le coût est dit, et remonté au lot', async () => {
        runQatAudit.mockResolvedValue({ audit: AUDIT_SIMPLE, tokenUsage: cout(0.14, 'audit_qat') });
        runQatRewrite.mockResolvedValue({ article: { html: '<p>Article réécrit, correct et sobre.</p>', titreSeo: 'T' }, tokenUsage: cout(0.2, 'refonte') });
        runReviewAgent.mockResolvedValue({ updates: [], tokenUsage: cout(0.07, 'obsolescence') });
        const onStep = jest.fn();
        const r = await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE, onStep });
        expect(r.budget).toEqual({ plafondUsd: 0.6, coutUsd: 0.41, depasse: false });
        expect(onStep).toHaveBeenCalledWith('Coût de l\'article : 0,41 $ (plafond 0,60 $).');
        expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/DÉPASSÉ/));
      });

      test('DÉPASSÉ (rédaction refaite, article très long) : jamais silencieux, et aucune étape sautée', async () => {
        avecStyle();
        runQatAudit.mockResolvedValue({ audit: AUDIT_SIMPLE, tokenUsage: cout(0.16, 'audit_qat') });
        runQatRewrite.mockResolvedValue({ article: { html: LONGUE, titreSeo: 'T' }, tokenUsage: cout(0.38, 'refonte') });
        runReviewAgent.mockResolvedValue({ updates: [], tokenUsage: cout(0.09, 'obsolescence') });
        runStyleFixAgent.mockResolvedValue({ proposals: [], occurrences: [], tokenUsage: cout(0.02, 'style') });
        const onStep = jest.fn();
        const r = await runArticlePipeline({ ...baseInput(), majType: 'refonte', instruction: CONSIGNE, onStep });
        expect(r.budget).toEqual({ plafondUsd: 0.6, coutUsd: 0.65, depasse: true });
        expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/^⚠️ Plafond de coût DÉPASSÉ : 0,65 \$ pour 0,60 \$\. Aucune étape n'a été sautée/));
        // L'obsolescence et le style ont bien tourné : tenir le plafond ne saute rien.
        expect(runReviewAgent).toHaveBeenCalledTimes(1);
        expect(runStyleFixAgent).toHaveBeenCalledTimes(1);
      });
    });
  });

  // ── AMPLEUR : le choix « Refonte » de la ligne du lot ──────────────────────
  // La colonne `maj_type` était enregistrée mais jamais lue : l'ampleur venait de
  // l'audit seul. Seul « refonte » est honoré — « maj » est la valeur par défaut
  // de toute ligne, la forcer changerait tous les lots lancés sans toucher au menu.
  describe('l\'ampleur choisie sur la ligne du lot', () => {
    test('« refonte » PRIME sur un audit qui recommandait une MAJ ciblée', async () => {
      const onStep = jest.fn();
      await runArticlePipeline({ ...baseInput(), majType: 'refonte', onStep });
      const args = runQatRewrite.mock.calls[0][0];
      expect(args.depth).toBe('refonte');
      expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/Refonte imposée par le lot/));
    });

    test('…et la sélection des cases d\'audit suit : celle d\'une refonte, pas d\'une MAJ simple', async () => {
      await runArticlePipeline({ ...baseInput(), majType: 'refonte' });
      const args = runQatRewrite.mock.calls[0][0];
      // MAJ simple = recent_context seul. Une refonte réécrit tout : factuel + P1.
      expect(args.auditSelection).toMatchObject({ a_supprimer: true, sources_check: true, priority_actions: ['P1'] });
    });

    test('« maj » (la valeur par défaut) LAISSE l\'audit décider, comme avant', async () => {
      const onStep = jest.fn();
      await runArticlePipeline({ ...baseInput(), majType: 'maj', onStep });
      const args = runQatRewrite.mock.calls[0][0];
      expect(args.depth).toBe('ciblee');
      expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/imposée/));
    });

    // ── « ciblee » : la MAJ ciblée devient OBTENABLE en lot ──────────────────
    // L'audit recommande une refonte pour la quasi-totalité des articles (0 sur
    // 1 000 en MAJ ciblée, mesuré en prod le 17/11/2026) : sans valeur imposante,
    // aucune ligne de lot ne pouvait produire une MAJ ciblée.
    const AUDIT_REFONTE = { ampleur: { decision: 'refonte_totale' }, scores: { global: 4 } };

    test('« ciblee » PRIME sur un audit qui recommandait une refonte', async () => {
      runQatAudit.mockResolvedValue({ audit: AUDIT_REFONTE, tokenUsage: usage(1000, 500, 'audit_qat') });
      const onStep = jest.fn();
      await runArticlePipeline({ ...baseInput(), majType: 'ciblee', onStep });
      expect(runQatRewrite.mock.calls[0][0].depth).toBe('ciblee');
      expect(onStep).toHaveBeenCalledWith(expect.stringMatching(/MAJ ciblée imposée par le lot/));
    });

    test('…et la sélection des cases d\'audit suit : celle d\'une MAJ simple, pas d\'une refonte', async () => {
      runQatAudit.mockResolvedValue({ audit: AUDIT_REFONTE, tokenUsage: usage(1000, 500, 'audit_qat') });
      await runArticlePipeline({ ...baseInput(), majType: 'ciblee' });
      // Refonte = factuel + P1. MAJ simple = recent_context seul.
      expect(runQatRewrite.mock.calls[0][0].auditSelection)
        .toMatchObject({ recent_context: true, a_supprimer: false, sources_check: false, priority_actions: [] });
    });

    test('« ciblee » quand l\'audit recommande DÉJÀ une MAJ ciblée : rien d\'imposé, rien d\'annoncé', async () => {
      const onStep = jest.fn();
      await runArticlePipeline({ ...baseInput(), majType: 'ciblee', onStep });
      expect(runQatRewrite.mock.calls[0][0].depth).toBe('ciblee');
      expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/imposée/));
    });

    test('« maj » (le défaut, et l\'import GSheet sur `[MAJ]`) ne force JAMAIS la MAJ ciblée', async () => {
      // Le point qui a motivé une valeur neuve : forcer « maj » ferait passer en
      // MAJ ciblée tous les lots existants.
      runQatAudit.mockResolvedValue({ audit: AUDIT_REFONTE, tokenUsage: usage(1000, 500, 'audit_qat') });
      await runArticlePipeline({ ...baseInput(), majType: 'maj' });
      expect(runQatRewrite.mock.calls[0][0].depth).toBe('refonte');
    });

    test('une valeur inconnue ou piégée (colonne libre) laisse l\'audit décider, sans planter', async () => {
      for (const v of ['constructor', 'toString', '__proto__', 'CIBLEE', 'n\'importe quoi']) {
        runQatRewrite.mockClear();
        await runArticlePipeline({ ...baseInput(), majType: v });
        expect(runQatRewrite.mock.calls[0][0].depth).toBe('ciblee'); // AUDIT_SIMPLE par défaut
      }
    });

    test('majType absent (ancien appelant) : comportement inchangé', async () => {
      await runArticlePipeline(baseInput());
      expect(runQatRewrite.mock.calls[0][0].depth).toBe('ciblee');
    });

    test('« refonte » quand l\'audit recommande DÉJÀ une refonte : rien d\'imposé, rien d\'annoncé', async () => {
      runQatAudit.mockResolvedValue({
        audit: { ampleur: { decision: 'refonte_totale' }, scores: { global: 4 } },
        tokenUsage: usage(1000, 500, 'audit_qat'),
      });
      const onStep = jest.fn();
      await runArticlePipeline({ ...baseInput(), majType: 'refonte', onStep });
      expect(runQatRewrite.mock.calls[0][0].depth).toBe('refonte');
      expect(onStep).not.toHaveBeenCalledWith(expect.stringMatching(/imposée/));
    });
  });

  // Régression confirmée en production le 4 septembre 2026 sur un article
  // réel : le filtre anti-widget Google Discover (stripNonEditorialLinks,
  // src/utils/scrapeClean.js) tourne dans le flux interactif (Articles.jsx)
  // depuis le 10-11 août, mais n'avait jamais été branché ici -- tout article
  // de LOT scrapé sur une page portant ce widget partait avec le lien intact
  // dans sourceHtml, forçant le verrou liens externes (règle 8) à le
  // reproduire dans la prose ou à rejeter la génération.
  test('retire le widget de suivi Google Discover du contenu scrapé avant l\'audit et la génération', async () => {
    http.post.mockImplementation(async (url) => {
      if (url === '/scrape') {
        return {
          data: {
            content: '<p>Article original.</p><p><a href="https://profile.google.com/cp/abc123">Discover</a></p>',
            title: 'Titre original',
          },
        };
      }
      if (url === '/data/articles') return { data: { id: 'art-123' } };
      throw new Error(`POST inattendu: ${url}`);
    });

    await runArticlePipeline(baseInput());

    const auditArgs = runQatAudit.mock.calls[0][0];
    expect(auditArgs.contentHtml).not.toContain('profile.google.com');
    const rewriteArgs = runQatRewrite.mock.calls[0][0];
    expect(rewriteArgs.contentHtml).not.toContain('profile.google.com');
  });

  test('déduit scope=refonte / depth=refonte depuis un audit sans ampleur mais score global bas', async () => {
    runQatAudit.mockResolvedValue({
      audit: { scores: { global: 3 }, internal_linking: {} },
      tokenUsage: usage(1000, 500, 'audit_qat'),
    });
    await runArticlePipeline(baseInput());
    const args = runQatRewrite.mock.calls[0][0];
    expect(args.depth).toBe('refonte');
    expect(args.auditSelection).toMatchObject({ a_supprimer: true, sources_check: true, priority_actions: ['P1'] });
  });

  test('persiste l\'article avec assigneeId/lastModifiedBy = auteur du batch, jamais un champ Redux inexistant en headless', async () => {
    await runArticlePipeline(baseInput());
    expect(http.post).toHaveBeenCalledWith('/data/articles', expect.objectContaining({
      assigneeId: 'uid-1',
      lastModifiedBy: 'Andrianina',
      majMode: 'qat',
    }));
  });

  // Régression du 31 août 2026 : un article batch réellement généré rouvrait
  // sur "Audit terminé, Génération à faire" -- derivePhaseStatus() (voir
  // src/constants/majPhases.js) ne marque la phase 2 terminée que sur
  // qatArticle ou des diffs, jamais sur updatedContent seul. Le champ n'était
  // simplement jamais envoyé.
  test('persiste qatArticle (sans son .html, déjà porté par updatedContent) -- signal de phase 2 pour derivePhaseStatus', async () => {
    await runArticlePipeline(baseInput());
    const [, payload] = http.post.mock.calls.find(([url]) => url === '/data/articles');
    expect(payload.qatArticle).toEqual({ titreSeo: 'Titre SEO' });
    expect(payload.qatArticle).not.toHaveProperty('html');
  });

  // Même régression, phase 3 : les suggestions d'obsolescence étaient
  // calculées (coût réel payé) mais jamais enregistrées -- invisibles au
  // relecteur, et aUneVerif (derivePhaseStatus) ne voyait jamais la phase
  // terminée. POST /data/articles avec un id existant fait un MERGE (voir
  // data-api.js) : le second appel ne doit rien écraser du premier.
  test('enregistre obsolescenceReport après la passe 3, dans un second appel qui fusionne (id fourni)', async () => {
    runReviewAgent.mockResolvedValue({
      updates: [{ type: 'update', original: 'ancien', update: 'neuf' }],
      tokenUsage: usage(500, 200, 'obsolescence'),
    });
    await runArticlePipeline(baseInput());
    const articleCalls = http.post.mock.calls.filter(([url]) => url === '/data/articles');
    expect(articleCalls).toHaveLength(2);
    const [, mergePayload] = articleCalls[1];
    expect(mergePayload.id).toBe('art-123');
    expect(mergePayload.obsolescenceReport.suggestions).toEqual([{ type: 'update', original: 'ancien', update: 'neuf' }]);
    expect(typeof mergePayload.obsolescenceReport.at).toBe('number');
  });

  test('dispatche les 4 passes vers /data/stats via le VRAI reducer — jamais de double comptage sur audit_qat', async () => {
    // 18 mots, aucun motif détecté par detectStylePatterns → pas de findings → pas de passe de style.
    await runArticlePipeline(baseInput());
    const statPuts = http.put.mock.calls.filter(([url]) => url === '/data/stats');
    // pass 1 (audit) + pass 2 (génération) + pass 3 (obsolescence) — pas de pass 4 (aucun finding de style).
    expect(statPuts).toHaveLength(3);
    expect(runStyleFixAgent).not.toHaveBeenCalled();
  });

  test('lance la passe de style UNIQUEMENT si detectStylePatterns trouve des anomalies', async () => {
    runQatRewrite.mockResolvedValue({
      // Phrase de plus de 20 mots à dessein, pour déclencher un finding réel.
      article: {
        html: '<p>Cette phrase est volontairement bien plus longue que vingt mots afin de déclencher une détection réelle du motif de longueur excessive par le détecteur de style existant du projet.</p>',
        titreSeo: 'Titre SEO',
      },
      tokenUsage: usage(2000, 1000, 'refonte'),
    });
    runStyleFixAgent.mockResolvedValue({ proposals: [{ n: 1 }], occurrences: [], tokenUsage: usage(50, 20, 'style') });

    const result = await runArticlePipeline(baseInput());

    expect(runStyleFixAgent).toHaveBeenCalledTimes(1);
    expect(result.stylePropositionsCount).toBe(1);
    const statPuts = http.put.mock.calls.filter(([url]) => url === '/data/stats');
    expect(statPuts).toHaveLength(4);
  });

  test('audit illisible (audit=null) — arrête tout avant génération, jamais d\'appel Claude payé pour rien', async () => {
    runQatAudit.mockResolvedValue({ audit: null, apiError: null, tokenUsage: usage(100, 50, 'audit_qat') });
    await expect(runArticlePipeline(baseInput())).rejects.toThrow('Audit illisible');
    expect(runQatRewrite).not.toHaveBeenCalled();
  });

  test('une panne du dispatch stats ne fait PAS échouer le run — le contenu payé est déjà produit', async () => {
    http.get.mockImplementation(async (url) => {
      if (url === '/data/skills') return { data: [{ id: 's1', brainMode: true }] };
      if (url === '/data/knowledge') return { data: [] };
      if (url === '/data/stats') throw new Error('stats indisponibles');
      throw new Error(`GET inattendu: ${url}`);
    });
    await expect(runArticlePipeline(baseInput())).resolves.toMatchObject({ articleId: 'art-123' });
  });

  // Régression du 30 août 2026 : /skills et /knowledge appelés SANS le préfixe
  // /data tombaient sur le catch-all SPA de proxy.js, qui renvoie du HTML
  // (200 -- jamais rejeté par axios). `(skills || []).filter` explosait alors
  // sur cette chaîne dans getBrainSkills(). Reproduit ici en simulant le même
  // symptôme : la route renvoie quelque chose qui n'est PAS un tableau.
  test('une route /data/skills qui ne renvoie pas un tableau échoue fort, jamais en silence', async () => {
    http.get.mockImplementation(async (url) => {
      if (url === '/data/skills') return { data: '<!doctype html><html>...</html>' };
      if (url === '/data/knowledge') return { data: [] };
      throw new Error(`GET inattendu: ${url}`);
    });
    await expect(runArticlePipeline(baseInput())).rejects.toThrow(/data\/skills.*tableau/);
    expect(runQatAudit).not.toHaveBeenCalled();
  });

  test('une route /data/knowledge qui ne renvoie pas un tableau échoue fort', async () => {
    http.get.mockImplementation(async (url) => {
      if (url === '/data/skills') return { data: [] };
      if (url === '/data/knowledge') return { data: { knowledge: [] } };
      throw new Error(`GET inattendu: ${url}`);
    });
    await expect(runArticlePipeline(baseInput())).rejects.toThrow(/data\/knowledge.*tableau/);
    expect(runQatAudit).not.toHaveBeenCalled();
  });

  // Régression du 31 août 2026 : POST /articles (sans /data) tombait sur le
  // même catch-all SPA que /skills et /knowledge ci-dessus -- 200 + HTML,
  // jamais rejeté par axios. `saved.id` valait `undefined` en silence, et
  // AUCUNE validation n'existait pour le dire : chaque article batch finissait
  // "Fait" sans jamais avoir été enregistré, donc rien à relire ensuite.
  test('persiste bien sous /data/articles -- jamais à la racine /articles (catch-all SPA)', async () => {
    await runArticlePipeline(baseInput());
    expect(http.post).toHaveBeenCalledWith('/data/articles', expect.anything());
    expect(http.post).not.toHaveBeenCalledWith('/articles', expect.anything());
  });

  test('un enregistrement sans id renvoyé échoue fort, jamais un "Fait" fantôme', async () => {
    http.post.mockImplementation(async (url) => {
      if (url === '/scrape') return { data: { content: '<p>Article original.</p>', title: 'Titre original' } };
      if (url === '/data/articles') return { data: '<!doctype html><html>...</html>' }; // symptôme du catch-all SPA
      throw new Error(`POST inattendu: ${url}`);
    });
    await expect(runArticlePipeline(baseInput())).rejects.toThrow(/data\/articles.*id/);
  });
});

/**
 * Suivi de position Haloscan sur le chemin des lots (09/11/2026).
 *
 * `initArticleSeoTracking` n'était appelé QUE depuis Articles.jsx (parcours
 * interactif). Mesuré sur la prod : 256 MAJ en octobre, 143 en novembre,
 * AUCUNE suivie, sans un log ni une erreur -- les 333 suivis en base
 * s'arrêtent fin septembre, quand l'équipe est passée aux lots. Ces tests
 * verrouillent le branchement ET son caractère non bloquant : perdre un
 * article payé pour une panne Haloscan serait une très mauvaise affaire.
 */
describe('runArticlePipeline — suivi de position Haloscan (J+0)', () => {
  let http;

  beforeEach(() => {
    jest.clearAllMocks();
    http = fakeHttp();
    axios.create = jest.fn(() => http);
    runQatAudit.mockResolvedValue({ audit: AUDIT_SIMPLE, tokenUsage: usage(1000, 500, 'audit_qat') });
    runQatRewrite.mockResolvedValue({
      article: { html: '<p>Article réécrit, correct et sobre.</p>', titreSeo: 'Titre SEO' },
      tokenUsage: usage(2000, 1000, 'refonte'),
    });
    runReviewAgent.mockResolvedValue({ updates: [], tokenUsage: usage(500, 200, 'obsolescence') });
  });

  test('initialise le suivi avec le mot-clé cible et l\'URL de l\'article', async () => {
    const out = await runArticlePipeline(baseInput());
    expect(http.post).toHaveBeenCalledWith('/data/articles/art-123/seo/init',
      { keywords: ['mot cle'], articleUrl: 'https://site.fr/article' });
    expect(out.seoTracked).toBe(true);
  });

  test('relève la position de départ et l\'enregistre comme snapshot « before »', async () => {
    const out = await runArticlePipeline(baseInput());
    expect(http.post).toHaveBeenCalledWith('/haloscan/check',
      { keywords: ['mot cle'], articleUrl: 'https://site.fr/article' }, expect.anything());
    expect(http.post).toHaveBeenCalledWith('/data/articles/art-123/seo/snapshot',
      expect.objectContaining({ type: 'before', results: [{ keyword: 'mot cle', position: 12 }] }));
    expect(out.seoBaseline).toBe(true);
  });

  // L'instance axios du runner n'accorde que 30 s, alors que /haloscan/check en
  // laisse 25 à l'API PAR mot-clé : sans marge explicite, le client abandonne
  // avant le serveur et le « avant » manque sur les mots-clés lents.
  test('laisse à /haloscan/check plus de temps que le timeout global du runner', async () => {
    await runArticlePipeline(baseInput());
    const appel = http.post.mock.calls.find((c) => c[0] === '/haloscan/check');
    expect(appel[2].timeout).toBeGreaterThan(30000);
  });

  test('une panne Haloscan ne fait PAS échouer le run, et le suivi reste créé pour le cron J+7/J+30', async () => {
    http.post.mockImplementation(async (url) => {
      if (url === '/scrape') return { data: { content: '<p>Article original.</p>', title: 'Titre original' } };
      if (url === '/data/articles') return { data: { id: 'art-123' } };
      if (url === '/haloscan/check') throw new Error('timeout of 25000ms exceeded');
      if (/\/seo\/init$/.test(url)) return { data: { ok: true } };
      throw new Error(`POST inattendu: ${url}`);
    });
    const out = await runArticlePipeline(baseInput());
    expect(out.articleId).toBe('art-123');
    expect(out.seoTracked).toBe(true);    // le cron prendra J+7 et J+30
    expect(out.seoBaseline).toBe(false);  // seul le point de départ est perdu
  });

  // Clé Haloscan absente : /haloscan/check répond 503. Le suivi doit exister
  // quand même -- il deviendra exploitable dès que la clé sera renseignée.
  test('un échec de l\'init ne fait pas échouer le run non plus', async () => {
    http.post.mockImplementation(async (url) => {
      if (url === '/scrape') return { data: { content: '<p>Article original.</p>', title: 'Titre original' } };
      if (url === '/data/articles') return { data: { id: 'art-123' } };
      if (/\/seo\/init$/.test(url)) throw new Error('503 Clé Haloscan non configurée');
      throw new Error(`POST inattendu: ${url}`);
    });
    const out = await runArticlePipeline(baseInput());
    expect(out.articleId).toBe('art-123');
    expect(out.seoTracked).toBe(false);
  });

  // C'est l'absence de signal qui a laissé la panne durer six semaines : le
  // journal du lot doit dire ce qui s'est passé, dans les deux cas.
  test('annonce le résultat du suivi dans le journal du lot', async () => {
    const steps = [];
    await runArticlePipeline({ ...baseInput(), onStep: (s) => steps.push(s) });
    expect(steps.some((s) => /Suivi de position initialisé/.test(s))).toBe(true);
  });
});
