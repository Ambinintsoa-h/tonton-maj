'use strict';
/**
 * ─────────────────────────────────────────────────────────────────────────────
 * data-api.js — Endpoints REST du backend MySQL (montés sous /api/data)
 * ─────────────────────────────────────────────────────────────────────────────
 * Rejoue, côté serveur, les accès données qui passaient par le SDK Firestore
 * client + les règles Firestore. Utilisé UNIQUEMENT quand DATA_BACKEND=mysql :
 * en mode firestore (défaut), ces routes existent mais ne sont jamais appelées,
 * et le pool MySQL n'est créé qu'à la PREMIÈRE requête réelle (getPool paresseux)
 * → le proxy démarre normalement même sans credentials DB.
 *
 * Modèle HYBRIDE : chaque ligne = colonnes réelles + colonne `data` (JSON) pour
 * le reste du document. Les helpers *ToObj/objToData reconstituent la forme
 * Firestore (camelCase) attendue par le client — signatures de firebase.mysql.js
 * inchangées.
 *
 * Étape 3 en cours : domaines simples d'abord (skills, knowledge, settings,
 * stats). Les autres suivront le même patron.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const express = require('express');
const crypto = require('crypto');
const { getPool } = require('./db');
const { encrypt, decrypt } = require('./crypto-util'); // jetons WP (chiffrés au repos)
const { updateBatchItem, requeueBatchItem } = require('./src/server/batchItemStore');
const sitesJournal = require('./src/server/sitesJournal'); // journal des ajouts / suppressions de sites

const genId = () => crypto.randomUUID();

// Parse une colonne JSON (MariaDB la renvoie en string). Fallback si vide/illisible.
const parseJson = (v, fallback) => {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};
const asJson = (v) => (v == null ? null : JSON.stringify(v));

// Renvoie l'objet privé des clés extraites en colonnes → colonne `data`.
const omit = (obj, keys) => {
  const skip = new Set(keys);
  const out = {};
  for (const k of Object.keys(obj || {})) if (!skip.has(k)) out[k] = obj[k];
  return out;
};

module.exports = ({ requireAuth, requireRole }) => {
  const router = express.Router();

  // Pool PARESSEUX : jamais appelé tant qu'aucune route data n'est sollicitée.
  const q = (sql, params) => getPool().query(sql, params);

  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
    console.error('[data-api]', req.method, req.originalUrl, '—', e.message);
    res.status(500).json({ error: 'Erreur base de données' });
  });

  // ── skills ──────────────────────────────────────────────────────────────────
  // Règle Firestore : lecture/écriture pour tout membre authentifié.
  const skillToObj = (r) => ({
    id: r.id,
    ...parseJson(r.data, {}),
    ...(r.name != null ? { name: r.name } : {}),
    ...(r.active != null ? { active: !!r.active } : {}),
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
  });
  router.get('/skills', requireAuth, wrap(async (_req, res) => {
    const [rows] = await q('SELECT * FROM skills ORDER BY created_at DESC');
    res.json(rows.map(skillToObj));
  }));
  router.post('/skills', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const id = b.id || genId();
    const name = b.name != null ? String(b.name) : null;
    const active = b.active == null ? null : (b.active ? 1 : 0);
    const data = asJson(omit(b, ['id', 'name', 'active', 'createdAt', 'updatedAt']));
    if (b.id) {
      await q('UPDATE skills SET name=?, active=?, data=?, updated_at=? WHERE id=?',
        [name, active, data, Date.now(), id]);
    } else {
      await q('INSERT INTO skills (id, name, active, data, created_at) VALUES (?,?,?,?,?)',
        [id, name, active, data, Date.now()]);
    }
    res.json({ id });
  }));
  router.delete('/skills/:id', requireAuth, wrap(async (req, res) => {
    await q('DELETE FROM skills WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  }));

  // ── knowledge ─────────────────────────────────────────────────────────────── (même patron)
  const knowledgeToObj = (r) => ({
    id: r.id,
    ...parseJson(r.data, {}),
    ...(r.title != null ? { title: r.title } : {}),
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
  });
  router.get('/knowledge', requireAuth, wrap(async (_req, res) => {
    const [rows] = await q('SELECT * FROM knowledge ORDER BY created_at DESC');
    res.json(rows.map(knowledgeToObj));
  }));
  router.post('/knowledge', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const id = b.id || genId();
    const title = b.title != null ? String(b.title) : null;
    const data = asJson(omit(b, ['id', 'title', 'createdAt', 'updatedAt']));
    if (b.id) {
      await q('UPDATE knowledge SET title=?, data=?, updated_at=? WHERE id=?',
        [title, data, Date.now(), id]);
    } else {
      await q('INSERT INTO knowledge (id, title, data, created_at) VALUES (?,?,?,?)',
        [id, title, data, Date.now()]);
    }
    res.json({ id });
  }));
  router.delete('/knowledge/:id', requireAuth, wrap(async (req, res) => {
    await q('DELETE FROM knowledge WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  }));

  // ── settings (singleton 'main') ───────────────────────────────────────────────
  // Règle Firestore : lecture = authentifié ; écriture = admin (super_admin|manager).
  // Les clés API restent STRIPPÉES (jamais persistées), comme dans firebase.js.
  const API_KEYS = ['anthropicKey', 'braveKey', 'tavilyKey', 'groqKey'];
  router.get('/settings', requireAuth, wrap(async (_req, res) => {
    const [rows] = await q("SELECT data FROM settings WHERE id='main'");
    res.json(rows.length ? parseJson(rows[0].data, {}) : {});
  }));
  router.put('/settings', requireAuth, requireRole('super_admin', 'manager'), wrap(async (req, res) => {
    const incoming = omit(req.body || {}, API_KEYS);
    const [rows] = await q("SELECT data FROM settings WHERE id='main'");
    const existing = rows.length ? parseJson(rows[0].data, {}) : {};
    const merged = { ...existing, ...incoming }; // setDoc merge
    await q("INSERT INTO settings (id, data, updated_at) VALUES ('main',?,?) ON DUPLICATE KEY UPDATE data=VALUES(data), updated_at=VALUES(updated_at)",
      [asJson(merged), Date.now()]);
    res.json({ ok: true });
  }));

  // ── stats (singleton 'main') ──────────────────────────────────────────────────
  const statsToObj = (r) => ({
    totalArticles: r.total_articles,
    totalInputTokens: r.total_input_tokens,
    totalOutputTokens: r.total_output_tokens,
    totalCostUsd: r.total_cost_usd != null ? Number(r.total_cost_usd) : 0,
    history: parseJson(r.history, []),
    // Cumul par passe du registre IA (agent.js → MODEL_PASSES) — colonne
    // ajoutée par migration/alter-stats-by-pass.sql, absente sur une base non
    // encore migrée (r.total_by_pass alors undefined) → repli {}.
    totalByPass: parseJson(r.total_by_pass, {}),
    updatedAt: r.updated_at,
  });
  router.get('/stats', requireAuth, wrap(async (_req, res) => {
    const [rows] = await q("SELECT * FROM stats WHERE id='main'");
    res.json(rows.length ? statsToObj(rows[0]) : null);
  }));
  // Journal PERMANENT des appels modèle — jamais purgé, jamais réinitialisé par
  // resetStats (contrairement à `stats`, singleton écrasé à chaque PUT). Une
  // ligne par (article, passe, sous-passe), voir migration/alter-add-model-call-log.sql
  // pour le pourquoi. Best-effort : une base non encore migrée (table absente)
  // ne doit JAMAIS faire échouer la sauvegarde des stats d'équipe — on avale
  // l'erreur et on logge, exactement comme total_by_pass en son temps.
  const logModelCalls = async (history) => {
    if (!Array.isArray(history) || !history.length) return;
    const loggedAt = Date.now();
    const rows = [];
    for (const entry of history) {
      const byPass = entry && entry.byPass;
      if (!entry || !entry.id || !byPass || typeof byPass !== 'object') continue;
      for (const [subPass, call] of Object.entries(byPass)) {
        if (!call || !call.model) continue;
        rows.push([
          entry.id, entry.pass || 0, subPass, entry.title || null, call.model,
          call.input || 0, call.output || 0, call.costUsd || 0,
          entry.createdAt ? Date.parse(entry.createdAt) || null : null,
          loggedAt,
          // Tokens de cache — NULL quand l'appelant ne les fournit pas (client
          // plus ancien que la migration alter-add-api-budget.sql). NULL et pas
          // 0 : un zéro se lirait « pas de cache sur cet appel », faux, et le
          // budget facturerait du cache gratuit. apiBudget.js distingue les deux.
          call.cacheWrite != null ? call.cacheWrite : null,
          call.cacheRead  != null ? call.cacheRead  : null,
        ]);
      }
    }
    if (!rows.length) return;
    try {
      await q(
        `INSERT INTO model_call_log
           (article_id, pass, sub_pass, article_title, model, input_tokens, output_tokens, cost_usd, article_created_at, logged_at,
            cache_write_tokens, cache_read_tokens)
         VALUES ?
         ON DUPLICATE KEY UPDATE article_title=VALUES(article_title), model=VALUES(model),
           input_tokens=VALUES(input_tokens), output_tokens=VALUES(output_tokens),
           cost_usd=VALUES(cost_usd), article_created_at=VALUES(article_created_at), logged_at=VALUES(logged_at),
           cache_write_tokens=VALUES(cache_write_tokens), cache_read_tokens=VALUES(cache_read_tokens)`,
        [rows]
      );
    } catch (e) {
      // ── COLONNES DE CACHE ABSENTES : ON RÉÉCRIT SANS ELLES ────────────────
      // Les migrations de ce projet se passent À LA MAIN en phpMyAdmin, et
      // rien ne garantit l'ordre entre ce passage et le déploiement. Sans ce
      // repli, un code déployé avant alter-add-api-budget.sql ferait échouer
      // l'INSERT EN ENTIER : le journal permanent des coûts — qui fonctionne
      // depuis le 22/09/2026 — cesserait d'être alimenté, en silence, pour une
      // colonne qui n'intéresse que le budget. Exactement la régression que la
      // règle 7 interdit.
      if (/Unknown column/i.test(e.message || '')) {
        try {
          await q(
            `INSERT INTO model_call_log
               (article_id, pass, sub_pass, article_title, model, input_tokens, output_tokens, cost_usd, article_created_at, logged_at)
             VALUES ?
             ON DUPLICATE KEY UPDATE article_title=VALUES(article_title), model=VALUES(model),
               input_tokens=VALUES(input_tokens), output_tokens=VALUES(output_tokens),
               cost_usd=VALUES(cost_usd), article_created_at=VALUES(article_created_at), logged_at=VALUES(logged_at)`,
            [rows.map((r) => r.slice(0, 10))]
          );
          console.warn('[model_call_log] colonnes de cache absentes — journalisé sans elles (passer migration/alter-add-api-budget.sql)');
          return;
        } catch (e2) {
          console.warn('[model_call_log] écriture ignorée —', e2.message);
          return;
        }
      }
      // Table pas encore migrée, ou base non-MySQL en local : ne jamais bloquer
      // la sauvegarde des stats pour ça.
      console.warn('[model_call_log] écriture ignorée —', e.message);
    }
  };

  router.put('/stats', requireAuth, wrap(async (req, res) => {
    const s = req.body || {};
    await q(
      `INSERT INTO stats (id, total_articles, total_input_tokens, total_output_tokens, total_cost_usd, history, total_by_pass, updated_at)
       VALUES ('main',?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE total_articles=VALUES(total_articles), total_input_tokens=VALUES(total_input_tokens),
         total_output_tokens=VALUES(total_output_tokens), total_cost_usd=VALUES(total_cost_usd),
         history=VALUES(history), total_by_pass=VALUES(total_by_pass), updated_at=VALUES(updated_at)`,
      [s.totalArticles || 0, s.totalInputTokens || 0, s.totalOutputTokens || 0, s.totalCostUsd || 0, asJson(s.history || []), asJson(s.totalByPass || {}), Date.now()]
    );
    await logModelCalls(s.history);
    res.json({ ok: true });
  }));

  // GET /model-call-log?since=ISO&model=claude-haiku-4-5 — journal permanent,
  // jamais affecté par resetStats. `since`/`until` en ISO 8601, `model` filtre
  // par préfixe (ex. "claude-haiku-4-5" attrape "claude-haiku-4-5-20251001").
  router.get('/model-call-log', requireAuth, wrap(async (req, res) => {
    const conditions = [];
    const params = [];
    if (req.query.since) { conditions.push('logged_at >= ?'); params.push(Date.parse(req.query.since) || 0); }
    if (req.query.until) { conditions.push('logged_at <= ?'); params.push(Date.parse(req.query.until) || 0); }
    if (req.query.model) { conditions.push('model LIKE ?'); params.push(`${req.query.model}%`); }
    const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [rows] = await q(
      `SELECT article_id, pass, sub_pass, article_title, model, input_tokens, output_tokens, cost_usd, article_created_at, logged_at
       FROM model_call_log ${whereSql} ORDER BY logged_at DESC LIMIT 5000`,
      params
    );
    const distinctArticles = new Set(rows.map((r) => r.article_id)).size;
    const totalCostUsd = rows.reduce((sum, r) => sum + Number(r.cost_usd || 0), 0);
    res.json({
      calls: rows.length,
      articles: distinctArticles,
      totalCostUsd,
      avgCostPerCall: rows.length ? totalCostUsd / rows.length : 0,
      avgCostPerArticle: distinctArticles ? totalCostUsd / distinctArticles : 0,
      rows,
    });
  }));

  // ── wordpress_sites ───────────────────────────────────────────────────────────
  // Règle Firestore : lecture = authentifié ; écriture = admin|support.
  // app_password CHIFFRÉ au repos → déchiffré à la lecture (champ `password`).
  const wpWrite = requireRole('super_admin', 'manager', 'support');
  const safeDecrypt = (v) => { try { return decrypt(v) || ''; } catch { return ''; } };
  const wpToObj = (r) => ({
    id: r.id,
    ...parseJson(r.data, {}),
    ...(r.name != null ? { name: r.name } : {}),
    ...(r.url != null ? { url: r.url } : {}),
    ...(r.username != null ? { username: r.username } : {}),
    password: safeDecrypt(r.app_password),
    ...(r.fonts != null ? { fonts: parseJson(r.fonts, []) } : {}),
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
  });
  router.get('/wordpress-sites', requireAuth, wrap(async (_req, res) => {
    const [rows] = await q('SELECT * FROM wordpress_sites');
    res.json(rows.map(wpToObj));
  }));
  router.post('/wordpress-sites', requireAuth, wpWrite, wrap(async (req, res) => {
    const b = req.body || {};
    const id = b.id || genId();
    const name = b.name != null ? String(b.name) : null;
    const url = b.url != null ? String(b.url) : null;
    const username = b.username != null ? String(b.username) : null;
    const fonts = b.fonts != null ? asJson(b.fonts) : null;
    const data = asJson(omit(b, ['id', 'name', 'url', 'username', 'password', 'fonts', 'createdAt']));
    const appPwd = b.password ? encrypt(b.password) : null;
    if (b.id) {
      // On ne réécrit app_password que s'il est fourni (évite d'effacer le jeton
      // sur une édition partielle qui ne renvoie pas le mot de passe).
      if (appPwd != null) {
        await q('UPDATE wordpress_sites SET name=?, url=?, username=?, app_password=?, fonts=?, data=? WHERE id=?',
          [name, url, username, appPwd, fonts, data, id]);
      } else {
        await q('UPDATE wordpress_sites SET name=?, url=?, username=?, fonts=?, data=? WHERE id=?',
          [name, url, username, fonts, data, id]);
      }
    } else {
      const creeLe = Date.now();
      await q('INSERT INTO wordpress_sites (id, name, url, username, app_password, fonts, created_at, data) VALUES (?,?,?,?,?,?,?,?)',
        [id, name, url, username, appPwd, fonts, creeLe, data]);
      // JOURNAL DES SITES (23/12/2026) : chaque ajout est noté, avec la date de la
      // fiche et la personne connectée. Jamais bloquant — `noterAjout` ne lève pas :
      // un journal en panne n'empêche pas d'ajouter un site. Ni l'identifiant ni le
      // mot de passe n'y entrent (voir src/server/sitesJournal.js).
      await sitesJournal.noterAjout(q, { site: { id, name, url }, user: req.user, at: creeLe });
    }
    res.json({ id });
  }));
  router.delete('/wordpress-sites/:id', requireAuth, wpWrite, wrap(async (req, res) => {
    // La fiche est lue AVANT d'être supprimée : c'est elle que le journal garde
    // (nom, adresse, date d'ajout). Après le DELETE il n'en resterait rien.
    const [avant] = await q('SELECT id, name, url, created_at FROM wordpress_sites WHERE id=?', [req.params.id]);
    await q('DELETE FROM wordpress_sites WHERE id=?', [req.params.id]);
    if (avant && avant.length) await sitesJournal.noterSuppression(q, { site: avant[0], user: req.user, at: Date.now() });
    res.json({ ok: true });
  }));
  // JOURNAL DES SITES — lecture. Mêmes rôles que l'écriture des sites : ce sont
  // ceux qui voient la page WordPress. `rattraper` d'abord : tout site présent en
  // base et absent du journal y entre avant d'être lu — c'est ce qui garantit
  // qu'aucun ajout ne manque, même noté nulle part au moment où il a été fait.
  router.get('/wordpress-sites-journal', requireAuth, wpWrite, wrap(async (_req, res) => {
    await sitesJournal.rattraper(q);
    res.json(await sitesJournal.lire(q));
  }));
  router.put('/wordpress-sites/:id/fonts', requireAuth, wpWrite, wrap(async (req, res) => {
    await q('UPDATE wordpress_sites SET fonts=? WHERE id=?', [asJson((req.body && req.body.fonts) || []), req.params.id]);
    res.json({ ok: true });
  }));

  // ── comment_ai (PK composite site_id/comment_id) ──────────────────────────────
  // Règle Firestore : lecture/écriture = admin|support. setDoc merge → lecture-fusion-écriture.
  const commentRole = requireRole('super_admin', 'manager', 'support');
  const commentAiCols = ['category', 'sentiment', 'priority', 'summary', 'draftReply'];
  const commentAiToObj = (r) => ({
    id: r.site_id + '__' + r.comment_id,
    siteId: r.site_id,
    commentId: r.comment_id,
    ...parseJson(r.data, {}),
    ...(r.category != null ? { category: r.category } : {}),
    ...(r.sentiment != null ? { sentiment: r.sentiment } : {}),
    ...(r.priority != null ? { priority: r.priority } : {}),
    ...(r.summary != null ? { summary: r.summary } : {}),
    ...(r.draft_reply != null ? { draftReply: r.draft_reply } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
  });
  router.get('/comment-ai', requireAuth, commentRole, wrap(async (req, res) => {
    if (!req.query.siteId) return res.json([]);
    const [rows] = await q('SELECT * FROM comment_ai WHERE site_id=?', [String(req.query.siteId)]);
    res.json(rows.map(commentAiToObj));
  }));
  router.post('/comment-ai', requireAuth, commentRole, wrap(async (req, res) => {
    const b = req.body || {};
    const siteId = String(b.siteId);
    const commentId = String(b.commentId);
    const [rows] = await q('SELECT * FROM comment_ai WHERE site_id=? AND comment_id=?', [siteId, commentId]);
    const existing = rows.length ? commentAiToObj(rows[0]) : {};
    const merged = { ...existing, ...omit(b, ['id']) };
    const data = asJson(omit(merged, ['id', 'siteId', 'commentId', 'updatedAt', ...commentAiCols]));
    await q(
      `INSERT INTO comment_ai (site_id, comment_id, category, sentiment, priority, summary, draft_reply, updated_at, data)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE category=VALUES(category), sentiment=VALUES(sentiment), priority=VALUES(priority),
         summary=VALUES(summary), draft_reply=VALUES(draft_reply), updated_at=VALUES(updated_at), data=VALUES(data)`,
      [siteId, commentId, merged.category ?? null, merged.sentiment ?? null, merged.priority ?? null,
       merged.summary ?? null, merged.draftReply ?? null, Date.now(), data]
    );
    res.json({ ok: true });
  }));

  // ── comment_settings (1 par site) ─────────────────────────────────────────────
  const commentSettingsToObj = (r) => ({
    id: r.site_id,
    siteId: r.site_id,
    ...parseJson(r.data, {}),
    ...(r.auto_spam != null ? { autoSpam: !!r.auto_spam } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
  });
  router.get('/comment-settings/:siteId', requireAuth, commentRole, wrap(async (req, res) => {
    const [rows] = await q('SELECT * FROM comment_settings WHERE site_id=?', [req.params.siteId]);
    res.json(rows.length ? commentSettingsToObj(rows[0]) : {});
  }));
  router.put('/comment-settings/:siteId', requireAuth, commentRole, wrap(async (req, res) => {
    const siteId = req.params.siteId;
    const [rows] = await q('SELECT * FROM comment_settings WHERE site_id=?', [siteId]);
    const existing = rows.length ? commentSettingsToObj(rows[0]) : {};
    const merged = { ...existing, ...(req.body || {}) };
    const autoSpam = merged.autoSpam ? 1 : 0;
    const data = asJson(omit(merged, ['id', 'siteId', 'autoSpam', 'updatedAt']));
    await q(`INSERT INTO comment_settings (site_id, auto_spam, updated_at, data) VALUES (?,?,?,?)
             ON DUPLICATE KEY UPDATE auto_spam=VALUES(auto_spam), updated_at=VALUES(updated_at), data=VALUES(data)`,
      [siteId, autoSpam, Date.now(), data]);
    res.json({ ok: true });
  }));

  // ── articles (+ verrou d'édition + SEO, tables filles) ────────────────────────
  // Règle Firestore : lecture ET écriture pour TOUT membre authentifié
  // (firestore.rules autorisait déjà l'écriture articles à tout membre connecté ;
  // le verrou d'édition est APPLICATIF). Donc requireAuth seul, aucun rôle.
  //
  // Modèle hybride : colonnes réelles (title/url/contenu/archivage/tri) + `data`
  // JSON (updates/audit/analysis/seoMeta/instruction/editedTitle/publishDate/…).
  // editingLock et seoTracking, sous-objets du doc Firestore, deviennent des
  // tables SÉPARÉES : un heartbeat (30 s) ou un snapshot SEO ne réécrit donc pas
  // l'article de ~200 Ko, et saveArticle (merge) ne peut plus les écraser.
  const LOCK_STALE_MS = 90_000;             // = LOCK_STALE_MS côté client (isLockActive)
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MAX_INLINE = 800_000;               // filet taille HTML inline (idem firebase.js)

  // camelCase (métadonnée article) → colonne réelle. Le reste va dans `data`.
  const ART_COL = {
    title: 'title', url: 'url', archived: 'archived', archivedAt: 'archived_at',
    archivedBy: 'archived_by', lastModifiedAt: 'last_modified_at',
    lastModifiedBy: 'last_modified_by', assigneeId: 'assignee_id',
  };
  // Clés jamais rangées dans `data` (colonnes, contenu, horloge serveur, sous-tables,
  // vestiges Storage). id/createdAt/updatedAt gérés à part ; editingLock/seoTracking
  // vivent dans leurs propres tables ; *ContentUrl n'existent pas en mode MySQL.
  const ART_DATA_SKIP = [
    'id', 'title', 'url', 'originalContent', 'updatedContent', 'archived', 'archivedAt',
    'archivedBy', 'lastModifiedAt', 'lastModifiedBy', 'assigneeId', 'createdAt', 'updatedAt',
    'editingLock', 'seoTracking', 'originalContentUrl', 'updatedContentUrl',
  ];

  const lockToObj = (l) => ({ uid: l.uid, name: l.name || '', since: l.since, heartbeat: l.heartbeat });

  // Reconstitue le sous-objet seoTracking (forme Firestore) depuis la ligne
  // seo_tracking + ses snapshots (chaque snapshot = { type, capturedAt, ...data }).
  const seoTrackingToObj = (t, snaps) => ({
    enabled: !!t.enabled,
    keywords: parseJson(t.keywords, null),
    articleUrl: t.article_url || '',
    completed: !!t.completed,
    nextSnapshotType: t.next_snapshot_type,
    nextSnapshotAt: t.next_snapshot_at,
    ...(t.last_snapshot_at != null ? { lastSnapshotAt: t.last_snapshot_at } : {}),
    createdAt: t.created_at,
    snapshots: (snaps || []).map((s) => ({ type: s.type, capturedAt: s.captured_at, ...parseJson(s.data, {}) })),
  });

  // Reconstitue un article (forme Firestore camelCase). editingLock/seoTracking
  // sont greffés par l'appelant (getArticles) depuis leurs tables.
  const articleToObj = (r) => ({
    id: r.id,
    ...parseJson(r.data, {}),
    ...(r.title != null ? { title: r.title } : {}),
    ...(r.url != null ? { url: r.url } : {}),
    ...(r.original_content != null ? { originalContent: r.original_content } : {}),
    ...(r.updated_content != null ? { updatedContent: r.updated_content } : {}),
    archived: !!r.archived,
    ...(r.archived_at != null ? { archivedAt: r.archived_at } : {}),
    ...(r.archived_by != null ? { archivedBy: r.archived_by } : {}),
    ...(r.last_modified_at != null ? { lastModifiedAt: r.last_modified_at } : {}),
    ...(r.last_modified_by != null ? { lastModifiedBy: r.last_modified_by } : {}),
    ...(r.assignee_id != null ? { assigneeId: r.assignee_id } : {}),
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
  });

  // GET /articles — équivaut à getDocs(collection('articles')) + tri client
  // max(lastModifiedAt,updatedAt,createdAt) desc (colonne générée sort_at).
  // Renvoie le contenu HTML inline (iso Firestore : les docs le portent déjà).
  // editingLock et seoTracking sont recollés pour que l'Historique retrouve les
  // badges verrou/SEO exactement comme avant (il les lit sur chaque article).
  router.get('/articles', requireAuth, wrap(async (_req, res) => {
    const [arts] = await q('SELECT * FROM articles ORDER BY sort_at DESC');
    const [locks] = await q('SELECT * FROM article_editing_locks');
    const [tracks] = await q('SELECT * FROM seo_tracking');
    const [snaps] = await q('SELECT * FROM seo_snapshots ORDER BY captured_at ASC');
    const lockBy = new Map(locks.map((l) => [l.article_id, l]));
    const trackBy = new Map(tracks.map((t) => [t.article_id, t]));
    const snapsBy = new Map();
    for (const s of snaps) {
      if (!snapsBy.has(s.article_id)) snapsBy.set(s.article_id, []);
      snapsBy.get(s.article_id).push(s);
    }
    res.json(arts.map((r) => {
      const o = articleToObj(r);
      const l = lockBy.get(r.id);
      if (l) o.editingLock = lockToObj(l);
      const t = trackBy.get(r.id);
      if (t) o.seoTracking = seoTrackingToObj(t, snapsBy.get(r.id));
      return o;
    }));
  }));

  // GET /articles-page?limit=&offset= — variante PAGINÉE de GET /articles, pour
  // Historique.jsx : ne charge que `limit` lignes (même forme complète que
  // GET /articles -- previews/réouverture en éditeur continuent de marcher sans
  // rien changer côté client) au lieu de la table entière à chaque ouverture de
  // la page. Un cq_ia est TOUJOURS forcé sur ses propres articles (assignee_id),
  // même règle de visibilité que le filtre client existant -- jamais laissée à
  // la confiance du client, et ça garantit que "limit" chargés = "limit"
  // pertinents pour ce rôle. Les archivés sont exclus directement ici (ils ne
  // vivent que dans Archives) pour que `total` corresponde exactement à ce que
  // Historique affiche.
  router.get('/articles-page', requireAuth, wrap(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const canSeeAll = ['super_admin', 'manager', 'support'].includes(req.user.role);
    const conditions = ['archived = 0'];
    const scopeParams = [];
    if (!canSeeAll) {
      conditions.push('assignee_id IN (?, ?)');
      scopeParams.push(req.user.uid || '', req.user.username || '');
    }
    const whereSql = `WHERE ${conditions.join(' AND ')}`;

    const [countRows] = await q(`SELECT COUNT(*) AS total FROM articles ${whereSql}`, scopeParams);
    const total = countRows[0].total;

    const [arts] = await q(
      `SELECT * FROM articles ${whereSql} ORDER BY sort_at DESC LIMIT ? OFFSET ?`,
      [...scopeParams, limit, offset],
    );
    if (!arts.length) return res.json({ items: [], total });

    const ids = arts.map((a) => a.id);
    const placeholders = ids.map(() => '?').join(',');
    const [locks] = await q(`SELECT * FROM article_editing_locks WHERE article_id IN (${placeholders})`, ids);
    const [tracks] = await q(`SELECT * FROM seo_tracking WHERE article_id IN (${placeholders})`, ids);
    const trackIds = tracks.map((t) => t.article_id);
    let snaps = [];
    if (trackIds.length) {
      const [snapRows] = await q(
        `SELECT * FROM seo_snapshots WHERE article_id IN (${trackIds.map(() => '?').join(',')}) ORDER BY captured_at ASC`,
        trackIds,
      );
      snaps = snapRows;
    }
    const lockBy = new Map(locks.map((l) => [l.article_id, l]));
    const trackBy = new Map(tracks.map((t) => [t.article_id, t]));
    const snapsBy = new Map();
    for (const s of snaps) {
      if (!snapsBy.has(s.article_id)) snapsBy.set(s.article_id, []);
      snapsBy.get(s.article_id).push(s);
    }
    const items = arts.map((r) => {
      const o = articleToObj(r);
      const l = lockBy.get(r.id);
      if (l) o.editingLock = lockToObj(l);
      const t = trackBy.get(r.id);
      if (t) o.seoTracking = seoTrackingToObj(t, snapsBy.get(r.id));
      return o;
    });
    res.json({ items, total });
  }));

  // GET /articles/:id — UN SEUL article, avec son verrou et son suivi SEO.
  //
  // Pourquoi cette route existe : la review d'un article de la file lit son
  // contenu dans l'archive. L'item de file est volontairement allégé
  // (`contentInHistory`), donc sans route unitaire le client devait charger
  // /articles EN ENTIER — toutes les lignes avec tout leur HTML — juste pour en
  // retrouver une. Sur un historique fourni cet appel dépasse 30 secondes, et la
  // review affichait alors « Contenu de l'analyse introuvable — relancez la MAJ
  // de cet article », poussant le rédacteur à relancer une analyse payante pour
  // un simple problème de chargement.
  //
  // Placée AVANT les routes /articles/:id/… : `:id` ne traverse pas les `/`,
  // donc elle ne les masque pas.
  router.get('/articles/:id', requireAuth, wrap(async (req, res) => {
    const { id } = req.params;
    const [rows] = await q('SELECT * FROM articles WHERE id=? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Article introuvable' });
    const o = articleToObj(rows[0]);
    const [locks] = await q('SELECT * FROM article_editing_locks WHERE article_id=? LIMIT 1', [id]);
    if (locks.length) o.editingLock = lockToObj(locks[0]);
    const [tracks] = await q('SELECT * FROM seo_tracking WHERE article_id=? LIMIT 1', [id]);
    if (tracks.length) {
      const [snaps] = await q('SELECT * FROM seo_snapshots WHERE article_id=? ORDER BY captured_at ASC', [id]);
      o.seoTracking = seoTrackingToObj(tracks[0], snaps);
    }
    res.json(o);
  }));

  // POST /articles — saveArticle. id fourni ⟹ upsert MERGE (préserve les champs
  // non transmis, ex. extraFields écrits par updateArticleHtml ; seoTracking/
  // editingLock sont hors table donc intouchables) + updated_at serveur. Sans id
  // ⟹ création avec created_at serveur. Retour { id, *ContentUrl:null } (pas de
  // Storage en MySQL — déjà null en prod Firestore Storage-off).
  router.post('/articles', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const now = Date.now();
    const { originalContent, updatedContent } = b;
    const origInline = originalContent != null ? String(originalContent) : null;
    const updInline = updatedContent != null ? String(updatedContent) : null;
    const colVal = (k) => {
      if (k === 'archived') return b.archived == null ? undefined : (b.archived ? 1 : 0);
      return k in b ? (b[k] != null ? (k === 'lastModifiedAt' || k === 'archivedAt' ? b[k] : String(b[k])) : null) : undefined;
    };

    if (b.id) {
      const id = String(b.id);
      const [rows] = await q('SELECT * FROM articles WHERE id=?', [id]);
      const existing = rows[0] || null;
      const existingData = existing ? parseJson(existing.data, {}) : {};
      const mergedData = { ...existingData, ...omit(b, ART_DATA_SKIP) };
      // Colonnes : valeur transmise sinon existant (sémantique merge).
      const sets = ['data=?', 'updated_at=?'];
      const args = [asJson(mergedData), now];
      for (const [k, col] of Object.entries(ART_COL)) {
        const v = colVal(k);
        if (v !== undefined) { sets.push(`${col}=?`); args.push(v); }
      }
      if (origInline != null) { sets.push('original_content=?'); args.push(origInline); }
      if (updInline != null) { sets.push('updated_content=?'); args.push(updInline); }
      if (existing) {
        args.push(id);
        await q(`UPDATE articles SET ${sets.join(', ')} WHERE id=?`, args);
      } else {
        // id fourni mais article absent (flux CQ : id issu du pending) → création.
        await q(
          `INSERT INTO articles (id, title, url, original_content, updated_content, archived,
             archived_at, archived_by, last_modified_at, last_modified_by, assignee_id, updated_at, data)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id, colVal('title') ?? null, colVal('url') ?? null, origInline, updInline,
           colVal('archived') ?? 0, colVal('archivedAt') ?? null, colVal('archivedBy') ?? null,
           colVal('lastModifiedAt') ?? null, colVal('lastModifiedBy') ?? null,
           colVal('assigneeId') ?? null, now, asJson(mergedData)]);
      }
      return res.json({ id, originalContentUrl: null, updatedContentUrl: null });
    }

    // Sans id → nouvel article, created_at serveur.
    const id = genId();
    await q(
      `INSERT INTO articles (id, title, url, original_content, updated_content, archived,
         archived_at, archived_by, last_modified_at, last_modified_by, assignee_id, created_at, data)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, colVal('title') ?? null, colVal('url') ?? null, origInline, updInline,
       colVal('archived') ?? 0, colVal('archivedAt') ?? null, colVal('archivedBy') ?? null,
       colVal('lastModifiedAt') ?? null, colVal('lastModifiedBy') ?? null,
       colVal('assigneeId') ?? null, now, asJson(omit(b, ART_DATA_SKIP))]);
    res.json({ id, originalContentUrl: null, updatedContentUrl: null });
  }));

  // PUT /articles/:id/html — updateArticleHtml (autosave throttlé). Met à jour
  // updated_content + updated_at ; editorMeta → last_modified_* ; extraFields
  // (seoMeta/publishDate/instruction/editedTitle…) fusionnés dans les colonnes
  // connues sinon dans `data`. No-op silencieux si l'article n'existe pas
  // (best-effort ; localStorage reste le filet).
  router.put('/articles/:id/html', requireAuth, wrap(async (req, res) => {
    const id = req.params.id;
    const { updatedContent, editorMeta, extraFields } = req.body || {};
    if (!updatedContent) return res.json({ ok: true });
    const [rows] = await q('SELECT data FROM articles WHERE id=?', [id]);
    if (!rows.length) return res.json({ ok: true }); // updateDoc n'existe pas → no-op
    const sets = ['updated_at=?'];
    const args = [Date.now()];
    if (editorMeta && editorMeta.lastModifiedAt) {
      sets.push('last_modified_at=?', 'last_modified_by=?');
      args.push(editorMeta.lastModifiedAt, editorMeta.lastModifiedBy || '');
    }
    if (String(updatedContent).length <= MAX_INLINE) {
      sets.push('updated_content=?'); args.push(String(updatedContent));
    }
    if (extraFields && typeof extraFields === 'object') {
      const dataExtra = {};
      for (const [k, v] of Object.entries(extraFields)) {
        if (ART_COL[k]) {
          const col = ART_COL[k];
          sets.push(`${col}=?`);
          args.push(k === 'archived' ? (v ? 1 : 0) : (v != null ? v : null));
        } else {
          dataExtra[k] = v;
        }
      }
      if (Object.keys(dataExtra).length) {
        const merged = { ...parseJson(rows[0].data, {}), ...dataExtra };
        sets.push('data=?'); args.push(asJson(merged));
      }
    }
    args.push(id);
    await q(`UPDATE articles SET ${sets.join(', ')} WHERE id=?`, args);
    res.json({ ok: true });
  }));

  // DELETE /articles/:id — supprime l'article ET ses sous-tables (le doc Firestore
  // portait editingLock/seoTracking en sous-champs). article_time reste (collection
  // séparée, conservée comme sous Firestore).
  router.delete('/articles/:id', requireAuth, wrap(async (req, res) => {
    const id = req.params.id;
    await q('DELETE FROM article_editing_locks WHERE article_id=?', [id]);
    await q('DELETE FROM seo_snapshots WHERE article_id=?', [id]);
    await q('DELETE FROM seo_tracking WHERE article_id=?', [id]);
    await q('DELETE FROM articles WHERE id=?', [id]);
    res.json({ ok: true });
  }));

  // POST /articles/:id/archive — flag d'archivage (article conservé).
  router.post('/articles/:id/archive', requireAuth, wrap(async (req, res) => {
    await q('UPDATE articles SET archived=1, archived_at=?, archived_by=? WHERE id=?',
      [Date.now(), (req.body && req.body.archivedBy) || '', req.params.id]);
    res.json({ ok: true });
  }));

  // POST /articles/:id/restore — annule l'archivage (deleteField → NULL).
  router.post('/articles/:id/restore', requireAuth, wrap(async (req, res) => {
    await q('UPDATE articles SET archived=0, archived_at=NULL, archived_by=NULL WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  }));

  // ── Verrou d'édition collaboratif ─────────────────────────────────────────────
  // POST /articles/:id/lock — acquireEditLock. Décision atomique par transaction
  // (SELECT … FOR UPDATE sérialise les acquéreurs concurrents), fidèle au read-
  // decide-write de Firestore : verrou pris si libre, périmé, déjà à moi, ou force.
  router.post('/articles/:id/lock', requireAuth, wrap(async (req, res) => {
    const id = req.params.id;
    const { uid, name, force } = req.body || {};
    if (!uid) return res.json({ ok: true, offline: true });
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      const [artRows] = await conn.query('SELECT 1 FROM articles WHERE id=? LIMIT 1', [id]);
      if (!artRows.length) { await conn.commit(); return res.json({ ok: true, missing: true }); }
      const [lockRows] = await conn.query('SELECT * FROM article_editing_locks WHERE article_id=? FOR UPDATE', [id]);
      const now = Date.now();
      const lock = lockRows[0] || null;
      const active = !!(lock && now - lock.heartbeat < LOCK_STALE_MS);
      if (active && lock.uid !== uid && !force) {
        await conn.commit();
        return res.json({ ok: false, lock: lockToObj(lock) });
      }
      const since = active && lock.uid === uid ? lock.since : now;
      await conn.query(
        `INSERT INTO article_editing_locks (article_id, uid, name, since, heartbeat) VALUES (?,?,?,?,?)
         ON DUPLICATE KEY UPDATE uid=VALUES(uid), name=VALUES(name), since=VALUES(since), heartbeat=VALUES(heartbeat)`,
        [id, uid, name || '', since, now]);
      await conn.commit();
      res.json({ ok: true });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }));

  // POST /articles/:id/lock/heartbeat — prolonge SI le verrou est encore à moi.
  router.post('/articles/:id/lock/heartbeat', requireAuth, wrap(async (req, res) => {
    const { uid } = req.body || {};
    if (uid) await q('UPDATE article_editing_locks SET heartbeat=? WHERE article_id=? AND uid=?',
      [Date.now(), req.params.id, uid]);
    res.json({ ok: true });
  }));

  // DELETE /articles/:id/lock — releaseEditLock (uniquement si à moi).
  router.delete('/articles/:id/lock', requireAuth, wrap(async (req, res) => {
    const { uid } = req.body || {};
    if (uid) await q('DELETE FROM article_editing_locks WHERE article_id=? AND uid=?', [req.params.id, uid]);
    res.json({ ok: true });
  }));

  // ── SEO (Haloscan) ────────────────────────────────────────────────────────────
  // POST /articles/:id/seo/init — initArticleSeoTracking. setDoc merge côté
  // Firestore crée le doc article s'il manque (item MAJ en attente J+0) → on
  // garantit une ligne articles (INSERT IGNORE) pour que getArticles le retrouve.
  router.post('/articles/:id/seo/init', requireAuth, wrap(async (req, res) => {
    const id = req.params.id;
    const { keywords, articleUrl } = req.body || {};
    const now = Date.now();
    await q('INSERT IGNORE INTO articles (id) VALUES (?)', [id]);
    await q(
      `INSERT INTO seo_tracking (article_id, enabled, keywords, article_url, completed,
         next_snapshot_type, next_snapshot_at, last_snapshot_at, created_at)
       VALUES (?,1,?,?,0,'after_7d',?,NULL,?)
       ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), keywords=VALUES(keywords),
         article_url=VALUES(article_url), completed=VALUES(completed),
         next_snapshot_type=VALUES(next_snapshot_type), next_snapshot_at=VALUES(next_snapshot_at),
         created_at=VALUES(created_at)`,
      [id, asJson(keywords || null), articleUrl || '', now + 7 * DAY_MS, now]);
    res.json({ ok: true });
  }));

  // POST /articles/:id/seo/snapshot — saveSeoSnapshot. arrayUnion(snapshot) →
  // 1 ligne seo_snapshots (PK article_id+type) + maj de l'échéance suivante.
  router.post('/articles/:id/seo/snapshot', requireAuth, wrap(async (req, res) => {
    const id = req.params.id;
    const snapshot = req.body || {};
    const now = Date.now();
    const type = snapshot.type;
    const isLast = type === 'after_30d';
    const nextType = type === 'before' ? 'after_7d' : type === 'after_7d' ? 'after_30d' : null;
    const nextAt = type === 'before' ? now + 7 * DAY_MS
      : type === 'after_7d' ? now + 23 * DAY_MS
        : Number.MAX_SAFE_INTEGER;
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO seo_snapshots (article_id, type, captured_at, data) VALUES (?,?,?,?)
         ON DUPLICATE KEY UPDATE captured_at=VALUES(captured_at), data=VALUES(data)`,
        [id, String(type), snapshot.capturedAt || now, asJson(omit(snapshot, ['type', 'capturedAt']))]);
      await conn.query(
        `UPDATE seo_tracking SET last_snapshot_at=?, completed=?, next_snapshot_type=?, next_snapshot_at=? WHERE article_id=?`,
        [snapshot.capturedAt || now, isLast ? 1 : 0, nextType, nextAt, id]);
      await conn.commit();
      res.json({ ok: true });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }));

  // GET /articles/:id/seo — getArticleSeoTracking (ou null).
  router.get('/articles/:id/seo', requireAuth, wrap(async (req, res) => {
    const id = req.params.id;
    const [rows] = await q('SELECT * FROM seo_tracking WHERE article_id=?', [id]);
    if (!rows.length) return res.json(null);
    const [snaps] = await q('SELECT * FROM seo_snapshots WHERE article_id=? ORDER BY captured_at ASC', [id]);
    res.json(seoTrackingToObj(rows[0], snaps));
  }));

  // GET /seo-tracking-overview — TOUS les trackings actifs, pour la page dédiée
  // (super_admin). Volontairement LÉGER : contrairement à GET /articles
  // (SELECT * sur `articles`, HTML complet inclus — 30+ secondes documentées
  // ailleurs), ici `articles` n'est interrogée que pour id/title/url. `seo_tracking`
  // est la table PILOTE (WHERE enabled=1 d'abord), pas `articles`.
  router.get('/seo-tracking-overview', requireAuth, requireRole('super_admin'), wrap(async (_req, res) => {
    const [tracks] = await q('SELECT * FROM seo_tracking WHERE enabled = 1');
    if (!tracks.length) return res.json([]);
    const ids = tracks.map((t) => t.article_id);
    const placeholders = ids.map(() => '?').join(',');
    const [arts] = await q(`SELECT id, title, url FROM articles WHERE id IN (${placeholders})`, ids);
    const artsBy = new Map(arts.map((a) => [a.id, a]));
    const [snaps] = await q(
      `SELECT * FROM seo_snapshots WHERE article_id IN (${placeholders}) ORDER BY captured_at ASC`, ids);
    const snapsBy = new Map();
    for (const s of snaps) {
      if (!snapsBy.has(s.article_id)) snapsBy.set(s.article_id, []);
      snapsBy.get(s.article_id).push(s);
    }
    res.json(tracks.map((t) => {
      const a = artsBy.get(t.article_id) || {};
      return {
        articleId:   t.article_id,
        title:       a.title || '',
        url:         a.url || t.article_url || '',
        seoTracking: seoTrackingToObj(t, snapsBy.get(t.article_id)),
      };
    }));
  }));

  // ── article_drafts (privé : clé = uid du JWT, jamais un id fourni par le client) ─
  router.get('/article-drafts', requireAuth, wrap(async (req, res) => {
    const [rows] = await q('SELECT draft FROM article_drafts WHERE user_id=?', [req.user.uid]);
    res.json(rows.length ? parseJson(rows[0].draft, null) : null);
  }));
  router.put('/article-drafts', requireAuth, wrap(async (req, res) => {
    await q(`INSERT INTO article_drafts (user_id, draft, updated_at) VALUES (?,?,?)
             ON DUPLICATE KEY UPDATE draft=VALUES(draft), updated_at=VALUES(updated_at)`,
      [req.user.uid, asJson(req.body || {}), Date.now()]);
    res.json({ ok: true });
  }));
  router.delete('/article-drafts', requireAuth, wrap(async (req, res) => {
    await q('DELETE FROM article_drafts WHERE user_id=?', [req.user.uid]);
    res.json({ ok: true });
  }));

  // ── tickets + ticket_comments ────────────────────────────────────────────────
  // Règles Firestore rejouées : la LISTE des tickets est filtrée par rôle
  // (super_admin|manager|support voient tout via /api/admin/tickets ; cq_ia ne voit
  // que ses tickets, creatorId==uid). commentaires lisibles par tout membre
  // authentifié (règle permissive répliquée). Rôle/uid pris du JWT, jamais du client.
  const TICKET_COL = {
    creatorId: 'creator_id', creatorUsername: 'creator_username', creatorRole: 'creator_role',
    assigneeId: 'assignee_id', assigneeUsername: 'assignee_username', status: 'status',
    priority: 'priority', level: 'level', commentCount: 'comment_count', title: 'title',
    resolvedAt: 'resolved_at', closedAt: 'closed_at',
  };
  const TICKET_DATA_SKIP = ['id', 'createdAt', 'updatedAt', ...Object.keys(TICKET_COL)];
  const ADMIN_TICKET_ROLES = new Set(['super_admin', 'manager', 'support']);

  const ticketToObj = (r) => ({
    id: r.id,
    ...parseJson(r.data, {}),
    creatorId: r.creator_id,
    ...(r.creator_username != null ? { creatorUsername: r.creator_username } : {}),
    ...(r.creator_role != null ? { creatorRole: r.creator_role } : {}),
    ...(r.assignee_id != null ? { assigneeId: r.assignee_id } : {}),
    ...(r.assignee_username != null ? { assigneeUsername: r.assignee_username } : {}),
    status: r.status,
    ...(r.priority != null ? { priority: r.priority } : {}),
    ...(r.level != null ? { level: r.level } : {}),
    commentCount: r.comment_count,
    ...(r.title != null ? { title: r.title } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at,
    closedAt: r.closed_at,
  });
  const commentToObj = (r) => ({
    id: r.id,
    ticketId: r.ticket_id,
    ...(r.author_id != null ? { authorId: r.author_id } : {}),
    ...(r.author_username != null ? { authorUsername: r.author_username } : {}),
    ...(r.author_role != null ? { authorRole: r.author_role } : {}),
    ...(r.content != null ? { content: r.content } : {}),
    attachments: parseJson(r.attachments, []),
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
  });

  // GET /tickets — liste filtrée par rôle (JWT). Tri created_at desc (iso Firestore).
  router.get('/tickets', requireAuth, wrap(async (req, res) => {
    if (ADMIN_TICKET_ROLES.has(req.user.role)) {
      const [rows] = await q('SELECT * FROM tickets ORDER BY created_at DESC');
      return res.json(rows.map(ticketToObj));
    }
    // cq_ia (ou tout rôle non-admin) : seulement ses tickets. creator_id = uid || username.
    const ids = [req.user.uid, req.user.username].filter(Boolean);
    if (!ids.length) return res.json([]);
    const [rows] = await q(
      `SELECT * FROM tickets WHERE creator_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`, ids);
    res.json(rows.map(ticketToObj));
  }));

  // POST /tickets — createTicket. status='open', comment_count=0, horloge serveur.
  router.post('/tickets', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const id = genId();
    const now = Date.now();
    const v = (k) => (k in b && b[k] !== undefined ? b[k] : null);
    await q(
      `INSERT INTO tickets (id, creator_id, creator_username, creator_role, assignee_id, assignee_username,
         status, priority, level, comment_count, title, created_at, updated_at, resolved_at, closed_at, data)
       VALUES (?,?,?,?,?,?,'open',?,?,0,?,?,?,NULL,NULL,?)`,
      [id, b.creatorId || req.user.uid || req.user.username, v('creatorUsername'), v('creatorRole'),
       v('assigneeId'), v('assigneeUsername'), v('priority'), v('level'), v('title'),
       now, now, asJson(omit(b, TICKET_DATA_SKIP))]);
    res.json({ id });
  }));

  // PUT /tickets/:id — updateTicketDoc. Chaque champ → colonne connue sinon `data`
  // (fusion). updated_at serveur ; no-op silencieux si le ticket n'existe pas.
  router.put('/tickets/:id', requireAuth, wrap(async (req, res) => {
    const updates = req.body || {};
    const [rows] = await q('SELECT data FROM tickets WHERE id=?', [req.params.id]);
    if (!rows.length) return res.json({ ok: true }); // updateDoc n'existe pas → no-op
    const sets = ['updated_at=?'];
    const args = [Date.now()];
    const dataUpd = {};
    for (const [k, val] of Object.entries(updates)) {
      if (TICKET_COL[k]) { sets.push(`${TICKET_COL[k]}=?`); args.push(val); }
      else dataUpd[k] = val;
    }
    if (Object.keys(dataUpd).length) {
      sets.push('data=?'); args.push(asJson({ ...parseJson(rows[0].data, {}), ...dataUpd }));
    }
    args.push(req.params.id);
    await q(`UPDATE tickets SET ${sets.join(', ')} WHERE id=?`, args);
    res.json({ ok: true });
  }));

  // DELETE /tickets/:id — supprime le ticket (iso Firestore : les commentaires,
  // collection séparée, ne sont pas cascadés ; getComments les filtre par ticketId).
  router.delete('/tickets/:id', requireAuth, wrap(async (req, res) => {
    await q('DELETE FROM tickets WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  }));

  // GET /tickets/:id/comments — getComments, tri created_at asc.
  router.get('/tickets/:id/comments', requireAuth, wrap(async (req, res) => {
    const [rows] = await q('SELECT * FROM ticket_comments WHERE ticket_id=? ORDER BY created_at ASC', [req.params.id]);
    res.json(rows.map(commentToObj));
  }));

  // POST /tickets/:id/comments — addComment : INSERT commentaire + increment ATOMIQUE
  // comment_count (+ maj statut optionnelle) en une transaction (= addDoc+updateDoc
  // parallèles côté Firestore, mais sans race sur le compteur).
  router.post('/tickets/:id/comments', requireAuth, wrap(async (req, res) => {
    const ticketId = req.params.id;
    const { comment = {}, statusUpdate = {} } = req.body || {};
    const id = genId();
    const now = Date.now();
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO ticket_comments (id, ticket_id, author_id, author_username, author_role, content, attachments, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        [id, ticketId, comment.authorId ?? null, comment.authorUsername ?? null, comment.authorRole ?? null,
         comment.content ?? null, asJson(comment.attachments || []), now]);
      const sets = ['comment_count=comment_count+1', 'updated_at=?'];
      const args = [now];
      const dataUpd = {};
      for (const [k, val] of Object.entries(statusUpdate || {})) {
        if (TICKET_COL[k]) { sets.push(`${TICKET_COL[k]}=?`); args.push(val); }
        else dataUpd[k] = val;
      }
      if (Object.keys(dataUpd).length) {
        const [tr] = await conn.query('SELECT data FROM tickets WHERE id=?', [ticketId]);
        sets.push('data=?'); args.push(asJson({ ...(tr.length ? parseJson(tr[0].data, {}) : {}), ...dataUpd }));
      }
      args.push(ticketId);
      await conn.query(`UPDATE tickets SET ${sets.join(', ')} WHERE id=?`, args);
      await conn.commit();
      res.json({ id });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }));

  // PUT /ticket-comments/:commentId/attachments — updateCommentAttachments.
  router.put('/ticket-comments/:commentId/attachments', requireAuth, wrap(async (req, res) => {
    await q('UPDATE ticket_comments SET attachments=? WHERE id=?',
      [asJson((req.body && req.body.attachments) || []), req.params.commentId]);
    res.json({ ok: true });
  }));

  // ── notifications ─────────────────────────────────────────────────────────────
  // `read` (mot réservé) → colonne is_read, remappée en `read`. Chaque membre lit
  // SES notifications (to_user_id ∈ {uid, username}). Création permissive (règle
  // répliquée : pas de vérif toUserId). GET renvoyé via res.json → ETag/304 auto
  // (Express) pour le polling.
  const notifToObj = (r) => ({
    id: r.id,
    ...parseJson(r.data, {}),
    toUserId: r.to_user_id,
    ...(r.type != null ? { type: r.type } : {}),
    ...(r.message != null ? { message: r.message } : {}),
    read: !!r.is_read,
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
  });
  const NOTIF_DATA_SKIP = ['id', 'toUserId', 'type', 'message', 'read', 'createdAt'];
  const myIds = (req) => [req.user.uid, req.user.username].filter(Boolean);

  router.get('/notifications', requireAuth, wrap(async (req, res) => {
    const ids = myIds(req);
    if (!ids.length) return res.json([]);
    const [rows] = await q(
      `SELECT * FROM notifications WHERE to_user_id IN (${ids.map(() => '?').join(',')})
       ORDER BY created_at DESC LIMIT 50`, ids);
    res.json(rows.map(notifToObj));
  }));
  router.post('/notifications', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const id = genId();
    await q(
      `INSERT INTO notifications (id, to_user_id, type, message, is_read, created_at, data) VALUES (?,?,?,?,0,?,?)`,
      [id, b.toUserId != null ? String(b.toUserId) : '', b.type ?? null, b.message ?? null,
       Date.now(), asJson(omit(b, NOTIF_DATA_SKIP))]);
    res.json({ id });
  }));
  router.put('/notifications/:id/read', requireAuth, wrap(async (req, res) => {
    await q('UPDATE notifications SET is_read=1 WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  }));
  router.put('/notifications/read-all', requireAuth, wrap(async (req, res) => {
    const ids = myIds(req);
    if (ids.length) await q(
      `UPDATE notifications SET is_read=1 WHERE is_read=0 AND to_user_id IN (${ids.map(() => '?').join(',')})`, ids);
    res.json({ ok: true });
  }));

  // ── pending (file « MAJ en attente », partagée) ───────────────────────────────
  // savePendingList = FULL-REPLACE debouncé (comme Firestore) : supprime les items
  // disparus, upsert le reste. Les items arrivent DÉJÀ allégés (slimPendingItem
  // côté client). GET trié (added_at||created_at) desc + ETag/304 auto pour le poll.
  const pendingToObj = (r) => ({
    id: r.id,
    ...parseJson(r.data, {}),
    ...(r.status != null ? { status: r.status } : {}),
    ...(r.assignee_id != null ? { assigneeId: r.assignee_id } : {}),
    ...(r.priority != null ? { priority: r.priority } : {}),
    ...(r.title != null ? { title: r.title } : {}),
    ...(r.url != null ? { url: r.url } : {}),
    ...(r.added_at != null ? { addedAt: r.added_at } : {}),
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
  });
  const PENDING_DATA_SKIP = ['id', 'status', 'assigneeId', 'priority', 'title', 'url', 'addedAt', 'createdAt'];

  router.get('/pending', requireAuth, wrap(async (_req, res) => {
    const [rows] = await q('SELECT * FROM pending ORDER BY COALESCE(added_at, created_at) DESC');
    res.json(rows.map(pendingToObj));
  }));
  router.put('/pending', requireAuth, wrap(async (req, res) => {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      const keep = items.map((i) => String(i.id));
      if (keep.length) {
        await conn.query(`DELETE FROM pending WHERE id NOT IN (${keep.map(() => '?').join(',')})`, keep);
      } else {
        await conn.query('DELETE FROM pending');
      }
      for (const item of items) {
        const addedAt = item.addedAt || item.createdAt || Date.now();
        await conn.query(
          `INSERT INTO pending (id, status, assignee_id, priority, title, url, added_at, created_at, data)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON DUPLICATE KEY UPDATE status=VALUES(status), assignee_id=VALUES(assignee_id), priority=VALUES(priority),
             title=VALUES(title), url=VALUES(url), added_at=VALUES(added_at), created_at=VALUES(created_at), data=VALUES(data)`,
          [String(item.id), item.status ?? null, item.assigneeId ?? null, item.priority ?? null,
           item.title ?? null, item.url ?? null, addedAt, item.createdAt ?? null, asJson(omit(item, PENDING_DATA_SKIP))]);
      }
      await conn.commit();
      res.json({ ok: true });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }));

  // ── batches (chantier MAJ en masse via GSheet, Phase 2 — modèle de données) ───
  // Un batch = un lancement (GSheet ou manuel) regroupant plusieurs `batch_items`.
  // CRUD simple ici ; l'orchestration (traiter les items un par un, appeler le
  // runner headless) vit dans une phase ultérieure — ce fichier ne fait QUE
  // persister l'état, jamais exécuter de pipeline lui-même.
  const batchToObj = (r) => ({
    id: r.id,
    source: r.source,
    status: r.status,
    launchedBy: r.launched_by,
    launchedByName: r.launched_by_name,
    launchedAt: r.launched_at,
    ...(r.completed_at != null ? { completedAt: r.completed_at } : {}),
    rowCount: r.row_count,
    completedCount: r.completed_count,
    errorCount: r.error_count,
    ...(r.total_cost_usd != null ? { totalCostUsd: r.total_cost_usd } : {}),
    ...(r.total_duration_ms != null ? { totalDurationMs: r.total_duration_ms } : {}),
    ...parseJson(r.data, {}),
  });
  const batchItemToObj = (r) => ({
    id: r.id,
    batchId: r.batch_id,
    rowRef: r.row_ref,
    site: r.site,
    articleUrl: r.article_url,
    targetKeyword: r.target_keyword,
    majType: r.maj_type,
    consigne: r.consigne,
    status: r.status,
    articleId: r.article_id,
    errorMessage: r.error_message,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    // Présentes seulement après la migration alter-add-batch-item-retry.sql
    // (colonnes nullable/à défaut 0) -- `!= null` pour ne jamais écrire
    // `retryCount: undefined` avant son application en base.
    ...(r.retry_count != null ? { retryCount: r.retry_count } : {}),
    ...(r.requeued_at != null ? { requeuedAt: r.requeued_at } : {}),
    ...(r.cost_usd != null ? { costUsd: r.cost_usd } : {}),
    ...(r.input_tokens != null ? { inputTokens: r.input_tokens } : {}),
    ...(r.output_tokens != null ? { outputTokens: r.output_tokens } : {}),
    // `article_title` ne vient QUE d'un LEFT JOIN articles (voir GET /batch-items
    // ci-dessous) -- absent des appels qui ne le sélectionnent pas (GET
    // /batches/:id, qui lit batch_items seule, sans ce JOIN). D'où le
    // `!= null` : ne jamais écrire `articleTitle: undefined` qui casserait
    // silencieusement un export qui s'attend à la clé absente plutôt qu'à
    // une valeur vide.
    ...(r.article_title != null ? { articleTitle: r.article_title } : {}),
  });

  // GET /batches?limit=20&search=... — liste des batches, plus récents
  // d'abord (supervision). `search` (titre d'article généré, mot-clé cible ou
  // URL, mêmes trois colonnes que /batch-items) sélectionne les LOTS qui
  // contiennent AU MOINS UN item correspondant -- la recherche porte sur les
  // items (un batch lui-même n'a ni titre ni URL), remontée au niveau du lot
  // pour rester cohérente avec l'écran (Historique des lots), qui affiche des
  // lots et charge leurs items au clic. `search` retire aussi le plafond
  // `limit` par défaut (20, pensé pour "les derniers lots") au profit d'un
  // plafond plus large : chercher un titre précis n'a pas de raison de se
  // limiter aux 20 lots les plus récents.
  router.get('/batches', requireAuth, wrap(async (req, res) => {
    const search = String(req.query.search || '').trim();
    if (search) {
      const like = `%${search}%`;
      const [rows] = await q(
        `SELECT DISTINCT b.*
           FROM batches b
           JOIN batch_items bi ON bi.batch_id = b.id
           LEFT JOIN articles a ON a.id = bi.article_id
          WHERE a.title LIKE ? OR bi.target_keyword LIKE ? OR bi.article_url LIKE ?
          ORDER BY b.launched_at DESC
          LIMIT 100`,
        [like, like, like],
      );
      return res.json(rows.map(batchToObj));
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const [rows] = await q('SELECT * FROM batches ORDER BY launched_at DESC LIMIT ?', [limit]);
    res.json(rows.map(batchToObj));
  }));

  // GET /batches/:id — un batch avec le détail de ses items.
  router.get('/batches/:id', requireAuth, wrap(async (req, res) => {
    const [rows] = await q('SELECT * FROM batches WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Batch introuvable' });
    const [items] = await q('SELECT * FROM batch_items WHERE batch_id=? ORDER BY id', [req.params.id]);
    res.json({ ...batchToObj(rows[0]), items: items.map(batchItemToObj) });
  }));

  // POST /batches — crée un batch ET ses items en une transaction (soit tout,
  // soit rien : un batch à moitié écrit laisserait des lignes orphelines que
  // rien ne relancerait jamais).
  router.post('/batches', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) return res.status(400).json({ error: 'items (array non vide) requis' });
    const id = genId();
    const now = Date.now();
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      // launched_by / launched_by_name viennent du JWT, jamais du corps de la
      // requête : sinon n'importe quel lancement pourrait s'attribuer à
      // quelqu'un d'autre (attribution fausse, comme /run-article-pipeline).
      await conn.query(
        `INSERT INTO batches (id, source, status, launched_by, launched_by_name, launched_at, row_count, data)
         VALUES (?,?,?,?,?,?,?,?)`,
        [id, b.source || 'manual', 'pending', req.user.uid || null, req.user.username || null,
         now, items.length, asJson(omit(b, ['items', 'source', 'launchedBy', 'launchedByName']))]);
      for (const item of items) {
        await conn.query(
          `INSERT INTO batch_items (id, batch_id, row_ref, site, article_url, target_keyword, maj_type, consigne, status)
           VALUES (?,?,?,?,?,?,?,?, 'en_attente')`,
          [genId(), id, item.rowRef ?? null, item.site ?? null, item.articleUrl ?? null,
           item.targetKeyword ?? null, item.majType ?? null, item.consigne ?? null]);
      }
      await conn.commit();
      res.json({ id });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }));

  // PUT /batches/:id/items/:itemId — mise à jour d'UN item. Recalcule les
  // compteurs du batch parent et le fait passer à 'done' quand tous les items
  // sont dans un état terminal — jamais l'inverse. Logique partagée avec
  // l'orchestrateur, qui l'appelle désormais directement (sans passer par
  // HTTP) : voir src/server/batchItemStore.js.
  router.put('/batches/:id/items/:itemId', requireAuth, wrap(async (req, res) => {
    const { id, itemId } = req.params;
    const r = await updateBatchItem(getPool(), id, itemId, req.body || {});
    if (r.notFound) return res.status(404).json({ error: 'Item introuvable' });
    res.json({ ok: true, batchStatus: r.batchStatus, shouldNotify: r.shouldNotify });
  }));

  // POST /batches/:id/items/:itemId/requeue — un SEUL réessai automatique
  // après échec (décision Andrianina, 28 septembre 2026), avant erreur
  // définitive. Route DÉDIÉE plutôt qu'un PUT .../items/:itemId de plus :
  // ce dernier écrit chaque colonne via COALESCE(?, colonne) (voir juste
  // au-dessus) -- un NULL explicite n'y vide JAMAIS started_at/completed_at,
  // il les laisse tels quels. Remettre un item en file a besoin de l'inverse :
  // vider ces deux colonnes pour de vrai, sans quoi l'item réapparaîtrait
  // 'en_attente' mais encore marqué "démarré" à son ancienne heure.
  //
  // `retry_count` (0 -> 1 ici) est ce qui empêche une 3e tentative :
  // batchOrchestrator.js n'appelle cette route que si `retry_count` valait 0
  // au moment de l'échec, jamais au-delà. `requeued_at` fait passer l'item À
  // LA FIN de la file : `id` (UUID aléatoire) ne représente aucun ordre
  // d'arrivée, donc claimNext trie sur
  // `(requeued_at IS NOT NULL), requeued_at, id` -- tout item jamais
  // réessayé passe avant tout item réessayé, quel que soit son id.
  //
  // Ne touche NI compteurs (completed_count/error_count) NI statut du batch
  // parent : un item requeue N'EST PAS un état terminal, le batch reste
  // 'running' tel quel -- pas de risque de déclencher l'email de fin de lot
  // en avance (cette route ne réclame jamais `email_sent`).
  router.post('/batches/:id/items/:itemId/requeue', requireAuth, wrap(async (req, res) => {
    const { id, itemId } = req.params;
    const { errorMessage } = req.body || {};
    // Même requête que l'orchestrateur (src/server/batchItemStore.js).
    const requeued = await requeueBatchItem(getPool(), id, itemId, errorMessage);
    if (!requeued) {
      return res.status(409).json({ error: "Item introuvable, ou déjà réessayé une fois (retry_count != 0) -- pas de 2e remise en file." });
    }
    res.json({ ok: true });
  }));

  // GET /batch-items?from=&to=&scope=mine|all — "Mes MAJ" (tableau de bord
  // personnel) : les articles déjà traités via MAJ en lot, tous batches
  // confondus, avec coût/durée/statut de publication. Distinct de
  // GET /batches/:id, qui ne détaille qu'UN seul lot à la fois.
  //
  // Un cq_ia est TOUJOURS forcé sur ses propres lots (launched_by), quel que
  // soit ce qui est envoyé en paramètre -- jamais une restriction de
  // sécurité laissée à la confiance du client. Les autres rôles voient tout
  // par défaut (même file partagée qu'avant sur l'ancien écran MAJ en
  // attente), et peuvent eux-mêmes demander "mine" s'ils le souhaitent.
  //
  // published_at vient d'une sous-requête, pas d'un LEFT JOIN direct :
  // article_time est une table (article_id, user_id) -- un JOIN direct
  // dupliquerait la ligne si plusieurs utilisateurs ont un enregistrement
  // pour le même article.
  router.get('/batch-items', requireAuth, wrap(async (req, res) => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    // `search` (jamais `q` -- déjà pris par le helper de requête SQL ci-dessus)
    // cherche par TITRE (celui de l'article une fois généré, `articles.title`,
    // via LEFT JOIN sur article_id) ou par MOT-CLÉ/URL (bi.target_keyword,
    // bi.article_url) -- ce sont les trois colonnes qui identifient une MAJ
    // pour un humain sur cet écran. Une recherche ACTIVE ignore volontairement
    // la période (from/to) : chercher un titre/une URL précis n'a pas de sens
    // borné à 30 jours glissants -- c'est justement pour retrouver une MAJ
    // qu'on ne sait plus situer dans le temps. Sans recherche, comportement
    // inchangé (fenêtre de date comme avant).
    const search = String(req.query.search || '').trim();
    const to = parseInt(req.query.to, 10) || Date.now();
    const from = parseInt(req.query.from, 10) || (to - 30 * DAY_MS);

    const wantsMine = req.user.role === 'cq_ia' || req.query.scope === 'mine';
    const conditions = [];
    const params = [];
    if (search) {
      const like = `%${search}%`;
      conditions.push('(a.title LIKE ? OR bi.target_keyword LIKE ? OR bi.article_url LIKE ?)');
      params.push(like, like, like);
    } else {
      conditions.push('b.launched_at >= ? AND b.launched_at <= ?');
      params.push(from, to);
    }
    if (wantsMine) {
      conditions.push('b.launched_by = ?');
      params.push(req.user.uid);
    }
    const whereSql = `WHERE ${conditions.join(' AND ')}`;
    // Une recherche texte peut remonter des années de MAJ -- plafond de bon
    // sens (l'écran affiche par pages de 20, personne ne fait défiler 300
    // lignes) plutôt qu'un aller-retour DB potentiellement énorme et sans
    // rapport avec ce que la période bornait déjà implicitement avant.
    const limitSql = search ? 'LIMIT 300' : '';

    const [rows] = await q(
      `SELECT bi.*, b.launched_by, b.launched_by_name, b.launched_at, a.title AS article_title,
              (SELECT MAX(at.published_at) FROM article_time at WHERE at.article_id = bi.article_id) AS published_at
         FROM batch_items bi
         JOIN batches b ON b.id = bi.batch_id
         LEFT JOIN articles a ON a.id = bi.article_id
        ${whereSql}
        ORDER BY COALESCE(bi.completed_at, bi.started_at, b.launched_at) DESC
        ${limitSql}`,
      params,
    );
    res.json(rows.map((r) => ({
      ...batchItemToObj(r),
      launchedBy: r.launched_by,
      launchedByName: r.launched_by_name,
      launchedAt: r.launched_at,
      publishedAt: r.published_at,
    })));
  }));

  // ── gsheet_staged_items (synchronisation automatique du Google Sheet) ────────
  // Une ligne détectée par le cron (src/server/googleSheetSync.js) atterrit ici
  // en status 'nouveau' -- JAMAIS transformée en batch toute seule (décision
  // Andrianina, août 2026). "Lancer" (écran /lots) crée un batch normal (même
  // schéma que POST /batches ci-dessus) et marque les lignes reprises 'lance'
  // avec leur batch_id ; "Ignorer" les écarte sans jamais les supprimer --
  // trace de ce qui a été vu et volontairement écarté.
  const stagedItemToObj = (r) => ({
    id: r.id,
    spreadsheetId: r.spreadsheet_id,
    rowRef: r.row_ref,
    site: r.site,
    articleUrl: r.article_url,
    targetKeyword: r.target_keyword,
    majType: r.maj_type,
    consigne: r.consigne,
    assignedTo: r.assigned_to,
    status: r.status,
    batchId: r.batch_id,
    detectedAt: r.detected_at,
  });

  // GET /gsheet-staged?status=nouveau — lignes détectées non encore traitées.
  router.get('/gsheet-staged', requireAuth, wrap(async (req, res) => {
    const status = req.query.status || 'nouveau';
    const [rows] = await q('SELECT * FROM gsheet_staged_items WHERE status=? ORDER BY detected_at DESC', [status]);
    res.json(rows.map(stagedItemToObj));
  }));

  // POST /gsheet-staged/launch { ids: [...] } — crée un batch à partir des
  // lignes choisies et les marque 'lance' avec le batch_id, en une seule
  // transaction (soit tout, soit rien -- même règle que POST /batches).
  router.post('/gsheet-staged/launch', requireAuth, wrap(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (!ids.length) return res.status(400).json({ error: 'ids (array non vide) requis' });
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      const [staged] = await conn.query(
        `SELECT * FROM gsheet_staged_items WHERE id IN (${ids.map(() => '?').join(',')}) AND status='nouveau' FOR UPDATE`,
        ids);
      if (!staged.length) {
        await conn.rollback();
        return res.status(404).json({ error: 'Aucune ligne en attente correspondante -- déjà lancée ou ignorée ?' });
      }

      const batchId = genId();
      const now = Date.now();
      await conn.query(
        `INSERT INTO batches (id, source, status, launched_by, launched_by_name, launched_at, row_count, data)
         VALUES (?,?,?,?,?,?,?,?)`,
        [batchId, 'gsheet', 'pending', req.user.uid || null, req.user.username || null, now, staged.length, asJson({})]);
      for (const item of staged) {
        await conn.query(
          `INSERT INTO batch_items (id, batch_id, row_ref, site, article_url, target_keyword, maj_type, consigne, status)
           VALUES (?,?,?,?,?,?,?,?, 'en_attente')`,
          [genId(), batchId, item.row_ref, item.site, item.article_url, item.target_keyword, item.maj_type, item.consigne]);
      }
      await conn.query(
        `UPDATE gsheet_staged_items SET status='lance', batch_id=?, updated_at=? WHERE id IN (${staged.map(() => '?').join(',')})`,
        [batchId, now, ...staged.map((s) => s.id)]);
      await conn.commit();
      res.json({ batchId, launchedCount: staged.length });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }));

  // POST /gsheet-staged/:id/ignore — écarte une ligne sans jamais la supprimer.
  router.post('/gsheet-staged/:id/ignore', requireAuth, wrap(async (req, res) => {
    const [result] = await q(
      `UPDATE gsheet_staged_items SET status='ignore', updated_at=? WHERE id=? AND status='nouveau'`,
      [Date.now(), req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Ligne introuvable ou déjà traitée' });
    res.json({ ok: true });
  }));

  // GET /articles/:id/lock — état courant du verrou (ou null) pour watchEditLock
  // (polling ~5 s). Renvoie le verrou BRUT ; la péremption est jugée côté client
  // (isLockActive), comme sous Firestore. ETag/304 auto.
  router.get('/articles/:id/lock', requireAuth, wrap(async (req, res) => {
    const [rows] = await q('SELECT * FROM article_editing_locks WHERE article_id=?', [req.params.id]);
    res.json(rows.length ? lockToObj(rows[0]) : null);
  }));

  // ── activité (tracking invisible) + temps par article ─────────────────────────
  // ⚠ date (YYYY-MM-DD) et hour = HEURE LOCALE utilisateur, fournies par le client
  // et JAMAIS recalculées serveur (fuseau équipe ≠ serveur EU). Les autres
  // horodatages (last_activity_at, published_at…) = horloge serveur. Écriture :
  // chaque membre n'écrit QUE sa propre activité (userId == req.user.uid, iso règle
  // Firestore create/update). Lecture tableaux de bord : range/user = super_admin|
  // manager (isAdmin) ; article-time = super_admin.
  const ACTIVITY_READ = requireRole('super_admin', 'manager');
  const ARTICLE_TIME_READ = requireRole('super_admin');
  const ACTIVITY_ACTION_COL = {
    articlesUpdated: 'actions_articles_updated', ticketsCreated: 'actions_tickets_created',
    ticketsCommented: 'actions_tickets_commented', ticketsResolved: 'actions_tickets_resolved',
  };
  // N'autorise l'écriture d'activité QUE pour soi-même (règle resource.userId==uid).
  const ownActivity = (req, res, next) => {
    const uid = req.user.uid;
    const bodyUid = req.body && req.body.userId;
    if (!uid || !bodyUid || bodyUid !== uid) {
      return res.status(403).json({ error: 'Activité : écriture limitée à soi-même' });
    }
    next();
  };

  // Assemble les sessions (forme Firestore) depuis la table + ses tables filles.
  const buildSessions = (sessRows, hourlyRows, connRows, pauseRows, closeRows) => {
    const by = () => new Map();
    const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
    const H = by(), C = by(), P = by(), Cl = by();
    const key = (r) => r.user_id + '|' + r.date;
    for (const r of hourlyRows) push(H, key(r), r);
    for (const r of connRows) push(C, key(r), r);
    for (const r of pauseRows) push(P, key(r), r);
    for (const r of closeRows) push(Cl, key(r), r);
    return sessRows.map((r) => {
      const k = key(r);
      const hourly = {};
      for (const h of (H.get(k) || [])) hourly[String(h.hour)] = h.activity_count;
      return {
        id: `${r.user_id}_${r.date}`,
        userId: r.user_id,
        date: r.date,
        ...(r.user_role != null ? { userRole: r.user_role } : {}),
        ...(r.user_name != null ? { userName: r.user_name } : {}),
        firstActivityAt: r.first_activity_at,
        lastActivityAt: r.last_activity_at,
        totalActiveMinutes: r.total_active_minutes,
        actions: {
          articlesUpdated: r.actions_articles_updated,
          ticketsCreated: r.actions_tickets_created,
          ticketsCommented: r.actions_tickets_commented,
          ticketsResolved: r.actions_tickets_resolved,
          total: r.actions_total,
        },
        hourlyActivity: hourly,
        connections: (C.get(k) || []).map((c) => ({ at: c.connected_at })),
        pauses: (P.get(k) || []).map((p) => ({ start: p.pause_start, end: p.pause_end })),
        closes: (Cl.get(k) || []).map((c) => c.close_time),
      };
    });
  };

  // POST /activity/session — saveActivitySession. Création complète si absente ;
  // sinon MAJ last_activity_at seulement (first_activity_at + totaux figés). Ajoute
  // la connexion {at:firstActivityAt} en dédupliquant (= arrayUnion).
  router.post('/activity/session', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    await q(
      `INSERT INTO activity_sessions (user_id, date, user_role, user_name, first_activity_at, last_activity_at,
         total_active_minutes, actions_articles_updated, actions_tickets_created, actions_tickets_commented,
         actions_tickets_resolved, actions_total)
       VALUES (?,?,?,?,?,?,0,0,0,0,0,0)
       ON DUPLICATE KEY UPDATE last_activity_at=VALUES(last_activity_at)`,
      [b.userId, b.date, b.userRole ?? null, b.userName ?? null, b.firstActivityAt ?? null, b.lastActivityAt ?? null]);
    if (b.firstActivityAt != null) {
      await q(
        `INSERT INTO activity_connections (user_id, date, connected_at)
         SELECT ?,?,? FROM DUAL WHERE NOT EXISTS
           (SELECT 1 FROM activity_connections WHERE user_id=? AND date=? AND connected_at=?)`,
        [b.userId, b.date, b.firstActivityAt, b.userId, b.date, b.firstActivityAt]);
    }
    res.json({ ok: true });
  }));

  // POST /activity/heartbeat — +2 min actives + hourly[hour]+1 (heure locale).
  router.post('/activity/heartbeat', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    await q('UPDATE activity_sessions SET last_activity_at=?, total_active_minutes=total_active_minutes+2 WHERE user_id=? AND date=?',
      [Date.now(), b.userId, b.date]);
    const hn = Number(b.hour);
    if (Number.isInteger(hn) && hn >= 0 && hn <= 23) {
      await q(`INSERT INTO activity_hourly (user_id, date, hour, activity_count) VALUES (?,?,?,1)
               ON DUPLICATE KEY UPDATE activity_count=activity_count+1`, [b.userId, b.date, hn]);
    }
    res.json({ ok: true });
  }));

  // POST /activity/pause — append pause {start,end} (dédupe = arrayUnion).
  router.post('/activity/pause', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    const p = b.pause || {};
    if (p.start != null && p.end != null) {
      await q(
        `INSERT INTO activity_pauses (user_id, date, pause_start, pause_end)
         SELECT ?,?,?,? FROM DUAL WHERE NOT EXISTS
           (SELECT 1 FROM activity_pauses WHERE user_id=? AND date=? AND pause_start=? AND pause_end=?)`,
        [b.userId, b.date, p.start, p.end, b.userId, b.date, p.start, p.end]);
    }
    res.json({ ok: true });
  }));

  // POST /activity/close — append close_time (dédupe = arrayUnion).
  router.post('/activity/close', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    if (b.closeTime != null) {
      await q(
        `INSERT INTO activity_closes (user_id, date, close_time)
         SELECT ?,?,? FROM DUAL WHERE NOT EXISTS
           (SELECT 1 FROM activity_closes WHERE user_id=? AND date=? AND close_time=?)`,
        [b.userId, b.date, b.closeTime, b.userId, b.date, b.closeTime]);
    }
    res.json({ ok: true });
  }));

  // POST /activity/action — increment d'une action métier + total (horloge serveur).
  router.post('/activity/action', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    const col = ACTIVITY_ACTION_COL[b.actionType]; // colonne issue d'un whitelist (pas d'injection)
    if (!col) return res.json({ ok: true });
    await q(`UPDATE activity_sessions SET ${col}=${col}+1, actions_total=actions_total+1, last_activity_at=? WHERE user_id=? AND date=?`,
      [Date.now(), b.userId, b.date]);
    res.json({ ok: true });
  }));

  // GET /activity/sessions?start&end — getActivitySessionsRange (super_admin|manager).
  router.get('/activity/sessions', requireAuth, ACTIVITY_READ, wrap(async (req, res) => {
    const start = String(req.query.start || '');
    const end = String(req.query.end || '');
    const [sess] = await q('SELECT * FROM activity_sessions WHERE date>=? AND date<=?', [start, end]);
    if (!sess.length) return res.json([]);
    const [h] = await q('SELECT * FROM activity_hourly WHERE date>=? AND date<=?', [start, end]);
    const [c] = await q('SELECT * FROM activity_connections WHERE date>=? AND date<=?', [start, end]);
    const [p] = await q('SELECT * FROM activity_pauses WHERE date>=? AND date<=?', [start, end]);
    const [cl] = await q('SELECT * FROM activity_closes WHERE date>=? AND date<=?', [start, end]);
    res.json(buildSessions(sess, h, c, p, cl));
  }));

  // GET /activity/sessions/user?userId&days — getUserActivitySessions (isAdmin).
  router.get('/activity/sessions/user', requireAuth, ACTIVITY_READ, wrap(async (req, res) => {
    const userId = String(req.query.userId || '');
    let days = parseInt(req.query.days, 10);
    if (!Number.isFinite(days) || days <= 0) days = 7;
    if (days > 366) days = 366;
    const [sess] = await q('SELECT * FROM activity_sessions WHERE user_id=? ORDER BY date DESC LIMIT ?', [userId, days]);
    if (!sess.length) return res.json([]);
    const dates = sess.map((s) => s.date);
    const inC = dates.map(() => '?').join(',');
    const [h] = await q(`SELECT * FROM activity_hourly WHERE user_id=? AND date IN (${inC})`, [userId, ...dates]);
    const [c] = await q(`SELECT * FROM activity_connections WHERE user_id=? AND date IN (${inC})`, [userId, ...dates]);
    const [p] = await q(`SELECT * FROM activity_pauses WHERE user_id=? AND date IN (${inC})`, [userId, ...dates]);
    const [cl] = await q(`SELECT * FROM activity_closes WHERE user_id=? AND date IN (${inC})`, [userId, ...dates]);
    res.json(buildSessions(sess, h, c, p, cl));
  }));

  // ── article_time (temps actif par article × éditeur) ──────────────────────────
  const articleTimeToObj = (r) => ({
    id: `${r.article_id}_${r.user_id}`,
    articleId: r.article_id,
    userId: r.user_id,
    ...(r.user_name != null ? { userName: r.user_name } : {}),
    ...(r.user_role != null ? { userRole: r.user_role } : {}),
    ...(r.title != null ? { title: r.title } : {}),
    ...(r.url != null ? { url: r.url } : {}),
    totalActiveMinutes: r.total_active_minutes,
    startedAt: r.started_at,
    lastActivityAt: r.last_activity_at,
    publishedAt: r.published_at,
  });

  // POST /article-time/ensure — crée le doc (startedAt figé) sinon MAJ métas +
  // last_activity_at. Ne met à jour une méta que si fournie non vide (iso).
  router.post('/article-time/ensure', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.articleId || !b.userId) return res.json({ ok: true });
    const now = Date.now();
    await q(
      `INSERT INTO article_time (article_id, user_id, user_name, user_role, title, url,
         total_active_minutes, started_at, last_activity_at, published_at)
       VALUES (?,?,?,?,?,?,0,?,?,NULL)
       ON DUPLICATE KEY UPDATE last_activity_at=VALUES(last_activity_at),
         user_name=IF(VALUES(user_name)<>'', VALUES(user_name), user_name),
         user_role=IF(VALUES(user_role)<>'', VALUES(user_role), user_role),
         title=IF(VALUES(title)<>'', VALUES(title), title),
         url=IF(VALUES(url)<>'', VALUES(url), url)`,
      [b.articleId, b.userId, b.userName || '', b.userRole || '', b.title || '', b.url || '', now, now]);
    res.json({ ok: true });
  }));

  // POST /article-time/record — crédite `minutes` (increment atomique).
  router.post('/article-time/record', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    const m = Number(b.minutes);
    if (!b.articleId || !b.userId || !(m > 0)) return res.json({ ok: true });
    await q('UPDATE article_time SET total_active_minutes=total_active_minutes+?, last_activity_at=? WHERE article_id=? AND user_id=?',
      [m, Date.now(), b.articleId, b.userId]);
    res.json({ ok: true });
  }));

  // POST /article-time/published — horodate la publication.
  router.post('/article-time/published', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    if (b.articleId && b.userId) {
      await q('UPDATE article_time SET published_at=? WHERE article_id=? AND user_id=?', [Date.now(), b.articleId, b.userId]);
    }
    res.json({ ok: true });
  }));

  // GET /article-time — getArticleTimeAll (super_admin).
  router.get('/article-time', requireAuth, ARTICLE_TIME_READ, wrap(async (_req, res) => {
    const [rows] = await q('SELECT * FROM article_time');
    res.json(rows.map(articleTimeToObj));
  }));

  // ── relecture_time (temps de RELECTURE — phases 3 Obsolescence + 4 Relecture
  // UNIQUEMENT, jamais l'audit ni la génération — par jour, hors Tonton / avec
  // Tonton) ──────────────────────────────────────────────────────────────────
  // Table INDÉPENDANTE d'article_time (qui reste inchangée, durée globale
  // lancement→publication). `date` = jour LOCAL du rédacteur, même convention
  // qu'activity_sessions (voir commentaire plus haut). Lecture = super_admin,
  // même restriction qu'article-time.
  const relectureTimeToObj = (r) => ({
    id: `${r.article_id}_${r.user_id}_${r.date}`,
    articleId: r.article_id,
    userId: r.user_id,
    date: r.date,
    ...(r.user_name != null ? { userName: r.user_name } : {}),
    ...(r.user_role != null ? { userRole: r.user_role } : {}),
    ...(r.title != null ? { title: r.title } : {}),
    ...(r.url != null ? { url: r.url } : {}),
    horsTontonSeconds: r.hors_tonton_seconds,
    avecTontonSeconds: r.avec_tonton_seconds,
    startedAt: r.started_at,
    lastActivityAt: r.last_activity_at,
    publishedAt: r.published_at,
  });

  // POST /relecture-time/ensure — crée la ligne (article,user,date) si absente ;
  // n'écrase JAMAIS les compteurs déjà accumulés (même garde qu'article-time/ensure).
  router.post('/relecture-time/ensure', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.articleId || !b.userId || !b.date) return res.json({ ok: true });
    const now = Date.now();
    await q(
      `INSERT INTO relecture_time (article_id, user_id, date, user_name, user_role, title, url,
         hors_tonton_seconds, avec_tonton_seconds, started_at, last_activity_at, published_at)
       VALUES (?,?,?,?,?,?,?,0,0,?,?,NULL)
       ON DUPLICATE KEY UPDATE last_activity_at=VALUES(last_activity_at),
         user_name=IF(VALUES(user_name)<>'', VALUES(user_name), user_name),
         user_role=IF(VALUES(user_role)<>'', VALUES(user_role), user_role),
         title=IF(VALUES(title)<>'', VALUES(title), title),
         url=IF(VALUES(url)<>'', VALUES(url), url)`,
      [b.articleId, b.userId, b.date, b.userName || '', b.userRole || '', b.title || '', b.url || '', now, now]);
    res.json({ ok: true });
  }));

  // POST /relecture-time/record — crédite `seconds` sur LES DEUX compteurs
  // (heartbeat de temps actif normal, hors appel IA).
  router.post('/relecture-time/record', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    const s = Number(b.seconds);
    if (!b.articleId || !b.userId || !b.date || !(s > 0)) return res.json({ ok: true });
    await q(
      `UPDATE relecture_time SET hors_tonton_seconds=hors_tonton_seconds+?,
         avec_tonton_seconds=avec_tonton_seconds+?, last_activity_at=?
       WHERE article_id=? AND user_id=? AND date=?`,
      [s, s, Date.now(), b.articleId, b.userId, b.date]);
    res.json({ ok: true });
  }));

  // POST /relecture-time/record-ai — crédite `seconds` sur avec_tonton_seconds
  // SEUL (durée d'un appel IA déclenché pendant la fenêtre de relecture).
  router.post('/relecture-time/record-ai', requireAuth, ownActivity, wrap(async (req, res) => {
    const b = req.body || {};
    const s = Number(b.seconds);
    if (!b.articleId || !b.userId || !b.date || !(s > 0)) return res.json({ ok: true });
    await q(
      `UPDATE relecture_time SET avec_tonton_seconds=avec_tonton_seconds+?, last_activity_at=?
       WHERE article_id=? AND user_id=? AND date=?`,
      [s, Date.now(), b.articleId, b.userId, b.date]);
    res.json({ ok: true });
  }));

  // GET /relecture-time — getRelectureTimeAll (super_admin).
  router.get('/relecture-time', requireAuth, ARTICLE_TIME_READ, wrap(async (_req, res) => {
    const [rows] = await q('SELECT * FROM relecture_time');
    res.json(rows.map(relectureTimeToObj));
  }));

  // ── users (lecture — getUsers) ────────────────────────────────────────────────
  // Règle Firestore : lecture = tout membre authentifié (bootstrap App.js +
  // résolution des noms d'auteurs). ⚠ password_hash/password_algo JAMAIS renvoyés
  // (SELECT explicite). La gestion des comptes (create/update/delete) + reset + 2FA
  // suivront en lot 7b (restent sur Firebase/fichiers pour l'instant).
  // `profileEmail` (email de contact saisi dans Mon Compte, cf. setProfile dans
  // proxy.js) est délibérément RETIRÉ : c'est une donnée privée du membre, que la
  // liste d'équipe n'a jamais exposée du temps des fichiers profils.
  const userToObj = (r) => ({
    id: r.uid,
    ...omit(parseJson(r.data, {}), ['profileEmail']),
    uid: r.uid,
    username: r.username,
    email: r.email,
    firstName: r.first_name,
    lastName: r.last_name,
    role: r.role,
    status: r.status,
    ...(r.avatar_url != null ? { avatarUrl: r.avatar_url } : {}),
    ...(r.note != null ? { note: r.note } : {}),
    ...(r.created_at != null ? { createdAt: r.created_at } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
  });
  router.get('/users', requireAuth, wrap(async (_req, res) => {
    const [rows] = await q(
      `SELECT uid, username, email, first_name, last_name, role, status, avatar_url, note, created_at, updated_at, data
       FROM users ORDER BY created_at DESC`);
    res.json(rows.map(userToObj));
  }));

  return router;
};
