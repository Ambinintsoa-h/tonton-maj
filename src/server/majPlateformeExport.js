/**
 * majPlateformeExport.js — onglet « Mises à jour plateforme » du Sheet
 * « Logs des actions rédacteurs sites Publithings » (rempli chaque matin par le
 * script d'Angelo depuis WordPress, lu par l'artefact de suivi de la production).
 *
 * Pourquoi (demande du 04/12/2026) : les MAJ faites via Tonton partent sur
 * WordPress sous le compte technique configuré pour chaque site (annick@…), si
 * bien que le suivi par rédacteur, construit depuis WordPress, ne les voit pas.
 * Cet onglet rend ce travail visible : une ligne par MAJ.
 *
 * UNE LIGNE PAR MAJ = un couple article × rédacteur de `article_time`. C'est la
 * granularité la plus fiable : `article_time` cumule le temps ACTIF (idle exclu)
 * depuis la première ouverture jusqu'à la publication, mais ne garde pas le
 * découpage en sessions. Durée = ce temps actif, PAS l'écart début → fin (une
 * MAJ ouverte le matin et publiée le soir peut ne compter que 40 min).
 *
 * L'ID WordPress et l'auteur d'origine ne sont pas stockés par Tonton : ils sont
 * retrouvés par l'API WordPress à partir de l'URL (slug), UNE fois par article,
 * puis mis en cache (table `wp_post_cache`). Résolution bornée par passage
 * (MAX_RESOLUTIONS) : le stock se complète sur quelques jours sans marteler les
 * sites. Une résolution en échec laisse les colonnes vides — jamais l'export.
 *
 * Contenu de l'onglet REMPLACÉ à chaque passage (miroir de la base, jamais un
 * registre à compléter à la main), limité aux 13 derniers mois comme les autres
 * onglets que l'artefact utilise. Le cron est quotidien (voir proxy.js).
 *
 * Dépendances injectées (base, WordPress, Sheet, horloge) : les tests
 * n'appellent jamais MySQL, WordPress ni Google.
 */
const { replaceTabValues: defaultReplaceTabValues } = require('./googleSheetsClient');

const PLATEFORME_TAB = 'Mises à jour plateforme';
const TIME_ZONE = 'Europe/Paris';
const MOIS_CONSERVES = 13;
const MAX_RESOLUTIONS = 250; // articles résolus max par passage (le reste au passage suivant)
const BUDGET_RESOLUTION_MS = 90 * 1000; // au-delà, on arrête de résoudre et on écrit l'onglet
const RESOLUTIONS_PARALLELES = 6; // appels WordPress simultanés
const LOT_CONTENUS = 100; // articles dont on charge le HTML à la fois, pour compter les mots
const RETRY_ECHEC_MS = 7 * 24 * 3600 * 1000; // une URL introuvable est retentée au bout de 7 jours

const HEADER = [
  'Début',
  'Fin',
  'Durée (min)',
  'Site',
  'ID WordPress',
  'URL',
  'Titre',
  'Rédacteur',
  'E-mail rédacteur',
  'Auteur d\'origine',
  'Mots avant',
  'Mots après',
  'Type de MAJ',
  'Statut',
  'Date d\'envoi WordPress',
  'ID Tonton',
];

const TYPE_LABELS = { refonte: 'Refonte', simple: 'MAJ simple', standard: 'MAJ standard', ciblee: 'MAJ ciblée', maj: 'MAJ' };

/** ms -> « AAAA-MM-JJ HH:MM » en heure de Paris ; vide si absent/invalide. */
const formatParis = (ms) => {
  const n = Number(ms);
  if (ms == null || ms === '' || !Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('sv-SE', { timeZone: TIME_ZONE }).slice(0, 16);
};

/** Domaine sans « www. » ; vide si l'URL est illisible. */
const domainOf = (url) => {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
};

/** Dernier segment du chemin (slug WordPress) ; vide si illisible. */
const slugOf = (url) => {
  try {
    const parts = new URL(String(url)).pathname.replace(/\/+$/, '').split('/').filter(Boolean);
    return decodeURIComponent(parts.pop() || '');
  } catch {
    return '';
  }
};

const ENTITES = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&rsquo;': '’', '&lsquo;': '‘', '&laquo;': '«', '&raquo;': '»', '&hellip;': '…' };

/**
 * Nombre de mots d'un HTML : scripts, styles et commentaires retirés, balises
 * remplacées par des espaces (deux paragraphes ne fusionnent pas leurs mots).
 * null si le contenu est absent — « inconnu » n'est pas « zéro mot ».
 */
const countWords = (html) => {
  if (html == null || String(html).trim() === '') return null;
  const texte = String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, (e) => ENTITES[e.toLowerCase()] ?? ' ');
  return texte.split(/\s+/).filter((m) => /[\p{L}\p{N}]/u.test(m)).length;
};

const parseJson = (v) => {
  if (v == null) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return {}; }
};

/** Libellé du type de MAJ : profondeur de l'article, sinon type de lot. */
const typeOf = (data, batchType) => {
  const k = data.majDepth || batchType || '';
  return TYPE_LABELS[k] || k;
};

/** Nom affiché du rédacteur : prénom + nom du compte Tonton, sinon le nom enregistré. */
const redacteurOf = (r) => {
  const complet = [r.first_name, r.last_name].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
  return complet || r.user_name || r.username || r.user_id || '';
};

/**
 * Lignes de l'onglet (en-tête en ligne 1), plus récentes d'abord.
 * @param {Array<object>} rows   article_time ⨝ articles ⨝ users (voir ROWS_SQL)
 * @param {Map<string, {post_id?:number, author_name?:string}>} cache  url -> résolution WordPress
 * @param {number} depuis  ms — borne basse (13 mois)
 */
const buildRows = (rows = [], cache = new Map(), depuis = 0) => {
  const lignes = rows
    .filter((r) => Number(r.published_at || r.last_activity_at || r.started_at || 0) >= depuis)
    .map((r) => {
      const data = parseJson(r.data);
      const url = r.article_url || r.time_url || '';
      const wp = cache.get(url) || {};
      const fin = r.published_at || r.last_activity_at;
      return {
        tri: Number(r.started_at || fin || 0),
        cells: [
          formatParis(r.started_at),
          formatParis(fin),
          Number(r.total_active_minutes) || 0,
          domainOf(url) || data?.wpData?.siteName || '',
          wp.post_id || '',
          url,
          r.article_title || r.time_title || data.editedTitle || '',
          redacteurOf(r),
          r.email || '',
          wp.author_name || '',
          ('mots_avant' in r ? r.mots_avant : countWords(r.original_content)) ?? '',
          ('mots_apres' in r ? r.mots_apres : countWords(r.updated_content)) ?? '',
          typeOf(data, r.batch_type),
          r.published_at ? 'Envoyée sur WordPress' : 'Non envoyée',
          formatParis(r.published_at),
          r.article_id || '',
        ],
      };
    })
    .sort((a, b) => b.tri - a.tri)
    .map((l) => l.cells);
  return [HEADER, ...lignes];
};

/** Borne basse : il y a MOIS_CONSERVES mois, jour pour jour. */
const depuisMs = (now) => {
  const d = new Date(now);
  d.setMonth(d.getMonth() - MOIS_CONSERVES);
  return d.getTime();
};

const ROWS_SQL = `
  SELECT t.article_id, t.user_id, t.user_name, t.title AS time_title, t.url AS time_url,
         t.total_active_minutes, t.started_at, t.last_activity_at, t.published_at,
         a.title AS article_title, a.url AS article_url, a.data,
         u.email, u.username, u.first_name, u.last_name,
         (SELECT bi.maj_type FROM batch_items bi WHERE bi.article_id = t.article_id
           ORDER BY COALESCE(bi.completed_at, bi.started_at, 0) DESC LIMIT 1) AS batch_type
    FROM article_time t
    LEFT JOIN articles a ON a.id = t.article_id
    LEFT JOIN users u ON u.uid = t.user_id
   WHERE COALESCE(t.published_at, t.last_activity_at, t.started_at, 0) >= ?`;

const CACHE_DDL = `
  CREATE TABLE IF NOT EXISTS wp_post_cache (
    url          VARCHAR(512) NOT NULL,
    site_id      VARCHAR(64)  NULL,
    post_id      BIGINT       NULL,
    author_id    BIGINT       NULL,
    author_name  VARCHAR(190) NULL,
    resolved_at  BIGINT       NOT NULL,
    error        VARCHAR(255) NULL,
    PRIMARY KEY (url)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

/**
 * @param {object} deps
 * @param {function} deps.getPool
 * @param {function} deps.loadSites      () => Promise<Array<{id,url,username,password}>> (mots de passe déchiffrés)
 * @param {function} deps.wpGet          (site, path) => Promise<any> (GET authentifié, lève en cas d'échec)
 * @param {function} [deps.replaceTabValuesFn]
 * @param {function} [deps.now]
 * @param {function} [deps.onLog]
 */
function createMajPlateformeExport(deps) {
  const {
    getPool, loadSites, wpGet,
    replaceTabValuesFn = defaultReplaceTabValues,
    now = () => Date.now(),
    onLog = () => {},
  } = deps;

  let running = null;

  /** Résout les URL absentes du cache (bornées). Ne lève jamais. */
  const resoudre = async (pool, urls) => {
    let cache = new Map();
    try {
      await pool.query(CACHE_DDL);
      const [rows] = await pool.query('SELECT url, post_id, author_name, resolved_at, error FROM wp_post_cache');
      cache = new Map(rows.map((r) => [r.url, r]));
    } catch (e) {
      onLog(`[maj-plateforme] cache WordPress indisponible (${e.message}) : ID et auteur laissés vides`);
      return new Map();
    }
    const t = now();
    const aFaire = urls.filter((u) => {
      const c = cache.get(u);
      return !c || (!c.post_id && Number(c.resolved_at) < t - RETRY_ECHEC_MS);
    }).slice(0, MAX_RESOLUTIONS);
    if (!aFaire.length) return cache;

    let sites = [];
    try { sites = await loadSites(); } catch (e) { onLog(`[maj-plateforme] sites WordPress illisibles : ${e.message}`); return cache; }
    const siteOf = (url) => sites.find((s) => domainOf(s.url) && domainOf(s.url) === domainOf(url));
    const auteurs = new Map(); // `${siteId}:${authorId}` -> nom

    const debut = now();
    let fait = 0;
    const resoudreUne = async (url) => {
      const site = siteOf(url);
      const slug = slugOf(url);
      let res = { url, site_id: site ? site.id : null, post_id: null, author_id: null, author_name: null, resolved_at: t, error: null };
      if (!site || !slug) {
        res.error = !site ? 'site non configuré dans Tonton' : 'slug illisible';
      } else {
        try {
          const posts = await wpGet(site, `/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}&status=any&_fields=id,author`);
          const p = Array.isArray(posts) ? posts[0] : null;
          if (!p) {
            res.error = 'article introuvable par son slug';
          } else {
            res.post_id = Number(p.id) || null;
            res.author_id = Number(p.author) || null;
            const cle = `${site.id}:${res.author_id}`;
            if (res.author_id && !auteurs.has(cle)) {
              try {
                const u = await wpGet(site, `/wp-json/wp/v2/users/${res.author_id}?_fields=name`);
                auteurs.set(cle, (u && u.name) || '');
              } catch { auteurs.set(cle, ''); }
            }
            res.author_name = auteurs.get(cle) || null;
          }
        } catch (e) {
          res.error = String(e.message || e).slice(0, 250);
        }
      }
      try {
        await pool.query(
          `INSERT INTO wp_post_cache (url, site_id, post_id, author_id, author_name, resolved_at, error)
           VALUES (?,?,?,?,?,?,?)
           ON DUPLICATE KEY UPDATE site_id=VALUES(site_id), post_id=VALUES(post_id), author_id=VALUES(author_id),
             author_name=VALUES(author_name), resolved_at=VALUES(resolved_at), error=VALUES(error)`,
          [String(url).slice(0, 512), res.site_id, res.post_id, res.author_id, res.author_name, res.resolved_at, res.error]);
      } catch { /* le cache est un confort : son échec ne bloque rien */ }
      cache.set(url, res);
      fait += 1;
    };
    // File partagée par RESOLUTIONS_PARALLELES ouvriers ; chacun s'arrête dès que
    // le budget est dépassé : les URL restantes seront reprises au passage suivant.
    const file = [...aFaire];
    const ouvrier = async () => {
      while (file.length && now() - debut < BUDGET_RESOLUTION_MS) {
        await resoudreUne(file.shift());
      }
    };
    await Promise.all(Array.from({ length: RESOLUTIONS_PARALLELES }, ouvrier));
    const trouves = aFaire.filter((u) => cache.get(u)?.post_id).length;
    onLog(`[maj-plateforme] ${fait} article(s) résolu(s) sur WordPress (${trouves} trouvé(s))${file.length ? `, ${file.length} reporté(s) au prochain passage` : ''}`);
    return cache;
  };

  const runExport = (serviceAccount, spreadsheetId) => {
    if (running) return running;
    running = (async () => {
      const pool = getPool();
      const depuis = depuisMs(now());
      const [rows] = await pool.query(ROWS_SQL, [depuis]);
      const urls = [...new Set(rows.map((r) => r.article_url || r.time_url).filter(Boolean))];
      // Nombre de mots : HTML chargé par lots de LOT_CONTENUS articles, seul le
      // compte est gardé (charger les ~2 000 articles d'un coup pesait des
      // centaines de Mo et bloquait le premier passage).
      const ids = [...new Set(rows.map((r) => r.article_id).filter(Boolean))];
      const mots = new Map();
      for (let i = 0; i < ids.length; i += LOT_CONTENUS) {
        const lot = ids.slice(i, i + LOT_CONTENUS);
        const [contenus] = await pool.query(
          `SELECT id, original_content, updated_content FROM articles WHERE id IN (${lot.map(() => '?').join(',')})`, lot);
        contenus.forEach((c) => mots.set(c.id, { avant: countWords(c.original_content), apres: countWords(c.updated_content) }));
      }
      rows.forEach((r) => {
        const m = mots.get(r.article_id);
        r.mots_avant = m ? m.avant : null;
        r.mots_apres = m ? m.apres : null;
      });
      const cache = await resoudre(pool, urls);
      const lignes = buildRows(rows, cache, depuis);
      await replaceTabValuesFn(serviceAccount, spreadsheetId, PLATEFORME_TAB, lignes);
      onLog(`[maj-plateforme] ${lignes.length - 1} ligne(s) exportée(s) vers l'onglet « ${PLATEFORME_TAB} »`);
      return { exported: lignes.length - 1, tab: PLATEFORME_TAB };
    })().finally(() => { running = null; });
    return running;
  };

  return { runExport };
}

module.exports = {
  createMajPlateformeExport,
  buildRows,
  countWords,
  formatParis,
  domainOf,
  slugOf,
  depuisMs,
  HEADER,
  PLATEFORME_TAB,
  MAX_RESOLUTIONS,
};
