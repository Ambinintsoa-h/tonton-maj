-- ─────────────────────────────────────────────────────────────────────────────
-- Cache des résolutions WordPress (URL -> ID d'article + auteur d'origine) pour
-- l'export « Mises à jour plateforme » (src/server/majPlateformeExport.js).
-- ─────────────────────────────────────────────────────────────────────────────
-- L'export crée cette table TOUT SEUL (CREATE TABLE IF NOT EXISTS) au premier
-- passage. Ce script n'est utile QUE si le compte MySQL de l'app n'a pas le droit
-- CREATE : les logs afficheraient alors « cache WordPress indisponible » et les
-- colonnes ID WordPress / Auteur d'origine resteraient vides.
-- À exécuter dans phpMyAdmin -> base eufcarqxft_stomos -> onglet SQL.
--
-- Sans risque : table NEUVE, indépendante, aucune donnée existante touchée.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS wp_post_cache (
  url          VARCHAR(512) NOT NULL,
  site_id      VARCHAR(64)  NULL,
  post_id      BIGINT       NULL,
  author_id    BIGINT       NULL,
  author_name  VARCHAR(190) NULL,
  resolved_at  BIGINT       NOT NULL,
  error        VARCHAR(255) NULL,
  PRIMARY KEY (url)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Vérification :
-- SELECT COUNT(*) AS resolus, SUM(post_id IS NOT NULL) AS trouves FROM wp_post_cache;
