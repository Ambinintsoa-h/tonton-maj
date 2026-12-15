// Passe de réécriture ciblée : l'appel IA est simulé, tout le reste est réel.
/* eslint-env jest */
jest.mock('./agent', () => {
  const actual = jest.requireActual('./agent');
  return { ...actual, callClaudeWithProgress: jest.fn(), callClaudeStream: jest.fn(), callClaude: jest.fn() };
});

// eslint-disable-next-line import/first
import { runReecritureCiblee, LIBELLE_REECRITURE } from './agentReecriture';
// eslint-disable-next-line import/first
import { callClaudeWithProgress, selectModel } from './agent';
// eslint-disable-next-line import/first
import { MOTIFS } from '../utils/reecritureCiblee';
// eslint-disable-next-line import/first
import {
  PHRASES, LIEN, ORIGINE, CALQUE, REECRITS, REECRIT_HTML, propositions,
} from '../utils/__fixtures__/refonteCalquee';

const reply = (obj) => ({ text: JSON.stringify(obj), usage: { model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 200 } });
const lancer = async (extra = {}) => {
  const steps = [];
  const r = await runReecritureCiblee({ sourceHtml: ORIGINE, html: CALQUE, onStep: (m) => steps.push(m), ...extra });
  return { ...r, steps: steps.join('\n') };
};

describe('runReecritureCiblee', () => {
  test('refonte calquée : UN appel, les paragraphes sont posés, le rapport chiffre avant et après', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply(propositions()));
    const { html, rapport, usages, steps } = await lancer();
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
    expect(html).toContain('Pour une toiture couverte');
    expect(html).toContain(`des ${LIEN} tiennent chaque pièce`);
    expect(rapport).toEqual({
      tours: 1, soumis: 5, appliques: 5, ecartes: 0, rejets: {},
      avant: { phrases: 14, reprises: 14, part: 1 },
      apres: { phrases: 14, reprises: 0, part: 0 },
    });
    // L'usage est rendu BRUT : c'est la forme que le compteur de tokens attend.
    expect(usages).toEqual([{ model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 200 }]);
    expect(steps).toMatch(/Réécriture ciblée \(1\/2\) — 14 phrase\(s\) sur 14 encore calquée\(s\) sur l'original \(100 %\) : 5 paragraphe\(s\) soumis/);
    expect(steps).toMatch(/✅ Réécriture ciblée : 5 paragraphe\(s\) réécrit\(s\) sur 5 soumis — phrases calquées 100 % → 0 %\./);
  });

  test('l\'appel : modèle de la passe « refonte », raisonnement désactivé, libellé propre, aucune balise envoyée', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply(propositions()));
    await lancer({ targetKeyword: 'chevron en épicéa', modelSelections: { refonte: 'modele-choisi' } });
    const [, params, , , libelle] = callClaudeWithProgress.mock.calls[0];
    expect(libelle).toBe(LIBELLE_REECRITURE);
    expect(params.model).toBe('modele-choisi');
    expect(selectModel('refonte', null)).toEqual(expect.any(String));
    expect(params.thinking).toEqual({ type: 'disabled' });
    const prompt = params.messages[0].content;
    expect(prompt).toContain('« chevron en épicéa »');
    expect(prompt).not.toMatch(/<a\b|href=/);
  });

  test('déjà sous le seuil : AUCUN appel, aucun rapport, HTML rendu tel quel', async () => {
    const r = await lancer({ html: REECRIT_HTML });
    expect(callClaudeWithProgress).not.toHaveBeenCalled();
    expect(r.rapport).toBeNull();
    expect(r.html).toBe(REECRIT_HTML);
  });

  test('texte trop court pour être mesuré : aucun appel', async () => {
    const r = await lancer({ html: '<p>Trois mots seulement.</p>' });
    expect(callClaudeWithProgress).not.toHaveBeenCalled();
    expect(r.rapport).toBeNull();
  });

  test('SECOND TOUR : seuls les paragraphes encore calqués repartent, avec le motif du refus', async () => {
    const tour1 = [...REECRITS];
    // Le n° 1 perd un chiffre (refusé), le n° 2 n'est pas rendu.
    tour1[0] = 'Pour une toiture couverte, l’épicéa de classe 2 s’impose comme le choix le plus courant. On le trouve surtout en barres de quatre mètres, au format 75 x 63.';
    tour1[1] = '';
    callClaudeWithProgress
      .mockResolvedValueOnce(reply(propositions(tour1)))
      .mockResolvedValueOnce(reply({ paragraphes: [{ id: 1, texte: REECRITS[0] }, { id: 2, texte: REECRITS[1] }] }));
    const { html, rapport, usages } = await lancer();
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(2);
    const prompt2 = callClaudeWithProgress.mock.calls[1][1].messages[0].content;
    expect(prompt2).toMatch(/^Les 2 paragraphes ci-dessous/);
    expect(prompt2).toContain(`Refusé au tour précédent : ${MOTIFS.chiffres}.`);
    expect(prompt2).not.toContain('Essence, section, traitement');
    expect(rapport).toMatchObject({
      tours: 2, soumis: 7, appliques: 5, rejets: { chiffres: 1 },
      avant: { reprises: 14, part: 1 }, apres: { reprises: 0, part: 0 },
    });
    expect(usages).toHaveLength(2);
    expect(html).toContain('en barres de 4 mètres');
  });

  test('deux tours AU PLUS, et ce qui reste est dit', async () => {
    // Le modèle ne rend jamais que « le n° 5 ». Tour 1 : le 5ᵉ paragraphe est posé,
    // 12 phrases sur 14 restent calquées. Tour 2 : quatre paragraphes repartent,
    // numérotés de 1 à 4 — le n° 5 rendu ne correspond à rien, rien n'est posé.
    callClaudeWithProgress.mockResolvedValue(reply({ paragraphes: [{ id: 5, texte: REECRITS[4] }] }));
    const { rapport, steps } = await lancer();
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(2);
    expect(rapport).toMatchObject({ tours: 2, soumis: 9, appliques: 1, apres: { reprises: 12, part: 0.86 } });
    expect(steps).toMatch(/ℹ️ Réécriture ciblée : 1 paragraphe\(s\) réécrit\(s\) sur 9 soumis — phrases calquées 100 % → 86 % \(encore au-dessus du seuil, à retravailler en relecture\)/);
  });

  test('NON BLOQUANTE — appel en échec : HTML d\'entrée rendu tel quel, et c\'est dit', async () => {
    callClaudeWithProgress.mockRejectedValueOnce(new Error('529 overloaded'));
    const { html, rapport, steps } = await lancer();
    expect(html).toBe(CALQUE);
    expect(rapport).toMatchObject({ tours: 1, appliques: 0, echec: 'appel en échec (529 overloaded)' });
    expect(steps).toMatch(/⚠️ Réécriture ciblée : appel en échec \(529 overloaded\) — texte conservé tel quel/);
  });

  test.each([
    ['du texte', { text: 'Voici les paragraphes réécrits :', usage: {} }],
    ['le JSON d\'une génération', reply({ h1: 'T', article_html: '<p>x</p>' })],
    ['rien', undefined],
  ])('NON BLOQUANTE — réponse illisible (%s) : HTML inchangé', async (_, reponse) => {
    callClaudeWithProgress.mockResolvedValueOnce(reponse);
    const { html, rapport } = await lancer();
    expect(html).toBe(CALQUE);
    expect(rapport.appliques).toBe(0);
    expect(rapport.echec).toMatch(/réponse illisible ou vide/);
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
  });

  test('tout est refusé : HTML inchangé, pas de second tour, les motifs sont comptés', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply(propositions(PHRASES.slice(0, 5).map(() => 'Le tarif dépend de trois critères.'))));
    const { html, rapport, steps } = await lancer();
    expect(html).toBe(CALQUE);
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
    expect(rapport).toMatchObject({ tours: 1, appliques: 0, apres: { reprises: 14 } });
    expect(Object.values(rapport.rejets).reduce((a, b) => a + b, 0)).toBe(5);
    expect(steps).toMatch(/Refusés : /);
  });
});
