// Passe de réécriture ciblée : l'appel IA est simulé, tout le reste est réel.
/* eslint-env jest */
jest.mock('./agent', () => {
  const actual = jest.requireActual('./agent');
  return { ...actual, callClaudeWithProgress: jest.fn(), callClaudeStream: jest.fn(), callClaude: jest.fn() };
});

// eslint-disable-next-line import/first
import { runReecritureCiblee, estimerPremierTour, LIBELLE_REECRITURE } from './agentReecriture';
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

// ── PLAFOND DE COÛT DE L'ARTICLE (21/12/2026) ─────────────────────────────────
// Un tour ne part que si l'appelant le couvre. Sans `peutLancer`, tout ce qui
// précède reste vrai à l'identique : c'est le comportement par défaut.
describe('runReecritureCiblee — sous plafond de coût', () => {
  /** Sept paragraphes de deux phrases, tous calqués : assez pour réduire un lot. */
  const deux = (i) => PHRASES.slice(2 * i, 2 * i + 2).join(' ');
  const SEPT = [0, 1, 2, 3, 4, 5, 6].map((i) => `<p>${deux(i)}</p>`).join('');
  /** Les quatre premiers paragraphes, réécrits pour de bon (mêmes chiffres, mêmes sigles). */
  const QUATRE = {
    paragraphes: [
      REECRITS[0],
      'Passé en autoclave, il résiste aux moisissures comme aux larves qui creusent le bois. Sa pose obéit au NF DTU 31.1, le texte de référence du bois massif en charpente.',
      'Sous des tuiles mécaniques, 60 centimètres d’écart entre deux pièces suffisent. Dehors, mieux vaut du douglas que du sapin du Nord : il vieillit bien sans traitement lourd.',
      'En grande surface, l’offre se limite aux formats de 3 ou 4 mètres que tout le monde achète. Avant le chantier, rangez les pièces bien à plat, au sec, pour qu’elles restent droites.',
    ].map((texte, i) => ({ id: i + 1, texte })),
  };

  test('le garde-fou reçoit ce que pèserait le tour, AVANT tout appel', async () => {
    const vus = [];
    callClaudeWithProgress.mockResolvedValueOnce(reply(propositions()));
    await lancer({ peutLancer: (t) => { vus.push(t); return true; } });
    expect(vus[0]).toEqual({
      tour: 1, paragraphes: 5, usages: [],
      carsEntree: expect.any(Number), carsSortie: expect.any(Number),
    });
    // Le message, les règles et la consigne système : plusieurs milliers de caractères.
    expect(vus[0].carsEntree).toBeGreaterThan(2000);
    expect(vus[0].carsSortie).toBeGreaterThan(1000);
  });

  test('budget épuisé avant le premier tour : AUCUN appel, texte inchangé, et c\'est DIT', async () => {
    const r = await lancer({ peutLancer: () => false });
    expect(callClaudeWithProgress).not.toHaveBeenCalled();
    expect(r.html).toBe(CALQUE);
    expect(r.usages).toEqual([]);
    // Un rapport, pas `null` : « pas de passe » se lirait « rien à réécrire ».
    expect(r.rapport).toEqual({
      tours: 0, soumis: 0, appliques: 0, ecartes: 0, rejets: {},
      avant: { phrases: 14, reprises: 14, part: 1 },
      apres: { phrases: 14, reprises: 14, part: 1 },
      budget: { arret: true, nonSoumis: 5 },
    });
    expect(r.steps).toMatch(/💰 Réécriture ciblée \(1\/2\) non lancée : le plafond de coût de l'article est atteint — 14 phrase\(s\) sur 14 restent calquées/);
  });

  test('budget court : le lot est RÉDUIT aux paragraphes les plus calqués, plutôt que de ne rien réécrire', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply(QUATRE));
    const demandes = [];
    const r = await lancer({
      sourceHtml: SEPT, html: SEPT,
      // Sept paragraphes ne tiennent pas dans le budget, quatre oui ; plus rien au second tour.
      peutLancer: (t) => { demandes.push([t.tour, t.paragraphes]); return t.tour === 1 && t.paragraphes <= 4; },
    });
    expect(demandes).toEqual([[1, 7], [1, 4], [2, 3]]);
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
    // Le message envoyé ne porte que les quatre paragraphes retenus.
    const prompt = callClaudeWithProgress.mock.calls[0][1].messages[0].content;
    expect(prompt).toMatch(/^Les 4 paragraphes/);
    expect(prompt).not.toContain(PHRASES[8]);
    expect(r.rapport).toMatchObject({
      tours: 1, soumis: 4, appliques: 4,
      avant: { reprises: 14 }, apres: { reprises: 6 },
      // L'état du DERNIER tour : il n'est pas parti, trois paragraphes restent hors de la passe.
      budget: { arret: true, nonSoumis: 3 },
    });
    expect(r.html).toContain('Pour une toiture couverte');
    expect(r.html).toContain(deux(6));
    expect(r.steps).toMatch(/💰 Réécriture ciblée : le plafond de coût de l'article ne couvre que 4 paragraphe\(s\) sur 7/);
    expect(r.steps).toMatch(/💰 Réécriture ciblée \(2\/2\) non lancée/);
  });

  test('lot réduit, mais le texte finit SOUS le seuil : le budget n\'a rien coûté au résultat, rien n\'est signalé', async () => {
    // Six paragraphes calqués sur douze : en réécrire trois suffit à passer sous le quart.
    const neufs = [
      REECRITS[2], REECRITS[3].replace(/\[\[1\|([^\]]*)\]\]/, '$1'), REECRITS[4],
      'Le charpentier vérifie toujours l’équerrage avant de fixer la première ferme. Une bâche respirante garde le chantier au sec pendant les averses de printemps.',
      'Les vis à tête fraisée se posent sans avant-trou dans un résineux tendre. Un niveau laser simplifie l’alignement des pannes sur toute la longueur du toit.',
      'Un échafaudage roulant sécurise le travail en rive dès le premier jour. Les gants anti-coupure évitent bien des échardes pendant la manutention.',
    ];
    const html = [0, 1, 2, 3, 4, 5].map((i) => `<p>${deux(i)}</p>`).join('') + neufs.map((t) => `<p>${t}</p>`).join('');
    callClaudeWithProgress.mockResolvedValueOnce(reply({ paragraphes: QUATRE.paragraphes.slice(0, 3) }));
    const r = await lancer({ sourceHtml: ORIGINE, html, peutLancer: (t) => t.paragraphes <= 3 });
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
    expect(r.rapport).toMatchObject({ tours: 1, soumis: 3, appliques: 3, avant: { reprises: 12 }, apres: { reprises: 6 } });
    expect(r.rapport.apres.part).toBeLessThanOrEqual(0.25);
    expect(r.rapport).not.toHaveProperty('budget');
    expect(r.steps).toMatch(/✅ Réécriture ciblée : 3 paragraphe\(s\) réécrit\(s\) sur 3 soumis/);
  });

  test('second tour : les appels déjà faits par la passe sont remis au garde-fou', async () => {
    const tour1 = [...REECRITS];
    tour1[1] = '';                                   // le n° 2 n'est pas rendu : il repartira
    callClaudeWithProgress.mockResolvedValueOnce(reply(propositions(tour1)));
    const vus = [];
    const r = await lancer({ peutLancer: (t) => { vus.push({ tour: t.tour, n: t.usages.length }); return t.tour === 1; } });
    expect(vus).toEqual([{ tour: 1, n: 0 }, { tour: 2, n: 1 }]);
    expect(callClaudeWithProgress).toHaveBeenCalledTimes(1);
    expect(r.rapport).toMatchObject({ tours: 1, appliques: 4, budget: { arret: true, nonSoumis: 1 } });
  });

  test('budget suffisant : aucun champ `budget` dans le rapport — le rapport d\'avant, à l\'identique', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply(propositions()));
    const r = await lancer({ peutLancer: () => true });
    expect(r.rapport).toEqual({
      tours: 1, soumis: 5, appliques: 5, ecartes: 0, rejets: {},
      avant: { phrases: 14, reprises: 14, part: 1 },
      apres: { phrases: 14, reprises: 0, part: 0 },
    });
    expect(r.steps).not.toMatch(/💰/);
  });
});

describe('estimerPremierTour — ce que coûterait la passe, sans la lancer', () => {
  test('texte calqué : la taille du premier appel ; aucun appel IA', () => {
    const t = estimerPremierTour({ sourceHtml: ORIGINE, html: CALQUE, targetKeyword: 'chevron en épicéa' });
    expect(t).toEqual({ carsEntree: expect.any(Number), carsSortie: expect.any(Number), paragraphes: 5 });
    expect(t.carsEntree).toBeGreaterThan(t.carsSortie);
    expect(callClaudeWithProgress).not.toHaveBeenCalled();
  });

  test('rien à réécrire, ou texte trop court pour être mesuré : null', () => {
    expect(estimerPremierTour({ sourceHtml: ORIGINE, html: REECRIT_HTML })).toBeNull();
    expect(estimerPremierTour({ sourceHtml: ORIGINE, html: '<p>Trois mots seulement.</p>' })).toBeNull();
    expect(estimerPremierTour()).toBeNull();
  });
});
