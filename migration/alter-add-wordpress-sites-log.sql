-- ─────────────────────────────────────────────────────────────────────────────
-- ALTER — JOURNAL DES SITES WORDPRESS : chaque ajout et chaque suppression d'un
-- site dans Tonton, avec sa date et la personne connectee.
-- ─────────────────────────────────────────────────────────────────────────────
-- A executer UNE FOIS sur la base en ligne (phpMyAdmin -> base eufcarqxft_stomos
-- -> onglet SQL), AVANT de merger/deployer la PR "journal des sites".
--
-- Pourquoi : jusqu'ici la seule trace d'un ajout etait la colonne created_at de
-- la fiche du site, et elle disparait avec la fiche. Un site supprime puis
-- recree perd sa premiere date ; personne ne sait qui l'a ajoute ni retire.
-- data-api.js ecrit desormais une ligne ici a chaque ajout et a chaque
-- suppression, et expose GET /wordpress-sites-journal.
--
-- Sans cette table : l'ajout et la suppression d'un site continuent de marcher
-- (l'ecriture du journal n'est jamais bloquante), mais rien n'est note et le
-- panneau "Historique" de la page WordPress affiche une erreur.
--
-- Sans risque : une table NEUVE. Aucune colonne existante touchee, aucune ligne
-- de wordpress_sites modifiee -- la reprise ci-dessous ne fait que la LIRE.
--
-- Aucun identifiant ni mot de passe de site n'est copie dans le journal : le nom
-- et l'adresse du site, rien d'autre.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS wordpress_sites_log (
  id         VARCHAR(96)  NOT NULL,   -- 'ajout-<site_id>' ou 'suppression-<site_id>' : une seule ligne de chaque par fiche
  site_id    VARCHAR(64)  NOT NULL,   -- id de la fiche dans wordpress_sites (la fiche peut avoir disparu)
  action     VARCHAR(16)  NOT NULL,   -- 'ajout' | 'suppression'
  site_name  VARCHAR(255) NULL,       -- copie du nom au moment de l'action
  site_url   TEXT         NULL,       -- copie de l'adresse au moment de l'action
  user_id    VARCHAR(64)  NULL,       -- la personne connectee (NULL : inconnue, voir `source`)
  user_name  VARCHAR(190) NULL,
  user_role  VARCHAR(16)  NULL,
  at         BIGINT       NOT NULL,   -- date de l'action, en millisecondes
  source     VARCHAR(16)  NOT NULL DEFAULT 'tonton',  -- 'tonton' (note au moment de l'action) | 'reprise' (ce script) | 'rattrapage' (constate apres coup)
  PRIMARY KEY (id),
  KEY idx_wp_sites_log_at (at),
  KEY idx_wp_sites_log_site (site_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- REPRISE : les sites deja presents entrent dans le journal avec la date de
-- creation de leur fiche. La personne n'a jamais ete enregistree : elle reste
-- vide. Rejouable sans danger (INSERT IGNORE sur la cle primaire).
INSERT IGNORE INTO wordpress_sites_log (id, site_id, action, site_name, site_url, at, source)
SELECT CONCAT('ajout-', s.id), s.id, 'ajout', s.name, s.url, COALESCE(s.created_at, UNIX_TIMESTAMP() * 1000), 'reprise'
FROM wordpress_sites s;

-- Verification :
-- SELECT COUNT(*) FROM wordpress_sites;                              -- le nombre de sites
-- SELECT COUNT(*) FROM wordpress_sites_log WHERE action = 'ajout';   -- doit donner le meme nombre
-- SELECT site_name, FROM_UNIXTIME(at / 1000) FROM wordpress_sites_log ORDER BY at;
