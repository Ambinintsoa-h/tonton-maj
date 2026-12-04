const {
  createMajPlateformeExport, buildRows, countWords, formatParis, domainOf, slugOf, depuisMs,
  HEADER, PLATEFORME_TAB,
} = require('./majPlateformeExport');

// 2026-12-04T08:05:00Z = 09:05 à Paris (UTC+1 en décembre).
const T_START = Date.UTC(2026, 11, 4, 8, 5, 0);
const T_PUB = Date.UTC(2026, 11, 4, 9, 40, 30);
const NOW = Date.UTC(2026, 11, 5, 4, 0, 0);
const URL_A = 'https://www.formation.net/comment-choisir-la-formation-ideale/';

const row = (over = {}) => ({
  article_id: 'art1', user_id: 'u1', user_name: 'sahara_razafindrakoto',
  time_title: 'Titre time', time_url: URL_A,
  total_active_minutes: 42, started_at: T_START, last_activity_at: T_PUB - 1000, published_at: T_PUB,
  article_title: 'Comment choisir sa formation', article_url: URL_A,
  original_content: '<p>Un deux trois</p><p>quatre</p>', updated_content: '<h2>Titre</h2><p>Un deux trois quatre cinq</p>',
  data: JSON.stringify({ majDepth: 'refonte', wpData: { siteName: 'FORMATION.NET' } }),
  email: 'sahara@publithings.com', username: 'sahara', first_name: 'Sahara', last_name: 'RAZAFINDRAKOTO',
  batch_type: null,
  ...over,
});

describe('formats', () => {
  it('date en heure de Paris, AAAA-MM-JJ HH:MM', () => {
    expect(formatParis(T_START)).toBe('2026-12-04 09:05');
    expect(formatParis(Date.UTC(2026, 6, 10, 8, 7))).toBe('2026-07-10 10:07'); // été : UTC+2
    expect(formatParis(null)).toBe('');
    expect(formatParis(0)).toBe('');
  });
  it('domaine sans www, slug WordPress', () => {
    expect(domainOf(URL_A)).toBe('formation.net');
    expect(domainOf('')).toBe('');
    expect(slugOf(URL_A)).toBe('comment-choisir-la-formation-ideale');
    expect(slugOf('pas une url')).toBe('');
  });
  it('compte les mots du texte, pas des balises', () => {
    expect(countWords('<p>Un deux trois</p><p>quatre</p>')).toBe(4);
    expect(countWords('<p>l&rsquo;isolation&nbsp;thermique</p><script>var a = 1;</script><!-- x y -->')).toBe(2);
    expect(countWords('<p>Prix : 12 € – voir</p>')).toBe(3); // « : », « € » et « – » ne sont pas des mots
  });
  it('contenu absent = inconnu (vide), pas zéro', () => {
    expect(countWords(null)).toBeNull();
    expect(countWords('   ')).toBeNull();
  });
});

describe('buildRows — une ligne par MAJ', () => {
  const cache = new Map([[URL_A, { post_id: 25220, author_name: 'Gillian Menar' }]]);

  it('en-tête puis les colonnes demandées, dans l ordre', () => {
    const [h, l] = buildRows([row()], cache, 0);
    expect(h).toEqual(HEADER);
    expect(l).toEqual([
      '2026-12-04 09:05', '2026-12-04 10:40', 42, 'formation.net', 25220, URL_A,
      'Comment choisir sa formation', 'Sahara RAZAFINDRAKOTO', 'sahara@publithings.com', 'Gillian Menar',
      4, 6, 'Refonte', 'Envoyée sur WordPress', '2026-12-04 10:40', 'art1',
    ]);
  });

  it('non envoyée : fin = dernière activité, pas de date d envoi', () => {
    const l = buildRows([row({ published_at: null })], cache, 0)[1];
    expect(l[1]).toBe(formatParis(T_PUB - 1000));
    expect(l[13]).toBe('Non envoyée');
    expect(l[14]).toBe('');
  });

  it('ID et auteur non résolus : colonnes vides, la ligne reste', () => {
    const l = buildRows([row()], new Map(), 0)[1];
    expect(l[4]).toBe('');
    expect(l[9]).toBe('');
  });

  it('rédacteur sans prénom/nom : nom enregistré par Tonton', () => {
    expect(buildRows([row({ first_name: '', last_name: '' })], cache, 0)[1][7]).toBe('sahara_razafindrakoto');
  });

  it('type : profondeur de l article, sinon type de lot', () => {
    expect(buildRows([row({ data: '{}', batch_type: 'ciblee' })], cache, 0)[1][12]).toBe('MAJ ciblée');
    expect(buildRows([row({ data: '{"majDepth":"simple"}' })], cache, 0)[1][12]).toBe('MAJ simple');
  });

  it('contenu d origine manquant : mots avant vides', () => {
    expect(buildRows([row({ original_content: null })], cache, 0)[1][10]).toBe('');
  });

  it('plus récentes d abord', () => {
    const r = buildRows([row({ article_id: 'vieux', started_at: T_START - 86400000 }), row({ article_id: 'neuf' })], cache, 0);
    expect(r.slice(1).map((l) => l[15])).toEqual(['neuf', 'vieux']);
  });

  it('au-delà de 13 mois : exclue', () => {
    const vieux = Date.UTC(2025, 9, 1);
    const r = buildRows([row({ started_at: vieux, last_activity_at: vieux, published_at: vieux })], cache, depuisMs(NOW));
    expect(r).toHaveLength(1);
  });
});

describe('runExport', () => {
  const makePool = (rows, cacheRows = []) => {
    const calls = [];
    return {
      calls,
      query: jest.fn(async (sql, params) => {
        calls.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
        if (/FROM article_time/.test(sql)) return [rows];
        if (/SELECT url, post_id/.test(sql)) return [cacheRows];
        return [[]];
      }),
    };
  };
  const site = { id: 's1', url: 'https://formation.net', username: 'annick@publithings.com', password: 'x' };

  it('résout ID + auteur, écrit l onglet, remplace son contenu', async () => {
    const pool = makePool([row()]);
    const wpGet = jest.fn(async (_s, path) => (path.startsWith('/wp-json/wp/v2/posts') ? [{ id: 25220, author: 12 }] : { name: 'Gillian Menar' }));
    const replace = jest.fn(async () => ({ rows: 2 }));
    const exp = createMajPlateformeExport({ getPool: () => pool, loadSites: async () => [site], wpGet, replaceTabValuesFn: replace, now: () => NOW });
    const res = await exp.runExport({ sa: 1 }, 'SHEET');
    expect(res).toEqual({ exported: 1, tab: PLATEFORME_TAB });
    const [, sheetId, tab, rows] = replace.mock.calls[0];
    expect(sheetId).toBe('SHEET');
    expect(tab).toBe('Mises à jour plateforme');
    expect(rows[1][4]).toBe(25220);
    expect(rows[1][9]).toBe('Gillian Menar');
    expect(wpGet.mock.calls[0][1]).toContain('slug=comment-choisir-la-formation-ideale');
  });

  it('URL déjà en cache : aucun appel WordPress', async () => {
    const pool = makePool([row()], [{ url: URL_A, post_id: 25220, author_name: 'Gillian Menar', resolved_at: NOW - 1000 }]);
    const wpGet = jest.fn();
    const replace = jest.fn(async () => ({}));
    await createMajPlateformeExport({ getPool: () => pool, loadSites: async () => [site], wpGet, replaceTabValuesFn: replace, now: () => NOW }).runExport({}, 'S');
    expect(wpGet).not.toHaveBeenCalled();
    expect(replace.mock.calls[0][3][1][4]).toBe(25220);
  });

  it('WordPress en panne : l export part quand même, colonnes vides', async () => {
    const pool = makePool([row()]);
    const wpGet = jest.fn(async () => { throw new Error('ECONNRESET'); });
    const replace = jest.fn(async () => ({}));
    await createMajPlateformeExport({ getPool: () => pool, loadSites: async () => [site], wpGet, replaceTabValuesFn: replace, now: () => NOW }).runExport({}, 'S');
    expect(replace).toHaveBeenCalled();
    expect(replace.mock.calls[0][3][1][4]).toBe('');
  });

  it('site absent de Tonton : pas d appel, pas d erreur', async () => {
    const pool = makePool([row({ article_url: 'https://autre-site.fr/x/', time_url: 'https://autre-site.fr/x/' })]);
    const wpGet = jest.fn();
    const replace = jest.fn(async () => ({}));
    await createMajPlateformeExport({ getPool: () => pool, loadSites: async () => [site], wpGet, replaceTabValuesFn: replace, now: () => NOW }).runExport({}, 'S');
    expect(wpGet).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalled();
  });
});

describe('runExport — passage borné (correctif du 04/12/2026)', () => {
  const site = { id: 's1', url: 'https://formation.net', username: 'a', password: 'x' };

  it('mots comptés depuis le HTML chargé par lots, pas dans la requête principale', async () => {
    const sqls = [];
    const pool = { query: jest.fn(async (sql) => {
      sqls.push(sql);
      if (/FROM article_time/.test(sql)) return [[row({ original_content: undefined, updated_content: undefined })]];
      if (/FROM articles WHERE id IN/.test(sql)) return [[{ id: 'art1', original_content: '<p>a b c</p>', updated_content: '<p>a b c d e</p>' }]];
      return [[]];
    }) };
    const replace = jest.fn(async () => ({}));
    await createMajPlateformeExport({ getPool: () => pool, loadSites: async () => [site], wpGet: async () => [], replaceTabValuesFn: replace, now: () => NOW }).runExport({}, 'S');
    const principale = sqls.find((q) => /FROM article_time/.test(q));
    expect(principale).not.toMatch(/original_content|updated_content/);
    const l = replace.mock.calls[0][3][1];
    expect(l[10]).toBe(3);
    expect(l[11]).toBe(5);
  });

  it('budget de résolution dépassé : arrêt, l onglet est écrit quand même', async () => {
    const urls = ['https://formation.net/a/', 'https://formation.net/b/', 'https://formation.net/c/', 'https://formation.net/d/', 'https://formation.net/e/', 'https://formation.net/f/', 'https://formation.net/g/', 'https://formation.net/h/'];
    const pool = { query: jest.fn(async (sql) => {
      if (/FROM article_time/.test(sql)) return [urls.map((u, i) => row({ article_id: `a${i}`, article_url: u, time_url: u }))];
      return [[]];
    }) };
    let t = NOW;
    const horloge = () => t;
    const wpGet = jest.fn(async () => { t += 100 * 1000; return []; }); // chaque appel « coûte » 100 s
    const replace = jest.fn(async () => ({}));
    await createMajPlateformeExport({ getPool: () => pool, loadSites: async () => [site], wpGet, replaceTabValuesFn: replace, now: horloge }).runExport({}, 'S');
    expect(wpGet.mock.calls.length).toBeLessThan(urls.length); // pas tout résolu
    expect(replace.mock.calls[0][3]).toHaveLength(urls.length + 1); // toutes les lignes, en-tête comprise
  });
});
