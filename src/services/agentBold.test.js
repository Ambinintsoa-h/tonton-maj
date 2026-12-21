/* eslint-env jest */
/**
 * agentBold.test.js — la passe de gras tourne SANS raisonnement.
 *
 * Décision d'Andrianina, 21/12/2026. Sur Sonnet 5, ne rien passer active le
 * raisonnement, payé au prix de la sortie : 9 400 tokens de sortie en médiane sur
 * les 42 passes de l'historique, 0,10 $ par article, pour une réponse qui tient en
 * une liste de passages. Le 15/12/2026 une passe a même atteint le plafond de
 * 16 000 tokens de sortie.
 *
 * Ce que ces tests verrouillent : le paramètre part bien, et RIEN d'autre ne
 * change — même modèle, même plafond, même partage des rôles (l'IA nomme, le code
 * vérifie mot pour mot, puis applique).
 */
jest.mock('./agent', () => {
  const actual = jest.requireActual('./agent');
  return { ...actual, callClaudeWithProgress: jest.fn() };
});

// eslint-disable-next-line import/first
import { runBoldPass } from './agentBold';
// eslint-disable-next-line import/first
import { callClaudeWithProgress, selectModel } from './agent';

const KW = 'Quel ordre suivre god of war';
const ARTICLE = '<p>Chapô avant le premier titre, hors périmètre.</p>'
  + '<h2>Quel ordre suivre god of war en 2026</h2>'
  + '<p>Trois approches existent. L\'ordre de sortie convient aux puristes de la saga.</p>'
  + '<p>L\'ordre chronologique séduit les amateurs de lore et de continuité.</p>'
  + '<h2>La série TV Amazon</h2>'
  + '<p>Le tournage reste suspendu, sans remplaçant annoncé à ce jour par le studio.</p>';

const reponse = (passages) => ({
  text: JSON.stringify({ passages }),
  usage: { model: 'claude-sonnet-5', input_tokens: 4800, output_tokens: 900 },
});

describe('runBoldPass — raisonnement désactivé', () => {
  beforeEach(() => { callClaudeWithProgress.mockReset(); });

  test('l\'appel part avec `thinking: disabled` — même modèle, même plafond de sortie', async () => {
    callClaudeWithProgress.mockResolvedValue(reponse([]));
    await runBoldPass({ html: ARTICLE, targetKeyword: KW, modelSelections: { gras: 'modele-choisi' } });
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
    const [, params, , , libelle] = callClaudeWithProgress.mock.calls[0];
    expect(params.thinking).toEqual({ type: 'disabled' });
    expect(params.model).toBe('modele-choisi');
    expect(params.max_tokens).toBe(16000);
    expect(libelle).toBe('Mise en gras');
    expect(selectModel('gras', null)).toEqual(expect.any(String));
  });

  test('le reste ne change pas : un passage MOT POUR MOT est posé, une paraphrase est écartée', async () => {
    callClaudeWithProgress.mockResolvedValue(reponse([
      { section: 1, passage: 'ordre de sortie' },
      { section: 1, passage: 'ordre chronologique' },
      { section: 2, passage: 'tournage toujours à l\'arrêt' },      // paraphrase : absente du texte
      { section: 2, passage: 'tournage reste suspendu' },
    ]));
    const r = await runBoldPass({ html: ARTICLE, targetKeyword: KW });
    expect(r.posed.map((p) => p.passage)).toEqual(['ordre de sortie', 'ordre chronologique', 'tournage reste suspendu']);
    expect(r.html).toContain('<strong>ordre de sortie</strong>');
    expect(r.html).not.toContain('à l\'arrêt');
    expect(r.ecartes).toHaveLength(1);
    // L'usage est rendu BRUT : c'est lui que le compteur de coût attend.
    expect(r.tokenUsage).toEqual({ model: 'claude-sonnet-5', input_tokens: 4800, output_tokens: 900 });
  });

  test('sans mot-clé : aucun appel — on ne paie pas une passe sans critère', async () => {
    const r = await runBoldPass({ html: ARTICLE, targetKeyword: '  ' });
    expect(callClaudeWithProgress).not.toHaveBeenCalled();
    expect(r.html).toBe(ARTICLE);
    expect(r.tokenUsage).toBeNull();
  });

  test('NON BLOQUANTE : l\'appel échoue, l\'article est rendu tel quel', async () => {
    callClaudeWithProgress.mockRejectedValue(new Error('529 overloaded'));
    const steps = [];
    const r = await runBoldPass({ html: ARTICLE, targetKeyword: KW, onStep: (m) => steps.push(m) });
    expect(r.html).toBe(ARTICLE);
    expect(steps.join('\n')).toMatch(/Passe de gras en échec \(529 overloaded\)/);
  });
});
