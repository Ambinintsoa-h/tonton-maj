'use strict';
/**
 * src/server/sitesJournal.js — JOURNAL DES SITES WORDPRESS (ajouts et suppressions).
 *
 * Décision d'Andrianina, 23/12/2026 : « il faut veiller à ce que chaque ajout soit
 * dans l'historique ». Jusqu'ici la seule trace d'un ajout était la colonne
 * `created_at` de la fiche du site — elle disparaît avec la fiche. Un site supprimé
 * puis recréé perdait sa première date (relevé ce jour-là : las-motorsport.com
 * porte deux fiches, du 20/10 et du 10/12), et personne ne savait qui avait
 * ajouté ou retiré un site.
 *
 * ── CE QUI GARANTIT QU'AUCUN AJOUT NE MANQUE ─────────────────────────────────
 * Deux gestes, parce qu'un seul ne suffit pas :
 *   1. `noterAjout` — au moment de l'ajout, avec la personne connectée. C'est le
 *      SERVEUR qui écrit : un onglet resté ouvert sur une ancienne version du
 *      client, ou un appel direct de la route, n'y échappe pas.
 *   2. `rattraper` — à chaque lecture du journal, tout site présent en base et
 *      absent du journal y entre, avec la date de sa fiche. Couvre ce que le
 *      premier geste a pu manquer : une écriture en échec, un site créé avant le
 *      journal, un import fait directement en base.
 * Une suppression note d'abord l'ajout de la fiche s'il manquait (`noterSuppression`) :
 * une fois la fiche partie, plus rien ne permettrait de le retrouver.
 *
 * ── CE QUE LE JOURNAL N'EMPÊCHE JAMAIS ───────────────────────────────────────
 * Écrire dans le journal n'est JAMAIS bloquant : `noterAjout` et `noterSuppression`
 * ne lèvent pas. Un journal en panne (table absente, base saturée) ne doit pas
 * empêcher d'ajouter ou de retirer un site — c'est une fonction qui marche, on n'y
 * touche pas (règle 7). L'échec est écrit dans les journaux du serveur, et le
 * rattrapage reprend l'ajout à la lecture suivante, sans la personne.
 *
 * ── CE QUI N'Y ENTRE JAMAIS ──────────────────────────────────────────────────
 * Ni l'identifiant WordPress ni le mot de passe d'application : le nom et
 * l'adresse du site, rien d'autre. Ces fonctions ne lisent que `id`, `name`,
 * `url` et `created_at` de ce qu'on leur passe, quoi qu'on leur passe.
 *
 * Une ligne par fiche et par action : la clé est `ajout-<id>` ou
 * `suppression-<id>`. Rejouer une écriture ne crée donc jamais de doublon.
 *
 * `q` : la fonction de requête de data-api.js — `(sql, params) => pool.query(…)`.
 * Table : migration/alter-add-wordpress-sites-log.sql.
 */

const TABLE = 'wordpress_sites_log';
const AJOUT = 'ajout';
const SUPPRESSION = 'suppression';
/** Noté au moment de l'action, par le serveur, avec la personne connectée. */
const SOURCE_TONTON = 'tonton';
/** Repris par le script SQL : sites d'avant le journal. Personne inconnue. */
const SOURCE_REPRISE = 'reprise';
/** Constaté après coup. Personne inconnue ; pour une suppression, date inconnue aussi. */
const SOURCE_RATTRAPAGE = 'rattrapage';

/** Les colonnes de la table — une seule liste, lue par le test qui la compare au script SQL. */
const COLONNES = ['id', 'site_id', 'action', 'site_name', 'site_url', 'user_id', 'user_name', 'user_role', 'at', 'source'];

const idLigne = (action, siteId) => `${action}-${siteId}`;
const texte = (v, max) => (v == null || v === '' ? null : String(v).slice(0, max));
const instant = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : null; };

/** Ce qu'on garde d'un site, et rien de plus : jamais son identifiant ni son mot de passe. */
const ficheNue = (site) => (site && site.id != null && site.id !== ''
  ? { id: String(site.id), name: texte(site.name, 255), url: texte(site.url, 2000), creeLe: instant(site.created_at != null ? site.created_at : site.createdAt) }
  : null);

const echec = (quoi, e) => { console.error('[sites-journal]', quoi, '—', e && e.message); return false; };

/**
 * Écrit (ou réécrit) la ligne d'une action faite MAINTENANT par quelqu'un.
 * Réécrit, et non « ignore si présente » : si le rattrapage est passé une
 * milliseconde avant, sa ligne sans personne ne doit pas l'emporter sur celle-ci.
 */
const ecrire = (q, action, fiche, user, at) => q(
  `INSERT INTO ${TABLE} (${COLONNES.join(', ')}) VALUES (?,?,?,?,?,?,?,?,?,?)
   ON DUPLICATE KEY UPDATE site_name=VALUES(site_name), site_url=VALUES(site_url), user_id=VALUES(user_id),
     user_name=VALUES(user_name), user_role=VALUES(user_role), at=VALUES(at), source=VALUES(source)`,
  [
    idLigne(action, fiche.id), fiche.id, action, fiche.name, fiche.url,
    texte(user && user.uid, 64), texte(user && user.username, 190), texte(user && user.role, 16),
    instant(at) || Date.now(), SOURCE_TONTON,
  ],
);

/**
 * UN SITE VIENT D'ÊTRE AJOUTÉ. À appeler après l'INSERT de la fiche, avec la date
 * écrite dans `created_at` : le journal et la fiche portent alors la même date.
 * @returns {Promise<boolean>} false si rien n'a pu être noté — jamais une exception.
 */
async function noterAjout(q, { site, user, at } = {}) {
  const fiche = ficheNue(site);
  if (!fiche) return false;
  try {
    await ecrire(q, AJOUT, fiche, user, at != null ? at : fiche.creeLe);
    return true;
  } catch (e) { return echec('ajout', e); }
}

/**
 * UN SITE VIENT D'ÊTRE SUPPRIMÉ. À appeler après le DELETE, avec la fiche LUE
 * AVANT lui (id, name, url, created_at).
 *
 * Note d'abord l'AJOUT de cette fiche s'il n'est pas au journal (site d'avant le
 * journal, jamais lu depuis) : la fiche n'existe plus, le rattrapage ne pourra
 * plus le faire. Sans ce geste, supprimer un ancien site effacerait la seule
 * trace de son ajout — le contraire de ce que le journal promet.
 * @returns {Promise<boolean>} false si la suppression n'a pas pu être notée.
 */
async function noterSuppression(q, { site, user, at } = {}) {
  const fiche = ficheNue(site);
  if (!fiche) return false;
  try {
    await q(
      `INSERT IGNORE INTO ${TABLE} (id, site_id, action, site_name, site_url, at, source) VALUES (?,?,?,?,?,?,?)`,
      [idLigne(AJOUT, fiche.id), fiche.id, AJOUT, fiche.name, fiche.url, fiche.creeLe || instant(at) || Date.now(), SOURCE_RATTRAPAGE],
    );
  } catch (e) { echec('ajout repris à la suppression', e); }
  try {
    await ecrire(q, SUPPRESSION, fiche, user, at);
    return true;
  } catch (e) { return echec('suppression', e); }
}

/**
 * LE FILET : met le journal d'accord avec la table des sites. Rejouable à volonté.
 *   • un site présent, sans ligne d'ajout → ajout, daté de sa fiche ;
 *   • un ajout dont la fiche a disparu, sans ligne de suppression → suppression,
 *     datée de MAINTENANT : la vraie date est perdue, `source` le dit et
 *     l'affichage l'écrit (« constatée le… »).
 * Lève si la table du journal n'existe pas : c'est la lecture qui l'appelle, et
 * une lecture sans table doit le dire, pas rendre une liste vide.
 * @returns {Promise<{ajouts:number, suppressions:number}>}
 */
async function rattraper(q, maintenant = Date.now()) {
  const [a] = await q(
    `INSERT IGNORE INTO ${TABLE} (id, site_id, action, site_name, site_url, at, source)
     SELECT CONCAT('${AJOUT}-', s.id), s.id, '${AJOUT}', s.name, s.url, COALESCE(s.created_at, ?), '${SOURCE_RATTRAPAGE}'
     FROM wordpress_sites s
     WHERE NOT EXISTS (SELECT 1 FROM ${TABLE} l WHERE l.id = CONCAT('${AJOUT}-', s.id))`,
    [maintenant],
  );
  const [s] = await q(
    `INSERT IGNORE INTO ${TABLE} (id, site_id, action, site_name, site_url, at, source)
     SELECT CONCAT('${SUPPRESSION}-', l.site_id), l.site_id, '${SUPPRESSION}', l.site_name, l.site_url, ?, '${SOURCE_RATTRAPAGE}'
     FROM ${TABLE} l
     LEFT JOIN wordpress_sites w ON w.id = l.site_id
     WHERE l.action = '${AJOUT}' AND w.id IS NULL
       AND NOT EXISTS (SELECT 1 FROM ${TABLE} d WHERE d.id = CONCAT('${SUPPRESSION}-', l.site_id))`,
    [maintenant],
  );
  return { ajouts: (a && a.affectedRows) || 0, suppressions: (s && s.affectedRows) || 0 };
}

/** Une ligne de la base → l'objet rendu au client (camelCase, comme le reste de l'API). */
const versObjet = (r) => ({
  id: r.id,
  siteId: r.site_id,
  action: r.action,
  siteName: r.site_name || '',
  siteUrl: r.site_url || '',
  userId: r.user_id || null,
  userName: r.user_name || null,
  userRole: r.user_role || null,
  at: Number(r.at) || 0,
  source: r.source || SOURCE_TONTON,
});

const LIMITE_MAX = 5000;

/** Le journal, du plus récent au plus ancien. */
async function lire(q, { limite = 2000 } = {}) {
  const n = Math.max(1, Math.min(LIMITE_MAX, Math.round(Number(limite)) || 2000));
  const [rows] = await q(`SELECT ${COLONNES.join(', ')} FROM ${TABLE} ORDER BY at DESC, id DESC LIMIT ${n}`);
  return (rows || []).map(versObjet);
}

module.exports = {
  noterAjout, noterSuppression, rattraper, lire, versObjet,
  TABLE, COLONNES, AJOUT, SUPPRESSION, SOURCE_TONTON, SOURCE_REPRISE, SOURCE_RATTRAPAGE,
};
