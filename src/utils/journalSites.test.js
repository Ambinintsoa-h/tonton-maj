import { lireLigne, resumeJournal, jourFr, heureFr, domaineDe } from './journalSites';

// Le 10 décembre 2026 à 09:24, heure locale du lecteur.
const DATE = new Date(2026, 11, 10, 9, 24, 54).getTime();
const NOTEE = { id: 'ajout-a', siteId: 'a', action: 'ajout', siteName: 'Las Motorsport', siteUrl: 'https://las-motorsport.com/', userId: 'u1', userName: 'alice', userRole: 'manager', at: DATE, source: 'tonton' };

describe('lireLigne — ce que le rédacteur lit d\'une ligne du journal', () => {
  test('ajout noté par le serveur : le site, la date, l\'heure et la personne', () => {
    expect(lireLigne(NOTEE)).toEqual({
      action: 'ajout', estAjout: true, titre: 'Ajout', site: 'Las Motorsport', url: 'https://las-motorsport.com/',
      quand: 'le 10/12/2026 à 09:24', qui: 'par alice', incertain: false,
    });
  });

  test('suppression notée : même forme, et le site reste nommé alors que sa fiche n\'existe plus', () => {
    const l = lireLigne({ ...NOTEE, id: 'suppression-a', action: 'suppression', userName: 'denis' });
    expect(l).toMatchObject({ estAjout: false, titre: 'Suppression', site: 'Las Motorsport', quand: 'le 10/12/2026 à 09:24', qui: 'par denis', incertain: false });
  });

  // Ce qu'on ne sait pas se dit : jamais « par — », jamais une date de constat
  // présentée comme celle du geste.
  test('site d\'avant le journal : la date de la fiche, et « personne non notée »', () => {
    const l = lireLigne({ ...NOTEE, userId: null, userName: null, userRole: null, source: 'reprise' });
    expect(l.quand).toBe('le 10/12/2026 à 09:24');
    expect(l.qui).toBe('avant le journal, personne non notée');
    expect(l.incertain).toBe(true);
  });

  test('ajout rattrapé après coup : personne non notée, sans prétendre qu\'il date d\'avant le journal', () => {
    expect(lireLigne({ ...NOTEE, userName: null, source: 'rattrapage' }).qui).toBe('personne non notée');
  });

  test('suppression CONSTATÉE après coup : la date affichée est celle du constat, et c\'est écrit', () => {
    const l = lireLigne({ ...NOTEE, action: 'suppression', userName: null, source: 'rattrapage' });
    expect(l.quand).toBe('constatée le 10/12/2026 — date exacte inconnue');
    expect(l.qui).toBe('personne non notée');
    expect(l.incertain).toBe(true);
  });

  test('un nom rapporté par une ligne NON notée par le serveur n\'est pas affiché comme auteur', () => {
    expect(lireLigne({ ...NOTEE, source: 'reprise' }).qui).toBe('avant le journal, personne non notée');
  });

  test('nom du site manquant : son domaine ; rien du tout : « Site sans nom »', () => {
    expect(lireLigne({ ...NOTEE, siteName: '' }).site).toBe('las-motorsport.com');
    expect(lireLigne({ ...NOTEE, siteName: '', siteUrl: '' })).toMatchObject({ site: 'Site sans nom', url: '' });
  });

  test('ligne vide ou date illisible : rien ne plante, la date est dite inconnue', () => {
    expect(lireLigne(null)).toMatchObject({ titre: 'Ajout', site: 'Site sans nom', quand: 'date inconnue', qui: 'personne non notée' });
    expect(lireLigne({ ...NOTEE, at: 0 }).quand).toBe('date inconnue');
    expect(lireLigne({ ...NOTEE, at: 'hier' }).quand).toBe('date inconnue');
  });
});

describe('formats', () => {
  test('jourFr / heureFr : deux chiffres, à la française', () => {
    const d = new Date(2026, 4, 3, 7, 5, 0).getTime();
    expect(jourFr(d)).toBe('03/05/2026');
    expect(heureFr(d)).toBe('07:05');
    expect(jourFr(String(d))).toBe('03/05/2026');
    expect(jourFr(null)).toBe('');
    expect(heureFr(undefined)).toBe('');
  });

  test('domaineDe : sans protocole, sans www, sans barre finale', () => {
    expect(domaineDe('https://www.fosseseptique.fr/')).toBe('fosseseptique.fr');
    expect(domaineDe('http://fr.las-motorsport.com')).toBe('fr.las-motorsport.com');
    expect(domaineDe('')).toBe('');
  });

  test('resumeJournal : ajouts et suppressions comptés, accord au pluriel', () => {
    expect(resumeJournal([NOTEE, { ...NOTEE, id: 'b' }, { ...NOTEE, action: 'suppression' }])).toBe('2 ajouts · 1 suppression');
    expect(resumeJournal([NOTEE])).toBe('1 ajout · 0 suppression');
    expect(resumeJournal([])).toBe('0 ajout · 0 suppression');
    expect(resumeJournal(null)).toBe('0 ajout · 0 suppression');
  });
});
