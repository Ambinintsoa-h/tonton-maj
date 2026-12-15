// Lecture de la consigne : l'appel IA est simulé, tout le reste est réel.
/* eslint-env jest */
jest.mock('./agent', () => {
  const actual = jest.requireActual('./agent');
  return { ...actual, callClaudeWithProgress: jest.fn(), callClaudeStream: jest.fn(), callClaude: jest.fn() };
});

// eslint-disable-next-line import/first
import { runLectureConsigne, LIBELLE_LECTURE, PASSE_LECTURE } from './agentConsigne';
// eslint-disable-next-line import/first
import { callClaudeWithProgress, MODEL_PASSES } from './agent';

const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
const ARTICLE = '<h2>Pourquoi créer un massif</h2><p>Un massif masque le couvercle. Les normes 2026 imposent un accès libre.</p>'
  + '<h2>Une bonne accessibilité</h2><p>La vidange a lieu tous les quatre ans.</p>';
const I_RETIRER = { extrait: 'Enlèves les infos obsolètes', type: 'retirer', cible: 'paragraphes', ou: 'tout l\'article', quoi: 'Retirer les mentions datées.', passages: ['Les normes 2026 imposent un accès libre'] };
const I_AJOUTER = { extrait: 'ajoutes un nouveau H2', type: 'ajouter', cible: 'section', ou: 'après la section "Une bonne accessibilité"', quoi: 'Ajouter une section H2 sur le coût.', passages: [] };

const USAGE = { model: 'claude-sonnet-5', input_tokens: 5000, output_tokens: 400 };
const reply = (obj) => ({ text: typeof obj === 'string' ? obj : JSON.stringify(obj), usage: USAGE });
const lancer = async (extra = {}) => {
  const steps = [];
  const r = await runLectureConsigne({
    consigne: CONSIGNE, sourceHtml: ARTICLE, targetKeyword: 'cacher fosse septique jardin',
    onStep: (m) => steps.push(m), ...extra,
  });
  return { ...r, steps: steps.join('\n') };
};

describe('runLectureConsigne', () => {
  test('la consigne est lue : UN appel, des instructions vérifiées, un rapport, et le journal les cite', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({ instructions: [I_RETIRER, I_AJOUTER] }));
    const { instructions, rapport, usages, steps } = await lancer();
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
    expect(instructions.map((i) => i.type)).toEqual(['retirer', 'ajouter']);
    expect(rapport).toEqual({ proposees: 2, retenues: 2, rejets: {} });
    // L'usage est rendu BRUT : c'est la forme que le compteur de tokens attend.
    expect(usages).toEqual([USAGE]);
    expect(steps).toMatch(/Lecture de la consigne à la lumière de l'article/);
    expect(steps).toMatch(/Consigne lue : 2 instruction\(s\) pour la rédaction\./);
    expect(steps).toMatch(/1\. \[RETIRER — paragraphes\] Retirer les mentions datées\./);
    expect(steps).toMatch(/2\. \[AJOUTER — section H2\] Ajouter une section H2 sur le coût\./);
  });

  test('l\'appel : passe du registre déjà existante, modèle des réglages, raisonnement désactivé, aucune balise envoyée', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({ instructions: [I_AJOUTER] }));
    await lancer({ modelSelections: { [PASSE_LECTURE]: 'modele-choisi' } });
    const [cle, params, , , libelle] = callClaudeWithProgress.mock.calls[0];
    expect(cle).toBeNull();
    expect(libelle).toBe(LIBELLE_LECTURE);
    expect(params.model).toBe('modele-choisi');
    // Aucune entrée ajoutée au registre : la passe existe déjà.
    expect(MODEL_PASSES[PASSE_LECTURE]).toBeDefined();
    expect(params.thinking).toEqual({ type: 'disabled' });
    expect(params.max_tokens).toBeGreaterThanOrEqual(2000);
    const prompt = params.messages[0].content;
    expect(prompt).toContain(CONSIGNE);
    expect(prompt).toContain('cacher fosse septique jardin');
    expect(prompt).toContain('## Une bonne accessibilité');
    expect(prompt).not.toMatch(/<h2|<p>/);
    expect(prompt).toMatch(/^Nous sommes le /);
  });

  test('une instruction hors consigne est écartée, et le journal le dit', async () => {
    const inventee = { ...I_AJOUTER, extrait: 'Ajouter un tableau comparatif des prix', quoi: 'Ajouter un tableau.' };
    callClaudeWithProgress.mockResolvedValueOnce(reply({ instructions: [I_AJOUTER, inventee] }));
    const { instructions, rapport, steps } = await lancer();
    expect(instructions).toHaveLength(1);
    expect(rapport).toEqual({ proposees: 2, retenues: 1, rejets: { hors_consigne: 1 } });
    expect(steps).toMatch(/Consigne lue : 1 instruction\(s\) pour la rédaction \(écartées : ne vient pas des mots de la consigne ×1\)\./);
  });

  describe('NON BLOQUANTE : la mise à jour se déroule comme avant la lecture', () => {
    test('appel en échec : liste vide, motif dans le rapport, aucune exception', async () => {
      callClaudeWithProgress.mockRejectedValueOnce(new Error('529 overloaded'));
      const { instructions, rapport, usages, steps } = await lancer();
      expect(instructions).toEqual([]);
      expect(usages).toEqual([]);
      expect(rapport).toEqual({ proposees: 0, retenues: 0, rejets: {}, echec: 'appel en échec (529 overloaded)' });
      expect(steps).toMatch(/⚠️ Lecture de la consigne : appel en échec \(529 overloaded\) — la consigne part telle quelle, comme avant\./);
    });

    test('réponse illisible : liste vide, et l\'appel reste COMPTÉ (il a été payé)', async () => {
      callClaudeWithProgress.mockResolvedValueOnce(reply('Voici ce que je propose : rien de structuré.'));
      const { instructions, rapport, usages } = await lancer();
      expect(instructions).toEqual([]);
      expect(usages).toEqual([USAGE]);
      expect(rapport.echec).toMatch(/réponse illisible ou vide \(\d+ car\.\)/);
    });

    test('tout est hors consigne : liste vide, et le rapport dit pourquoi', async () => {
      const inventee = { ...I_AJOUTER, extrait: 'Refaire toute la structure', quoi: 'Refaire le plan.' };
      callClaudeWithProgress.mockResolvedValueOnce(reply({ instructions: [inventee] }));
      const { instructions, rapport, steps } = await lancer();
      expect(instructions).toEqual([]);
      expect(rapport).toEqual({ proposees: 1, retenues: 0, rejets: { hors_consigne: 1 }, echec: 'aucune instruction exploitable dans la réponse' });
      expect(steps).toMatch(/la consigne part telle quelle/);
    });

    test('réponse sans texte ni usage : rien ne casse', async () => {
      callClaudeWithProgress.mockResolvedValueOnce(undefined);
      const { instructions, usages, rapport } = await lancer();
      expect(instructions).toEqual([]);
      expect(usages).toEqual([]);
      expect(rapport.echec).toMatch(/réponse illisible ou vide \(0 car\.\)/);
    });
  });

  describe('rien à lire : AUCUN appel, donc aucun coût', () => {
    test('pas de consigne', async () => {
      const r = await lancer({ consigne: '   ' });
      expect(callClaudeWithProgress).not.toHaveBeenCalled();
      expect(r).toMatchObject({ instructions: [], usages: [], rapport: null });
      expect(r.steps).toBe('');
    });

    test('pas d\'article', async () => {
      const r = await lancer({ sourceHtml: '' });
      expect(callClaudeWithProgress).not.toHaveBeenCalled();
      expect(r.rapport).toBeNull();
    });

    test('appelée sans argument : rien ne casse', async () => {
      await expect(runLectureConsigne()).resolves.toEqual({ instructions: [], usages: [], rapport: null });
    });
  });
});
