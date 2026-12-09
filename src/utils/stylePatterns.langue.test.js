import { detectStylePatterns, elisionsOrphelines } from './stylePatterns';
import { normalizeStyleProposals, buildStyleFixPrompt } from './stylePrompt';

const p = (t) => `<p>${t}</p>`;

describe('langue de rédaction — phase 4', () => {
  test('français : par défaut, résultat identique à l\'explicite fr', () => {
    const html = p('Le studio offre un atout, permettant de réduire la charge. La sortie est attendue.');
    expect(detectStylePatterns(html)).toEqual(detectStylePatterns(html, 'fr'));
  });

  test('anglais : verbes et clichés anglais détectés', () => {
    const html = p("The studio showcases its new engine. In today's digital landscape, players want more.");
    const ids = detectStylePatterns(html, 'en-US').findings.map((f) => f.id);
    expect(ids).toContain('verbes');
    expect(ids).toContain('cliches');
  });

  test('anglais : ni élisions ni adverbes en -ment (règles françaises)', () => {
    const html = p("L'engouement grows quickly and d'accord players love it.");
    expect(elisionsOrphelines(html, 'en-US')).toEqual([]);
    expect(detectStylePatterns(html, 'en-US').findings.find((f) => f.id === 'adverbes')).toBeUndefined();
  });

  test('anglais : voix passive « by » détectée', () => {
    const html = p('The game was developed by a small studio in Lyon.');
    expect(detectStylePatterns(html, 'en-US').findings.find((f) => f.id === 'passive')).toBeDefined();
  });

  test('anglais : une proposition qui réintroduit un cliché anglais est rejetée', () => {
    const occ = [{ n: 1, id: 'verbes', terme: 'showcases', extrait: 'The studio showcases its engine.' }];
    const brut = [{ n: 1, apres: 'The studio is in the realm of engines.' }];
    expect(normalizeStyleProposals(brut, occ, 'en-US')).toEqual([]);
  });

  test('anglais : le prompt de correction est rédigé en anglais', () => {
    const occ = [{ n: 1, id: 'verbes', terme: 'showcases', extrait: 'The studio showcases its engine.' }];
    const prompt = buildStyleFixPrompt(occ, 'en-US');
    expect(prompt).toMatch(/Answer ONLY with a JSON array/);
    expect(prompt).not.toMatch(/Réponds UNIQUEMENT/);
  });
});
