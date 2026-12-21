/* eslint-env jest */
/**
 * agentStyle.test.js — la passe de style doit chiffrer son coût.
 *
 * Trouvé en testant en réel (25/08/2026) : runStyleFixAgent renvoyait
 * `tokenUsage: acc` SANS `costUsd` — fmtUsd(undefined) affiche "$0.0000" à
 * l'écran quel que soit le coût réel. Un article traité en entier (audit,
 * génération, obsolescence, style) affichait un total final de $0.0000 alors
 * que ~44 000 tokens avaient réellement été facturés.
 */
import { runStyleFixAgent } from './agentStyle';

jest.mock('./agent', () => {
  const actual = jest.requireActual('./agent');
  return { ...actual, callClaudeWithProgress: jest.fn() };
});

// eslint-disable-next-line import/first
import { callClaudeWithProgress } from './agent';

const FINDING = {
  id: 'verbes',
  exemples: [{ terme: 'offre', extrait: 'Ce VPN offre une bonne protection.' }],
};

describe('runStyleFixAgent — costUsd', () => {
  beforeEach(() => { callClaudeWithProgress.mockReset(); });

  test('calcule costUsd avec le tarif fourni (jamais undefined)', async () => {
    callClaudeWithProgress.mockResolvedValue({
      text: '{"propositions":[]}',
      usage: { model: 'claude-haiku-4-5', input_tokens: 1000, output_tokens: 500 },
    });
    const pricing = { 'claude-haiku-4-5': { input: 1, output: 5 } };
    const { tokenUsage } = await runStyleFixAgent({ findings: [FINDING], modelPricing: pricing });
    // (1000/1e6)*1 + (500/1e6)*5 = 0.001 + 0.0025 = 0.0035
    expect(tokenUsage.costUsd).toBeCloseTo(0.0035, 6);
  });

  test('sans modelPricing fourni, retombe sur le tarif par défaut (pas 0, pas undefined)', async () => {
    callClaudeWithProgress.mockResolvedValue({
      text: '{"propositions":[]}',
      usage: { model: 'claude-haiku-4-5', input_tokens: 1000, output_tokens: 500 },
    });
    const { tokenUsage } = await runStyleFixAgent({ findings: [FINDING] });
    expect(tokenUsage.costUsd).not.toBeUndefined();
    expect(tokenUsage.costUsd).toBeGreaterThan(0);
  });

  test('aucune occurrence IA → aucun appel, tokenUsage null (pas de costUsd fantôme)', async () => {
    const { tokenUsage } = await runStyleFixAgent({ findings: [] });
    expect(tokenUsage).toBeNull();
    expect(callClaudeWithProgress).not.toHaveBeenCalled();
  });
});

// ── PASSE ALLÉGÉE (21/12/2026) ────────────────────────────────────────────────
// Sur une ligne de lot sous plafond de coût, la passe tourne sans raisonnement.
// Par défaut — écran interactif, toute autre ligne — l'appel est celui d'avant.
describe('runStyleFixAgent — raisonnement désactivable', () => {
  beforeEach(() => { callClaudeWithProgress.mockReset(); });
  const reponse = { text: '{"propositions":[]}', usage: { model: 'claude-sonnet-5', input_tokens: 2000, output_tokens: 600 } };

  test('`sansRaisonnement` : l\'appel part avec `thinking: disabled`', async () => {
    callClaudeWithProgress.mockResolvedValue(reponse);
    await runStyleFixAgent({ findings: [FINDING], sansRaisonnement: true });
    const [, params] = callClaudeWithProgress.mock.calls[0];
    expect(params.thinking).toEqual({ type: 'disabled' });
    expect(params.max_tokens).toBe(8000);
  });

  test('par défaut : aucun `thinking` — les paramètres d\'avant, à la clé près', async () => {
    callClaudeWithProgress.mockResolvedValue(reponse);
    await runStyleFixAgent({ findings: [FINDING] });
    const [, sans] = callClaudeWithProgress.mock.calls[0];
    expect(sans).not.toHaveProperty('thinking');
    await runStyleFixAgent({ findings: [FINDING], sansRaisonnement: true });
    const [, avec] = callClaudeWithProgress.mock.calls[1];
    const { thinking, ...reste } = avec;
    expect(reste).toEqual(sans);
  });
});
