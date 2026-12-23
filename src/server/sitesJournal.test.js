/* eslint-env jest */
/**
 * sitesJournal.test.js — le journal des sites WordPress, côté serveur.
 *
 * Décision d'Andrianina, 23/12/2026 : « il faut veiller à ce que chaque ajout soit
 * dans l'historique ». Ce que ces tests verrouillent :
 *   1. chaque ajout et chaque suppression écrit sa ligne, avec la personne ;
 *   2. le journal n'est JAMAIS bloquant — un journal en panne n'empêche ni
 *      d'ajouter ni de retirer un site (règle 7) ;
 *   3. ni l'identifiant ni le mot de passe d'un site n'y entrent ;
 *   4. data-api.js appelle bien ces fonctions, aux bons endroits ;
 *   5. la table du script SQL porte exactement les colonnes que le module écrit.
 *
 * Le SQL lui-même (INSERT … SELECT sur la table qu'il remplit, ON DUPLICATE KEY)
 * a été exécuté sur une vraie base MariaDB à travers le vrai routeur avant la
 * livraison : ici la base est simulée, on vérifie CE QUI est demandé à la base.
 */
const fs = require('fs');
const path = require('path');
const {
  noterAjout, noterSuppression, rattraper, lire, versObjet,
  TABLE, COLONNES, AJOUT, SUPPRESSION, SOURCE_TONTON, SOURCE_RATTRAPAGE,
} = require('./sitesJournal');

/** Une fausse base : garde chaque requête, répond ce qu'on lui dit. */
const fausseBase = (reponses = []) => {
  const appels = [];
  const q = jest.fn(async (sql, params) => {
    appels.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params: params || [] });
    const r = reponses.shift();
    if (r instanceof Error) throw r;
    return r || [{ affectedRows: 1 }];
  });
  return { q, appels };
};
const ALICE = { uid: 'u-alice', username: 'alice', role: 'manager' };
const SITE = { id: 'abc', name: 'Charpente Bois', url: 'https://charpentebois.com/' };
const LE_10_12 = Date.UTC(2026, 11, 10, 6, 24, 54);

describe('noterAjout — un site vient d\'être ajouté', () => {
  test('une ligne « ajout-<id> », avec le site, la personne et la date de la fiche', async () => {
    const { q, appels } = fausseBase();
    await expect(noterAjout(q, { site: SITE, user: ALICE, at: LE_10_12 })).resolves.toBe(true);
    expect(appels).toHaveLength(1);
    expect(appels[0].sql).toMatch(new RegExp(`^INSERT INTO ${TABLE} \\(${COLONNES.join(', ')}\\) VALUES \\(\\?,\\?,\\?,\\?,\\?,\\?,\\?,\\?,\\?,\\?\\)`));
    expect(appels[0].params).toEqual([
      'ajout-abc', 'abc', 'ajout', 'Charpente Bois', 'https://charpentebois.com/',
      'u-alice', 'alice', 'manager', LE_10_12, 'tonton',
    ]);
  });

  // Si le filet (`rattraper`) est passé une milliseconde avant, sa ligne sans
  // personne ne doit pas l'emporter : l'écriture RÉÉCRIT, elle n'ignore pas.
  test('réécrit une ligne déjà présente — la personne l\'emporte sur un rattrapage', async () => {
    const { q, appels } = fausseBase();
    await noterAjout(q, { site: SITE, user: ALICE, at: LE_10_12 });
    expect(appels[0].sql).toMatch(/ON DUPLICATE KEY UPDATE .*user_id=VALUES\(user_id\).*user_name=VALUES\(user_name\).*at=VALUES\(at\).*source=VALUES\(source\)/);
    expect(appels[0].sql).not.toMatch(/INSERT IGNORE/);
  });

  test('NI L\'IDENTIFIANT NI LE MOT DE PASSE du site n\'entrent au journal, quoi qu\'on lui passe', async () => {
    const { q, appels } = fausseBase();
    await noterAjout(q, {
      site: { ...SITE, username: 'IDENT-SECRET', password: 'MDP-SECRET', app_password: 'MDP-SECRET', data: { jeton: 'MDP-SECRET' } },
      user: { ...ALICE, password: 'MDP-SECRET', token: 'MDP-SECRET' },
      at: LE_10_12,
    });
    expect(JSON.stringify(appels)).not.toMatch(/SECRET/);
  });

  test('JAMAIS BLOQUANT : la base refuse (table absente) → false, aucune exception', async () => {
    const erreur = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { q } = fausseBase([new Error("Table 'wordpress_sites_log' doesn't exist")]);
    await expect(noterAjout(q, { site: SITE, user: ALICE, at: LE_10_12 })).resolves.toBe(false);
    // L'échec n'est pas silencieux : il part dans les journaux du serveur.
    expect(erreur).toHaveBeenCalledWith('[sites-journal]', 'ajout', '—', expect.stringMatching(/doesn't exist/));
    erreur.mockRestore();
  });

  test('sans fiche ou sans id : rien n\'est écrit', async () => {
    const { q } = fausseBase();
    await expect(noterAjout(q, { site: null, user: ALICE })).resolves.toBe(false);
    await expect(noterAjout(q, { site: { name: 'sans id' }, user: ALICE })).resolves.toBe(false);
    await expect(noterAjout(q)).resolves.toBe(false);
    expect(q).not.toHaveBeenCalled();
  });

  test('personne inconnue : colonnes vides, jamais une valeur inventée ; textes bornés à la colonne', async () => {
    const { q, appels } = fausseBase();
    await noterAjout(q, { site: { id: 'x', name: 'n'.repeat(400), url: '' }, at: LE_10_12 });
    const p = appels[0].params;
    expect(p[3]).toHaveLength(255);
    expect(p[4]).toBeNull();
    expect(p.slice(5, 8)).toEqual([null, null, null]);
  });

  test('date absente ou illisible : celle de la fiche, sinon maintenant — jamais 0', async () => {
    const { q, appels } = fausseBase();
    await noterAjout(q, { site: { ...SITE, created_at: LE_10_12 }, user: ALICE });
    expect(appels[0].params[8]).toBe(LE_10_12);
    const avant = Date.now();
    await noterAjout(q, { site: SITE, user: ALICE, at: 'pas une date' });
    expect(appels[1].params[8]).toBeGreaterThanOrEqual(avant);
  });
});

describe('noterSuppression — un site vient d\'être supprimé', () => {
  const FICHE = { ...SITE, created_at: Date.UTC(2026, 6, 1, 12, 8, 31), username: 'IDENT-SECRET', app_password: 'MDP-SECRET' };

  test('note d\'ABORD l\'ajout de la fiche s\'il manquait, daté de la fiche — puis la suppression, avec la personne', async () => {
    const { q, appels } = fausseBase();
    const maintenant = Date.UTC(2026, 11, 23, 6, 0, 0);
    await expect(noterSuppression(q, { site: FICHE, user: ALICE, at: maintenant })).resolves.toBe(true);
    expect(appels).toHaveLength(2);
    // 1. L'ajout : INSERT IGNORE — un ajout déjà noté, avec sa personne, n'est pas écrasé.
    expect(appels[0].sql).toMatch(new RegExp(`^INSERT IGNORE INTO ${TABLE} \\(id, site_id, action, site_name, site_url, at, source\\)`));
    expect(appels[0].params).toEqual(['ajout-abc', 'abc', AJOUT, 'Charpente Bois', 'https://charpentebois.com/', FICHE.created_at, SOURCE_RATTRAPAGE]);
    // 2. La suppression.
    expect(appels[1].params).toEqual([
      'suppression-abc', 'abc', SUPPRESSION, 'Charpente Bois', 'https://charpentebois.com/',
      'u-alice', 'alice', 'manager', maintenant, SOURCE_TONTON,
    ]);
    expect(JSON.stringify(appels)).not.toMatch(/SECRET/);
  });

  test('JAMAIS BLOQUANT : les deux écritures échouent → false, aucune exception', async () => {
    const erreur = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { q } = fausseBase([new Error('panne'), new Error('panne')]);
    await expect(noterSuppression(q, { site: FICHE, user: ALICE, at: 1 })).resolves.toBe(false);
    expect(erreur).toHaveBeenCalledTimes(2);
    erreur.mockRestore();
  });

  test('l\'ajout repris échoue, la suppression est notée quand même', async () => {
    const erreur = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { q, appels } = fausseBase([new Error('panne')]);
    await expect(noterSuppression(q, { site: FICHE, user: ALICE, at: 5 })).resolves.toBe(true);
    expect(appels[1].params[0]).toBe('suppression-abc');
    erreur.mockRestore();
  });

  test('sans fiche : rien', async () => {
    const { q } = fausseBase();
    await expect(noterSuppression(q, { site: undefined, user: ALICE })).resolves.toBe(false);
    expect(q).not.toHaveBeenCalled();
  });
});

describe('rattraper — le filet : le journal est remis d\'accord avec la table des sites', () => {
  test('un site présent sans ligne d\'ajout y entre, daté de sa fiche ; une fiche disparue devient une suppression constatée', async () => {
    const { q, appels } = fausseBase([[{ affectedRows: 3 }], [{ affectedRows: 1 }]]);
    const r = await rattraper(q, 1234567890123);
    expect(r).toEqual({ ajouts: 3, suppressions: 1 });
    expect(appels).toHaveLength(2);
    // Ajouts : depuis wordpress_sites, date = created_at (sinon l'instant du constat).
    expect(appels[0].sql).toMatch(/^INSERT IGNORE INTO wordpress_sites_log .* SELECT CONCAT\('ajout-', s\.id\), s\.id, 'ajout', s\.name, s\.url, COALESCE\(s\.created_at, \?\), 'rattrapage' FROM wordpress_sites s WHERE NOT EXISTS/);
    expect(appels[0].params).toEqual([1234567890123]);
    // Suppressions : un ajout dont la fiche n'existe plus. Date = l'instant du constat.
    expect(appels[1].sql).toMatch(/SELECT CONCAT\('suppression-', l\.site_id\), l\.site_id, 'suppression', l\.site_name, l\.site_url, \?, 'rattrapage' FROM wordpress_sites_log l LEFT JOIN wordpress_sites w ON w\.id = l\.site_id WHERE l\.action = 'ajout' AND w\.id IS NULL/);
    expect(appels[1].params).toEqual([1234567890123]);
  });

  test('ne lit JAMAIS l\'identifiant ni le mot de passe des sites', async () => {
    const { q, appels } = fausseBase();
    await rattraper(q, 1);
    expect(appels.map((a) => a.sql).join(' ')).not.toMatch(/username|app_password|password|\bdata\b|\*/);
  });

  test('INSERT IGNORE partout : rejouable, et jamais par-dessus une ligne notée avec sa personne', async () => {
    const { q, appels } = fausseBase();
    await rattraper(q, 1);
    appels.forEach((a) => {
      expect(a.sql).toMatch(/^INSERT IGNORE/);
      expect(a.sql).not.toMatch(/ON DUPLICATE KEY/);
    });
  });

  // C'est la lecture qui l'appelle : sans table, elle doit le DIRE, pas rendre du vide.
  test('table absente : LÈVE — une lecture sans journal ne se fait pas passer pour un journal vide', async () => {
    const { q } = fausseBase([new Error("Table 'wordpress_sites_log' doesn't exist")]);
    await expect(rattraper(q, 1)).rejects.toThrow(/doesn't exist/);
  });
});

describe('lire — le journal rendu au client', () => {
  const LIGNE = {
    id: 'ajout-abc', site_id: 'abc', action: 'ajout', site_name: 'Charpente Bois', site_url: 'https://charpentebois.com/',
    user_id: 'u-alice', user_name: 'alice', user_role: 'manager', at: '1765347894000', source: 'tonton',
  };

  test('du plus récent au plus ancien, colonnes nommées, objets en camelCase', async () => {
    const { q, appels } = fausseBase([[[LIGNE]]]);
    const l = await lire(q);
    expect(appels[0].sql).toBe(`SELECT ${COLONNES.join(', ')} FROM ${TABLE} ORDER BY at DESC, id DESC LIMIT 2000`);
    expect(l).toEqual([{
      id: 'ajout-abc', siteId: 'abc', action: 'ajout', siteName: 'Charpente Bois', siteUrl: 'https://charpentebois.com/',
      userId: 'u-alice', userName: 'alice', userRole: 'manager', at: 1765347894000, source: 'tonton',
    }]);
  });

  test('personne inconnue : null, pas une chaîne vide ni « undefined »', () => {
    const o = versObjet({ id: 'ajout-x', site_id: 'x', action: 'ajout', site_name: null, site_url: null, user_id: null, user_name: null, user_role: null, at: 5, source: 'reprise' });
    expect(o).toEqual({ id: 'ajout-x', siteId: 'x', action: 'ajout', siteName: '', siteUrl: '', userId: null, userName: null, userRole: null, at: 5, source: 'reprise' });
  });

  test('la limite est un NOMBRE borné — jamais du texte reçu collé dans la requête', async () => {
    const { q, appels } = fausseBase([[[]], [[]], [[]]]);
    await lire(q, { limite: '10; DROP TABLE wordpress_sites' });
    await lire(q, { limite: 999999 });
    await lire(q, { limite: -3 });
    expect(appels.map((a) => a.sql.match(/LIMIT (.*)$/)[1])).toEqual(['2000', '5000', '1']);
  });
});

// ── LE BRANCHEMENT : data-api.js appelle le journal, aux bons endroits ────────
describe('data-api.js — les routes des sites écrivent le journal', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'data-api.js'), 'utf8');
  const bloc = (debut, fin) => { const a = src.indexOf(debut); return src.slice(a, src.indexOf(fin, a)); };

  test('AJOUT : noté dans la branche qui crée la fiche, après l\'INSERT, avec la même date', () => {
    const post = bloc("router.post('/wordpress-sites'", "router.delete('/wordpress-sites/:id'");
    const creation = post.slice(post.indexOf('} else {'));
    expect(creation).toMatch(/const creeLe = Date\.now\(\);[\s\S]*INSERT INTO wordpress_sites[\s\S]*fonts, creeLe, data\]\);[\s\S]*await sitesJournal\.noterAjout\(q, \{ site: \{ id, name, url \}, user: req\.user, at: creeLe \}\);/);
    // Une MODIFICATION (branche `if (b.id)`) n'est pas un ajout : rien n'y est noté.
    expect(post.slice(0, post.indexOf('} else {'))).not.toMatch(/sitesJournal/);
    // Le mot de passe et l'identifiant ne sont pas passés au journal.
    expect(creation.match(/noterAjout\(q, \{[^}]*\}/)[0]).not.toMatch(/password|appPwd|username/);
  });

  test('SUPPRESSION : la fiche est lue AVANT le DELETE, puis notée après lui', () => {
    const del = bloc("router.delete('/wordpress-sites/:id'", "router.get('/wordpress-sites-journal'");
    expect(del).toMatch(/SELECT id, name, url, created_at FROM wordpress_sites WHERE id=\?[\s\S]*DELETE FROM wordpress_sites WHERE id=\?[\s\S]*await sitesJournal\.noterSuppression\(q, \{ site: avant\[0\], user: req\.user, at: Date\.now\(\) \}\);/);
    // La lecture d'avant ne ramène ni l'identifiant ni le jeton.
    expect(del).not.toMatch(/SELECT \*|app_password|username/);
  });

  test('LECTURE : réservée aux rôles qui gèrent les sites, et précédée du rattrapage', () => {
    const lecture = bloc("router.get('/wordpress-sites-journal'", "router.put('/wordpress-sites/:id/fonts'");
    expect(lecture).toMatch(/router\.get\('\/wordpress-sites-journal', requireAuth, wpWrite, wrap\(async/);
    expect(lecture).toMatch(/await sitesJournal\.rattraper\(q\);\s*res\.json\(await sitesJournal\.lire\(q\)\);/);
    expect(src).toMatch(/const wpWrite = requireRole\('super_admin', 'manager', 'support'\);/);
  });
});

// ── LE SCRIPT SQL ET LE MODULE PARLENT DE LA MÊME TABLE ───────────────────────
describe('migration/alter-add-wordpress-sites-log.sql', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', '..', 'migration', 'alter-add-wordpress-sites-log.sql'), 'utf8');
  const creation = sql.slice(sql.indexOf('CREATE TABLE'), sql.indexOf('ENGINE=InnoDB'));

  test('la table porte exactement les colonnes que le module écrit et lit', () => {
    expect(creation).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${TABLE} \\(`));
    const colonnes = creation.split('\n').map((l) => (l.match(/^\s{2}([a-z_]+)\s+(?:VARCHAR|TEXT|BIGINT)/) || [])[1]).filter(Boolean);
    expect(colonnes).toEqual(COLONNES);
    expect(creation).toMatch(/PRIMARY KEY \(id\)/);
  });

  test('la reprise des sites existants utilise les mêmes clés que le module, et ne lit que le nom, l\'adresse et la date', () => {
    const reprise = sql.slice(sql.indexOf('INSERT IGNORE'));
    expect(reprise).toMatch(/INSERT IGNORE INTO wordpress_sites_log \(id, site_id, action, site_name, site_url, at, source\)\s+SELECT CONCAT\('ajout-', s\.id\), s\.id, 'ajout', s\.name, s\.url, COALESCE\(s\.created_at, UNIX_TIMESTAMP\(\) \* 1000\), 'reprise'\s+FROM wordpress_sites s;/);
    expect(reprise.split('-- Verification')[0]).not.toMatch(/username|app_password/);
  });

  test('aucune instruction ne modifie ni ne supprime une table existante', () => {
    const instructions = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(instructions).not.toMatch(/\b(DROP|ALTER|UPDATE|DELETE|TRUNCATE)\b/i);
  });
});
