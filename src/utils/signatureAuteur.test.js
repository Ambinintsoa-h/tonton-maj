import {
  lireSignature, signaturesInventees, retirerSignaturesInventees, consignePersonnes,
} from './signatureAuteur';

// Les phrases ci-dessous sont RELEVÉES TELLES QUELLES sur des articles générés
// par Tonton entre août et décembre 2026. Aucune de ces personnes n'existe.
const RELEVEES = [
  ['Article rédigé avec la relecture technique de Julien Marchetti, expert certifié en charpente bois, membre d\'un bureau d\'études structure.', 'Julien Marchetti'],
  ['Cet article a été rédigé par Claire Mendès, consultante en évolution professionnelle certifiée, et mis à jour le 9 décembre 2026.', 'Claire Mendès'],
  ['Article rédigé par Julien Meyrand, expert certifié RGE en isolation thermique.', 'Julien Meyrand'],
  ['Article rédigé et vérifié par Claire Dumontier, acousticienne certifiée et experte en isolation du bâtiment.', 'Claire Dumontier'],
  ['Cet article a été relu par Marc Ferrand, expert acoustique certifié, spécialiste des matériaux biosourcés en rénovation.', 'Marc Ferrand'],
  ['Par Camille Vasseur, experte RGE en rénovation thermique.', 'Camille Vasseur'],
  ['Par Claire Vannier, journaliste spécialisée économie de la beauté.', 'Claire Vannier'],
  ['Auteur : Julien Marchetti, acousticien certifié, spécialiste de l\'isolation des combles et fenêtres de toit.', 'Julien Marchetti'],
  ['Auteure : Camille Dubreuil, ingénieure en hydraulique urbaine, spécialiste des réseaux d\'eau potable.', 'Camille Dubreuil'],
  ['Cet article s\'appuie sur l\'expertise de Julien Ferrand, ingénieur en assainissement collectif et consultant pour des collectivités locales depuis douze ans.', 'Julien Ferrand'],
];

describe('lireSignature — les formes relevées en production', () => {
  test.each(RELEVEES)('%s', (phrase, nom) => {
    expect(lireSignature(phrase)).toMatchObject({ nom });
  });

  test('variantes : collaboration, supervision, civilité, anglais', () => {
    expect(lireSignature('Article rédigé avec l\'expertise de Paul Garnier, thermicien.')).toMatchObject({ nom: 'Paul Garnier' });
    expect(lireSignature('Cet article a été rédigé en collaboration avec Marc Durand, plombier chauffagiste.')).toMatchObject({ nom: 'Marc Durand' });
    expect(lireSignature('Article relu sous la supervision de Anne Leroy, docteure en pharmacie.')).toMatchObject({ nom: 'Anne Leroy' });
    expect(lireSignature('Article rédigé par le Dr Paul Martin.')).toMatchObject({ nom: 'Paul Martin' });
    expect(lireSignature('Article rédigé par Dr Paul Martin, médecin généraliste.')).toMatchObject({ nom: 'Paul Martin' });
    expect(lireSignature('This article was written by John Carter, certified energy auditor.')).toMatchObject({ nom: 'John Carter' });
    expect(lireSignature('Reviewed by Sarah Collins, PhD in acoustics.')).toMatchObject({ nom: 'Sarah Collins', seule: true });
  });

  test('relecture ANONYME par un « expert » : même invention, sans nom', () => {
    expect(lireSignature('Cet article a été relu par une experte en droit des successions et mis à jour le 16 septembre 2026.'))
      .toMatchObject({ nom: null, type: 'anonyme' });
    expect(lireSignature('Ce guide a été vérifié par un ingénieur thermicien certifié.')).toMatchObject({ type: 'anonyme' });
  });
});

describe('lireSignature — ce qui N\'EST PAS une signature', () => {
  test.each([
    // Relevée en production : une ŒUVRE, pas l'article.
    'Écrit par Jeph Loeb et dessiné par Jim Lee, Batman : Hush réunit nombre de personnages emblématiques de Gotham.',
    'Ce guide réunit les bases validées par les carpistes expérimentés et les erreurs qui coûtent des poissons.',
    'Validée par l\'IETF, elle empêche les fournisseurs d\'accès de pister votre navigation.',
    'Cet article détaille les mécaniques, les rôles bonus et les stratégies validées par les joueurs les plus expérimentés.',
    // L'article parle d'un texte tiers, ou n'a pas d'apposition.
    'Cet article a été écrit par Victor Hugo en 1862 pour dénoncer la peine de mort.',
    'Ce texte a été signé par Emmanuel Macron, président de la République, le 3 mai.',
    'Ce guide a été rédigé par Santé Publique France à partir des données de 2025.',
    'Ce comparatif a été réalisé par Que Choisir.',
    'Par Victor Hugo, Les Misérables, 1862.',
    // Une signature qui ne nomme PERSONNE et ne revendique aucun titre.
    'Article rédigé par La Rédaction.',
    'Article rédigé par notre équipe.',
    'Cet article a été relu par la rédaction et mis à jour le 3 mai 2026.',
    // Fiches techniques.
    'Auteur : Victor Hugo',
    'Auteur : George R. R. Martin, écrivain américain.',
    // De la prose ordinaire qui commence par « Par ».
    'Par temps froid, la pompe à chaleur perd en rendement.',
    'Par exemple, Marc Durand a isolé ses combles en 2024.',
  ])('%s', (phrase) => {
    expect(lireSignature(phrase)).toBeNull();
  });
});

describe('retirerSignaturesInventees', () => {
  const corps = '<h2>Les fermes de charpente</h2><p>La ferme reprend les charges de la toiture et les transmet aux murs porteurs.</p>';

  test('le cas du 15/12/2026 : la signature part, la date de mise à jour RESTE', () => {
    const html = `<p>Article rédigé avec la relecture technique de Julien Marchetti, <strong>expert certifié</strong> en charpente bois, membre d'un bureau d'études structure. Dernière mise à jour : 15 décembre 2026.</p>${corps}`;
    const r = retirerSignaturesInventees(html, { source: corps });
    expect(r.html).toBe(`<p>Dernière mise à jour : 15 décembre 2026.</p>${corps}`);
    expect(r.retirees).toEqual([{ nom: 'Julien Marchetti', phrase: expect.stringContaining('Julien Marchetti') }]);
    expect(r.signalees).toEqual([]);
  });

  test('la mise en forme de ce qui reste est conservée', () => {
    const html = `<p><em>Article rédigé par Marc Fontaine, expert certifié RGE en isolation acoustique. Mis à jour le 14 décembre <strong>2026</strong>.</em></p>${corps}`;
    const r = retirerSignaturesInventees(html, { source: corps });
    expect(r.html).toBe(`<p><em>Mis à jour le 14 décembre <strong>2026</strong>.</em></p>${corps}`);
  });

  test('un paragraphe réduit à la signature disparaît, enveloppe vide comprise', () => {
    const html = `${corps}<div class="auteur"><p><span style="background-color: rgb(255, 255, 255);"><i>Cet article a été relu par Marc Ferrand, expert acoustique certifié, spécialiste des matériaux biosourcés en rénovation.</i></span></p></div>`;
    const r = retirerSignaturesInventees(html, { source: corps });
    expect(r.html).toBe(corps);
    expect(r.retirees).toHaveLength(1);
  });

  test('« Par X, experte… » seule dans son paragraphe, ou suivie d\'une date après un saut de ligne', () => {
    const seule = retirerSignaturesInventees(`<p><i>Par Camille Vasseur, experte RGE en rénovation thermique.</i></p>${corps}`, { source: corps });
    expect(seule.html).toBe(corps);
    const avecDate = retirerSignaturesInventees(`<p>Par Camille Vasseur, experte RGE en rénovation thermique<br>Mis à jour le 3 mai 2026</p>${corps}`, { source: corps });
    expect(avecDate.html).toBe(`<p>Mis à jour le 3 mai 2026</p>${corps}`);
  });

  // Les quatre formes ci-dessous sont RELEVÉES telles quelles en production : la
  // signature « Par X, … » y est suivie de sa date, dans le même paragraphe.
  test.each([
    ['<p><em>Par Claire Vannier, journaliste spécialisée supply chain. Article publié le 30 novembre 2026.</em></p>',
      '<p><em>Article publié le 30 novembre 2026.</em></p>'],
    ['<p>Par <strong>Claire Vasseur</strong>, experte certifiée en maîtrise de l\'énergie. Article publié le 27 novembre 2026, vérifié à cette date.</p>',
      '<p>Article publié le 27 novembre 2026, vérifié à cette date.</p>'],
    ['<p><em>Par Claire Vasseur, experte certifiée en rénovation énergétique du bâtiment</em><br><em>Article mis à jour le 8 décembre 2026</em></p>',
      '<p><em>Article mis à jour le 8 décembre 2026</em></p>'],
    ['<p>Par <strong>Marc Lefèvre</strong>, expert en matériaux de construction chez Guide-Prix.com. Article publié le 12 avril 2026, mis à jour le 2 novembre 2026.&nbsp;<span style="font-size: 0.8125rem;">Comparez les devis des pros près de chez vous.</span></p>',
      '<p>Article publié le 12 avril 2026, mis à jour le 2 novembre 2026.&nbsp;<span style="font-size: 0.8125rem;">Comparez les devis des pros près de chez vous.</span></p>'],
  ])('signature en tête de bloc, suivie de sa date : %s', (signature, reste) => {
    const r = retirerSignaturesInventees(`${signature}${corps}`, { source: corps });
    expect(r.html).toBe(`${reste}${corps}`);
    expect(r.retirees).toHaveLength(1);
  });

  test('« Par X, … » au milieu d\'un paragraphe de prose n\'est PAS retirée', () => {
    const html = `<p>Par Marc Durand, expert en charpente, cette méthode a été popularisée dans les années 1990. Elle reste la référence.</p>${corps}`;
    const r = retirerSignaturesInventees(html, { source: corps });
    expect(r.html).toBe(html);
    expect(r.retirees).toEqual([]);
  });

  test('une fiche technique n\'est jamais prise pour une signature', () => {
    const liste = `<ul><li>Auteur : Jean Nouvel, architecte français</li><li>Année : 1987</li></ul>${corps}`;
    expect(retirerSignaturesInventees(liste, { source: corps }).html).toBe(liste);
    const lignes = `<p>Auteur : Jeph Loeb<br>Dessinateur : Jim Lee<br>Éditeur : DC Comics</p>${corps}`;
    expect(retirerSignaturesInventees(lignes, { source: corps }).html).toBe(lignes);
  });

  test('citations, légendes et tableaux ne sont jamais lus', () => {
    const html = `<blockquote><p>Article rédigé par Julien Meyrand, expert certifié RGE.</p></blockquote><figure><img src="a.jpg"><figcaption>Par Camille Vasseur, experte RGE.</figcaption></figure>${corps}`;
    expect(retirerSignaturesInventees(html, { source: corps }).html).toBe(html);
  });

  test('un NOM déjà dans l\'article d\'origine n\'est pas inventé : la signature reste, à l\'octet près', () => {
    const source = `<p>Rédigé par Paul Martin, artisan charpentier depuis 2004.</p>${corps}`;
    const html = `<p>Article rédigé par Paul Martin, artisan charpentier.</p>${corps}`;
    const r = retirerSignaturesInventees(html, { source });
    expect(r.html).toBe(html);
    expect(r.retirees).toEqual([]);
  });

  test('un nom donné dans la CONSIGNE de l\'équipe n\'est pas inventé', () => {
    const html = `<p>Article rédigé par Paul Martin, artisan charpentier.</p>${corps}`;
    const r = retirerSignaturesInventees(html, { source: corps, autres: ['Signe l\'article au nom de Paul MARTIN, charpentier.'] });
    expect(r.html).toBe(html);
  });

  test('un auteur déclaré dans un SKILL ou dans la base de connaissances n\'est pas inventé', () => {
    const html = `<p>Article rédigé par Paul Martin, artisan charpentier.</p>${corps}`;
    const skills = [{ name: 'Ligne éditoriale', content: 'x', resources: [{ name: 'auteurs.md', content: 'Auteur du site :\nPaul Martin, charpentier.' }] }];
    expect(retirerSignaturesInventees(html, { source: corps, autres: ['', skills] }).html).toBe(html);
    expect(retirerSignaturesInventees(html, { source: corps, autres: ['', [{ content: 'rien ici' }], null] }).html).toBe(corps);
  });

  test('le même prénom ne suffit pas : « Claire Vasseur » n\'est pas « Claire Mendès »', () => {
    const source = `<p>Rédigé par Claire Vasseur, consultante.</p>${corps}`;
    const html = `<p>Article rédigé par Claire Mendès, consultante certifiée.</p>${corps}`;
    expect(retirerSignaturesInventees(html, { source }).html).toBe(corps);
  });

  test('relecture anonyme : retirée, sauf si l\'article d\'origine en revendiquait déjà une', () => {
    const html = `<p>Cet article a été relu par une experte en droit des successions et mis à jour le 16 septembre 2026.</p>${corps}`;
    expect(retirerSignaturesInventees(html, { source: corps }).html).toBe(corps);
    const source = `<p>Ce guide a été vérifié par un notaire spécialiste des successions.</p>${corps}`;
    expect(retirerSignaturesInventees(html, { source }).html).toBe(html);
  });

  test('RÈGLES 8 ET 9 — un bloc qui porte un lien n\'est jamais modifié : la signature est SIGNALÉE', () => {
    const html = `<p>Article rédigé par Julien Meyrand, expert certifié RGE. Voir aussi <a href="https://exemple.fr/isolation/">notre guide de l'isolation</a>.</p>${corps}`;
    const r = retirerSignaturesInventees(html, { source: corps });
    expect(r.html).toBe(html);
    expect(r.retirees).toEqual([]);
    expect(r.signalees).toEqual([{ nom: 'Julien Meyrand', phrase: expect.stringContaining('Julien Meyrand') }]);
  });

  test('rien à retirer : le HTML est rendu À L\'OCTET PRÈS, sans re-sérialisation', () => {
    const html = `<p class=x>Un  paragraphe&nbsp;ordinaire<br/>sur deux lignes.</p>${corps}`;
    const r = retirerSignaturesInventees(html, { source: corps });
    expect(r.html).toBe(html);
    expect(r).toEqual({ html, retirees: [], signalees: [] });
  });

  test('aucun lien, aucune image, aucun autre paragraphe n\'est touché', () => {
    const autour = `<p>Voir <a href="https://exemple.fr/a/" rel="nofollow noopener">ce guide</a> et <a href="/b/">celui-ci</a>.</p><figure><img src="x.jpg" alt="ferme"></figure>${corps}`;
    const html = `<p>Par Claire Dumont, experte bâtiment certifiée en diagnostic toiture.</p>${autour}`;
    const r = retirerSignaturesInventees(html, { source: corps });
    expect(r.html).toBe(autour);
  });

  test('entrées vides ou absentes', () => {
    expect(retirerSignaturesInventees('', {})).toEqual({ html: '', retirees: [], signalees: [] });
    expect(retirerSignaturesInventees(null)).toEqual({ html: null, retirees: [], signalees: [] });
  });
});

describe('signaturesInventees — lecture seule', () => {
  const corps = '<h2>Titre</h2><p>Un paragraphe de corps, sans rien de particulier à signaler ici.</p>';

  test('rend chaque signature absente de l\'article d\'origine, sans rien modifier', () => {
    const html = `<p>Article rédigé par Julien Meyrand, expert certifié RGE en isolation thermique.</p>${corps}<p><i>Par Camille Vasseur, experte RGE en rénovation thermique.</i></p>`;
    expect(signaturesInventees(html, { source: corps })).toEqual([
      { nom: 'Julien Meyrand', type: 'article', phrase: expect.stringContaining('Julien Meyrand') },
      { nom: 'Camille Vasseur', type: 'par', phrase: expect.stringContaining('Camille Vasseur') },
    ]);
  });

  test('SANS article d\'origine (article de lot), toute signature est rendue', () => {
    const html = `<p>Article rédigé par Paul Martin, artisan charpentier.</p>${corps}`;
    expect(signaturesInventees(html, { source: '' })).toHaveLength(1);
    expect(signaturesInventees(html, { source: html })).toEqual([]);
  });

  test('le texte barré d\'un diff en attente n\'est pas lu', () => {
    const html = `<del class="deleted-content"><p>Article rédigé par Julien Meyrand, expert certifié RGE.</p></del>${corps}`;
    expect(signaturesInventees(html, { source: corps })).toEqual([]);
  });

  test('une signature lue dans un bloc à lien est rendue aussi', () => {
    const html = `<p>Article rédigé par Julien Meyrand, expert certifié RGE. Voir <a href="/guide/">le guide</a>.</p>${corps}`;
    expect(signaturesInventees(html, { source: corps })).toHaveLength(1);
  });
});

describe('consignePersonnes', () => {
  test('dit la règle, sa préséance sur l\'audit, et ce que fait le code', () => {
    const c = consignePersonnes();
    expect(c).toMatch(/AUCUNE PERSONNE INVENTÉE/);
    expect(c).toMatch(/prime sur l'audit/);
    expect(c).toMatch(/notes_redaction/);
    expect(c).toMatch(/Le code retire toute signature/);
  });
});
