import {
  PLAFOND_ARTICLE_USD, RESERVES_USD, PASSES_APRES_REDACTION, CARS_PAR_TOKEN, MARGE_ESTIMATION,
  lignePlafonnee, reservePour, creerBudget, resteUsd, tokensEstimes, enDollars,
} from './budgetArticle';

// Décision d'Andrianina, 21/12/2026 : le total d'un article de lot ne dépasse pas
// 0,60 $, « uniquement pour (MAJ ciblée, refonte) avec consigne ».
describe('lignePlafonnee — les seules lignes concernées', () => {
  test('MAJ ciblée ou Refonte CHOISIE sur la ligne, avec une consigne', () => {
    expect(lignePlafonnee({ consigne: 'Ajoute un H2', majType: 'ciblee' })).toBe(true);
    expect(lignePlafonnee({ consigne: 'Change l\'introduction', majType: 'refonte' })).toBe(true);
  });

  test('sans consigne, ou « Selon l\'audit » : rien ne change pour la ligne', () => {
    expect(lignePlafonnee({ consigne: '', majType: 'refonte' })).toBe(false);
    expect(lignePlafonnee({ consigne: '   ', majType: 'ciblee' })).toBe(false);
    expect(lignePlafonnee({ consigne: 'Ajoute un H2', majType: 'maj' })).toBe(false);
    expect(lignePlafonnee({ consigne: 'Ajoute un H2', majType: '' })).toBe(false);
    expect(lignePlafonnee({ consigne: null, majType: 'refonte' })).toBe(false);
    expect(lignePlafonnee()).toBe(false);
  });

  test('`majType` vient d\'une colonne libre : aucune valeur piégée ne passe', () => {
    ['constructor', '__proto__', 'REFONTE', 'refonte ', 'toString'].forEach((majType) => {
      expect(lignePlafonnee({ consigne: 'x', majType })).toBe(false);
    });
  });
});

describe('le budget remis à la rédaction', () => {
  test('le plafond est 0,60 $, et la réserve couvre gras, obsolescence et style', () => {
    expect(PLAFOND_ARTICLE_USD).toBe(0.6);
    expect(PASSES_APRES_REDACTION).toEqual(['gras', 'obsolescence', 'style']);
    expect(reservePour()).toBeCloseTo(RESERVES_USD.gras + RESERVES_USD.obsolescence + RESERVES_USD.style, 6);
    // La réserve ne mange pas le budget de la rédaction : un audit médian (0,13 $)
    // et une rédaction au 9ᵉ décile (0,18 $) doivent tenir avec elle sous le plafond.
    expect(0.13 + 0.18 + reservePour()).toBeLessThan(PLAFOND_ARTICLE_USD);
  });

  test('creerBudget : ce qui est déjà dépensé, le plafond, la réserve — des nombres', () => {
    expect(creerBudget({ depenseUsd: 0.1587 })).toEqual({ plafondUsd: 0.6, depenseUsd: 0.1587, reserveUsd: reservePour() });
    expect(creerBudget()).toEqual({ plafondUsd: 0.6, depenseUsd: 0, reserveUsd: reservePour() });
    expect(creerBudget({ depenseUsd: undefined }).depenseUsd).toBe(0);
    expect(creerBudget({ depenseUsd: 0.2, passesRestantes: ['style'] }).reserveUsd).toBe(RESERVES_USD.style);
  });

  test('reservePour : une passe inconnue ne compte pas, et ne plante pas', () => {
    expect(reservePour([])).toBe(0);
    expect(reservePour(['gras', 'constructor', 'inconnue'])).toBe(RESERVES_USD.gras);
    expect(reservePour(null)).toBe(0);
  });

  test('resteUsd : plafond − déjà dépensé − réserve − dépense de la phase', () => {
    const b = { plafondUsd: 0.6, depenseUsd: 0.16, reserveUsd: 0.18 };
    expect(resteUsd(b)).toBeCloseTo(0.26, 6);
    expect(resteUsd(b, 0.15)).toBeCloseTo(0.11, 6);
    // Négatif quand le budget est entamé : le garde-fou se ferme, rien ne plante.
    expect(resteUsd(b, 0.30)).toBeCloseTo(-0.04, 6);
  });

  test('SANS budget : l\'infini — aucun garde-fou ne se ferme, tout se passe comme avant', () => {
    expect(resteUsd(null)).toBe(Infinity);
    expect(resteUsd(undefined, 12)).toBe(Infinity);
  });
});

describe('estimer avant de payer', () => {
  test('tokensEstimes : caractères ÷ 2,4, arrondi au-dessus ; jamais négatif', () => {
    expect(CARS_PAR_TOKEN).toBe(2.4);
    expect(tokensEstimes(2400)).toBe(1000);
    expect(tokensEstimes(2401)).toBe(1001);
    // Le relevé qui a servi à calibrer : 13 088 caractères pour 5 412 tokens mesurés.
    expect(Math.abs(tokensEstimes(13088) - 5412)).toBeLessThan(60);
    expect(tokensEstimes(0)).toBe(0);
    expect(tokensEstimes(-5)).toBe(0);
    expect(tokensEstimes(undefined)).toBe(0);
  });

  test('la marge SURESTIME : pour un plafond, c\'est le bon sens de l\'erreur', () => {
    expect(MARGE_ESTIMATION).toBeGreaterThan(1);
    expect(MARGE_ESTIMATION).toBeLessThanOrEqual(1.25);
  });

  test('enDollars : deux décimales, à la française', () => {
    expect(enDollars(0.6)).toBe('0,60 $');
    expect(enDollars(0.4731)).toBe('0,47 $');
    expect(enDollars(1.03)).toBe('1,03 $');
    expect(enDollars(undefined)).toBe('0,00 $');
  });
});
