import {
  preparerReecriture, promptReecriture, lirePropositions, appliquerReecriture,
  invariantsTenus, sousLeSeuil, MOTIFS, placesImposees, tailleDuTour, PLACE_TETE, PLACE_INTERIEUR,
} from './reecritureCiblee';
import { mesurerCibles, CIBLE_CORPS, SEUIL_PHRASE_REPRISE } from './consigneCibles';
import { MOTS_MAX_PHRASE } from './stylePatterns';
import {
  PHRASES, LIEN, corps, ORIGINE, CALQUE, REECRITS, propositions,
} from './__fixtures__/refonteCalquee';

const poser = (textes, opts) => {
  const prep = preparerReecriture(ORIGINE, CALQUE, opts);
  const r = appliquerReecriture(prep, lirePropositions(propositions(textes)));
  return { ...r, prep, html: prep.root.innerHTML };
};
/** Un seul paragraphe rendu (les autres absents de la réponse). */
const seul = (id, texte, opts) => {
  const prep = preparerReecriture(ORIGINE, CALQUE, opts);
  const r = appliquerReecriture(prep, [{ id, texte }]);
  return { ...r, prep, html: prep.root.innerHTML };
};

describe('preparerReecriture — le code choisit les paragraphes', () => {
  test('la mesure est celle du constat : mêmes chiffres que mesurerCibles', () => {
    const prep = preparerReecriture(ORIGINE, CALQUE);
    const constat = mesurerCibles(ORIGINE, CALQUE, [CIBLE_CORPS]).mesures.corps;
    expect(prep.mesure).toEqual({ phrases: constat.phrases, reprises: constat.reprises, part: constat.part });
    expect(prep.mesure).toEqual({ phrases: 14, reprises: 14, part: 1 });
  });

  test('un paragraphe par bloc calqué, dans l\'ordre du document, liens en jetons', () => {
    const prep = preparerReecriture(ORIGINE, CALQUE);
    expect(prep.items.map((it) => it.id)).toEqual([1, 2, 3, 4, 5]);
    expect(prep.items.map((it) => it.calquees)).toEqual([2, 4, 4, 2, 2]);
    expect(prep.items[3].texte).toBe(`Les [[1|sabots métalliques]] fixent solidement chaque chevron sur la panne sablière. ${PHRASES[11]}`);
    expect(prep.items[3].liens).toEqual([{ html: LIEN, ancre: 'sabots métalliques' }]);
    expect(prep.items[0].paires[0]).toEqual({ avant: PHRASES[0], apres: PHRASES[0] });
  });

  test('un paragraphe déjà réécrit n\'est PAS soumis', () => {
    const mixte = CALQUE.replace(`<p>${PHRASES.slice(12).join(' ')}</p>`, `<p>${REECRITS[4]}</p>`);
    const prep = preparerReecriture(ORIGINE, mixte);
    expect(prep.items).toHaveLength(4);
    expect(prep.mesure.reprises).toBe(12);
  });

  test('jamais touchés : chapô, citation, saut de ligne, image, exposant', () => {
    const p = (i) => `<p>${PHRASES.slice(12).join(' ')}</p>`.replace('<p>', i);
    const cas = [
      `<p><strong><em>${PHRASES.slice(12).join(' ')}</em></strong></p>`,
      `<p>${PHRASES[12]} Le charpentier le répète : « un devis détaillé évite les mauvaises surprises à la caisse ».</p>`,
      `<p>${PHRASES[12]}<br>${PHRASES[13]}</p>`,
      `<p>${PHRASES[12]} <img src="a.jpg" alt=""> ${PHRASES[13]}</p>`,
      `<p>${PHRASES[12]} Compter 12 m<sup>2</sup> de plus. ${PHRASES[13]}</p>`,
    ];
    cas.forEach((bloc) => {
      const html = CALQUE.replace(p('<p>'), bloc);
      const prep = preparerReecriture(ORIGINE, html);
      expect(prep.items).toHaveLength(4);
      expect(prep.ecartes).toBe(1);
    });
  });

  test('texte trop court pour conclure : null, la passe ne fait rien', () => {
    expect(preparerReecriture('<p>Un seul paragraphe, bien trop court pour juger.</p>', CALQUE)).toBeNull();
    expect(preparerReecriture(ORIGINE, '')).toBeNull();
  });
});

describe('promptReecriture — la règle dite est celle de la mesure', () => {
  const prep = preparerReecriture(ORIGINE, CALQUE);

  test('seuil, plafond de mots, jetons et phrases d\'origine y figurent', () => {
    const p = promptReecriture(prep.items, { motCle: 'chevron en épicéa' });
    expect(p).toContain(`${Math.round(SEUIL_PHRASE_REPRISE * 100)} % de ses mots`);
    expect(p).toContain(`Aucune phrase de plus de ${MOTS_MAX_PHRASE} mots`);
    expect(p).toContain('### PARAGRAPHE 4');
    expect(p).toContain('[[1|sabots métalliques]]');
    expect(p).toContain(`- ${PHRASES[10]}`);
    expect(p).toContain('« chevron en épicéa »');
    expect(p).toContain('{"paragraphes":[{"id":1,"texte":"…"}]}');
    // Le modèle ne voit JAMAIS une balise ni une adresse.
    expect(p).not.toMatch(/<a\b|href=|https?:\/\//);
  });

  test('sans mot-clé, pas de règle sur le mot-clé ; au second tour, le motif du refus est redonné', () => {
    expect(promptReecriture(prep.items)).not.toMatch(/MOT-CLÉ/);
    const p = promptReecriture(prep.items, { motifs: { [prep.items[0].texte]: MOTIFS.chiffres } });
    expect(p).toContain(`Refusé au tour précédent : ${MOTIFS.chiffres}.`);
  });
});

describe('lirePropositions', () => {
  test('objet {paragraphes}, tableau nu, ou n\'importe quoi d\'autre', () => {
    expect(lirePropositions({ paragraphes: [{ id: 1, texte: ' a  b ' }, { id: '2', texte: 'c' }] }))
      .toEqual([{ id: 1, texte: 'a b' }, { id: 2, texte: 'c' }]);
    expect(lirePropositions([{ id: 3, texte: 'd' }])).toEqual([{ id: 3, texte: 'd' }]);
    expect(lirePropositions({ paragraphes: [{ id: 1 }, { texte: 'x' }, null, { id: 2, texte: '' }] })).toEqual([]);
    expect(lirePropositions({ h1: 'T', article_html: '<p>x</p>' })).toEqual([]);
    expect(lirePropositions(null)).toEqual([]);
  });
});

describe('appliquerReecriture — le code vérifie, puis pose ou refuse', () => {
  test('cinq paragraphes réécrits : tous posés, plus aucune phrase calquée', () => {
    const { appliques, rejetes, html } = poser();
    expect(rejetes).toEqual([]);
    expect(appliques).toEqual([1, 2, 3, 4, 5]);
    expect(mesurerCibles(ORIGINE, html, [CIBLE_CORPS]).mesures.corps).toEqual({ phrases: 14, reprises: 0, part: 0 });
    expect(sousLeSeuil(preparerReecriture(ORIGINE, html).mesure)).toBe(true);
  });

  test('RÈGLES 8 ET 9 — le lien est remis À L\'IDENTIQUE, attributs compris, et rien d\'autre ne bouge', () => {
    const { html } = poser();
    expect(html).toContain(`Sur la sablière, des ${LIEN} tiennent chaque pièce`);
    expect(invariantsTenus(CALQUE, html)).toBe(true);
    expect(html.match(/<h2>/g)).toHaveLength(3);
    expect(html.match(/<p>/g)).toHaveLength(5);
  });

  test('le texte rendu est échappé : jamais de HTML venu du modèle', () => {
    const { appliques, html } = seul(5, 'Essence & section, traitement : trois critères qui font bouger le tarif au mètre. Demandez un chiffrage ligne par ligne avant de charger le chariot.');
    expect(appliques).toEqual([5]);
    expect(html).toContain('Essence &amp; section');
  });

  test.each([
    ['html', 4, 'Sur la sablière, des <a href="https://x.fr/">sabots</a> [[1|sabots métalliques]] tiennent chaque pièce. Le logo PEFC signale un bois issu d’une forêt exploitée avec mesure.'],
    ['html', 5, '**Essence**, section, traitement : trois critères qui font bouger le tarif au mètre. Demandez un chiffrage ligne par ligne avant de charger le chariot.'],
    ['liens', 4, 'Sur la sablière, des sabots en acier tiennent chaque pièce bien mieux qu’un simple clou. Le logo PEFC signale un bois issu d’une forêt exploitée avec mesure.'],
    ['liens', 4, 'Sur la sablière, des [[1|sabots métalliques]] tiennent chaque pièce. Ces [[1|sabots métalliques]] valent mieux qu’un clou. Le logo PEFC signale un bois issu d’une forêt exploitée.'],
    ['liens', 5, 'Essence, section, traitement : trois critères qui font bouger le [[1|tarif au mètre]]. Demandez un chiffrage ligne par ligne avant de charger le chariot.'],
    ['liens', 4, 'Sur la sablière, des [[1|sabots métalliques] tiennent chaque pièce bien mieux qu’un simple clou. Le logo PEFC signale un bois issu d’une forêt exploitée avec mesure.'],
    ['url', 5, 'Essence, section, traitement : trois critères détaillés sur www.exemple.fr font bouger le tarif. Demandez un chiffrage ligne par ligne avant de charger le chariot.'],
    ['chiffres', 1, 'Pour une toiture couverte, l’épicéa de classe 2 s’impose comme le choix le plus courant. On le trouve surtout en barres de 5 mètres, au format 75 x 63.'],
    ['chiffres', 1, 'Pour une toiture couverte, l’épicéa de classe 2 s’impose comme le choix le plus courant. On le trouve surtout en barres de quatre mètres, au format 75 x 63.'],
    ['chiffres', 5, 'Essence, section, traitement : 3 critères qui font bouger le tarif au mètre. Demandez un chiffrage ligne par ligne avant de charger le chariot.'],
    ['noms', 4, 'Sur la sablière, des [[1|sabots métalliques]] tiennent chaque pièce bien mieux qu’un simple clou. Le logo vert signale un bois issu d’une forêt exploitée avec mesure.'],
    ['nouveau', 5, 'Essence, section, traitement : trois critères qui font bouger le tarif au mètre, rappelle Julien Marchetti. Demandez un chiffrage ligne par ligne avant de charger le chariot.'],
    ['longueur', 5, 'Le tarif dépend de trois critères techniques.'],
    ['calque', 5, 'Le prix au mètre linéaire change selon l’essence, la section et le traitement. Un devis détaillé évite les mauvaises surprises au moment de payer en caisse.'],
  ])('refusé (%s) : l\'ancien paragraphe reste, mot pour mot', (motif, id, texte) => {
    const { appliques, rejetes, html } = seul(id, texte);
    expect(appliques).toEqual([]);
    expect(rejetes).toEqual([{ id, motif, texte: expect.any(String) }]);
    expect(html).toBe(CALQUE);
    expect(MOTIFS[motif]).toEqual(expect.any(String));
  });

  test('MOT-CLÉ : présent avant, il doit l\'être après', () => {
    const opts = { motCle: 'Chevron en épicéa' };
    expect(seul(1, REECRITS[0], opts).rejetes).toEqual([{ id: 1, motif: 'motcle', texte: expect.any(String) }]);
    const avecCle = 'Pour une toiture couverte, le chevron en épicéa de classe 2 s’impose comme le choix courant. On le trouve surtout en barres de 4 mètres, au format 75 x 63.';
    expect(seul(1, avecCle, opts).appliques).toEqual([1]);
    // Absent du paragraphe d'origine : rien à exiger.
    expect(seul(5, REECRITS[4], opts).appliques).toEqual([5]);
  });

  test('MIEUX, ou rien : à moitié réécrit, un paragraphe est posé s\'il compte moins de phrases calquées', () => {
    const moitie = `${PHRASES[12]} Demandez un chiffrage ligne par ligne avant de charger le chariot.`;
    const { appliques, html } = seul(5, moitie);
    expect(appliques).toEqual([5]);
    expect(mesurerCibles(ORIGINE, html, [CIBLE_CORPS]).mesures.corps.reprises).toBe(13);
  });

  test('numéro inconnu ou rendu deux fois : ignoré, le premier fait foi', () => {
    const prep = preparerReecriture(ORIGINE, CALQUE);
    const r = appliquerReecriture(prep, [
      { id: 99, texte: 'Un paragraphe que personne n’a demandé, rendu par erreur.' },
      { id: 5, texte: REECRITS[4] },
      { id: 5, texte: 'Une seconde version du même paragraphe, qui ne doit pas écraser la première.' },
    ]);
    expect(r).toEqual({ appliques: [5], rejetes: [] });
    expect(prep.root.innerHTML).toContain(REECRITS[4]);
  });

  test('deux liens dans un paragraphe : leur ordre ne change pas', () => {
    const deux = '<a href="/pefc/">certification PEFC</a>';
    const html = CALQUE.replace('La certification PEFC', `La ${deux}`);
    const prep = preparerReecriture(ORIGINE, html);
    expect(prep.items[3].texte).toContain('[[2|certification PEFC]]');
    const inverse = 'La [[2|certification PEFC]] signale un bois issu d’une forêt exploitée avec mesure. Sur la sablière, des [[1|sabots métalliques]] tiennent chaque pièce mieux qu’un clou.';
    expect(appliquerReecriture(prep, [{ id: 4, texte: inverse }]).rejetes[0].motif).toBe('liens');
    const ordre = 'Sur la sablière, des [[1|sabots métalliques]] tiennent chaque pièce mieux qu’un simple clou. Quant à la [[2|certification PEFC]], elle signale une forêt exploitée avec mesure.';
    expect(appliquerReecriture(prep, [{ id: 4, texte: ordre }]).appliques).toEqual([4]);
    expect(invariantsTenus(html, prep.root.innerHTML)).toBe(true);
  });
});

// Relevé au premier lot en production : « font le charme de La fermette
// industrielle » — une ancre qui ouvrait sa phrase, replacée au milieu avec sa
// majuscule. Le code remet l'ancre à l'identique : il refuse donc le paragraphe.
describe('la casse d\'une ancre fixe sa place dans la phrase', () => {
  const TITRE = '<a href="/fermette-industrielle/">La fermette industrielle</a>';
  const html = CALQUE.replace(`<p>${PHRASES.slice(12).join(' ')}</p>`,
    `<p>${PHRASES[12]} ${TITRE} réduit ce prix au mètre linéaire selon l’essence, la section et le traitement.</p>`);
  const origine = ORIGINE.replace(`<p>${PHRASES.slice(12).join(' ')}</p>`,
    `<p>${PHRASES[12]} La fermette industrielle réduit ce prix au mètre linéaire selon l’essence, la section et le traitement.</p>`);
  const rendre = (texte) => {
    const prep = preparerReecriture(origine, html);
    const it = prep.items[prep.items.length - 1];
    expect(it.texte).toContain('[[1|La fermette industrielle]] réduit');
    return { ...appliquerReecriture(prep, [{ id: it.id, texte }]), out: prep.root.innerHTML };
  };

  test('ancre à majuscule replacée au MILIEU d\'une phrase : refusé', () => {
    const r = rendre('Essence, section, traitement : trois critères font bouger le tarif. Un chantier bien préparé tire parti de [[1|La fermette industrielle]] pour alléger la facture finale.');
    expect(r.rejetes).toEqual([{ id: expect.any(Number), motif: 'ancre', texte: expect.any(String) }]);
    expect(r.out).toBe(html);
  });

  test('la même ancre gardée EN TÊTE de phrase : posé, lien à l\'identique', () => {
    const r = rendre('Essence, section, traitement : trois critères font bouger le tarif. [[1|La fermette industrielle]] allège la facture finale d’un chantier bien préparé.');
    expect(r.rejetes).toEqual([]);
    expect(r.out).toContain(`${TITRE} allège la facture finale`);
  });

  test('ancre à MINUSCULE placée en tête de phrase : refusé', () => {
    const r = seul(4, '[[1|sabots métalliques]] et sablière vont ensemble : chaque pièce tient mieux qu’avec un simple clou. Le logo PEFC signale un bois issu d’une forêt exploitée avec mesure.');
    expect(r.rejetes).toEqual([{ id: 4, motif: 'ancre', texte: expect.any(String) }]);
    expect(MOTIFS.ancre).toEqual(expect.any(String));
  });

  // ── LA PLACE EST DITE AU MODÈLE, LIEN PAR LIEN (21/12/2026) ────────────────
  // La règle générale figurait dans le prompt, et le motif « ancre » faisait
  // pourtant refuser 16 puis 18 paragraphes sur 60 en production. Ce qu'on dit au
  // modèle doit être EXACTEMENT ce que le code vérifie : une seule liste pour les deux.
  describe('la place de chaque lien est écrite sous son paragraphe', () => {
    const dernier = (o, h) => { const prep = preparerReecriture(o, h); return prep.items[prep.items.length - 1]; };

    test('placesImposees : ancre à majuscule qui ouvre une phrase → premier mot ; ancre à minuscule au milieu → à l\'intérieur', () => {
      expect(placesImposees(dernier(origine, html))).toEqual([{ n: 1, ancre: 'La fermette industrielle', place: PLACE_TETE }]);
      expect(placesImposees(preparerReecriture(ORIGINE, CALQUE).items[3]))
        .toEqual([{ n: 1, ancre: 'sabots métalliques', place: PLACE_INTERIEUR }]);
    });

    test('le prompt écrit la ligne sous le paragraphe concerné — et sous lui seulement', () => {
      const p = promptReecriture(preparerReecriture(origine, html).items);
      expect(p).toContain('Place des liens :\n- [[1|La fermette industrielle]] : PREMIER MOT d\'une phrase.');
      expect(p).toContain('Place des liens :\n- [[1|sabots métalliques]] : À L\'INTÉRIEUR d\'une phrase, jamais en premier mot.');
      expect(p.match(/Place des liens :/g)).toHaveLength(2);
      // La ligne suit le texte du paragraphe, avant les phrases d'origine.
      expect(p).toMatch(/\[\[1\|La fermette industrielle\]\] réduit[^\n]*\nPlace des liens :\n- [^\n]*\nPhrases de l'article d'origine/);
      // La règle 3 renvoie à cette ligne, et ne généralise plus à toute majuscule.
      expect(p).toMatch(/Quand un paragraphe porte une ligne « Place des liens »/);
      expect(p).toMatch(/Un jeton absent de cette ligne se place librement/);
      expect(p).not.toMatch(/un jeton dont l'ancre commence par une majuscule reste en tête de phrase/);
    });

    test('un paragraphe sans lien tenu à une place ne porte pas la ligne', () => {
      const sansLien = promptReecriture(preparerReecriture(ORIGINE, ORIGINE).items);
      expect(sansLien).not.toMatch(/Place des liens :/);
    });

    // Un NOM PROPRE au milieu d'une phrase : sa majuscule ne dit rien de sa place.
    // L'ancienne phrase du prompt l'envoyait en tête de phrase pour rien.
    describe('ancre à majuscule au MILIEU d\'une phrase (nom propre) : libre', () => {
      const ENSEIGNE = '<a href="/enseigne/">Brico Dépôt</a>';
      const htmlNom = CALQUE.replace(`<p>${PHRASES.slice(12).join(' ')}</p>`,
        `<p>${PHRASES[12]} L’enseigne ${ENSEIGNE} affiche ce prix au mètre linéaire selon l’essence, la section et le traitement.</p>`);
      const origineNom = ORIGINE.replace(`<p>${PHRASES.slice(12).join(' ')}</p>`,
        `<p>${PHRASES[12]} L’enseigne Brico Dépôt affiche ce prix au mètre linéaire selon l’essence, la section et le traitement.</p>`);
      const poserNom = (texte) => {
        const prep = preparerReecriture(origineNom, htmlNom);
        const it = prep.items[prep.items.length - 1];
        return { it, ...appliquerReecriture(prep, [{ id: it.id, texte }]), out: prep.root.innerHTML };
      };

      test('aucune place imposée, aucune ligne dans le prompt pour ce lien', () => {
        const prep = preparerReecriture(origineNom, htmlNom);
        expect(placesImposees(prep.items[prep.items.length - 1])).toEqual([]);
        expect(promptReecriture(prep.items)).not.toMatch(/\[\[1\|Brico Dépôt\]\] :/);
      });

      test('passé en tête de phrase : posé', () => {
        const r = poserNom('Essence, section, traitement : trois critères font bouger le tarif. [[1|Brico Dépôt]] publie ses tarifs rayon par rayon, sans frais cachés pour le client.');
        expect(r.rejetes).toEqual([]);
        expect(r.out).toContain(`${ENSEIGNE} publie ses tarifs`);
      });

      test('gardé au milieu : posé aussi', () => {
        const r = poserNom('Essence, section, traitement : trois critères font bouger le tarif. Le client trouve chez [[1|Brico Dépôt]] des tarifs affichés rayon par rayon, sans frais cachés.');
        expect(r.rejetes).toEqual([]);
        expect(r.out).toContain(`chez ${ENSEIGNE} des tarifs`);
      });
    });
  });
});

describe('tailleDuTour — ce que pèse un appel, avant de le payer', () => {
  test('caractères envoyés = le prompt ; caractères attendus = les paragraphes, un peu plus', () => {
    const prep = preparerReecriture(ORIGINE, CALQUE);
    const prompt = promptReecriture(prep.items);
    const t = tailleDuTour(prompt, prep.items);
    const textes = prep.items.reduce((n, it) => n + it.texte.length, 0);
    expect(t.carsEntree).toBe(prompt.length);
    expect(t.carsSortie).toBeGreaterThan(textes);
    expect(t.carsSortie).toBeLessThan(textes * 1.5);
    // Moitié moins de paragraphes : sortie attendue nettement plus courte.
    expect(tailleDuTour(prompt, prep.items.slice(0, 2)).carsSortie).toBeLessThan(t.carsSortie / 2);
    expect(tailleDuTour('', [])).toEqual({ carsEntree: 0, carsSortie: 0 });
  });
});

describe('invariantsTenus — le filet global', () => {
  test('un lien retiré, modifié ou déplacé, un titre changé : rompu', () => {
    expect(invariantsTenus(CALQUE, CALQUE)).toBe(true);
    expect(invariantsTenus(CALQUE, corps(PHRASES))).toBe(false);
    expect(invariantsTenus(CALQUE, CALQUE.replace('rel="noopener"', 'rel="nofollow"'))).toBe(false);
    expect(invariantsTenus(CALQUE, CALQUE.replace('<h2>Pose</h2>', '<h2>La pose</h2>'))).toBe(false);
    expect(invariantsTenus(CALQUE, CALQUE.replace('<h2>Budget</h2>', ''))).toBe(false);
  });
});
