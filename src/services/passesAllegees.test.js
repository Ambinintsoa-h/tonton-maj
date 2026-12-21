/* eslint-env jest */
/**
 * passesAllegees.test.js — l'obsolescence peut tourner SANS raisonnement.
 *
 * Décision d'Andrianina, 21/12/2026 : « optimiser toutes les passes, uniquement
 * pour (MAJ ciblée, refonte) avec consigne ». Sur Sonnet 5, ne rien passer active
 * le raisonnement (règle 11), payé au prix de la sortie : 11 300 tokens de sortie
 * en médiane pour l'obsolescence, 0,15 $ par article.
 *
 * `runReviewAgent` appelle `callClaude` DANS son propre module : on ne peut pas le
 * simuler par `jest.mock('./agent')`. On simule donc le transport (axios), et on
 * lit le corps réellement envoyé — c'est aussi le seul endroit où l'on voit si le
 * paramètre atteint le proxy (leçon de `modelMigration.test.js`).
 */
import axios from 'axios';
import { runReviewAgent } from './agent';

jest.mock('axios');
jest.mock('./search', () => ({ searchWeb: jest.fn() }));

const SKILLS = [{ name: 'tonton', format: 'skillmd', active: true, body: '# Méthode', resources: [] }];

/** Corps envoyés à l'IA, dans l'ordre : requêtes de recherche, puis l'appel final. */
const lancer = async (extra = {}) => {
  const corps = [];
  axios.post.mockImplementation(async (url, body) => {
    // Route « job » absente : l'appel se rabat sur la route synchrone, sans attente.
    if (url === '/api/claude-job') { const e = new Error('404'); e.response = { status: 404 }; throw e; }
    corps.push(body);
    const texte = corps.length === 1 ? '{"lang":"fr","country":"fr","queries":[]}' : '{"analysis":"","updates":[],"sources":[]}';
    return { data: { content: [{ type: 'text', text: texte }], usage: { input_tokens: 10, output_tokens: 5 } } };
  });
  const r = await runReviewAgent({ content: '<p>Un article à vérifier.</p>', skills: SKILLS, ...extra });
  return { corps, r };
};

describe('runReviewAgent — passe allégée', () => {
  beforeEach(() => { axios.post.mockReset(); });

  test('`sansRaisonnement` : l\'appel FINAL part avec `thinking: disabled`, et lui seul', async () => {
    const { corps, r } = await lancer({ sansRaisonnement: true });
    expect(corps).toHaveLength(2);
    expect(corps[0]).not.toHaveProperty('thinking');
    expect(corps[1].thinking).toEqual({ type: 'disabled' });
    // Rien d'autre ne bouge : même plafond de sortie, même modèle, même message.
    expect(corps[1].max_tokens).toBe(24000);
    expect(corps[1].messages[0].content).toContain('ARTICLE APRÈS PASSE 1');
    expect(r.updates).toEqual([]);
    expect(r.tokenUsage.calls.map((c) => c.pass)).toEqual(['query_extraction', 'obsolescence']);
  });

  test('par DÉFAUT : aucun `thinking` envoyé — l\'écran interactif et les autres lignes de lot ne changent pas', async () => {
    const { corps } = await lancer();
    expect(corps).toHaveLength(2);
    expect(corps[0]).not.toHaveProperty('thinking');
    expect(corps[1]).not.toHaveProperty('thinking');
  });

  test('le message et la consigne système sont les MÊMES avec ou sans raisonnement', async () => {
    const avec = (await lancer()).corps[1];
    const sans = (await lancer({ sansRaisonnement: true })).corps[1];
    const { thinking, ...reste } = sans;
    expect(thinking).toEqual({ type: 'disabled' });
    expect(reste).toEqual(avec);
  });
});
