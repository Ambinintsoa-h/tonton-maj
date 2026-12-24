/**
 * Proxy local ArticleAI
 * Auth : déchiffrement OSCrypt (Chromium/Electron) du token OAuth Claude Desktop
 * → appel direct API Anthropic sans spawner claude.exe
 * Fallback : claude.exe CLI si DPAPI indisponible
 */
const express = require('express');
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const helmet = require('helmet');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const { spawn, execSync } = require('child_process');
const { createDecipheriv } = require('crypto');
const https = require('https');
const { withKnowledgeGuard } = require('./src/server/modelKnowledge');
const fs = require('fs');
const path = require('path');
const os = require('os');
const multer = require('multer');
const FormData = require('form-data');
const { spawnPipeline } = require('./src/server/spawnPipeline');

// ─── Journal récent en mémoire (diagnostic, incident du 01/10/2026) ──────────
// Sans accès SSH, le seul journal du serveur est stderr.log sur n0c -- hors
// de portée depuis l'appli. On garde ici les 500 dernières lignes de console
// (lignes [batch], [pipeline], erreurs...) pour les afficher aux super_admin
// via GET /api/internal/batch-diagnostics. Rien n'est retiré de la sortie
// d'origine : chaque ligne part toujours vers stdout/stderr comme avant.
const PROCESS_STARTED_AT = Date.now();
const RECENT_LOG_MAX = 500;
const recentLogs = [];
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    try {
      const text = args.map((a) => (typeof a === 'string' ? a : (a && a.message) || (() => {
        try { return JSON.stringify(a); } catch { return String(a); }
      })())).join(' ');
      recentLogs.push({ at: Date.now(), level, text: text.slice(0, 2000) });
      if (recentLogs.length > RECENT_LOG_MAX) recentLogs.splice(0, recentLogs.length - RECENT_LOG_MAX);
    } catch { /* le journal de diagnostic ne doit jamais casser un log */ }
    original(...args);
  };
}

// ── Décodeur HTML entities (WordPress renvoie &amp; &#8211; etc.) ─────────────
const decodeHtmlEntities = (str) => {
  if (!str || typeof str !== 'string') return str;
  return str
    .replace(/&#(\d+);/g,        (_, n)   => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi,(_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g,  '&')
    .replace(/&lt;/g,   '<')
    .replace(/&gt;/g,   '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
};
const axios = require('axios');
const { Readability } = require('@mozilla/readability');
const { JSDOM } = require('jsdom');
const speakeasy = require('speakeasy');
const QRCode    = require('qrcode');
const nodemailer = require('nodemailer');

const app = express();
app.set('trust proxy', 1); // Nginx devant en prod — req.ip = vraie IP client

// ─── Auth JWT ─────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || 'tonton-dev-secret-change-me-in-production';
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
// Backend de données actif, piloté par l'env et exposé au client (/api/backend).
// 'firestore' (défaut) ou 'mysql'. Changement = éditer .env + redémarrer le proxy.
const DATA_BACKEND = (process.env.DATA_BACKEND === 'mysql') ? 'mysql' : 'firestore';

// ─── Blacklist JWT (M2) ───────────────────────────────────────────────────────
// Permet la révocation immédiate d'un token avant son expiration.
// En mémoire (reset au redémarrage) — fenêtre de risque de 8h max après restart.
// Redis recommandé pour une révocation persistante.
// Nettoyage automatique des jti expirés toutes les heures.
const _revokedJti = new Map(); // jti → expiresAt (timestamp)

const revokeToken = (jti, expiresAt) => { _revokedJti.set(jti, expiresAt); };
const isTokenRevoked = (jti) => _revokedJti.has(jti);

// Purge des entrées expirées (pas besoin de garder des jti dont le token est déjà expiré)
setInterval(() => {
  const now = Date.now();
  for (const [jti, expiresAt] of _revokedJti) {
    if (expiresAt < now) _revokedJti.delete(jti);
  }
}, 60 * 60 * 1000);

const requireAuth = (req, res, next) => {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Non authentifié — connectez-vous sur /login' });
  }
  try {
    req.user = jwt.verify(auth.slice(7), JWT_SECRET);
    // Guard path traversal : username utilisé dans des chemins de fichiers
    if (req.user.username && !SAFE_USERNAME_RE.test(req.user.username)) {
      return res.status(401).json({ error: 'Token invalide' });
    }
    // M2 — Vérifier que le token n'a pas été révoqué
    if (req.user.jti && isTokenRevoked(req.user.jti)) {
      return res.status(401).json({ error: 'Session révoquée — reconnectez-vous' });
    }
    next();
  } catch {
    return res.status(401).json({ error: 'Token JWT invalide ou expiré' });
  }
};

const requireRole = (...roles) => (req, res, next) => {
  const r = req.user?.role;
  if (!r || !roles.includes(r)) return res.status(403).json({ error: 'Accès refusé' });
  next();
};

// ─── Firebase Admin SDK ───────────────────────────────────────────────────────
let firebaseAdmin = null;
try {
  const _admin = require('firebase-admin');
  const saPath = path.join(__dirname, 'data', 'firebase-service-account.json');
  if (fs.existsSync(saPath)) {
    const sa = JSON.parse(fs.readFileSync(saPath, 'utf8'));
    if (!_admin.apps.length) _admin.initializeApp({ credential: _admin.credential.cert(sa) });
    firebaseAdmin = _admin;
    console.log('[firebase-admin] Initialisé');
  } else {
    console.warn('[firebase-admin] ATTENTION data/firebase-service-account.json manquant');
  }
} catch (e) { console.error('[firebase-admin] Erreur :', e.message); }

// ─── CORS restreint selon l'environnement ────────────────────────────────────
const IS_PROD = process.env.NODE_ENV === 'production';

// ─── Vérifications de sécurité au démarrage ───────────────────────────────────
if (IS_PROD) {
  if (JWT_SECRET === 'tonton-dev-secret-change-me-in-production') {
    console.error('[SECURITY] JWT_SECRET non configuré — définissez JWT_SECRET dans .env en production');
    process.exit(1);
  }
  if (ADMIN_PASSWORD === 'admin') {
    console.error('[SECURITY] ADMIN_PASSWORD par défaut — définissez ADMIN_PASSWORD dans .env en production');
    process.exit(1);
  }
}

// ─── Constantes de validation ─────────────────────────────────────────────────
const VALID_ROLES       = new Set(['super_admin', 'manager', 'cq_ia', 'support']);
const SAFE_USERNAME_RE  = /^[a-zA-Z0-9._-]{1,64}$/; // point autorisé (colonel.sanders) — path.basename() protège du traversal
const SETTINGS_WHITELIST = [
  'anthropicKey', 'groqKey', 'braveKey', 'tavilyKey', 'haloscanKey',
  'smtpHost', 'smtpPort', 'smtpUser', 'smtpPass', 'smtpFrom',
  'firebaseConfig', 'useLocalProxy', 'modelSelections',
  'googleSheetsServiceAccountJson', 'googleSheetsId',
  // Feuille CIBLE de l'export « MAJ » (sortant) -- distincte de googleSheetsId,
  // le Sheet de suivi lu par le cron gsheet-sync (entrant).
  'googleSheetsMajExportId',
  'batchTuning',
  // Destinataire(s) de l'alerte « budget API bas » (sous 50 $). Un champ
  // plutot qu'une constante en dur : changer de destinataire ne doit pas
  // exiger une PR et un deploiement. Vide => repli sur BATCH_EMAIL_TEST_CC,
  // voir budgetAlertEmails().
  'budgetAlertEmail',
];

// ─── Réglages "Traitement en lot" (Paramètres -> settings.json batchTuning) ──
// Concurrence/timeout/essais IA/réessai auto étaient jusqu'ici des CONSTANTES
// en dur (batchOrchestrator.js, spawnPipeline.js, agentQat.js) -- ou, pour la
// concurrence, un tour de vis par variable d'environnement (BATCH_ORCHESTRATOR_
// CONCURRENCY) qu'en pratique personne côté équipe ne peut poser sur cet
// hébergement mutualisé (voir le commentaire sur `concurrency` plus bas).
// Rendus ici configurables depuis l'admin, avec des bornes défensives : un
// admin qui remonterait la concurrence à 20 recréerait exactement la
// contention constatée le 24 septembre 2026 (voir batchOrchestrator.js) --
// les bornes ne sont pas une formalité, elles protègent contre CE risque précis.
// Défauts = configuration d'avant le 24/09/2026 (4 en parallèle, 25 min, 3
// essais IA, pas de réessai auto), rétablie le 01/10/2026 (décision Andrianina).
const BATCH_TUNING_BOUNDS = {
  concurrency:     { min: 1, max: 10, default: 4 },
  timeoutMinutes:  { min: 5, max: 40, default: 25 },
  maxEssaisIA:     { min: 1, max: 4,  default: 3 },
};
const clampBatchTuningInt = (value, key) => {
  const { min, max, default: def } = BATCH_TUNING_BOUNDS[key];
  const n = parseInt(value, 10);
  return (Number.isFinite(n) && n >= min && n <= max) ? n : def;
};
// Lu à CHAQUE tick (batchOrchestrator.js) / item (spawnPipeline.js, agentQat.js)
// -- jamais mis en cache ici -- pour qu'un changement posé dans Paramètres
// s'applique sans redémarrer le process (impossible à la demande sur cet
// hébergement mutualisé, voir plus haut).
const getBatchTuning = () => {
  const bt = readServerSettings().batchTuning || {};
  return {
    concurrency:    clampBatchTuningInt(bt.concurrency, 'concurrency'),
    timeoutMinutes: clampBatchTuningInt(bt.timeoutMinutes, 'timeoutMinutes'),
    maxEssaisIA:    clampBatchTuningInt(bt.maxEssaisIA, 'maxEssaisIA'),
    // Un SEUL réessai auto après échec, quelle que soit la cause -- décision
    // Andrianina du 28/09/2026 (voir batchOrchestrator.js, handleFailure).
    // Simple bascule ON/OFF, pas un compteur : la route .../requeue
    // (data-api.js) n'autorise qu'UN passage 'en_attente' par item
    // (retry_count=0 dans son WHERE) -- un nombre de réessais réglable
    // demanderait de revoir aussi cette route et le schéma, hors du besoin
    // exprimé ("si ça échoue encore, on laisse").
    // Désactivé par défaut depuis le 01/10/2026 (retour à la config d'avant) :
    // seul un `true` explicite posé dans Paramètres l'active.
    retryOnError:   bt.retryOnError === true,
  };
};

app.use(cors({
  origin: IS_PROD
    ? ['https://maj.stomos.net']
    : ['http://localhost:3000', 'http://127.0.0.1:3000'],
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// ── Force UTF-8 sur toutes les réponses JSON ──────────────────────────────────
app.use((_req, res, next) => {
  const orig = res.json.bind(res);
  res.json = (body) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return orig(body);
  };
  next();
});

// ─── Headers de sécurité HTTP ──────────────────────────────────────────────────
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'same-origin' },
  contentSecurityPolicy: IS_PROD ? {
    directives: {
      defaultSrc:  ["'self'"],
      // CRA produit des chunks JS séparés → 'unsafe-inline' non requis en prod.
      // Si une régression CSP survient, vérifier avec INLINE_RUNTIME_CHUNK=false dans .env.
      scriptSrc:   ["'self'"],
      // Tailwind/inline styles + Google Fonts (Inter via index.css, Plus Jakarta
      // Sans sur Login/ResetPassword) — la CSS vient de fonts.googleapis.com,
      // les fichiers de police de fonts.gstatic.com (cf. fontSrc).
      styleSrc:    ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      imgSrc:      ["'self'", 'data:', 'https:', 'blob:'],
      connectSrc:  [
        "'self'",
        'https://api.anthropic.com',
        'https://api.groq.com',
        'https://r.jina.ai',
        'https://s.jina.ai',
        'https://firestore.googleapis.com',
        'https://identitytoolkit.googleapis.com',
        'https://securetoken.googleapis.com',
        // Firebase STORAGE (HTML des articles, avatars) : sans cette entrée,
        // saveArticle/updateArticleHtml (Terminer, Enregistrer, synchro
        // autosave) sont bloqués par le navigateur en prod.
        'https://firebasestorage.googleapis.com',
      ],
      fontSrc:     ["'self'", 'data:', 'https://fonts.gstatic.com'],
      objectSrc:   ["'none'"],
      frameSrc:    ["'none'"],
      upgradeInsecureRequests: [],
    },
  } : false,
}));

// ─── Backend de données actif (public) — lu par le client au bootstrap ───────
// Défaut 'firestore'. Bascule vers 'mysql' via DATA_BACKEND en .env + redémarrage.
app.get('/api/backend', (_req, res) => res.json({ backend: DATA_BACKEND }));

// ─── API données MySQL (montée sous /api/data) ────────────────────────────────
// Inerte tant que DATA_BACKEND=firestore : les routes existent mais le client ne
// les appelle pas, et le pool MySQL n'est créé qu'à la 1re requête réelle.
app.use('/api/data', require('./data-api')({ requireAuth, requireRole }));

// ─── Protection SSRF : bloque les IPs internes / loopback / link-local ────────
// Sans cette validation, /api/scrape et /api/wordpress permettent de faire fetcher
// au proxy n'importe quelle URL interne (127.x, 192.168.x, 169.254.x, AWS metadata…).
// Voir src/server/safeFetch.js (extrait pour être testable -- logique sécurité
// jamais couverte par un test tant qu'elle vivait ici en inline).
const { assertSafeUrl, fetchFollowingSafeRedirects } = require('./src/server/safeFetch');
const { retirerBlocsInjectes, urlsRestWordPress, estPageWordPress } = require('./src/server/injectedBlocks');
const { politiqueSuiviHtml } = require('./src/server/linkFollowPolicy');
const { fetchSitePostUrls } = require('./src/server/sitemapFetch');
const { adresseFinale } = require('./src/server/adresseFinale');

// ─── Helper erreur (M4) ───────────────────────────────────────────────────────
// En production, ne jamais exposer e.message dans les 500 — cache la structure interne.
// En dev, retourner le message réel pour faciliter le debug.
const safeError = (e, publicMsg = 'Erreur interne du serveur') =>
  IS_PROD ? publicMsg : (e?.message || publicMsg);

// ─── Fichiers statiques React (production uniquement) ────────────────────────
if (IS_PROD) {
  app.use(express.static(path.join(__dirname, 'build')));
}

// ─── 2FA — fichiers data/2fa/{username}.json (firestore) ou table two_factor (mysql) ──
// Lot 7b-2 : les accesseurs deviennent ASYNCHRONES (SQL) et sont renommés
// read2fa/write2fa → get2fa/set2fa À DESSEIN : un appel oublié lève une
// ReferenceError bruyante au lieu de renvoyer une Promise dont `.enabled` serait
// `undefined` — ce qui aurait désactivé la 2FA en silence.
const TFA_DIR = path.join(__dirname, 'data', '2fa');
const _read2faFile  = (u) => { try { return JSON.parse(fs.readFileSync(path.join(TFA_DIR, `${path.basename(u)}.json`), 'utf8')); } catch { return {}; } };
const _write2faFile = (u, d) => { if (!fs.existsSync(TFA_DIR)) fs.mkdirSync(TFA_DIR, { recursive: true }); fs.writeFileSync(path.join(TFA_DIR, `${path.basename(u)}.json`), JSON.stringify(d, null, 2), 'utf8'); };

// Clé de stockage. Mode firestore → USERNAME, impérativement : les fichiers
// existants sont nommés d'après le username, changer de clé rendrait la 2FA en
// place invisible (= désactivée sans le dire). Mode mysql → uid (PK de
// two_factor) ; le super_admin break-glass (.env) n'a pas d'uid dans son JWT
// et n'a pas de ligne users → clé conventionnelle `env:<username>`.
const tfaKey = (u) => (DATA_BACKEND === 'mysql' ? (u.uid || `env:${u.username}`) : u.username);

// Secrets TOTP chiffrés au repos (AES-256-GCM, comme les jetons WP). Tolérant à
// une valeur en clair (le format chiffré est "iv:tag:ct", jamais produit par
// base32) pour ne jamais verrouiller un compte sur un souci de format.
const _encSecret = (v) => (v ? require('./crypto-util').encrypt(v) : null);
const _decSecret = (v) => {
  if (!v) return undefined;
  if (String(v).split(':').length !== 3) return String(v); // legacy en clair
  try { return require('./crypto-util').decrypt(v); }
  catch (e) { console.error('[2fa] déchiffrement du secret impossible :', e.message); return undefined; }
};

const get2fa = async (key) => {
  if (DATA_BACKEND !== 'mysql') return _read2faFile(key);
  const { getPool } = require('./db');
  const [rows] = await getPool().query('SELECT * FROM two_factor WHERE user_id=? LIMIT 1', [key]);
  const r = rows[0];
  if (!r) return {};
  const num = (v) => (v == null ? undefined : Number(v));
  return {
    enabled:            !!r.enabled,
    method:             r.method || 'none',
    totpSecret:         _decSecret(r.totp_secret),
    email:              r.email || undefined,
    emailCode:          r.email_code_hash || undefined,
    emailCodeExpiry:    num(r.email_code_expiry),
    pendingTotpSecret:  _decSecret(r.pending_totp_secret),
    pendingEmail:       r.pending_email || undefined,
    pendingEmailCode:   r.pending_email_code || undefined,
    pendingEmailExpiry: num(r.pending_email_expiry),
  };
};

// REMPLACEMENT COMPLET, comme l'écriture du fichier JSON : un champ absent de `d`
// devient NULL. C'est ce qui purge les champs `pending*` à l'activation — le
// reproduire à l'identique est indispensable (iso-comportement).
const set2fa = async (key, d) => {
  if (DATA_BACKEND !== 'mysql') return _write2faFile(key, d);
  const { getPool } = require('./db');
  const cols = ['enabled', 'method', 'totp_secret', 'email', 'email_code_hash', 'email_code_expiry',
    'pending_totp_secret', 'pending_email', 'pending_email_code', 'pending_email_expiry'];
  await getPool().query(
    `INSERT INTO two_factor (user_id, ${cols.join(', ')}) VALUES (${Array(cols.length + 1).fill('?').join(', ')})
     ON DUPLICATE KEY UPDATE ${cols.map(c => `${c}=VALUES(${c})`).join(', ')}`,
    [key, d.enabled ? 1 : 0, d.method || 'none', _encSecret(d.totpSecret), d.email || null,
      d.emailCode || null, d.emailCodeExpiry || null, _encSecret(d.pendingTotpSecret),
      d.pendingEmail || null, d.pendingEmailCode || null, d.pendingEmailExpiry || null]);
};

// ─── Profil utilisateur — fichiers data/profiles/{username}.json (firestore) ──
// ou colonnes de la fiche users (mysql) ───────────────────────────────────────
// Lot 7b-3 : readProfile/writeProfile → getProfile/setProfile ASYNCHRONES, même
// renommage volontaire que pour la 2FA (un appel non `await` doit casser fort).
const PROFILES_DIR = path.join(__dirname, 'data', 'profiles');
const _readProfileFile  = (u) => { try { return JSON.parse(fs.readFileSync(path.join(PROFILES_DIR, `${path.basename(u)}.json`), 'utf8')); } catch { return {}; } };
const _writeProfileFile = (u, d) => { if (!fs.existsSync(PROFILES_DIR)) fs.mkdirSync(PROFILES_DIR, { recursive: true }); fs.writeFileSync(path.join(PROFILES_DIR, `${path.basename(u)}.json`), JSON.stringify(d, null, 2), 'utf8'); };

// En mysql, la fiche users EST le profil. Résolution par uid ; à défaut par
// username, ce qui couvre le super_admin break-glass (.env) dont le JWT n'a pas
// d'uid mais qui possède une ligne users portant le même identifiant.
const _profileWhere = (u) => (u.uid ? ['uid=?', u.uid] : ['username=?', u.username]);
const _parseData = (v) => { try { return v ? (typeof v === 'string' ? JSON.parse(v) : v) : {}; } catch { return {}; } };

const getProfile = async (u) => {
  if (DATA_BACKEND !== 'mysql') return _readProfileFile(u.username);
  const { getPool } = require('./db');
  const [where, val] = _profileWhere(u);
  const [rows] = await getPool().query(
    `SELECT first_name, last_name, email, avatar_url, data FROM users WHERE ${where} LIMIT 1`, [val]);
  const r = rows[0];
  if (!r) return {};
  const extra = _parseData(r.data);
  return {
    nom:       r.last_name  || '',
    prenom:    r.first_name || '',
    // `profileEmail` = email de contact / 2FA saisi par le membre dans Mon Compte.
    // DISTINCT de users.email, qui est l'identité de connexion (clé unique) : le
    // panneau Mon Compte n'a jamais pu changer l'email de login, et ne le peut
    // toujours pas. users.email ne sert que de valeur d'affichage par défaut.
    email:     extra.profileEmail || r.email || '',
    avatarUrl: r.avatar_url || '',
    // Prompts personnels du rédacteur — phase 2 (génération) et phase 3
    // (vérification d'obsolescence). Rangés dans la colonne JSON `data`, comme
    // profileEmail. Sans cette ligne ils étaient écrits puis JAMAIS relus.
    prompts:   extra.prompts || {},
  };
};

// Renvoie false si aucune fiche users ne correspond (l'appelant décide quoi en
// faire) — jamais d'écriture silencieuse dans le vide.
const setProfile = async (u, d) => {
  if (DATA_BACKEND !== 'mysql') { _writeProfileFile(u.username, d); return true; }
  const { getPool } = require('./db');
  const [where, val] = _profileWhere(u);
  const [rows] = await getPool().query(`SELECT uid, data FROM users WHERE ${where} LIMIT 1`, [val]);
  const r = rows[0];
  if (!r) return false;
  // Mise à jour PARTIELLE : un champ absent (undefined) n'est pas touché, ce qui
  // reproduit JSON.stringify côté fichier (les clés undefined y disparaissent).
  const sets = ['updated_at=?'];
  const vals = [Date.now()];
  if (d.prenom    !== undefined) { sets.push('first_name=?'); vals.push(d.prenom || ''); }
  if (d.nom       !== undefined) { sets.push('last_name=?');  vals.push(d.nom || ''); }
  if (d.avatarUrl !== undefined) { sets.push('avatar_url=?'); vals.push(d.avatarUrl || null); }
  // Colonne JSON `data` : UN SEUL `set` pour toutes ses clés, en repartant de
  // l'existant. La pousser deux fois dans le même UPDATE ferait perdre la
  // première valeur — c'est pourquoi email et prompts partagent cette branche.
  if (d.email !== undefined || d.prompts !== undefined) {
    const donnees = { ..._parseData(r.data) };
    if (d.email   !== undefined) donnees.profileEmail = d.email || '';
    if (d.prompts !== undefined) donnees.prompts      = d.prompts || {};
    sets.push('data=?');
    vals.push(JSON.stringify(donnees));
  }
  await getPool().query(`UPDATE users SET ${sets.join(', ')} WHERE uid=?`, [...vals, r.uid]);
  return true;
};

// Hashage HMAC-SHA256 des codes OTP email avant stockage (jamais en clair sur disque)
const hashOtp = (code) => require('crypto').createHmac('sha256', JWT_SECRET).update(String(code)).digest('hex');

// Expéditeur par défaut des emails sortants (OTP 2FA, invitation, réinitialisation,
// notifications de tickets). Sert de repli quand `smtpFrom` n'est pas renseigné dans
// les paramètres — l'ancien repli était `smtpUser`, qui n'est pas nécessairement une
// adresse présentable. ⚠️ La plupart des serveurs SMTP exigent que le From corresponde
// à la boîte authentifiée : pour que ce repli passe, `noreply@stomos.net` doit exister
// et être la boîte utilisée comme `smtpUser` (sinon renseigner `smtpFrom`).
const DEFAULT_MAIL_FROM = 'noreply@stomos.net';

// ─── Envoi email OTP ──────────────────────────────────────────────────────────
const sendEmailOtp = async (toEmail, code) => {
  const s = readServerSettings();
  if (!s.smtpHost || !s.smtpUser || !s.smtpPass) throw new Error('SMTP non configuré dans les paramètres');
  const transporter = nodemailer.createTransport({
    host: s.smtpHost, port: s.smtpPort || 587, secure: (s.smtpPort || 587) === 465,
    auth: { user: s.smtpUser, pass: s.smtpPass },
  });
  await transporter.sendMail({
    from: s.smtpFrom || DEFAULT_MAIL_FROM,
    to: toEmail,
    subject: 'TONTON AI — Code de connexion',
    text: `Votre code de vérification : ${code}\n\nCe code expire dans 10 minutes.`,
    html: `<p style="font-size:16px">Votre code de vérification :</p><p style="font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p><p style="color:#999;font-size:13px">Ce code expire dans 10 minutes.</p>`,
  });
};

// ─── Envoi email d'invitation nouveau membre ──────────────────────────────────
const sendInviteEmail = async ({ toEmail, firstName, username, resetLink }) => {
  const s = readServerSettings();
  if (!s.smtpHost || !s.smtpUser || !s.smtpPass) {
    console.warn('[invite] SMTP non configuré — email d\'invitation non envoyé');
    return;
  }
  const loginUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
  const transporter = nodemailer.createTransport({
    host: s.smtpHost, port: s.smtpPort || 587, secure: (s.smtpPort || 587) === 465,
    auth: { user: s.smtpUser, pass: s.smtpPass },
  });
  await transporter.sendMail({
    from: s.smtpFrom || DEFAULT_MAIL_FROM,
    to: toEmail,
    subject: 'TONTON AI — Votre accès à la plateforme',
    text: [
      `Bonjour ${firstName},`,
      '',
      'Votre compte TONTON AI a été créé. Voici votre identifiant de connexion :',
      `  Identifiant : ${username}`,
      resetLink ? `  Définissez votre mot de passe : ${resetLink}` : '  Contactez un administrateur pour définir votre mot de passe.',
      '',
      `Connectez-vous ici : ${loginUrl}`,
      '',
      'Pensez à changer votre mot de passe après votre première connexion.',
      '',
      'L\'équipe PUBLITHINGS',
    ].join('\n'),
    html: `
      <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb">
        <!-- Header -->
        <div style="background:#111;padding:32px 36px 24px">
          <p style="margin:0;color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.02em">TONTON AI</p>
          <p style="margin:4px 0 0;color:#aaa;font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:0.08em">PUBLITHINGS</p>
        </div>
        <!-- Body -->
        <div style="padding:32px 36px">
          <p style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111">Bonjour ${firstName}</p>
          <p style="margin:0 0 24px;color:#555;font-size:14px;line-height:1.6">
            Votre compte a été créé sur la plateforme TONTON AI.<br>
            Voici vos identifiants de connexion :
          </p>
          <!-- Credentials -->
          <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:20px 24px;margin-bottom:24px">
            <table style="width:100%;border-collapse:collapse">
              <tr>
                <td style="padding:6px 0;font-size:12px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:0.06em;width:130px">Identifiant</td>
                <td style="padding:6px 0;font-size:15px;font-weight:700;color:#111;font-family:monospace">${username}</td>
              </tr>
              ${resetLink ? `<tr>
                <td style="padding:6px 0;font-size:12px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:0.06em">Mot de passe</td>
                <td style="padding:6px 0;font-size:15px;color:#111"><a href="${resetLink}" style="color:#111;font-weight:700">Définir mon mot de passe →</a></td>
              </tr>` : ''}
            </table>
          </div>
          <!-- CTA -->
          <a href="${loginUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:14px 28px;border-radius:999px;letter-spacing:0.01em">
            Se connecter →
          </a>
          <p style="margin:24px 0 0;color:#aaa;font-size:12px;line-height:1.6">
            Le lien de définition de mot de passe expire dans 24h.
          </p>
        </div>
      </div>
    `,
  });
  console.log(`[invite] Email d'invitation envoyé à ${toEmail}`);
};

// ─── Lien de réinitialisation Firebase (mode firestore) ───────────────────────
// Firebase REFUSE un continueUrl dont le domaine n'est pas dans la liste autorisée
// du projet : auth/unauthorized-continue-uri, « Domain not allowlisted by project ».
// C'est ce qui empêchait tout envoi — ni « mot de passe oublié », ni lien dans les
// emails d'invitation — l'erreur étant avalée par un catch silencieux.
// Repli : on regénère un lien SANS continueUrl. L'utilisateur réinitialise alors sur
// la page hébergée par Firebase au lieu de la nôtre : moins élégant, mais ça marche.
// Pour retrouver la page de l'app, ajouter le domaine dans la console Firebase →
// Authentication → Settings → Authorized domains.
const generateFirebaseResetLink = async (email, appUrl) => {
  try {
    return await firebaseAdmin.auth().generatePasswordResetLink(email, { url: `${appUrl}/reset-password` });
  } catch (e) {
    if (e.code !== 'auth/unauthorized-continue-uri' && e.code !== 'auth/invalid-continue-uri') throw e;
    console.error(`[auth] continueUrl refusé par Firebase (${e.code}) — lien de repli sans retour vers l'app. `
      + 'Corriger en ajoutant le domaine dans Firebase Console → Authentication → Settings → Authorized domains.');
    return await firebaseAdmin.auth().generatePasswordResetLink(email);
  }
};

// ─── Reset mot de passe MySQL (lot 7b) ────────────────────────────────────────
// Le token part EN CLAIR par email ; seul son SHA-256 est stocké en base (jamais
// le token lui-même). Le hachage du MOT DE PASSE reste bcrypt (≠ hachage du token).
const sha256Hex = (v) => require('crypto').createHash('sha256').update(String(v)).digest('hex');
const RESET_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h (parité avec le lien Firebase actuel)

// Émet un token de reset pour un uid : invalide les précédents tokens actifs du
// même user (un seul lien valide à la fois), stocke le SHA-256, renvoie le token EN CLAIR.
const issueResetToken = async (uid) => {
  const crypto = require('crypto');
  const { getPool } = require('./db');
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  await getPool().query('UPDATE password_reset_tokens SET used=1 WHERE user_id=? AND used=0', [uid]);
  await getPool().query(
    'INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, used, created_at) VALUES (?,?,?,0,?)',
    [sha256Hex(token), uid, now + RESET_TOKEN_TTL_MS, now]);
  return token;
};

// Email de réinitialisation (self-service « mot de passe oublié »). Réutilise le
// transport SMTP des paramètres. Échec silencieux si SMTP non configuré (comme les
// autres envois) — l'appelant renvoie de toute façon une réponse générique.
const sendResetEmail = async (toEmail, resetLink) => {
  const s = readServerSettings();
  if (!s.smtpHost || !s.smtpUser || !s.smtpPass) {
    console.warn('[reset] SMTP non configuré — email de reset non envoyé');
    return;
  }
  const transporter = nodemailer.createTransport({
    host: s.smtpHost, port: s.smtpPort || 587, secure: (s.smtpPort || 587) === 465,
    auth: { user: s.smtpUser, pass: s.smtpPass },
  });
  await transporter.sendMail({
    from: s.smtpFrom || DEFAULT_MAIL_FROM,
    to: toEmail,
    subject: 'TONTON AI — Réinitialisation du mot de passe',
    text: [
      'Bonjour,',
      '',
      'Vous avez demandé la réinitialisation de votre mot de passe. Cliquez sur le lien ci-dessous pour en définir un nouveau :',
      `  ${resetLink}`,
      '',
      'Ce lien expire dans 24 heures.',
      "Si vous n'êtes pas à l'origine de cette demande, ignorez cet email — votre mot de passe reste inchangé.",
      '',
      "L'équipe PUBLITHINGS",
    ].join('\n'),
    html: `
      <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb">
        <div style="background:#111;padding:32px 36px 24px">
          <p style="margin:0;color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.02em">TONTON AI</p>
          <p style="margin:4px 0 0;color:#aaa;font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:0.08em">PUBLITHINGS</p>
        </div>
        <div style="padding:32px 36px">
          <p style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111">Réinitialisation du mot de passe</p>
          <p style="margin:0 0 24px;color:#555;font-size:14px;line-height:1.6">
            Vous avez demandé la réinitialisation de votre mot de passe.<br>
            Cliquez sur le bouton ci-dessous pour en définir un nouveau.
          </p>
          <a href="${resetLink}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:14px 28px;border-radius:999px;letter-spacing:0.01em">
            Définir un nouveau mot de passe →
          </a>
          <p style="margin:24px 0 0;color:#aaa;font-size:12px;line-height:1.6">
            Ce lien expire dans 24h. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.
          </p>
        </div>
      </div>
    `,
  });
  console.log(`[reset] Email de réinitialisation envoyé à ${toEmail}`);
};

// ─── Envoi email notifications tickets ───────────────────────────────────────
const sendTicketEmail = async (toEmails, subject, textBody, htmlBody) => {
  const s = readServerSettings();
  if (!s.smtpHost || !s.smtpUser || !s.smtpPass) {
    console.warn('[ticket-email] SMTP non configuré — email non envoyé');
    return;
  }
  const recipients = (Array.isArray(toEmails) ? toEmails : [toEmails]).filter(Boolean);
  if (!recipients.length) return;
  const transporter = nodemailer.createTransport({
    host: s.smtpHost, port: s.smtpPort || 587, secure: (s.smtpPort || 587) === 465,
    auth: { user: s.smtpUser, pass: s.smtpPass },
  });
  await transporter.sendMail({
    from: s.smtpFrom || DEFAULT_MAIL_FROM,
    to: recipients.join(', '),
    subject,
    text: textBody,
    html: htmlBody,
  });
  console.log(`[ticket-email] ${subject} → ${recipients.join(', ')}`);
};

// ─── Rate limiter intégré ─────────────────────────────────────────────────────
// Enregistré ICI, avant les routes auth, pour couvrir /api/auth/login etc.
// Limite générale : 300 req/min/IP. Limite auth : 10 req/min/IP (anti brute-force).
//
// ── POURQUOI 300 ET PLUS 60 — décision Andrianina, 16 septembre 2026 ─────────
// Relevé après un lot de 20 articles terminé à 9/20, avec 11 erreurs, 5,19 $ et
// 79 minutes dépensés. Les 11 erreurs tombaient TOUTES sur les deux PREMIÈRES
// étapes du pipeline (récupération de l'article, enrichissement Skills/Knowledge)
// — la signature d'une rafale de démarrage, pas d'une charge continue.
//
// Le calcul est arithmétique : les pipelines tournent dans des process séparés
// qui rappellent http://127.0.0.1:3001/api, donc ils partagent UN SEUL seau —
// la clé du limiteur est l'IP, et pour eux c'est toujours 127.0.0.1. Avec
// `DEFAULT_CONCURRENCY = 4` (batchOrchestrator.js), ça faisait 15 requêtes par
// minute et par article, alors que chaque pipeline tire d'un coup au démarrage
// le scrape, les recherches web, les skills, la base de connaissances, les
// réglages et le prix des modèles. Le seau se vidait en quelques secondes.
//
// Le commentaire qui a porté la concurrence de 2 à 4 le 1er septembre annonçait
// exactement ce signal : « une hausse ultérieure doit être suivie d'une
// surveillance des erreurs "trop de requêtes" ». Il s'est déclenché.
//
// CE QUI N'EST PAS TOUCHÉ : `authRateLimiter` reste à 10/min/IP. C'est lui qui
// protège du bourrinage de mots de passe, et il n'a rien à voir avec le débit
// d'un lot. Les relever ensemble aurait été le vrai risque.
const _rl     = new Map();
const _rlAuth = new Map();
const _rlPoll = new Map();

const makeRateLimiter = (store, max) => (req, res, next) => {
  const key = req.ip || 'local';
  const now = Date.now();
  const e = store.get(key) || { n: 0, t: now };
  if (now - e.t > 60_000) { store.set(key, { n: 1, t: now }); return next(); }
  if (e.n >= max) return res.status(429).json({ error: 'Trop de requêtes — réessayez dans une minute.' });
  e.n++;
  store.set(key, e);
  next();
};

const rateLimiter     = makeRateLimiter(_rl,     300);
const authRateLimiter = makeRateLimiter(_rlAuth, 10);
// Polls des jobs Claude : 1 GET / 2 s PAR analyse, et toute l'équipe est derrière
// la même IP bureau → la limite générale saturait dès 2-3 analyses en parallèle
// (429 en rafale). Limiteur dédié, large mais borné : 600/min/IP
// (≈ 20 analyses simultanées) — la route ne fait qu'une lecture de Map, coût nul.
const pollRateLimiter = makeRateLimiter(_rlPoll, 600);

// ─── Lockout IP après échecs répétés (H2) ─────────────────────────────────────
// Complète le rate limiter : après 5 échecs de credentials, verrouille l'IP 15 min.
// En mémoire (reset au redémarrage) — acceptable pour un outil interne.
// Redis recommandé pour un verrouillage persistant.
const _loginFailures = new Map(); // IP → { count, lockedUntil }

const isLoginLocked = (ip) => {
  const r = _loginFailures.get(ip);
  if (!r) return false;
  if (r.lockedUntil > Date.now()) return true;
  // Verrouillage expiré — purger
  _loginFailures.delete(ip);
  return false;
};

const recordLoginFailure = (ip) => {
  const r = _loginFailures.get(ip) || { count: 0, lockedUntil: 0 };
  r.count++;
  if (r.count >= 5) {
    r.lockedUntil = Date.now() + 15 * 60 * 1000; // 15 min
    console.warn(`[auth] ATTENTION IP ${ip} verrouillée 15 min (${r.count} échecs consécutifs)`);
  }
  _loginFailures.set(ip, r);
};

const clearLoginFailure = (ip) => { _loginFailures.delete(ip); };

app.use('/api/', (req, res, next) => {
  // GET /api/claude-job/:id (polls fréquents, très légers) → limiteur dédié
  if (req.method === 'GET' && req.path.startsWith('/claude-job/')) return pollRateLimiter(req, res, next);
  return rateLimiter(req, res, next);
});

// ─── Route de login (publique — pas d'auth requise) ──────────────────────────
app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  const { username, password, twoFaCode, tempToken } = req.body || {};

  // ── Étape 2 : vérification du code 2FA ──────────────────────────────────────
  if (tempToken && twoFaCode) {
    let decoded;
    try { decoded = jwt.verify(tempToken, JWT_SECRET); } catch { return res.status(401).json({ error: 'Session 2FA expirée — reconnectez-vous' }); }
    if (decoded.type !== 'tfa_pending') return res.status(401).json({ error: 'Token invalide' });
    const tfa = await get2fa(tfaKey(decoded));
    let valid = false;
    if (tfa.method === 'totp') {
      valid = speakeasy.totp.verify({ secret: tfa.totpSecret, encoding: 'base32', token: twoFaCode.replace(/\s/g, ''), window: 1 });
    } else if (tfa.method === 'email') {
      valid = hashOtp(twoFaCode) === tfa.emailCode && Date.now() < (tfa.emailCodeExpiry || 0);
    }
    if (!valid) return setTimeout(() => res.status(401).json({ error: 'Code incorrect' }), 500);
    // uid présent si le tempToken vient d'un compte Firebase (firebase-login)
    const payload = { username: decoded.username, role: decoded.role, jti: require('crypto').randomUUID() };
    if (decoded.uid) payload.uid = decoded.uid;
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '8h' });
    return res.json({ success: true, token, role: decoded.role, username: decoded.username, uid: decoded.uid || null });
  }

  // ── Étape 1 : username + password ───────────────────────────────────────────
  if (!username || !password) return res.status(400).json({ success: false, error: 'username et password requis' });

  // H2 — Lockout IP après 5 échecs consécutifs
  const clientIp = req.ip || 'local';
  if (isLoginLocked(clientIp)) {
    return res.status(429).json({ success: false, error: 'Trop de tentatives — accès verrouillé 15 minutes' });
  }

  if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD) {
    // Break-glass .env : pas d'uid, pas de ligne users → clé `env:<username>` en mysql.
    const tfa = await get2fa(tfaKey({ username }));
    if (tfa.enabled) {
      // Email OTP : générer et envoyer le code
      if (tfa.method === 'email') {
        const profile = await getProfile({ username });
        const email = profile.email || tfa.email;
        if (!email) return res.status(400).json({ error: 'Aucune adresse email configurée pour la 2FA' });
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        await set2fa(tfaKey({ username }), { ...tfa, emailCode: hashOtp(code), emailCodeExpiry: Date.now() + 10 * 60 * 1000 });
        try { await sendEmailOtp(email, code); } catch (e) { return res.status(500).json({ error: `Échec envoi email : ${e.message}` }); }
      }
      const tempToken = jwt.sign({ username, role: 'super_admin', type: 'tfa_pending' }, JWT_SECRET, { expiresIn: '5m' });
      return res.json({ success: true, requires2fa: true, method: tfa.method, tempToken });
    }
    clearLoginFailure(clientIp); // credentials corrects → réinitialiser le compteur
    const token = jwt.sign({ username, role: 'super_admin', jti: require('crypto').randomUUID() }, JWT_SECRET, { expiresIn: '8h' });
    return res.json({ success: true, token, role: 'super_admin', username });
  }
  // Identifiants incorrects — enregistrer l'échec + délai anti-bruteforce
  recordLoginFailure(clientIp);
  setTimeout(() => res.status(401).json({ success: false, error: 'Identifiants incorrects' }), 500);
});

// ─── Login MySQL (bcrypt) — utilisé UNIQUEMENT en mode DATA_BACKEND=mysql ─────
// Étape 1 : username|email + password → vérif bcrypt sur la table users. La 2FA
// (fichiers, backend-agnostique) et son étape 2 restent gérées par /api/auth/login
// ci-dessus — d'où le tempToken 'tfa_pending' au même format. Inerte tant qu'aucun
// client MySQL n'appelle cette route (le pool DB reste paresseux ; bcryptjs en
// require paresseux → le proxy démarre même sans la dépendance en mode firestore).
app.post('/api/auth/mysql-login', authRateLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ success: false, error: 'username et password requis' });
  const clientIp = req.ip || 'local';
  if (isLoginLocked(clientIp)) {
    return res.status(429).json({ success: false, error: 'Trop de tentatives — accès verrouillé 15 minutes' });
  }
  try {
    const bcrypt = require('bcryptjs');
    const { getPool } = require('./db');
    const id = String(username).trim();
    const isEmail = id.includes('@');
    const [rows] = await getPool().query(
      `SELECT uid, username, email, role, status, password_hash FROM users WHERE ${isEmail ? 'email' : 'username'}=? LIMIT 1`,
      [isEmail ? id.toLowerCase() : id]);
    const user = rows[0];
    const ok = !!(user && user.status === 'active' && user.password_hash
      && await bcrypt.compare(password, user.password_hash));
    if (!ok) {
      recordLoginFailure(clientIp);
      return setTimeout(() => res.status(401).json({ success: false, error: 'Identifiants incorrects' }), 500);
    }
    clearLoginFailure(clientIp);
    const role = VALID_ROLES.has(user.role) ? user.role : 'cq_ia';
    const tfa = await get2fa(tfaKey(user));
    if (tfa.enabled) {
      if (tfa.method === 'email') {
        // En mysql, l'email de la 2FA vient de two_factor.email, du profil (fiche
        // users) ou à défaut de l'email de connexion.
        const email = tfa.email || (await getProfile(user)).email || user.email;
        if (!email) return res.status(400).json({ error: 'Aucune adresse email configurée pour la 2FA' });
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        await set2fa(tfaKey(user), { ...tfa, emailCode: hashOtp(code), emailCodeExpiry: Date.now() + 10 * 60 * 1000 });
        try { await sendEmailOtp(email, code); } catch (e) { return res.status(500).json({ error: `Échec envoi email : ${e.message}` }); }
      }
      // tempToken au format attendu par l'étape 2 de /api/auth/login (backend-agnostique).
      const tempToken = jwt.sign({ uid: user.uid, username: user.username, role, type: 'tfa_pending' }, JWT_SECRET, { expiresIn: '5m' });
      return res.json({ success: true, requires2fa: true, method: tfa.method, tempToken });
    }
    const token = jwt.sign({ uid: user.uid, username: user.username, role, jti: require('crypto').randomUUID() }, JWT_SECRET, { expiresIn: '8h' });
    return res.json({ success: true, token, role, username: user.username, uid: user.uid });
  } catch (e) {
    console.error('[mysql-login]', e.message);
    return res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
});

// ─── Mot de passe oublié (self-service) ───────────────────────────────────────
// Réponse TOUJOURS générique (anti-énumération : ne jamais révéler si le compte
// existe). Mode MySQL → token maison (password_reset_tokens) + email. Mode
// firestore → lien Firebase (generatePasswordResetLink), même mécanique que le
// lien d'invitation déjà en service. ACTIF DANS LES DEUX MODES (choix Andrianina) :
// contrairement aux autres lots de la migration, cette route n'est pas inerte.
// Le super_admin break-glass (.env/settings.json) n'a pas de fiche users → aucun
// email envoyé pour lui, réponse générique quand même.
app.post('/api/auth/forgot-password', authRateLimiter, async (req, res) => {
  const { identifier } = req.body || {};
  const generic = { success: true };
  if (!identifier || typeof identifier !== 'string') return res.json(generic);
  const id = identifier.trim();
  const appUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
  try {
    if (DATA_BACKEND === 'mysql') {
      const { getPool } = require('./db');
      const isEmail = id.includes('@');
      const [rows] = await getPool().query(
        `SELECT uid, email FROM users WHERE ${isEmail ? 'email' : 'username'}=? AND status='active' LIMIT 1`,
        [isEmail ? id.toLowerCase() : id]);
      const user = rows[0];
      if (user && user.email) {
        const token = await issueResetToken(user.uid);
        try { await sendResetEmail(user.email, `${appUrl}/reset-password?token=${token}`); }
        catch (e) { console.error('[forgot-password] envoi email :', e.message); }
      }
    } else if (firebaseAdmin) {
      // Mode firestore : lien Firebase. L'équipe se connecte avec son IDENTIFIANT,
      // donc on résout username → email dans Firestore (comme resolve-username,
      // mais sans jamais renvoyer l'email au client).
      let email = null;
      if (id.includes('@')) {
        email = id.toLowerCase();
      } else if (SAFE_USERNAME_RE.test(id)) {
        const snap = await firebaseAdmin.firestore().collection('users')
          .where('username', '==', id.toLowerCase()).limit(1).get();
        const u = snap.empty ? null : snap.docs[0].data();
        if (u && u.status !== 'disabled') email = u.email || null; // compte désactivé → aucun envoi
      }
      if (email) {
        try {
          await sendResetEmail(email, await generateFirebaseResetLink(email, appUrl));
        } catch (e) { console.error('[forgot-password] firebase :', e.code || '', e.message); }
      }
    }
  } catch (e) {
    console.error('[forgot-password]', e.message);
  }
  return res.json(generic); // réponse identique quoi qu'il arrive
});

// ─── Réinitialisation via token maison (mode MySQL uniquement) ────────────────
// Le token EN CLAIR arrive du lien email ; on vérifie son SHA-256 + non-consommé +
// non-expiré, puis on pose le hash bcrypt et on consomme le token (transaction).
app.post('/api/auth/reset-password', authRateLimiter, async (req, res) => {
  if (DATA_BACKEND !== 'mysql') return res.status(400).json({ error: 'Indisponible dans ce mode' });
  const { token, password } = req.body || {};
  if (!token || !password) return res.status(400).json({ error: 'Token et mot de passe requis' });
  if (String(password).length < 8) return res.status(400).json({ error: 'Mot de passe trop court (8 caractères min)' });
  try {
    const bcrypt = require('bcryptjs');
    const { getPool } = require('./db');
    const th = sha256Hex(token);
    const [rows] = await getPool().query(
      'SELECT user_id, expires_at, used FROM password_reset_tokens WHERE token_hash=? LIMIT 1', [th]);
    const row = rows[0];
    if (!row || row.used || Date.now() >= Number(row.expires_at)) {
      return res.status(400).json({ error: 'Lien invalide ou expiré' });
    }
    const hash = await bcrypt.hash(String(password), 12);
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE users SET password_hash=?, password_algo=?, updated_at=? WHERE uid=?',
        [hash, 'bcrypt', Date.now(), row.user_id]);
      await conn.query('UPDATE password_reset_tokens SET used=1 WHERE token_hash=?', [th]);
      await conn.commit();
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
    return res.json({ success: true });
  } catch (e) {
    console.error('[reset-password]', e.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ─── Logout — révocation immédiate du token (M2) ──────────────────────────────
app.post('/api/auth/logout', requireAuth, (req, res) => {
  if (req.user.jti) {
    // Calculer l'expiration du token pour purger automatiquement après 8h
    const expiresAt = (req.user.exp || 0) * 1000 || Date.now() + 8 * 60 * 60 * 1000;
    revokeToken(req.user.jti, expiresAt);
    console.log(`[auth] Token révoqué — user: ${req.user.username}, jti: ${req.user.jti}`);
  }
  res.json({ success: true });
});

// ─── Résoudre username → email (public, pour le flow Firebase Auth) ───────────
// H3 — Rate limit strict (5/min/IP) pour limiter l'énumération de comptes.
// Note : cet endpoint retourne l'email si le username existe (nécessaire pour le
// flow Firebase Auth signInWithEmailAndPassword). Limitation structurelle documentée.
const _rlResolve = new Map();
const resolveRateLimiter = makeRateLimiter(_rlResolve, 5); // 5 req/min/IP

app.get('/api/auth/resolve-username', resolveRateLimiter, async (req, res) => {
  // Endpoint propre au flux Firebase : en mysql, le client envoie directement
  // l'identifiant à /api/auth/mysql-login, personne n'appelle cette route. On
  // répond neutre au lieu d'interroger un Firestore devenu obsolète — et surtout
  // sans porter en SQL une divulgation d'email dont la voie mysql n'a pas besoin.
  if (DATA_BACKEND === 'mysql') return res.json({ email: null });
  if (!firebaseAdmin) return res.status(503).json({ error: 'Firebase Admin non configuré' });
  const username = (req.query.u || '').trim().toLowerCase();
  if (!username) return res.status(400).json({ error: 'Paramètre u requis' });
  if (!SAFE_USERNAME_RE.test(username)) return res.json({ email: null }); // username invalide → réponse neutre
  try {
    const snap = await firebaseAdmin.firestore().collection('users').where('username', '==', username).limit(1).get();
    // Toujours 200 — évite l'énumération de comptes valides via code HTTP différent
    if (!snap.empty) console.log(`[resolve-username] lookup: ${username} (IP: ${req.ip})`);
    return res.json({ email: snap.empty ? null : snap.docs[0].data().email });
  } catch (e) { console.error('[resolve-username]', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

// ─── Échanger un Firebase ID token contre un JWT interne ──────────────────────
// Gère aussi la vérification 2FA pour les comptes Firebase (manager, cq_ia).
// Même flow que /api/auth/login : si 2FA activée → tempToken → code → JWT final.
app.post('/api/auth/firebase-login', authRateLimiter, async (req, res) => {
  if (!firebaseAdmin) return res.status(503).json({ error: 'Firebase Admin non configuré' });
  const { idToken, tempToken, twoFaCode } = req.body || {};

  // ── Étape 2 : vérification du code 2FA (Firebase users) ─────────────────────
  if (tempToken && twoFaCode) {
    let decoded;
    try { decoded = jwt.verify(tempToken, JWT_SECRET); } catch { return res.status(401).json({ error: 'Session 2FA expirée — reconnectez-vous' }); }
    if (decoded.type !== 'tfa_pending') return res.status(401).json({ error: 'Token invalide' });
    const tfa = await get2fa(tfaKey(decoded));
    let valid = false;
    if (tfa.method === 'totp') {
      valid = speakeasy.totp.verify({ secret: tfa.totpSecret, encoding: 'base32', token: twoFaCode.replace(/\s/g, ''), window: 1 });
    } else if (tfa.method === 'email') {
      valid = hashOtp(twoFaCode) === tfa.emailCode && Date.now() < (tfa.emailCodeExpiry || 0);
    }
    if (!valid) return setTimeout(() => res.status(401).json({ error: 'Code incorrect' }), 500);
    const token = jwt.sign({ uid: decoded.uid, username: decoded.username, role: decoded.role, jti: require('crypto').randomUUID() }, JWT_SECRET, { expiresIn: '8h' });
    return res.json({ success: true, token, role: decoded.role, username: decoded.username, uid: decoded.uid });
  }

  // ── Étape 1 : vérification du Firebase idToken ───────────────────────────────
  if (!idToken) return res.status(400).json({ error: 'idToken requis' });
  try {
    const fbDecoded = await firebaseAdmin.auth().verifyIdToken(idToken);
    const role     = VALID_ROLES.has(fbDecoded.role) ? fbDecoded.role : 'cq_ia';
    const username = fbDecoded.username || fbDecoded.email?.split('@')[0] || fbDecoded.uid;

    // Vérifier si la 2FA est activée pour cet utilisateur
    const tfa = await get2fa(tfaKey({ uid: fbDecoded.uid, username }));
    if (tfa.enabled) {
      if (tfa.method === 'email') {
        const profile = await getProfile({ uid: fbDecoded.uid, username });
        const email   = profile.email || tfa.email;
        if (!email) return res.status(400).json({ error: 'Aucune adresse email configurée pour la 2FA' });
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        await set2fa(tfaKey({ uid: fbDecoded.uid, username }), { ...tfa, emailCode: hashOtp(code), emailCodeExpiry: Date.now() + 10 * 60 * 1000 });
        try { await sendEmailOtp(email, code); } catch (e) { return res.status(500).json({ error: `Échec envoi email : ${e.message}` }); }
      }
      const tfaTempToken = jwt.sign({ uid: fbDecoded.uid, username, role, type: 'tfa_pending' }, JWT_SECRET, { expiresIn: '5m' });
      return res.json({ success: true, requires2fa: true, method: tfa.method, tempToken: tfaTempToken });
    }

    const token = jwt.sign({ uid: fbDecoded.uid, username, role, jti: require('crypto').randomUUID() }, JWT_SECRET, { expiresIn: '8h' });
    return res.json({ success: true, token, role, username, uid: fbDecoded.uid });
  } catch (e) { return res.status(401).json({ error: 'Erreur d\'authentification' }); }
});

// ─── Rôle ACTUEL d'un compte visé (pour l'autorisation des managers) ─────────
// Les gardes ne regardaient que le rôle envoyé dans le CORPS de la requête, jamais
// celui du compte visé : un manager pouvait donc modifier — et même supprimer — un
// super_admin, simplement en n'envoyant pas de champ `role`. Il faut lire le rôle
// réellement en base avant de décider. Renvoie null si le compte n'existe pas
// (l'appelant laisse alors le flux normal répondre 404 ou réussir).
const getTargetRole = async (uid) => {
  if (DATA_BACKEND === 'mysql') {
    const { getPool } = require('./db');
    const [rows] = await getPool().query('SELECT role FROM users WHERE uid=? LIMIT 1', [uid]);
    return rows[0] ? rows[0].role : null;
  }
  if (!firebaseAdmin) return null;
  const doc = await firebaseAdmin.firestore().collection('users').doc(uid).get();
  return doc.exists ? (doc.data().role || null) : null;
};

// Un manager n'a la main que sur les comptes cq_ia. Renvoie un message d'erreur si
// l'opération doit être refusée, sinon null.
const refusSiCibleHorsPerimetre = async (user, uid) => {
  if (user.role !== 'manager') return null;
  const cible = await getTargetRole(uid);
  if (cible && cible !== 'cq_ia') return 'Un manager ne peut gérer que des comptes CQ IA';
  return null;
};

// ─── Créer un compte membre (admin ou manager) ────────────────────────────────
app.post('/api/users/create', requireAuth, requireRole('super_admin', 'manager'), async (req, res) => {
  const { firstName, lastName, email, username, role, password } = req.body || {};
  // Manager ne peut créer que des cq_ia
  if (req.user.role === 'manager' && role !== 'cq_ia') {
    return res.status(403).json({ error: 'Un manager ne peut créer que des comptes CQ IA' });
  }
  if (!email || !username || !password || !role) return res.status(400).json({ error: 'Champs requis : email, username, role, password' });
  if (!SAFE_USERNAME_RE.test(username)) return res.status(400).json({ error: 'Username invalide — lettres, chiffres, tirets et underscores uniquement (1–64 caractères)' });
  if (!VALID_ROLES.has(role)) return res.status(400).json({ error: 'Rôle invalide' });

  // ── Voie MySQL (lot 7b-4) ───────────────────────────────────────────────────
  // Mêmes garde-fous, mêmes réponses. Le mot de passe saisi par l'admin est haché
  // en bcrypt (jamais stocké en clair) et le membre reçoit malgré tout un lien de
  // réinitialisation, exactement comme aujourd'hui côté Firebase.
  if (DATA_BACKEND === 'mysql') {
    try {
      const bcrypt = require('bcryptjs');
      const { getPool } = require('./db');
      const uid = require('crypto').randomUUID();
      const now = Date.now();
      const hash = await bcrypt.hash(String(password), 12);
      await getPool().query(
        `INSERT INTO users (uid, username, email, password_hash, password_algo, first_name, last_name,
           role, status, created_at, updated_at) VALUES (?,?,?,?,'bcrypt',?,?,?,'active',?,?)`,
        [uid, username, String(email).toLowerCase(), hash, firstName || '', lastName || '', role, now, now]);

      // Lien de réinitialisation maison (table password_reset_tokens, lot 7b-1).
      let resetLink = null;
      try {
        const token = await issueResetToken(uid);
        resetLink = `${IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000'}/reset-password?token=${token}`;
      } catch (e) { console.warn('[invite] Lien reset non généré :', e.message); }
      sendInviteEmail({ toEmail: email, firstName: firstName || username, username, resetLink }).catch(e => {
        console.error('[invite] Échec envoi email :', e.message);
      });
      return res.json({ success: true, uid });
    } catch (e) {
      // Clés UNIQUE sur username et email → message ciblé plutôt qu'un 500 opaque.
      if (e.code === 'ER_DUP_ENTRY') {
        const dupUsername = /uq_users_username/.test(e.message);
        return res.status(400).json({ error: dupUsername ? 'Cet identifiant est déjà utilisé' : 'Un compte actif utilise déjà cet email' });
      }
      console.error('[users/create]', e.message);
      return res.status(400).json({ error: 'Création impossible' });
    }
  }

  if (!firebaseAdmin) return res.status(503).json({ error: 'Firebase Admin non configuré' });
  try {
    const db = firebaseAdmin.firestore();

    // Création — ou réadoption d'un compte Auth orphelin (email présent dans Auth
    // mais sans fiche Firestore, séquelle d'une suppression antérieure incomplète).
    let userRecord;
    try {
      userRecord = await firebaseAdmin.auth().createUser({ email, password, displayName: username });
    } catch (e) {
      if (e.code !== 'auth/email-already-exists') throw e;
      const orphan = await firebaseAdmin.auth().getUserByEmail(email);
      const hasDoc = (await db.collection('users').doc(orphan.uid).get()).exists
        || !(await db.collection('users').where('email', '==', email).limit(1).get()).empty;
      if (hasDoc) return res.status(400).json({ error: 'Un compte actif utilise déjà cet email' });
      // Orphelin → on le réadopte avec le nouveau mot de passe / username
      await firebaseAdmin.auth().updateUser(orphan.uid, { password, displayName: username });
      userRecord = orphan;
    }

    await firebaseAdmin.auth().setCustomUserClaims(userRecord.uid, { role, username });
    await db.collection('users').doc(userRecord.uid).set({
      uid: userRecord.uid, username, firstName: firstName || '', lastName: lastName || '',
      email, role, status: 'active', createdAt: Date.now(),
      // password volontairement omis — Firebase Auth gère le hash côté serveur
    });
    // Générer un lien de réinitialisation de mot de passe (pas d'envoi du mdp en clair).
    // Passe par generateFirebaseResetLink, qui retombe sur un lien sans continueUrl si
    // le domaine n'est pas autorisé côté projet Firebase — sans ce repli, les invitations
    // partaient SANS lien utilisable, l'échec étant avalé.
    let resetLink = null;
    try {
      const appUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
      resetLink = await generateFirebaseResetLink(email, appUrl);
    } catch (e) {
      console.error('[invite] Impossible de générer le lien reset :', e.code || '', e.message);
    }
    sendInviteEmail({ toEmail: email, firstName: firstName || username, username, resetLink }).catch(e => {
      console.error('[invite] Échec envoi email :', e.message);
    });
    return res.json({ success: true, uid: userRecord.uid });
  } catch (e) { return res.status(400).json({ error: e.message }); }
});

// ─── Modifier un compte membre (Auth + Firestore) ─────────────────────────────
// Propage email / mot de passe / rôle vers Firebase Auth — sans quoi la modif
// reste cosmétique côté Firestore et le login continue d'utiliser l'ancienne valeur.
app.put('/api/users/:uid', requireAuth, requireRole('super_admin', 'manager'), async (req, res) => {
  const { uid } = req.params;
  const { firstName, lastName, email, role, status, note, password } = req.body || {};
  // Deux contrôles distincts et tous deux nécessaires : le rôle DEMANDÉ (un manager
  // ne peut pas promouvoir quelqu'un) et le rôle ACTUEL du compte visé (un manager
  // ne touche pas à un manager ni à un super_admin, même sans envoyer de `role`).
  if (req.user.role === 'manager' && role && role !== 'cq_ia') {
    return res.status(403).json({ error: 'Un manager ne peut gérer que des comptes CQ IA' });
  }
  const refus = await refusSiCibleHorsPerimetre(req.user, uid);
  if (refus) return res.status(403).json({ error: refus });
  if (role && !VALID_ROLES.has(role)) return res.status(400).json({ error: 'Rôle invalide' });
  if (password && password.length < 6) return res.status(400).json({ error: 'Mot de passe trop court (6 caractères min)' });

  // ── Voie MySQL (lot 7b-4) ───────────────────────────────────────────────────
  // Ici, changer l'email EST volontairement un changement d'identité de connexion
  // (action admin) — à la différence de Mon Compte, qui ne touche jamais users.email.
  if (DATA_BACKEND === 'mysql') {
    if (status !== undefined && !['active', 'disabled'].includes(status)) {
      return res.status(400).json({ error: 'Statut invalide' }); // colonne ENUM
    }
    try {
      const { getPool } = require('./db');
      const sets = ['updated_at=?'];
      const vals = [Date.now()];
      if (firstName !== undefined) { sets.push('first_name=?'); vals.push(firstName || ''); }
      if (lastName  !== undefined) { sets.push('last_name=?');  vals.push(lastName  || ''); }
      if (email     !== undefined) { sets.push('email=?');      vals.push(String(email).toLowerCase()); }
      if (role      !== undefined) { sets.push('role=?');       vals.push(role); }
      if (status    !== undefined) { sets.push('status=?');     vals.push(status); }
      if (note      !== undefined) { sets.push('note=?');       vals.push(note); }
      if (password) {
        const bcrypt = require('bcryptjs');
        sets.push('password_hash=?', 'password_algo=?');
        vals.push(await bcrypt.hash(String(password), 12), 'bcrypt');
      }
      const [r] = await getPool().query(`UPDATE users SET ${sets.join(', ')} WHERE uid=?`, [...vals, uid]);
      if (!r.affectedRows) return res.status(404).json({ error: 'Compte introuvable' });
      return res.json({ success: true, uid });
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Un compte utilise déjà cet email' });
      console.error('[users/update]', e.message);
      return res.status(400).json({ error: 'Modification impossible' });
    }
  }

  if (!firebaseAdmin) return res.status(503).json({ error: 'Firebase Admin non configuré' });
  try {
    const db = firebaseAdmin.firestore();
    const existing = (await db.collection('users').doc(uid).get()).data() || {};
    const username = existing.username || (email ? email.split('@')[0] : uid);

    // 1. Firebase Auth — email + mot de passe (ignore si le compte Auth n'existe pas)
    const authUpdate = {};
    if (email && email !== existing.email) authUpdate.email = email;
    if (password) authUpdate.password = password;
    if (Object.keys(authUpdate).length) {
      try { await firebaseAdmin.auth().updateUser(uid, authUpdate); }
      catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
    }
    // 2. Custom claims — le rôle lu par le login vient d'ici, pas de Firestore
    if (role && role !== existing.role) {
      try { await firebaseAdmin.auth().setCustomUserClaims(uid, { role, username }); }
      catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
    }
    // 3. Fiche Firestore — jamais de mot de passe en clair ; purge un éventuel legacy
    const docUpdate = { updatedAt: Date.now(), password: firebaseAdmin.firestore.FieldValue.delete() };
    if (firstName !== undefined) docUpdate.firstName = firstName;
    if (lastName  !== undefined) docUpdate.lastName  = lastName;
    if (email     !== undefined) docUpdate.email     = email;
    if (role      !== undefined) docUpdate.role      = role;
    if (status    !== undefined) docUpdate.status    = status;
    if (note      !== undefined) docUpdate.note      = note;
    await db.collection('users').doc(uid).set(docUpdate, { merge: true });

    return res.json({ success: true, uid });
  } catch (e) { return res.status(400).json({ error: e.message }); }
});

// ─── Supprimer un compte membre (Auth + Firestore) ────────────────────────────
app.delete('/api/users/:uid', requireAuth, requireRole('super_admin', 'manager'), async (req, res) => {
  const { uid } = req.params;

  // Aucun contrôle n'existait ici : un manager pouvait supprimer n'importe quel
  // compte, super_admin compris. Il ne peut désormais supprimer que des cq_ia.
  const refus = await refusSiCibleHorsPerimetre(req.user, uid);
  if (refus) return res.status(403).json({ error: refus });

  // ── Voie MySQL (lot 7b-4) ───────────────────────────────────────────────────
  // Pas de FK dures en v1 → cascade EN CODE, limitée aux artefacts d'AUTH (2FA,
  // jetons de reset), sinon le compte resterait joignable par un second facteur
  // ou un lien de réinitialisation orphelin. Le contenu produit par le membre
  // (articles, tickets…) n'est pas supprimé — iso avec Firebase aujourd'hui.
  if (DATA_BACKEND === 'mysql') {
    const { getPool } = require('./db');
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM users WHERE uid=?', [uid]);
      await conn.query('DELETE FROM two_factor WHERE user_id=?', [uid]);
      await conn.query('DELETE FROM password_reset_tokens WHERE user_id=?', [uid]);
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      console.error('[users/delete]', e.message);
      return res.status(400).json({ error: 'Suppression impossible' });
    } finally { conn.release(); }
    // Succès même si la fiche n'existait pas — iso avec la suppression Firestore.
    return res.json({ success: true });
  }

  if (!firebaseAdmin) return res.status(503).json({ error: 'Firebase Admin non configuré' });
  try {
    // Supprimer le compte Auth (sinon l'utilisateur peut toujours se connecter)
    // — on tolère son absence pour nettoyer quand même la fiche Firestore.
    try { await firebaseAdmin.auth().deleteUser(uid); }
    catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
    await firebaseAdmin.firestore().collection('users').doc(uid).delete();
    return res.json({ success: true });
  } catch (e) { return res.status(400).json({ error: e.message }); }
});

// ─── Multer — stockage mémoire pour les uploads audio ─────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB max (limite Groq Whisper)
});

// ─── Multer dédié médias WP (image / vidéo depuis l'éditeur) ──────────────────
// Plafond plus large que l'audio pour accepter des vidéos. Le VRAI plafond reste
// `upload_max_filesize` / `post_max_size` côté WordPress (souvent 64 Mo par défaut).
const uploadWpMedia = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024 }, // 64 MB
});
// Middleware qui renvoie une erreur JSON claire (au lieu d'un 500 opaque) si le
// fichier dépasse la limite — sinon le client n'affiche qu'un message générique.
const wpMediaUpload = (req, res, next) => {
  uploadWpMedia.single('file')(req, res, (err) => {
    if (err) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({
        success: false,
        error: tooBig
          ? 'Fichier trop volumineux (max 64 Mo). Pour une vidéo lourde, préférez un lien YouTube.'
          : 'Téléversement invalide',
      });
    }
    next();
  });
};

// ─── Paramètres serveur (clés API partagées entre utilisateurs) ──────────────
// Stockés dans data/settings.json (gitignorés — jamais versionnés)
const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const readServerSettings = () => {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return {};
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch { return {}; }
};

const writeServerSettings = (payload) => {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(payload, null, 2), 'utf8');
};

// ─── Compte utilisateur ───────────────────────────────────────────────────────
// GET  /api/account — profil du compte connecté
// Fallback Firestore (mode firestore uniquement) : si le profil local est vide
// (nouveau compte Firebase), on lit firstName/lastName/email/avatarUrl depuis la
// collection users. En mysql, la fiche users EST déjà la source → aucun fallback.
app.get('/api/account', requireAuth, async (req, res) => {
  const profile = await getProfile(req.user);
  const tfa     = await get2fa(tfaKey(req.user));

  let fb = {};
  const profileIsEmpty = !profile.nom && !profile.prenom && !profile.email;
  if (DATA_BACKEND !== 'mysql' && profileIsEmpty && firebaseAdmin && req.user.uid) {
    try {
      const doc = await firebaseAdmin.firestore().collection('users').doc(req.user.uid).get();
      if (doc.exists) {
        const d = doc.data();
        fb = { nom: d.lastName || '', prenom: d.firstName || '', email: d.email || '', avatarUrl: d.avatarUrl || '' };
        // Persister en local pour les prochains appels (évite un aller-retour Firestore à chaque fois)
        await setProfile(req.user, { ...fb, updatedAt: Date.now() });
      }
    } catch (e) { console.warn('[account] Firestore fallback :', e.message); }
  }

  res.json({
    username:    req.user.username,
    role:        req.user.role || 'cq_ia',
    nom:         profile.nom       || fb.nom       || '',
    prenom:      profile.prenom    || fb.prenom    || '',
    email:       profile.email     || fb.email     || '',
    avatarUrl:   profile.avatarUrl || fb.avatarUrl || '',
    twoFaEnabled: !!tfa.enabled,
    twoFaMethod:  tfa.method || 'none',
  });
});

// PUT  /api/account — mettre à jour nom, prénom, email, avatarUrl
// Sync Firestore : l'avatarUrl est répercuté dans la collection users
// pour que la page Équipe affiche la vraie photo des membres. En mysql, écrire
// la fiche users EST cette synchronisation (la page Équipe lit getUsers).
app.put('/api/account', requireAuth, async (req, res) => {
  const { nom, prenom, email, avatarUrl, prompts } = req.body || {};
  if (avatarUrl && !avatarUrl.startsWith('https://') && !avatarUrl.startsWith('data:image/')) {
    return res.status(400).json({ error: 'avatarUrl invalide — doit commencer par https:// ou data:image/' });
  }
  // Prompts personnels : objet de chaînes, bornées. Sans plafond, un collage
  // malheureux logerait un article entier dans la fiche utilisateur.
  if (prompts !== undefined) {
    if (typeof prompts !== 'object' || prompts === null || Array.isArray(prompts)) {
      return res.status(400).json({ error: 'prompts invalide — objet attendu' });
    }
    for (const [cle, val] of Object.entries(prompts)) {
      if (typeof val !== 'string')  return res.status(400).json({ error: `prompts.${cle} doit être une chaîne` });
      if (val.length > 8000)        return res.status(400).json({ error: `prompts.${cle} dépasse 8000 caractères` });
    }
  }
  const existing = await getProfile(req.user);
  const saved = await setProfile(req.user, {
    ...existing, nom, prenom, email, avatarUrl, updatedAt: Date.now(),
    // Omis quand le client ne l'envoie pas : `prompts: undefined` écraserait la clé.
    ...(prompts !== undefined ? { prompts } : {}),
  });
  if (!saved) {
    // mysql : aucune fiche users pour ce compte (cas du break-glass .env s'il n'a
    // pas de ligne). On refuse explicitement plutôt que de perdre la saisie.
    return res.status(400).json({ error: 'Aucune fiche utilisateur associée à ce compte — profil non modifiable' });
  }

  // Sync vers Firestore (non bloquant) — page Équipe lit avatarUrl depuis la collection users
  if (DATA_BACKEND !== 'mysql' && firebaseAdmin && req.user.uid) {
    const update = {};
    if (nom       !== undefined) update.lastName  = nom       || '';
    if (prenom    !== undefined) update.firstName = prenom    || '';
    if (avatarUrl !== undefined) update.avatarUrl = avatarUrl || '';
    if (Object.keys(update).length > 0) {
      firebaseAdmin.firestore().collection('users').doc(req.user.uid)
        .update(update).catch(e => console.warn('[account] Firestore sync :', e.message));
    }
  }

  res.json({ success: true });
});

// POST /api/account/avatar — upload d'une photo de profil (retourne data URL)
const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
app.post('/api/account/avatar', requireAuth, avatarUpload.single('avatar'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu' });
  const mime = req.file.mimetype;
  if (!mime.startsWith('image/')) return res.status(400).json({ error: 'Fichier image requis' });
  // Vérification par magic bytes (non contournable via Content-Type)
  const MAGIC = [
    [0xFF, 0xD8, 0xFF],        // JPEG
    [0x89, 0x50, 0x4E, 0x47], // PNG
    [0x47, 0x49, 0x46],        // GIF
    [0x52, 0x49, 0x46, 0x46], // WebP (RIFF)
  ];
  const buf = req.file.buffer;
  const isValidImage = MAGIC.some(m => m.every((b, i) => buf[i] === b));
  if (!isValidImage) return res.status(400).json({ error: 'Format non supporté — JPEG, PNG, GIF ou WebP uniquement' });
  const dataUrl = `data:${mime};base64,${req.file.buffer.toString('base64')}`;
  res.json({ success: true, avatarUrl: dataUrl });
});

// ─── 2FA endpoints ────────────────────────────────────────────────────────────
// POST /api/2fa/setup-totp — génère un secret TOTP + QR code (non activé)
app.post('/api/2fa/setup-totp', requireAuth, async (req, res) => {
  const username = req.user.username;
  const secret   = speakeasy.generateSecret({ name: `TONTON AI (${username})`, length: 20 });
  const tfa = await get2fa(tfaKey(req.user));
  // Stocker le secret en attente (pas encore activé)
  await set2fa(tfaKey(req.user), { ...tfa, pendingTotpSecret: secret.base32 });
  try {
    const qrDataUrl = await QRCode.toDataURL(secret.otpauth_url);
    res.json({ success: true, secret: secret.base32, qrCode: qrDataUrl });
  } catch (e) {
    res.status(500).json({ error: 'Erreur génération QR code' });
  }
});

// POST /api/2fa/enable-totp — vérifie le code TOTP et active
app.post('/api/2fa/enable-totp', requireAuth, async (req, res) => {
  const { code } = req.body || {};
  const tfa = await get2fa(tfaKey(req.user));
  if (!tfa.pendingTotpSecret) return res.status(400).json({ error: 'Aucun secret TOTP en attente — relancez la configuration' });
  const valid = speakeasy.totp.verify({ secret: tfa.pendingTotpSecret, encoding: 'base32', token: (code || '').replace(/\s/g, ''), window: 1 });
  if (!valid) return res.status(400).json({ error: 'Code incorrect — vérifiez votre application authenticator' });
  await set2fa(tfaKey(req.user), { enabled: true, method: 'totp', totpSecret: tfa.pendingTotpSecret });
  res.json({ success: true });
});

// POST /api/2fa/setup-email — envoie un code de vérification par email
app.post('/api/2fa/setup-email', requireAuth, async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'Email requis' });
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  const tfa = await get2fa(tfaKey(req.user));
  await set2fa(tfaKey(req.user), { ...tfa, pendingEmail: email, pendingEmailCode: hashOtp(code), pendingEmailExpiry: Date.now() + 10 * 60 * 1000 });
  try {
    await sendEmailOtp(email, code);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: `Échec envoi email : ${e.message}` });
  }
});

// POST /api/2fa/enable-email — vérifie le code email et active
app.post('/api/2fa/enable-email', requireAuth, async (req, res) => {
  const { code } = req.body || {};
  const tfa = await get2fa(tfaKey(req.user));
  if (!tfa.pendingEmailCode) return res.status(400).json({ error: 'Aucun code en attente — relancez la configuration' });
  if (hashOtp(code) !== tfa.pendingEmailCode || Date.now() > (tfa.pendingEmailExpiry || 0)) {
    return res.status(400).json({ error: 'Code incorrect ou expiré' });
  }
  // L'adresse validée devient aussi l'email de contact du profil — en mysql cela
  // écrit data.profileEmail, JAMAIS users.email (identité de connexion).
  const profile = await getProfile(req.user);
  await setProfile(req.user, { ...profile, email: tfa.pendingEmail });
  await set2fa(tfaKey(req.user), { enabled: true, method: 'email', email: tfa.pendingEmail });
  res.json({ success: true });
});

// DELETE /api/2fa — désactiver la 2FA
app.delete('/api/2fa', requireAuth, async (req, res) => {
  await set2fa(tfaKey(req.user), { enabled: false, method: 'none' });
  res.json({ success: true });
});

// GET /api/settings — retourne les paramètres partagés (clés API de l'équipe)
app.get('/api/settings', requireAuth, (req, res) => {
  const settings = readServerSettings();
  if (req.user.role !== 'super_admin') {
    // Clés API non exposées aux rôles inférieurs — le serveur les lit directement depuis settings.json
    const { anthropicKey, groqKey, braveKey, tavilyKey, haloscanKey, smtpPass, smtpUser, smtpHost, smtpFrom, smtpPort, googleSheetsServiceAccountJson, ...safeSettings } = settings;
    return res.json({
      ...safeSettings,
      aiConfigured:          !!(settings.anthropicKey || settings.useLocalProxy),
      haloscanConfigured:    !!settings.haloscanKey,
      googleSheetsConfigured: !!(settings.googleSheetsServiceAccountJson && settings.googleSheetsId),
    });
  }
  res.json(settings);
});

// POST /api/settings — sauvegarde les paramètres partagés (super_admin seulement)
app.post('/api/settings', requireAuth, requireRole('super_admin'), async (req, res) => {
  try {
    const incoming = req.body || {};
    // modelSelections : { [passe]: modele }. Rejeté si le modèle n'existe ni
    // dans MODEL_CASCADE (testé par l'équipe) ni dans l'API Modèles
    // d'Anthropic (fetchAvailableModels, mise en cache 6h) — sans ce
    // garde-fou, une faute de frappe écrite ici ne se découvrirait qu'au
    // premier usage réel de la passe, au lieu d'un refus immédiat et lisible.
    // Un modèle hors MODEL_CASCADE reste accepté (décision du 25/08/2026) :
    // seule son EXISTENCE est vérifiée, pas son appartenance à la liste testée.
    if (incoming.modelSelections !== undefined) {
      const sel = incoming.modelSelections;
      if (typeof sel !== 'object' || sel === null || Array.isArray(sel)) {
        return res.status(400).json({ error: 'modelSelections invalide — objet attendu' });
      }
      const discovered = await fetchAvailableModels();
      const knownModels = new Set([...MODEL_CASCADE, ...(discovered || []).map(m => m.id)]);
      for (const [pass, model] of Object.entries(sel)) {
        if (typeof model !== 'string' || !knownModels.has(model)) {
          return res.status(400).json({ error: `modelSelections.${pass} : modèle « ${model} » introuvable (ni testé par l'équipe, ni connu d'Anthropic)` });
        }
      }
    }
    // Collée à la main dans le formulaire -- une clé JSON invalide ne doit
    // jamais s'enregistrer en silence : la panne n'apparaîtrait qu'au premier
    // tick du cron Google Sheets, illisible pour qui l'a saisie.
    if (incoming.googleSheetsServiceAccountJson) {
      try {
        const sa = JSON.parse(incoming.googleSheetsServiceAccountJson);
        if (!sa.client_email || !sa.private_key) {
          return res.status(400).json({ error: 'Clé de compte de service Google invalide -- champs client_email/private_key manquants' });
        }
      } catch {
        return res.status(400).json({ error: 'Clé de compte de service Google invalide -- JSON illisible' });
      }
    }

    // budgetAlertEmail : une ou plusieurs adresses separees par des virgules.
    // Valide ICI et pas seulement a l'envoi : une adresse mal tapee ne se
    // decouvrirait qu'au premier franchissement du seuil -- c'est-a-dire le
    // jour ou l'alerte compte, et sans que personne ne le voie, puisque le
    // mail partirait dans le vide. Vide est accepte : c'est le repli.
    if (incoming.budgetAlertEmail !== undefined) {
      const brut = String(incoming.budgetAlertEmail || '').trim();
      if (brut) {
        const liste = brut.split(/[,;\s]+/).filter(Boolean);
        const mauvaise = liste.find((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
        if (mauvaise) {
          return res.status(400).json({ error: `Adresse d'alerte budget invalide : « ${mauvaise} »` });
        }
      }
    }

    // batchTuning : bornes défensives (voir BATCH_TUNING_BOUNDS) -- un refus
    // net et lisible ici évite qu'une valeur aberrante (concurrence à 50,
    // timeout à 1 min) ne se découvre qu'au prochain lot lancé, en silence.
    if (incoming.batchTuning !== undefined) {
      const bt = incoming.batchTuning;
      if (typeof bt !== 'object' || bt === null || Array.isArray(bt)) {
        return res.status(400).json({ error: 'batchTuning invalide — objet attendu' });
      }
      for (const key of ['concurrency', 'timeoutMinutes', 'maxEssaisIA']) {
        if (bt[key] === undefined) continue;
        const { min, max } = BATCH_TUNING_BOUNDS[key];
        const n = parseInt(bt[key], 10);
        if (!Number.isFinite(n) || n < min || n > max) {
          return res.status(400).json({ error: `batchTuning.${key} doit être un entier entre ${min} et ${max}` });
        }
      }
      if (bt.retryOnError !== undefined && typeof bt.retryOnError !== 'boolean') {
        return res.status(400).json({ error: 'batchTuning.retryOnError doit être un booléen' });
      }
    }
    const filtered = {};
    for (const key of SETTINGS_WHITELIST) {
      if (key in incoming) filtered[key] = incoming[key];
    }
    writeServerSettings(filtered);
    console.log('[settings] Paramètres équipe sauvegardés');
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Erreur lors de la sauvegarde des paramètres' });
  }
});

// ─── Tarification modèles Anthropic (auto depuis LiteLLM) ───────────────────
// LiteLLM maintient une base JSON publique (mise à jour par la communauté).
// Rafraîchie côté serveur toutes les 6h — aucune action manuelle requise.
const ANTHROPIC_MODELS  = ['claude-opus-4-5', 'claude-sonnet-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'];
const PRICING_TTL_MS    = 6 * 60 * 60 * 1000; // 6h
const _pricingCache     = { data: null, fetchedAt: 0 };
// Blob LiteLLM COMPLET (pas seulement ANTHROPIC_MODELS) — sert de source de prix
// INDICATIF pour un modèle « découvert » via l'API Modèles d'Anthropic mais pas
// encore testé par l'équipe (donc absent de MODEL_CASCADE). Tarif communautaire,
// jamais montré comme définitif — voir indicativePricingFor.
const _litellmRawCache  = { data: null, fetchedAt: 0 };

const fetchModelPricing = async () => {
  if (_pricingCache.data && Date.now() - _pricingCache.fetchedAt < PRICING_TTL_MS) {
    return _pricingCache.data;
  }
  try {
    const resp = await axios.get(
      'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
      { timeout: 15000 }
    );
    const all = resp.data || {};
    _litellmRawCache.data      = all;
    _litellmRawCache.fetchedAt = Date.now();
    const pricing = {};
    for (const modelId of ANTHROPIC_MODELS) {
      const entry = all[modelId];
      if (entry?.input_cost_per_token != null) {
        const inVal  = parseFloat(entry.input_cost_per_token)  * 1_000_000;
        const outVal = parseFloat(entry.output_cost_per_token) * 1_000_000;
        // Validation de plage : rejette les valeurs aberrantes (0, NaN, > $200/MTok)
        if (inVal > 0 && outVal > 0 && inVal < 200 && outVal < 200) {
          pricing[modelId] = { input: inVal, output: outVal };
        }
      }
    }
    if (Object.keys(pricing).length > 0) {
      _pricingCache.data      = pricing;
      _pricingCache.fetchedAt = Date.now();
      console.log('[pricing] Tarifs LiteLLM —',
        Object.entries(pricing).map(([k, v]) => `${k}: $${v.input}/$${v.output}`).join(' | '));
    }
  } catch (e) {
    console.warn('[pricing] ATTENTION LiteLLM inaccessible — fallback hardcodé :', e.message);
  }
  return _pricingCache.data;
};

/**
 * Prix INDICATIF d'un modèle absent de MODEL_CASCADE, lu dans le blob LiteLLM
 * complet (déjà en cache — aucun appel réseau supplémentaire). `null` si le
 * modèle n'y figure pas ou si le blob n'a encore jamais été récupéré (ex.
 * juste après un redémarrage serveur, avant le premier fetchModelPricing()).
 * Même validation de plage que le prix curated : une valeur aberrante ne doit
 * pas s'afficher comme un prix indicatif crédible.
 */
const indicativePricingFor = (modelId) => {
  const entry = _litellmRawCache.data && _litellmRawCache.data[modelId];
  if (!entry || entry.input_cost_per_token == null) return null;
  const input  = parseFloat(entry.input_cost_per_token)  * 1_000_000;
  const output = parseFloat(entry.output_cost_per_token) * 1_000_000;
  if (!(input > 0 && output > 0 && input < 200 && output < 200)) return null;
  return { input, output };
};

// Fetch non bloquant au démarrage du serveur
fetchModelPricing().catch(() => {});

// GET /api/model-pricing — tarifs Anthropic à jour (tous rôles authentifiés)
app.get('/api/model-pricing', requireAuth, async (req, res) => {
  const pricing = await fetchModelPricing();
  res.json({ pricing: pricing || {}, fetchedAt: _pricingCache.fetchedAt, source: 'litellm' });
});

// ─── Proxy Brave Search (clé lue depuis settings.json — jamais exposée au navigateur) ──
app.get('/api/brave', requireAuth, async (req, res) => {
  const { q, freshness, country, search_lang } = req.query;
  if (!q) return res.status(400).json({ error: 'Paramètre q requis' });
  const braveKey = readServerSettings().braveKey;
  if (!braveKey) return res.status(503).json({ error: 'Clé Brave Search non configurée' });
  try {
    // Locale pilotée par le client (marché de l'article) — défaut FR (app francophone).
    // Sanitisée : code pays/langue alpha 2-5 lettres, sinon repli.
    const code = (v, fb) => (typeof v === 'string' && /^[a-zA-Z]{2,5}$/.test(v)) ? v.toLowerCase() : fb;
    const params = { q, count: 8, country: code(country, 'fr'), search_lang: code(search_lang, 'fr') };
    if (freshness) params.freshness = freshness;
    const resp = await axios.get('https://api.search.brave.com/res/v1/web/search', {
      headers: { 'Accept': 'application/json', 'X-Subscription-Token': braveKey },
      params,
      timeout: 10000,
    });
    if (!resp.headers['content-type']?.includes('application/json')) {
      return res.status(502).json({ error: 'Réponse Brave invalide' });
    }
    res.json(resp.data);
  } catch (e) {
    console.error('[brave]', e.message);
    res.status(e.response?.status || 500).json({ error: 'Erreur Brave Search' });
  }
});

// ─── Proxy Tavily (clé lue depuis settings.json — jamais exposée au navigateur) ────────
app.post('/api/tavily', requireAuth, async (req, res) => {
  const { query, search_depth = 'advanced', max_results = 8, days, exclude_domains = [] } = req.body;
  if (!query) return res.status(400).json({ error: 'Paramètre query requis' });
  const tavilyKey = readServerSettings().tavilyKey;
  if (!tavilyKey) return res.status(503).json({ error: 'Clé Tavily non configurée' });
  try {
    const resp = await axios.post('https://api.tavily.com/search', {
      api_key: tavilyKey, query, search_depth, max_results,
      include_answer: false, include_raw_content: false,
      ...(days ? { days } : {}),
      exclude_domains,
    }, { timeout: 20000 });
    if (!resp.headers['content-type']?.includes('application/json')) {
      return res.status(502).json({ error: 'Réponse Tavily invalide' });
    }
    res.json(resp.data);
  } catch (e) {
    console.error('[tavily]', e.message);
    res.status(e.response?.status || 500).json({ error: 'Erreur Tavily Search' });
  }
});

// ─── Proxy SearXNG (instances tierces — requêtes passent par le serveur, pas le navigateur) ─
const SEARXNG_INSTANCES = ['https://searx.be', 'https://search.mdosch.de', 'https://searx.fmac.xyz'];
app.get('/api/searxng', requireAuth, async (req, res) => {
  const { q, time_range = 'month', language = 'fr' } = req.query;
  if (!q) return res.status(400).json({ error: 'Paramètre q requis' });
  for (const instance of SEARXNG_INSTANCES) {
    try {
      const resp = await axios.get(`${instance}/search`, {
        params: { q, format: 'json', language, time_range, categories: 'general' },
        headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; TontonAI/1.0)' },
        timeout: 10000,
      });
      if (resp.headers['content-type']?.includes('application/json') && resp.data?.results) {
        return res.json(resp.data);
      }
    } catch {}
  }
  res.status(503).json({ error: 'SearXNG inaccessible', results: [] });
});

// ─── Haloscan SEO API ────────────────────────────────────────────────────────
// Base URL : https://api.haloscan.com/api  (confirmé dans la doc officielle)
// Auth     : header "haloscan-api-key: {jwt}"
// Endpoints utilisés :
//   GET  /user/credit            → test de connexion
//   POST /keywords/overview      → données SERP par mot-clé (1 appel par mot-clé)
//     body: { keyword, requested_data: ["serp", "metrics"] }
//     → on parse le SERP pour retrouver la position de l'URL de l'article
const HALOSCAN_BASE   = 'https://api.haloscan.com/api';
const haloscanHeaders = (key) => ({
  'haloscan-api-key': key,
  'accept':           'application/json',
  'content-type':     'application/json',
});

// Cherche l'URL de l'article dans un SERP Haloscan (old_serp ou new_serp)
// Retourne { position, diff } ou null si non trouvé
const _findInSerp = (serp, articleUrl) => {
  if (!Array.isArray(serp) || !articleUrl) return null;
  const norm  = (u) => (u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '').toLowerCase();
  const target = norm(articleUrl);
  return serp.find(r => {
    const u = norm(r.url);
    return u === target || u.includes(target) || target.includes(u);
  }) || null;
};

// POST /api/haloscan/test — valide la clé (super_admin seulement)
// La clé peut être passée dans le body (avant sauvegarde) ou lue depuis settings.json
app.post('/api/haloscan/test', requireAuth, requireRole('super_admin'), async (req, res) => {
  const haloscanKey = req.body?.key || readServerSettings().haloscanKey;
  if (!haloscanKey) return res.status(400).json({ error: 'Clé Haloscan manquante — renseignez-la dans le champ puis retestez' });
  try {
    const resp = await axios.request({
      method:  'get',
      url:     `${HALOSCAN_BASE}/user/credit`,
      headers: haloscanHeaders(haloscanKey),
      data:    {},
      timeout: 10000,
    });
    res.json({ success: true, credits: resp.data });
  } catch (e) {
    const status  = e.response?.status;
    const invalid = status === 401 || status === 403;
    console.error('[haloscan/test]', status, e.response?.data || e.message);
    res.status(invalid ? 400 : 500).json({
      success: false,
      error:   invalid ? 'Clé API invalide' : 'Erreur API Haloscan',
      status,
      detail:  e.response?.data || e.message,
    });
  }
});

/**
 * Position Google de l'article pour CHAQUE mot-clé — un appel
 * `POST /keywords/serp/compare` par mot-clé, Haloscan calcule lui-même le diff.
 * Partagé par `POST /api/haloscan/check` (appel manuel/J+0) et `_seoSnapshotCheck`
 * (cron J+7/J+30) — avant ce partage, la même boucle était recopiée aux deux
 * endroits ; l'un des deux a fini par diverger sans que personne ne le remarque
 * (le cron n'avait pas les `dates`). Une seule version, deux appelants.
 */
const _computeKeywordPositions = async (keywords, articleUrl, haloscanKey, period = '1 month') =>
  Promise.all((keywords || []).map(async (keyword) => {
    try {
      const resp = await axios.post(`${HALOSCAN_BASE}/keywords/serp/compare`, {
        keyword,
        period,
      }, {
        headers: haloscanHeaders(haloscanKey),
        timeout: 25000,
      });

      const data    = resp.data;
      const newSerp = data?.results?.new_serp || [];
      const oldSerp = data?.results?.old_serp || [];

      const newEntry = _findInSerp(newSerp, articleUrl);
      const oldEntry = _findInSerp(oldSerp, articleUrl);

      return {
        keyword,
        position:      newEntry?.position ?? null,   // position actuelle (new_serp)
        positionOld:   oldEntry?.position ?? null,   // position période précédente (old_serp)
        haloscanDiff:  newEntry?.diff     ?? null,   // diff calculé par Haloscan ex: "+5", "lost", "new"
        dates:         data?.dates        || [],     // [date_ancienne, date_récente]
        inSerp:        !!newEntry,                   // false = article absent du top 100
      };
    } catch (e) {
      console.warn(`[haloscan] keyword "${keyword}" :`, e.response?.data || e.message);
      return { keyword, position: null, positionOld: null, haloscanDiff: null, inSerp: false,
               error: e.response?.data?.message || e.message };
    }
  }));

// POST /api/haloscan/check — position Google de l'article pour chaque mot-clé
// Réponse : { keyword, position, positionOld, haloscanDiff, dates, inSerp }
app.post('/api/haloscan/check', requireAuth, async (req, res) => {
  const { keywords, articleUrl, period = '1 month' } = req.body;
  const haloscanKey = readServerSettings().haloscanKey;
  if (!haloscanKey)                                 return res.status(503).json({ error: 'Clé Haloscan non configurée' });
  if (!Array.isArray(keywords) || !keywords.length) return res.status(400).json({ error: 'keywords (array) requis' });
  if (!articleUrl)                                  return res.status(400).json({ error: 'articleUrl requis' });

  try {
    const results = await _computeKeywordPositions(keywords, articleUrl, haloscanKey, period);
    res.json({ success: true, results });
  } catch (e) {
    console.error('[haloscan]', e.message);
    res.status(500).json({ error: 'Erreur Haloscan API', detail: e.message });
  }
});

// POST /api/haloscan/evolution — historique complet de position d'une URL pour un mot-clé
// Utilise POST /keywords/serp/pageEvolution — retourne position_history + volume_history
app.post('/api/haloscan/evolution', requireAuth, async (req, res) => {
  const { keyword, articleUrl, firstDate, secondDate } = req.body;
  const haloscanKey = readServerSettings().haloscanKey;
  if (!haloscanKey)  return res.status(503).json({ error: 'Clé Haloscan non configurée' });
  if (!keyword)      return res.status(400).json({ error: 'keyword requis' });
  if (!articleUrl)   return res.status(400).json({ error: 'articleUrl requis' });
  if (!firstDate)    return res.status(400).json({ error: 'firstDate requis (YYYY-MM-DD)' });

  const today = new Date().toISOString().slice(0, 10);
  try {
    const resp = await axios.post(`${HALOSCAN_BASE}/keywords/serp/pageEvolution`, {
      keyword,
      url:         articleUrl,
      first_date:  firstDate,
      second_date: secondDate || today,
    }, {
      headers: haloscanHeaders(haloscanKey),
      timeout: 30000,
    });
    const data = resp.data;
    res.json({
      keyword,
      position_history: data?.results?.position_history || [],
      volume_history:   data?.results?.volume_history   || [],
      dates:            data?.dates || [],
    });
  } catch (e) {
    console.error('[haloscan/evolution]', e.response?.data || e.message);
    res.status(e.response?.status || 500).json({
      error:  'Erreur Haloscan pageEvolution',
      detail: e.response?.data || e.message,
    });
  }
});

// ─── Haloscan cron — snapshots SEO automatiques J+7 / J+30 ──────────────────
// Vérifie toutes les 6h les articles ayant un snapshot en attente.
//
// N'écrivait QUE dans Firestore (`db.collection('articles')`) — jamais mis à
// jour lors du passage à MySQL (bascule prod 2026-07-27). Sur un déploiement
// DATA_BACKEND=mysql, le J+0 est capturé (il passe par firebase.mysql.js →
// POST /articles/:id/seo/init, donc écrit bien dans `seo_tracking`), mais
// aucun code ne relisait jamais cette table pour les échéances J+7/J+30 : le
// tracking restait bloqué à son premier snapshot pour toujours, sans erreur ni
// log qui l'aurait trahi — silence identique au piège `resolveRequestedModel`
// d'avant. Corrigé en donnant au cron une branche MySQL en plus de la branche
// Firestore existante (conservée à l'identique pour un déploiement Firestore).
const _seoSnapshotCheck = async () => {
  const haloscanKey = readServerSettings().haloscanKey;
  if (!haloscanKey) return;

  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();

  if (DATA_BACKEND === 'mysql') {
    const { getPool } = require('./db');
    try {
      const [rows] = await getPool().query(
        `SELECT article_id, keywords, article_url, next_snapshot_type
           FROM seo_tracking
          WHERE enabled = 1 AND completed = 0 AND next_snapshot_at <= ?
          LIMIT 20`,
        [now]
      );
      if (!rows.length) return;
      console.log(`[seo-cron] ${rows.length} article(s) à mettre à jour (mysql)`);

      for (const row of rows) {
        const keywords   = typeof row.keywords === 'string' ? JSON.parse(row.keywords) : row.keywords;
        const articleUrl = row.article_url;
        if (!keywords?.length || !articleUrl) continue;

        try {
          const kwResults   = await _computeKeywordPositions(keywords, articleUrl, haloscanKey);
          const capturedAt  = now;
          const type        = row.next_snapshot_type || 'after_7d';
          const isLast      = type === 'after_30d';
          const nextType    = isLast ? null : 'after_30d';
          const nextAt      = isLast ? Number.MAX_SAFE_INTEGER : capturedAt + (type === 'after_7d' ? 23 * DAY : DAY);

          const conn = await getPool().getConnection();
          try {
            await conn.beginTransaction();
            await conn.query(
              `INSERT INTO seo_snapshots (article_id, type, captured_at, data) VALUES (?,?,?,?)
               ON DUPLICATE KEY UPDATE captured_at=VALUES(captured_at), data=VALUES(data)`,
              [row.article_id, type, capturedAt, JSON.stringify({ results: kwResults })]);
            await conn.query(
              `UPDATE seo_tracking SET last_snapshot_at=?, completed=?, next_snapshot_type=?, next_snapshot_at=? WHERE article_id=?`,
              [capturedAt, isLast ? 1 : 0, nextType, nextAt, row.article_id]);
            await conn.commit();
          } catch (e) {
            await conn.rollback();
            throw e;
          } finally {
            conn.release();
          }
          console.log(`[seo-cron] Snapshot ${type} — article ${row.article_id}`);
        } catch (e) {
          console.warn(`[seo-cron] Article ${row.article_id} :`, e.message);
        }
      }
    } catch (e) {
      console.warn('[seo-cron] Erreur (mysql) :', e.message);
    }
    return;
  }

  if (!firebaseAdmin) return;
  try {
    const db = firebaseAdmin.firestore();

    // Articles avec nextSnapshotAt dépassé et tracking non terminé
    const snap = await db.collection('articles')
      .where('seoTracking.nextSnapshotAt', '<=', now)
      .where('seoTracking.completed', '==', false)
      .limit(20)
      .get();

    if (snap.empty) return;
    console.log(`[seo-cron] ${snap.size} article(s) à mettre à jour`);

    for (const docSnap of snap.docs) {
      const article = docSnap.data();
      const seo     = article.seoTracking || {};
      if (!seo.keywords?.length || !seo.articleUrl) continue;

      try {
        const kwResults = await _computeKeywordPositions(seo.keywords, seo.articleUrl, haloscanKey);

        const capturedAt = now;
        const type       = seo.nextSnapshotType || 'after_7d';
        const snapshot   = { type, capturedAt, results: kwResults };

        // Planification du prochain snapshot
        const isLast = type === 'after_30d';
        const updates = {
          'seoTracking.snapshots':         firebaseAdmin.firestore.FieldValue.arrayUnion(snapshot),
          'seoTracking.lastSnapshotAt':    capturedAt,
          'seoTracking.completed':         isLast,
          'seoTracking.nextSnapshotAt':    isLast ? Number.MAX_SAFE_INTEGER : capturedAt + (type === 'after_7d' ? 23 * DAY : DAY),
          'seoTracking.nextSnapshotType':  isLast ? null : 'after_30d',
        };
        await db.collection('articles').doc(docSnap.id).update(updates);
        console.log(`[seo-cron] Snapshot ${type} — article ${docSnap.id}`);
      } catch (e) {
        console.warn(`[seo-cron] Article ${docSnap.id} :`, e.message);
      }
    }
  } catch (e) {
    console.warn('[seo-cron] Erreur :', e.message);
  }
};

// Lancement 30s après démarrage, puis toutes les 6h
setTimeout(() => {
  _seoSnapshotCheck();
  setInterval(_seoSnapshotCheck, 6 * 60 * 60 * 1000);
}, 30000);

// ─── Dashboard « Effet des MAJ » — cache des historiques de position ─────────
//
// POURQUOI UNE AUTRE SOURCE QUE `seo_snapshots`
// Le suivi J+0/J+7/J+30 relève UNE position par échéance. Mesuré en production
// le 09/11/2026 : 97 positions trouvées sur 988 relevés, soit 9,8 %. Un bilan
// calculé là-dessus porterait sur une vingtaine d'articles en ayant l'air d'en
// couvrir 333. /keywords/serp/pageEvolution renvoie au contraire la COURBE
// complète d'une URL sur un mot-clé — plusieurs points avant la MAJ, plusieurs
// après — donc une médiane au lieu d'un relevé unique.
//
// POURQUOI UN CACHE ET PAS UN APPEL À L'OUVERTURE DE LA PAGE
// 225 couples URL+mot-clé : les rappeler à chaque chargement viderait le budget
// mensuel en quelques jours. Ici chaque couple est rafraîchi au plus une fois
// par semaine (~900 crédits/mois, 9 % du budget). Rien ne se perd à espacer :
// l'appel renvoie l'historique ENTIER, jamais seulement le dernier point.
//
// MySQL uniquement : la table `seo_position_cache` n'existe pas côté Firestore,
// et la prod est en MySQL depuis le 27/07/2026.
const SEO_CACHE_TTL_MS      = 7 * 24 * 60 * 60 * 1000;
// Nombre de couples rafraîchis par passe, calculé pour que TOUT le parc passe au
// moins une fois par TTL. Passes : une toutes les 6 h = 4 par jour ; on vise 24
// passes par cycle (6 jours), soit une marge d'un jour sur le TTL de 7 jours.
// L'ancien plafond fixe (15 par passe, soit 60 par jour) était inférieur au rythme
// requis pour 676 couples (≈ 97 par jour) : une partie du parc restait « sans
// historique » en permanence. Décision Andrianina, 11/12/2026 : Haloscan est à
// volonté pour ce projet.
const SEO_PASSES_PAR_CYCLE    = 24;
const SEO_CACHE_PAR_PASSE_MIN = 15;
const SEO_CACHE_PAR_PASSE = (nombreCouples) =>
  Math.max(SEO_CACHE_PAR_PASSE_MIN, Math.ceil(nombreCouples / SEO_PASSES_PAR_CYCLE));
const SEO_CACHE_MARGE_JOURS = 90;   // historique demandé AVANT la 1ʳᵉ MAJ

const _coupleHash = (url, keyword) => sha256Hex(`${url}|${keyword}`);

// Une URL d'article peut dépasser la taille indexable d'une clé MySQL ; d'où le
// hash. Sérialisation identique côté lecture et côté écriture, sinon le cache
// ne serait jamais retrouvé — et se remplirait en double sans que rien ne crie.
const _parseJsonCol = (v, repli) => {
  if (v == null) return repli;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return repli; }
};

const _haloscanHistorique = async (keyword, articleUrl, firstDate, haloscanKey) => {
  const resp = await axios.post(`${HALOSCAN_BASE}/keywords/serp/pageEvolution`, {
    keyword,
    url:         articleUrl,
    first_date:  firstDate,
    second_date: new Date().toISOString().slice(0, 10),
  }, { headers: haloscanHeaders(haloscanKey), timeout: 30000 });
  return {
    history: resp.data?.results?.position_history || [],
    volume:  resp.data?.results?.volume_history   || [],
  };
};

// Couples (URL + mot-clé) à suivre, dédupliqués, avec la date de la PREMIÈRE
// MAJ — c'est elle qui fixe le début de l'historique demandé. La base porte 333
// suivis pour 155 URL distinctes (rejeux de test) : sans cette déduplication, le
// même couple serait racheté 29 fois à chaque passe.
const _seoCouplesASuivre = async () => {
  const { getPool } = require('./db');
  const [rows] = await getPool().query(
    `SELECT article_url, keywords, created_at
       FROM seo_tracking
      WHERE enabled = 1 AND article_url IS NOT NULL AND article_url <> ''`);
  const couples = new Map();
  for (const r of rows) {
    const url = (r.article_url || '').trim();
    const at  = Number(r.created_at) || null;
    const kws = _parseJsonCol(r.keywords, []);
    if (!url || !at || !Array.isArray(kws)) continue;
    for (const brut of kws) {
      const keyword = String(brut || '').trim();
      if (!keyword) continue;
      const hash = _coupleHash(url, keyword);
      const prec = couples.get(hash);
      if (!prec) couples.set(hash, { hash, url, keyword, firstMajAt: at });
      else prec.firstMajAt = Math.min(prec.firstMajAt, at);
    }
  }
  return [...couples.values()];
};

const _seoCacheEcrire = async (c, { history, volume, erreur }) => {
  const { getPool } = require('./db');
  if (erreur) {
    // UN ÉCHEC N'EFFACE PAS L'HISTORIQUE DÉJÀ EN CACHE. Un timeout passager
    // écraserait sinon une courbe valide par du vide, et le dashboard
    // afficherait « page inconnue d'Haloscan » pour une page parfaitement
    // suivie. Seules la date et l'erreur sont écrites — la date, pour que le
    // couple ne soit pas rappelé à chaque passe et ne brûle pas le budget en
    // boucle sur une URL qui échoue toujours.
    await getPool().query(
      `INSERT INTO seo_position_cache (couple_hash, article_url, keyword, history, volume_history, fetched_at, error)
       VALUES (?,?,?,NULL,NULL,?,?)
       ON DUPLICATE KEY UPDATE fetched_at=VALUES(fetched_at), error=VALUES(error)`,
      [c.hash, c.url, c.keyword, Date.now(), String(erreur).slice(0, 500)]);
    return;
  }
  await getPool().query(
    `INSERT INTO seo_position_cache (couple_hash, article_url, keyword, history, volume_history, fetched_at, error)
     VALUES (?,?,?,?,?,?,NULL)
     ON DUPLICATE KEY UPDATE article_url=VALUES(article_url), keyword=VALUES(keyword),
       history=VALUES(history), volume_history=VALUES(volume_history),
       fetched_at=VALUES(fetched_at), error=NULL`,
    [c.hash, c.url, c.keyword, JSON.stringify(history || []), JSON.stringify(volume || []), Date.now()]);
};

const _seoRafraichirCouple = async (c, haloscanKey) => {
  const base = Number.isFinite(c.firstMajAt) ? c.firstMajAt : Date.now();
  const firstDate = new Date(base - SEO_CACHE_MARGE_JOURS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  try {
    const { history, volume } = await _haloscanHistorique(c.keyword, c.url, firstDate, haloscanKey);
    await _seoCacheEcrire(c, { history, volume });
    return { ok: true, points: history.length };
  } catch (e) {
    const erreur = `${e.response?.status ? `HTTP ${e.response.status} — ` : ''}${e.message}`;
    await _seoCacheEcrire(c, { erreur });
    return { ok: false, erreur };
  }
};

const _seoDashboardRefresh = async () => {
  const haloscanKey = readServerSettings().haloscanKey;
  if (!haloscanKey || DATA_BACKEND !== 'mysql') return;
  const { getPool } = require('./db');
  try {
    const couples = await _seoCouplesASuivre();
    if (!couples.length) return;

    const [cached] = await getPool().query('SELECT couple_hash, fetched_at FROM seo_position_cache');
    const vuLe = new Map(cached.map((r) => [r.couple_hash, Number(r.fetched_at) || 0]));
    const limite = Date.now() - SEO_CACHE_TTL_MS;

    // Les plus anciens d'abord : un couple jamais relevé (0) passe avant un
    // couple vieux de huit jours, donc le premier balayage couvre tout le parc
    // avant de commencer à rafraîchir ce qui est déjà connu.
    const aFaire = couples
      .filter((c) => (vuLe.get(c.hash) || 0) <= limite)
      .sort((a, b) => (vuLe.get(a.hash) || 0) - (vuLe.get(b.hash) || 0))
      .slice(0, SEO_CACHE_PAR_PASSE(couples.length));
    if (!aFaire.length) return;

    console.log(`[seo-dashboard] ${aFaire.length} couple(s) à rafraîchir (parc : ${couples.length})`);
    for (const c of aFaire) {
      const r = await _seoRafraichirCouple(c, haloscanKey);
      if (!r.ok) console.warn(`[seo-dashboard] ${c.keyword} @ ${c.url} :`, r.erreur);
    }
  } catch (e) {
    console.warn('[seo-dashboard] Erreur :', e.message);
  }
};

// Ordonnanceur SÉPARÉ de celui de _seoSnapshotCheck, décalé de 60 s : au
// démarrage les deux taperaient sinon sur Haloscan en même temps, et une panne
// de l'un emporterait l'autre.
setTimeout(() => {
  _seoDashboardRefresh();
  setInterval(_seoDashboardRefresh, 6 * 60 * 60 * 1000);
}, 90000);

// GET /api/haloscan/dashboard — matière PREMIÈRE du bilan « Effet des MAJ ».
//
// La route ne calcule RIEN : elle sert les suivis et le cache, l'agrégation
// (médianes, fenêtres, seuil de bruit) vit dans src/utils/seoEffect.js, testée
// sans base ni réseau. Un seul endroit où les règles se lisent et se changent.
app.get('/api/haloscan/dashboard', requireAuth, requireRole('super_admin'), async (_req, res) => {
  if (DATA_BACKEND !== 'mysql') {
    return res.status(501).json({ error: 'Le bilan « Effet des MAJ » nécessite le backend MySQL' });
  }
  const { getPool } = require('./db');
  try {
    const [tracks] = await getPool().query(
      `SELECT article_id, keywords, article_url, created_at
         FROM seo_tracking WHERE enabled = 1`);

    // `articles` n'est interrogée que pour id/title/url : un SELECT * y
    // ramènerait le HTML complet de chaque article (30+ secondes documentées
    // ailleurs dans ce fichier).
    let titres = new Map();
    const ids = tracks.map((t) => t.article_id).filter(Boolean);
    if (ids.length) {
      const [arts] = await getPool().query(
        `SELECT id, title, url FROM articles WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
      titres = new Map(arts.map((a) => [a.id, a]));
    }

    const [cacheRows] = await getPool().query(
      'SELECT article_url, keyword, history, fetched_at, error FROM seo_position_cache');

    // Relevés « before » du suivi existant : repli quand l'historique Haloscan
    // ne remonte pas avant la MAJ. Une mesure unique, mais prise le jour même —
    // la jeter reviendrait à déclarer « pas de position avant » une page dont on
    // a précisément la position d'avant.
    const [avantRows] = await getPool().query(
      "SELECT article_id, captured_at, data FROM seo_snapshots WHERE type = 'before'");

    res.json({
      trackings: tracks.map((t) => {
        const a = titres.get(t.article_id) || {};
        return {
          articleId: t.article_id,
          title:     a.title || '',
          url:       a.url || t.article_url || '',
          keywords:  _parseJsonCol(t.keywords, []),
          createdAt: Number(t.created_at) || null,
        };
      }),
      cache: cacheRows.map((c) => ({
        articleUrl: c.article_url,
        keyword:    c.keyword,
        history:    _parseJsonCol(c.history, null),
        fetchedAt:  Number(c.fetched_at) || null,
        error:      c.error || null,
      })),
      beforeSnapshots: avantRows.map((s) => ({
        articleId:  s.article_id,
        capturedAt: Number(s.captured_at) || null,
        results:    _parseJsonCol(s.data, {})?.results || [],
      })),
    });
  } catch (e) {
    console.error('[seo-dashboard]', e.message);
    res.status(500).json({ error: 'Erreur lecture du bilan', detail: e.message });
  }
});

// POST /api/haloscan/dashboard/refresh — rafraîchit UN couple, hors délai.
// Le cron attend sept jours ; quand on veut voir l'effet d'une MAJ tout de
// suite, attendre une semaine sans recours est une impasse. Borné à un couple
// par appel : un « tout rafraîchir » depuis l'interface viderait le budget.
app.post('/api/haloscan/dashboard/refresh', requireAuth, requireRole('super_admin'), async (req, res) => {
  const { articleUrl, keyword, firstMajAt } = req.body || {};
  const haloscanKey = readServerSettings().haloscanKey;
  if (!haloscanKey)                 return res.status(503).json({ error: 'Clé Haloscan non configurée' });
  if (DATA_BACKEND !== 'mysql')     return res.status(501).json({ error: 'Backend MySQL requis' });
  if (!articleUrl || !keyword)      return res.status(400).json({ error: 'articleUrl et keyword requis' });

  const url = String(articleUrl).trim();
  const kw  = String(keyword).trim();
  const r = await _seoRafraichirCouple(
    { hash: _coupleHash(url, kw), url, keyword: kw, firstMajAt: Number(firstMajAt) || Date.now() },
    haloscanKey);
  if (!r.ok) return res.status(502).json({ error: 'Erreur Haloscan pageEvolution', detail: r.erreur });
  res.json({ success: true, points: r.points });
});

// ─── Orchestrateur de batches (chantier MAJ en masse, Phase 5) ───────────────
// Réclame les batch_items en_attente et les traite un par un (borné par
// concurrence) via le runner headless de la Phase 1 -- voir
// src/server/batchOrchestrator.js pour le détail. MySQL uniquement : les
// batches (Phase 2) n'existent pas côté Firestore.

// Échappement minimal pour interpoler du texte (mot-clé, message d'erreur,
// nom du lanceur) dans le HTML de l'email de fin de lot -- ce texte peut
// provenir d'une réponse IA (message d'erreur d'audit) ou d'un import Sheet,
// jamais d'une saisie de confiance.
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Destinataire fixe temporaire pour valider le rendu de l'email en conditions
// réelles (demande explicite d'Andrianina, août 2026) -- à retirer ou rendre
// paramétrable une fois l'email validé.
const BATCH_EMAIL_TEST_CC = 'andrianina@publithings.com';

const BATCH_ITEM_STATUS_META = {
  fait:       { label: 'Fait',       color: '#059669', bg: '#ecfdf5' },
  erreur:     { label: 'Erreur',     color: '#dc2626', bg: '#fef2f2' },
  a_revoir:   { label: 'À revoir',   color: '#7c3aed', bg: '#f5f3ff' },
  en_attente: { label: 'En attente', color: '#d97706', bg: '#fffbeb' },
  en_cours:   { label: 'En cours',   color: '#2563eb', bg: '#eff6ff' },
};

/**
 * Envoie l'email de fin de lot (destinataire + design "Un email bien
 * désigné" demandés explicitement) -- appelé UNE SEULE fois par lot grâce à
 * la réclamation atomique de PUT /batches/:id/items/:itemId (`shouldNotify`).
 * Chaque article "Fait" attend toujours une relecture humaine : l'email le
 * dit explicitement, aucune publication n'est automatique.
 */
const sendBatchCompletionEmail = async (batchId) => {
  const { getPool: getBatchEmailPool } = require('./db');
  const pool = getBatchEmailPool();
  const [[batch]] = await pool.query('SELECT * FROM batches WHERE id=?', [batchId]);
  if (!batch) return;
  const [items] = await pool.query('SELECT * FROM batch_items WHERE batch_id=? ORDER BY id', [batchId]);
  if (!items.length) return;

  let launcherEmail = null;
  if (batch.launched_by) {
    const [[user]] = await pool.query('SELECT email FROM users WHERE uid=? LIMIT 1', [batch.launched_by]);
    launcherEmail = user?.email || null;
  }
  const recipients = [...new Set([launcherEmail, BATCH_EMAIL_TEST_CC].filter(Boolean))];
  if (!recipients.length) return;

  const appUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
  const doneCount = items.filter((i) => i.status === 'fait').length;
  const errorCount = items.filter((i) => i.status === 'erreur').length;

  // Lien direct vers la relecture (?articleId=..., voir Articles.jsx) --
  // sans lui, un article "Fait" n'a aucun moyen d'être rouvert depuis l'email
  // (demande explicite : les rédacteurs ne savaient pas où cliquer). Seuls
  // les items "fait" en portent un -- un item "erreur"/"en_cours" n'a jamais
  // d'article_id (voir pipeline.js, la persistance n'a lieu qu'en fin de run).
  const reviewUrl = (it) => (it.status === 'fait' && it.article_id
    ? `${appUrl}/?articleId=${encodeURIComponent(it.article_id)}`
    : null);

  const rowsHtml = items.map((it) => {
    const meta = BATCH_ITEM_STATUS_META[it.status] || { label: it.status, color: '#6b7280', bg: '#f9fafb' };
    const url = it.article_url || '';
    const review = reviewUrl(it);
    return `<tr>
        <td style="padding:12px 16px;border-bottom:1px solid #f0f0f0;font-size:13px;color:#111">
          <a href="${escapeHtml(url)}" style="color:#111;text-decoration:none;font-weight:600" target="_blank" rel="noopener noreferrer">${escapeHtml(url.replace(/^https?:\/\//, ''))}</a>
          <div style="color:#888;font-size:12px;margin-top:2px">${escapeHtml(it.target_keyword || '—')}</div>
        </td>
        <td style="padding:12px 16px;border-bottom:1px solid #f0f0f0;text-align:right;white-space:nowrap">
          <span style="display:inline-block;background:${meta.bg};color:${meta.color};font-size:11px;font-weight:700;padding:4px 10px;border-radius:999px;text-transform:uppercase;letter-spacing:0.04em">${escapeHtml(meta.label)}</span>
          ${it.error_message ? `<div style="color:#dc2626;font-size:11px;margin-top:4px;max-width:220px">${escapeHtml(it.error_message)}</div>` : ''}
          ${review ? `<div style="margin-top:6px"><a href="${escapeHtml(review)}" style="color:#0d9488;text-decoration:none;font-size:12px;font-weight:700">Relire →</a></div>` : ''}
        </td>
      </tr>`;
  }).join('');

  const subject = `TONTON AI — Lot terminé (${doneCount}/${items.length} article${items.length > 1 ? 's' : ''})`;
  const textBody = [
    `Le lot lancé le ${new Date(batch.launched_at).toLocaleString('fr-FR')} est terminé.`,
    `${doneCount} fait(s), ${errorCount} erreur(s) sur ${items.length} article(s).`,
    '',
    ...items.map((it) => {
      const review = reviewUrl(it);
      return `- [${(BATCH_ITEM_STATUS_META[it.status] || { label: it.status }).label}] ${it.article_url}${review ? ` -- relire : ${review}` : ''}`;
    }),
    '',
    `Voir : ${appUrl}/lots`,
    '',
    "L'équipe PUBLITHINGS",
  ].join('\n');

  const htmlBody = `<div style="font-family:'Segoe UI',Arial,sans-serif;max-width:560px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb">
      <div style="background:#111;padding:32px 36px 24px">
        <p style="margin:0;color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.02em">TONTON AI</p>
        <p style="margin:4px 0 0;color:#aaa;font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:0.08em">MAJ EN LOT</p>
      </div>
      <div style="padding:32px 36px 12px">
        <p style="margin:0 0 8px;font-size:20px;font-weight:700;color:#111">Lot terminé</p>
        <p style="margin:0 0 20px;color:#555;font-size:14px;line-height:1.6">
          Lancé le ${escapeHtml(new Date(batch.launched_at).toLocaleString('fr-FR'))} par <strong>${escapeHtml(batch.launched_by_name || 'Batch')}</strong>.
        </p>
        <table style="width:100%;border-collapse:separate;border-spacing:8px 0;margin:0 0 8px;table-layout:fixed">
          <tr>
            <td style="background:#ecfdf5;border-radius:12px;padding:16px;text-align:center">
              <div style="font-size:22px;font-weight:800;color:#059669">${doneCount}</div>
              <div style="font-size:11px;color:#059669;text-transform:uppercase;font-weight:700;letter-spacing:0.04em">Fait${doneCount > 1 ? 's' : ''}</div>
            </td>
            <td style="background:#fef2f2;border-radius:12px;padding:16px;text-align:center">
              <div style="font-size:22px;font-weight:800;color:#dc2626">${errorCount}</div>
              <div style="font-size:11px;color:#dc2626;text-transform:uppercase;font-weight:700;letter-spacing:0.04em">Erreur${errorCount > 1 ? 's' : ''}</div>
            </td>
            <td style="background:#f9fafb;border-radius:12px;padding:16px;text-align:center">
              <div style="font-size:22px;font-weight:800;color:#111">${items.length}</div>
              <div style="font-size:11px;color:#6b7280;text-transform:uppercase;font-weight:700;letter-spacing:0.04em">Total</div>
            </td>
          </tr>
        </table>
      </div>
      <table style="width:100%;border-collapse:collapse">
        ${rowsHtml}
      </table>
      <div style="padding:24px 36px 32px">
        <a href="${appUrl}/lots" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:14px 28px;border-radius:999px">
          Voir le détail →
        </a>
        <p style="margin:20px 0 0;color:#9ca3af;font-size:12px;line-height:1.5">
          Chaque article « Fait » attend une relecture humaine avant publication -- rien n'a été publié automatiquement.
        </p>
      </div>
    </div>`;

  await sendTicketEmail(recipients, subject, textBody, htmlBody);
};

// Instance partagée entre le cron ci-dessous et POST /api/internal/gsheet-sync
// (bouton "Synchroniser maintenant") -- null tant que DATA_BACKEND=firestore.
let googleSheetSyncInstance = null;
// Export « MAJ » vers Google Sheets (src/server/majSheetExport.js) -- même
// partage que ci-dessus entre son cron (15 min) et POST /api/internal/maj-sheet-export.
let majSheetExportInstance = null;
// Export « Mises à jour plateforme » (src/server/majPlateformeExport.js) : une
// ligne par MAJ faite dans Tonton, vers le Sheet « Logs des actions rédacteurs
// sites Publithings » (rempli chaque matin par le script d'Angelo depuis
// WordPress). Cron QUOTIDIEN + POST /api/internal/maj-plateforme-export.
let majPlateformeExportInstance = null;
// Sheet cible par défaut (demande du 04/12/2026) ; réglage serveur
// `googleSheetsPlateformeExportId` pour en changer sans redéployer.
const PLATEFORME_SHEET_ID_DEFAUT = '1yWUg1Py3sKT8lygU8H48YBGTbbGqEbgLD_Y_Qo8t-Mc';
const plateformeSheetId = (settings) => settings.googleSheetsPlateformeExportId || PLATEFORME_SHEET_ID_DEFAUT;
// Lecture de l'onglet « Commande MAJ » (src/server/commandeMajSheet.js).
let commandeMajSyncInstance = null;
// Clé de compte de service : réglage Paramètres en priorité (comme gsheet-sync),
// à défaut le fichier local data/google-sheets-service-account.json. Renvoie
// { serviceAccount } ou { error } -- ne journalise ni ne renvoie jamais la clé.
const loadGoogleServiceAccount = (settings) => {
  let raw = settings.googleSheetsServiceAccountJson;
  if (!raw) {
    try {
      raw = fs.readFileSync(path.join(DATA_DIR, 'google-sheets-service-account.json'), 'utf8');
    } catch { return { error: 'absente' }; }
  }
  try {
    const sa = JSON.parse(raw);
    if (!sa.client_email || !sa.private_key) return { error: 'incomplète (client_email/private_key manquants)' };
    return { serviceAccount: sa };
  } catch { return { error: 'illisible (JSON invalide)' }; }
};
// Orchestrateur "MAJ en lot" de CE processus -- exposé à
// GET /api/internal/batch-diagnostics. null tant que DATA_BACKEND=firestore.
let batchOrchestratorInstance = null;
// Colonne batch_items.heartbeat_at présente ? (migration
// alter-add-batch-item-heartbeat.sql) -- vérifié au démarrage puis toutes les
// 10 min : tant qu'elle manque, l'orchestrateur retombe sur la détection des
// orphelins par started_at, sans jamais planter.
let batchHeartbeatAvailable = false;

if (DATA_BACKEND === 'mysql') {
  const {
    createBatchOrchestrator,
    DEFAULT_CONCURRENCY: BATCH_DEFAULT_CONCURRENCY,
    HEARTBEAT_INTERVAL_MS: BATCH_HEARTBEAT_INTERVAL_MS,
  } = require('./src/server/batchOrchestrator');
  const { getPool: getBatchPool } = require('./db');
  const { updateBatchItem, requeueBatchItem } = require('./src/server/batchItemStore');
  const refreshBatchHeartbeatAvailability = async () => {
    try {
      const [rows] = await getBatchPool().query("SHOW COLUMNS FROM batch_items LIKE 'heartbeat_at'");
      const available = Array.isArray(rows) && rows.length > 0;
      if (available !== batchHeartbeatAvailable) {
        console.log(`[batch] Battement de cœur ${available ? 'ACTIVÉ (colonne heartbeat_at présente)' : 'indisponible (colonne heartbeat_at absente -- migration alter-add-batch-item-heartbeat.sql)'}`);
      }
      batchHeartbeatAvailable = available;
    } catch (e) {
      console.error('[batch] Vérification de la colonne heartbeat_at impossible :', e.message);
    }
  };
  const batchOrchestrator = createBatchOrchestrator({
    getPool: getBatchPool,
    jwt,
    jwtSecret: JWT_SECRET,
    fetchModelPricing,
    // Choix de modèle par passe (Paramètres -> Gestion des modèles IA), lus depuis
    // data/settings.json -- même source que POST/GET /api/settings. Sans ça, "MAJ en
    // lot" ignorait totalement ces réglages (voir JSDoc de createBatchOrchestrator).
    getModelSelections: () => readServerSettings().modelSelections || null,
    apiBaseUrl: `${IS_PROD ? 'https://maj.stomos.net' : `http://127.0.0.1:${PORT}`}/api`,
    // Valeur figée de repli SEULEMENT -- la variable d'environnement reste un
    // simple point d'ajustement pour qui aurait un jour la main sur le .env de
    // cet hébergement mutualisé (personne aujourd'hui). Le VRAI réglage, posé
    // depuis Paramètres -> Traitement en lot, vit dans getConcurrency
    // ci-dessous -- lu à chaque tick, sans redémarrage.
    concurrency: parseInt(process.env.BATCH_ORCHESTRATOR_CONCURRENCY, 10) || BATCH_DEFAULT_CONCURRENCY,
    getConcurrency: () => getBatchTuning().concurrency,
    getMaxEssaisIA: () => getBatchTuning().maxEssaisIA,
    getTimeoutMs: () => getBatchTuning().timeoutMinutes * 60 * 1000,
    getRetryOnError: () => getBatchTuning().retryOnError,
    getUseHeartbeat: () => batchHeartbeatAvailable,
    // Le report d'un résultat passe par l'URL publique de CE serveur : s'il
    // redémarre ou sature à ce moment-là, quelques nouveaux essais plutôt que
    // de laisser l'item "en_cours" (voir withReportRetry).
    reportRetryDelaysMs: [3000, 10000, 30000],
    // Résultat d'un article écrit DIRECTEMENT en base (même logique que les
    // routes PUT .../items/:itemId et POST .../requeue) -- plus d'appel HTTP
    // vers l'URL publique de ce même serveur, injoignable plusieurs minutes
    // après chaque redémarrage (incident du 01/10/2026).
    updateItemFn: (item, patch) => updateBatchItem(getBatchPool(), item.batch_id, item.id, patch),
    requeueItemFn: (item, errorMessage) => requeueBatchItem(getBatchPool(), item.batch_id, item.id, errorMessage),
    onLog: (msg) => console.log(msg),
    onBatchDone: sendBatchCompletionEmail,
  });
  batchOrchestratorInstance = batchOrchestrator;
  // Démarrage 10s après le boot (laisse le pool DB se stabiliser), puis un
  // tick toutes les 15s -- assez réactif pour qu'un lot lancé depuis /lots ne
  // traîne pas en "en attente", sans marteler la base entre deux lots.
  //
  // Plus de repairZombies() ici (30 min, au démarrage + toutes les 30 min) :
  // CHAQUE tick remet désormais en file les items orphelins sous le verrou de
  // réclamation (battement de cœur absent depuis 3 min, ou à défaut délai du
  // pipeline + 5 min) -- voir claimNext, incident du 01/10/2026 (lot bloqué
  // 4 h à 0/8, ses places occupées par des orphelins).
  setTimeout(() => {
    refreshBatchHeartbeatAvailability()
      .finally(() => batchOrchestrator.tick());
    setInterval(() => batchOrchestrator.tick(), 15000);
    setInterval(() => { batchOrchestrator.heartbeat(); }, BATCH_HEARTBEAT_INTERVAL_MS);
    setInterval(refreshBatchHeartbeatAvailability, 10 * 60 * 1000);
  }, 10000);

  // ─── Synchronisation Google Sheet (détection seule -- JAMAIS de lancement) ──
  // Décision Andrianina, août 2026 : un cron toutes les 5 min DÉTECTE les
  // lignes neuves et les met en attente (gsheet_staged_items) ; le lancement
  // reste un clic humain sur /lots, voir src/server/googleSheetSync.js.
  const { createGoogleSheetSync } = require('./src/server/googleSheetSync');
  const { getPool: getGsheetPool } = require('./db');
  googleSheetSyncInstance = createGoogleSheetSync({
    getPool: getGsheetPool,
    onLog: (msg) => console.log(msg),
  });

  const runGsheetSyncTick = async () => {
    const settings = readServerSettings();
    if (!settings.googleSheetsServiceAccountJson || !settings.googleSheetsId) return; // pas configuré
    let serviceAccount;
    try {
      serviceAccount = JSON.parse(settings.googleSheetsServiceAccountJson);
    } catch (e) {
      console.error('[gsheet-sync] Clé de compte de service illisible :', e.message);
      return;
    }
    try {
      await googleSheetSyncInstance.runSync(serviceAccount, settings.googleSheetsId);
    } catch (e) {
      console.error('[gsheet-sync] Synchronisation échouée :', e.message);
    }
  };
  // Démarrage 20s après le boot, puis un tick toutes les 5 min -- assez
  // réactif pour qu'une ligne ajoutée par la rédac apparaisse vite dans le
  // bloc de mise en attente (/lots), sans marteler l'API Google Sheets.
  setTimeout(() => {
    runGsheetSyncTick();
    setInterval(runGsheetSyncTick, 5 * 60 * 1000);
  }, 20000);

  // ─── Export « MAJ » vers Google Sheets (sortant) ────────────────────────────
  // Miroir de l'état des lots dans l'onglet « MAJ » du Sheet réglé dans
  // Paramètres (googleSheetsMajExportId), lu par le module SEO de la console.
  // Même modèle que le cron gsheet-sync ci-dessus, toutes les 15 min.
  const { createMajSheetExport } = require('./src/server/majSheetExport');
  majSheetExportInstance = createMajSheetExport({
    getPool: getGsheetPool,
    onLog: (msg) => console.log(msg),
  });
  const runMajSheetExportTick = async () => {
    const settings = readServerSettings();
    if (!settings.googleSheetsMajExportId) return; // pas configuré
    const { serviceAccount, error } = loadGoogleServiceAccount(settings);
    if (!serviceAccount) {
      console.error(`[maj-sheet-export] Clé de compte de service ${error}`);
      return;
    }
    try {
      await majSheetExportInstance.runExport(serviceAccount, settings.googleSheetsMajExportId);
    } catch (e) {
      console.error('[maj-sheet-export] Export échoué :', e.message);
    }
  };
  // 40 s après le boot (après la sync entrante à 20 s), puis toutes les 15 min.
  setTimeout(() => {
    runMajSheetExportTick();
    setInterval(runMajSheetExportTick, 15 * 60 * 1000);
  }, 40000);

  // ─── Export « Mises à jour plateforme » (sortant, QUOTIDIEN) ────────────────
  // Une ligne par MAJ faite dans Tonton (article × rédacteur), vers l'onglet
  // « Mises à jour plateforme » du Sheet d'Angelo. Les MAJ partent sur WordPress
  // sous le compte technique du site : sans cet onglet, le suivi par rédacteur
  // (construit depuis WordPress) ne les voit pas. ID WordPress et auteur
  // d'origine retrouvés par l'API WP (cache wp_post_cache).
  const { createMajPlateformeExport } = require('./src/server/majPlateformeExport');
  majPlateformeExportInstance = createMajPlateformeExport({
    getPool: getGsheetPool,
    loadSites: async () => {
      const [rows] = await getGsheetPool().query('SELECT id, url, username, app_password FROM wordpress_sites');
      const dec = (v) => { try { return require('./crypto-util').decrypt(v) || ''; } catch { return ''; } };
      return rows.filter((r) => r.url && r.username && r.app_password)
        .map((r) => ({ id: r.id, url: r.url, username: r.username, password: dec(r.app_password) }));
    },
    wpGet: async (site, wpPath) => {
      await assertSafeUrl(site.url, 'URL du site WP');
      const auth = Buffer.from(`${site.username}:${site.password}`).toString('base64');
      const resp = await axios.get(`${site.url.replace(/\/$/, '')}${wpPath}`, {
        headers: { Authorization: `Basic ${auth}` }, timeout: 10000, // un site lent ne doit pas tenir tout le passage
      });
      return resp.data;
    },
    onLog: (msg) => console.log(msg),
  });
  // Un passage par jour, après 05:00 heure de Paris (avant la lecture du matin).
  // Le jour du dernier passage est gardé en mémoire : un redémarrage relance
  // un passage — sans risque, l'onglet est remplacé à l'identique.
  let majPlateformeDernierJour = null;
  const runMajPlateformeTick = async () => {
    const paris = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Paris' }); // « AAAA-MM-JJ HH:MM:SS »
    const jour = paris.slice(0, 10);
    if (Number(paris.slice(11, 13)) < 5 || majPlateformeDernierJour === jour) return;
    const settings = readServerSettings();
    const { serviceAccount, error } = loadGoogleServiceAccount(settings);
    if (!serviceAccount) {
      console.error(`[maj-plateforme] Clé de compte de service ${error}`);
      return;
    }
    try {
      await majPlateformeExportInstance.runExport(serviceAccount, plateformeSheetId(settings));
      majPlateformeDernierJour = jour;
    } catch (e) {
      console.error('[maj-plateforme] Export échoué :', e.message);
    }
  };
  setTimeout(() => {
    runMajPlateformeTick();
    setInterval(runMajPlateformeTick, 15 * 60 * 1000);
  }, 60000);

  // ─── Onglet « Commande MAJ » (entrant : la console écrit, Tonton lit) ───────
  // Même circuit que gsheet-sync (gsheet_staged_items, lancement = clic humain
  // sur /lots), appliqué à l'onglet « Commande MAJ » du Sheet d'export. Instance
  // dédiée : gsheet-sync lui-même n'est pas modifié.
  const { fetchSheetValues: fetchCommandeValues, quoteTab: quoteCommandeTab } = require('./src/server/googleSheetsClient');
  const { COMMANDE_TAB, parseCommandeRows } = require('./src/server/commandeMajSheet');
  commandeMajSyncInstance = createGoogleSheetSync({
    getPool: getGsheetPool,
    fetchSheetValuesFn: (sa, id) => fetchCommandeValues(sa, id, quoteCommandeTab(COMMANDE_TAB)),
    parseSheetRowsFn: parseCommandeRows,
    onLog: (msg) => console.log(msg.replace('[gsheet-sync]', '[commande-maj]')),
  });
  const runCommandeMajTick = async () => {
    const settings = readServerSettings();
    if (!settings.googleSheetsMajExportId) return; // pas configuré
    const { serviceAccount, error } = loadGoogleServiceAccount(settings);
    if (!serviceAccount) {
      console.error(`[commande-maj] Clé de compte de service ${error}`);
      return;
    }
    try {
      await commandeMajSyncInstance.runSync(serviceAccount, settings.googleSheetsMajExportId);
    } catch (e) {
      console.error('[commande-maj] Synchronisation échouée :', e.message);
    }
  };
  // 60 s après le boot (l'export de 40 s a déjà créé l'onglet s'il manquait),
  // puis toutes les 5 min comme gsheet-sync.
  setTimeout(() => {
    runCommandeMajTick();
    setInterval(runCommandeMajTick, 5 * 60 * 1000);
  }, 60000);
}

// ─── Sécurité globale : empêche le proxy de crasher sur exceptions non gérées ─
process.on('uncaughtException', (err) => {
  console.error('[proxy] ATTENTION Exception non gérée (processus maintenu) :', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[proxy] ATTENTION Promesse rejetée non gérée :', reason?.message || reason);
});

// ─── Résolution du binaire claude (fallback) ──────────────────────────────────
const resolveClaude = () => {
  if (process.env.CLAUDE_CODE_EXECPATH) return process.env.CLAUDE_CODE_EXECPATH;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'claude-path.json'), 'utf8'));
    if (cfg.path) return cfg.path;
  } catch {}
  return 'claude';
};
const CLAUDE_BIN = resolveClaude();

// ─── Résolution du dossier de données Claude Desktop ─────────────────────────
const resolveClaudeDataDir = () => {
  const candidates = [];

  if (CLAUDE_BIN && CLAUDE_BIN !== 'claude') {
    const parts = CLAUDE_BIN.split(path.sep);
    const claudeIdx = parts.lastIndexOf('Claude');
    if (claudeIdx !== -1) {
      candidates.push(parts.slice(0, claudeIdx + 1).join(path.sep));
    }
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const pkgDir = path.join(localAppData, 'Packages');
  try {
    const entries = fs.readdirSync(pkgDir);
    const claudePkg = entries.find(e => e.startsWith('Claude_'));
    if (claudePkg) {
      candidates.push(path.join(pkgDir, claudePkg, 'LocalCache', 'Roaming', 'Claude'));
    }
  } catch {}

  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  candidates.push(path.join(appData, 'Claude'));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'Local State'))) {
        console.log(`[proxy] Dossier Claude Desktop : ${dir}`);
        return dir;
      }
    } catch {}
  }

  return candidates[0];
};

const CLAUDE_DATA_DIR = resolveClaudeDataDir();
const LOCAL_STATE_PATH = path.join(CLAUDE_DATA_DIR, 'Local State');
const CONFIG_PATH = path.join(CLAUDE_DATA_DIR, 'config.json');

// ─── Cache token ──────────────────────────────────────────────────────────────
let aesKeyCache = null;
let tokenCache = { token: null, expiresAt: 0 };

function getAesKey() {
  if (process.platform !== 'win32') throw new Error('DPAPI disponible uniquement sur Windows');
  if (aesKeyCache) return aesKeyCache;

  const localState = JSON.parse(fs.readFileSync(LOCAL_STATE_PATH, 'utf8'));
  const encKeyB64 = localState.os_crypt?.encrypted_key;
  if (!encKeyB64) throw new Error('Pas de encrypted_key dans Local State');

  const ps1File = path.join(os.tmpdir(), `aes_key_${Date.now()}.ps1`);
  const outFile = path.join(os.tmpdir(), `aes_out_${Date.now()}.txt`);

  const ps1 = `Add-Type -AssemblyName System.Security\n$bytes = [System.Convert]::FromBase64String('${encKeyB64.replace(/'/g, "''")}')\n$enc = $bytes[5..($bytes.Length-1)]\n$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser\n$key = [System.Security.Cryptography.ProtectedData]::Unprotect($enc,$null,$scope)\n[System.Convert]::ToBase64String($key) | Set-Content '${outFile.replace(/\\/g, '/')}' -Encoding UTF8`;

  try {
    fs.writeFileSync(ps1File, ps1, 'utf8');
    execSync(`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${ps1File}"`, { timeout: 8000, stdio: 'pipe' });
    aesKeyCache = Buffer.from(fs.readFileSync(outFile, 'utf8').trim(), 'base64');
    return aesKeyCache;
  } finally {
    try { fs.unlinkSync(ps1File); } catch {}
    try { fs.unlinkSync(outFile); } catch {}
  }
}

function getOAuthToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 5 * 60 * 1000) {
    return tokenCache.token;
  }

  const aesKey = getAesKey();
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const encTokenB64 = config['oauth:tokenCache'];
  if (!encTokenB64) throw new Error('Pas de oauth:tokenCache dans config.json');

  const encToken = Buffer.from(encTokenB64, 'base64');
  const iv = encToken.slice(3, 15);
  const authTag = encToken.slice(encToken.length - 16);
  const ciphertext = encToken.slice(15, encToken.length - 16);

  const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
  decipher.setAuthTag(authTag);
  const data = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));

  const anthropicEntry = Object.entries(data).find(([k]) => k.includes('api.anthropic.com'));
  if (!anthropicEntry) throw new Error('Pas de token api.anthropic.com dans le cache');

  const entry = anthropicEntry[1];
  const token = entry.token || entry.accessToken || entry.access_token;
  if (!token) throw new Error("Champ token introuvable dans l'entrée Anthropic");

  tokenCache = {
    token,
    expiresAt: entry.expiresAt || (Date.now() + 60 * 60 * 1000),
  };

  console.log(`[proxy] Token OAuth lu (expire ${new Date(tokenCache.expiresAt).toLocaleTimeString()})`);
  return token;
}

// ─── Catalogue de modèles ─────────────────────────────────────────────────────
// LISTE TESTÉE PAR L'ÉQUIPE — plus « la seule chose autorisée » (ça a changé,
// voir resolveRequestedModel ci-dessous), mais toujours : (1) l'ORDRE DE
// PRÉFÉRENCE pour le repli sur rate-limit (`MODEL_CASCADE.slice(idx)`),
// (2) le périmètre exact du prix CURATED (fetchModelPricing → ANTHROPIC_MODELS,
// la même liste), (3) les modèles dont on sait que les prompts/`thinking`/
// parsing de cette appli se comportent bien. Un modèle en dehors de cette
// liste peut être choisi (voir GET /api/models → `discovered`), mais sans
// aucune de ces trois garanties.
const MODEL_CASCADE = [
  'claude-opus-4-5',
  'claude-sonnet-5',
  'claude-sonnet-4-5',
  'claude-haiku-4-5',
];
const MODEL_FALLBACK = 'claude-haiku-4-5';

/**
 * Résout le modèle réellement envoyé à Anthropic pour UNE requête entrante.
 *
 * Jusqu'ici (PR #328/#329), un modèle absent de MODEL_CASCADE retombait
 * SILENCIEUSEMENT sur Haiku — MODEL_CASCADE était alors la seule chose
 * sélectionnable. Décision explicite d'Andrianina (25/08/2026) : le panneau
 * superadmin doit aussi pouvoir choisir un modèle « découvert » via l'API
 * Modèles d'Anthropic, pas seulement les 4 déjà testés. Le remplacement
 * silencieux n'a donc plus sa place ici — un modèle hors liste testée est
 * désormais TENTÉ TEL QUEL, avec un avertissement (pas un silence). S'il
 * n'existe pas vraiment, Anthropic renvoie sa propre erreur, visible dans le
 * flux normal de la requête — c'est une régression bien plus facile à
 * diagnostiquer qu'un article discrètement généré par le mauvais modèle.
 *
 * `model` vide/absent reste un cas dégénéré (bug amont, jamais un choix
 * délibéré) : replié sur Haiku comme avant.
 */
const resolveRequestedModel = (model) => {
  if (!model) return MODEL_FALLBACK;
  if (MODEL_CASCADE.includes(model)) return model;
  console.warn(`[proxy] Modèle « ${model} » hors de MODEL_CASCADE (liste testée par l'équipe) — tenté tel quel, PAS substitué. Si Anthropic le refuse, l'erreur remonte normalement.`);
  return model;
};

/**
 * Liste vivante des modèles Anthropic disponibles pour ce compte (API
 * Modèles, `GET /v1/models`) — mise en cache 6h comme le pricing LiteLLM.
 * Sert à peupler `discovered` (GET /api/models) et à valider un choix de
 * modèle hors MODEL_CASCADE à l'écriture (POST /api/settings) : accepter
 * n'importe quelle chaîne aurait laissé passer une faute de frappe sans le
 * dire avant le premier usage réel de la passe.
 *
 * Best-effort : une panne Anthropic renvoie le cache existant (même expiré)
 * plutôt que null — sans ça, une coupure momentanée ferait rejeter à la
 * sauvegarde un modèle pourtant valide et déjà utilisé.
 */
const MODELS_TTL_MS = 6 * 60 * 60 * 1000; // 6h
const _modelsCache  = { data: null, fetchedAt: 0 };

const httpsGetJson = (hostname, path, headers) => new Promise((resolve, reject) => {
  const req = https.request({ hostname, path, method: 'GET', headers }, (res) => {
    res.setEncoding('utf8');
    let data = '';
    res.on('data', d => { data += d; });
    res.on('end', () => {
      try {
        const json = JSON.parse(data);
        if (res.statusCode !== 200) return reject(new Error(json.error?.message || `HTTP ${res.statusCode}`));
        resolve(json);
      } catch (e) { reject(new Error('Réponse invalide')); }
    });
  });
  req.on('error', reject);
  req.end();
});

const fetchAvailableModels = async () => {
  if (_modelsCache.data && Date.now() - _modelsCache.fetchedAt < MODELS_TTL_MS) {
    return _modelsCache.data;
  }
  try {
    const serverSettings = readServerSettings();
    const clientApiKey = serverSettings.anthropicKey && serverSettings.anthropicKey !== 'local'
      ? serverSettings.anthropicKey
      : null;
    const headers = { 'anthropic-version': '2023-06-01' };
    if (clientApiKey) {
      headers['x-api-key'] = clientApiKey;
    } else {
      headers['Authorization'] = `Bearer ${getOAuthToken()}`;
    }
    // limit=100 sans pagination : Anthropic ne liste qu'une poignée de dizaines
    // de modèles au total, une seule page suffit largement. À revoir seulement
    // si `has_more` apparaît un jour dans la réponse.
    const json = await httpsGetJson('api.anthropic.com', '/v1/models?limit=100', headers);
    const models = (json.data || [])
      .filter(m => m && typeof m.id === 'string')
      .map(m => ({ id: m.id, displayName: m.display_name || m.id }));
    if (models.length > 0) {
      _modelsCache.data      = models;
      _modelsCache.fetchedAt = Date.now();
    }
  } catch (e) {
    console.warn('[models] ATTENTION API Modèles Anthropic inaccessible — repli sur le cache existant :', e.message);
  }
  return _modelsCache.data;
};

// Fetch non bloquant au démarrage du serveur
fetchAvailableModels().catch(() => {});

// GET /api/models — DEUX niveaux, pas une liste unique.
// `curated`    : MODEL_CASCADE — testé par l'équipe, prix LiteLLM exact.
// `discovered` : le reste des modèles Anthropic vus par l'API Modèles, avec
//                un prix INDICATIF (LiteLLM, pas garanti pour ce modèle
//                précis) quand il existe. Jamais une copie codée en dur côté
//                client — c'est tout l'objet de cet endpoint.
app.get('/api/models', requireAuth, async (req, res) => {
  const discovered = await fetchAvailableModels();
  await fetchModelPricing(); // assure _litellmRawCache pour le prix indicatif (déjà appelé au démarrage — no-op si le cache est frais)
  const discoveredList = (discovered || [])
    .filter(m => !MODEL_CASCADE.includes(m.id))
    .map(m => ({ ...m, indicativePricing: indicativePricingFor(m.id) }));
  res.json({
    curated: MODEL_CASCADE,
    discovered: discoveredList,
    // Résultat du DERNIER test explicite (POST /api/models/check-availability),
    // pas un re-test à chaque chargement — voir le commentaire de ce endpoint.
    availability: _modelAvailabilityCache.data,
    availabilityCheckedAt: _modelAvailabilityCache.fetchedAt || null,
  });
});

// ─── Appel API Anthropic via clé API (x-api-key) ─────────────────────────────
// Utilisé quand le client fournit sa propre clé Anthropic plutôt que le token OAuth.
// Le call est fait côté serveur (Node.js) — la clé ne transite jamais vers Anthropic
// depuis le navigateur, ce qui évite son exposition dans les DevTools du navigateur.
/**
 * Texte d'une réponse Anthropic — TOUS les blocs de texte, concaténés.
 *
 * ⚠️ C'EST LA CAUSE RACINE DE LA PANNE D'AUDIT DU 14/08/2026 AU 17/08/2026.
 * Les deux voies d'appel lisaient `content?.[0]?.text || ''`. Ça tenait aussi
 * longtemps que le premier bloc était du texte. Depuis la bascule vers
 * `claude-sonnet-5`, le modèle raisonne PAR DÉFAUT : la réponse commence alors
 * par un bloc `{ type: 'thinking' }`, dont `.text` est `undefined`. Le `|| ''`
 * transformait ça en CHAÎNE VIDE, sans erreur, sans log, sans indice.
 *
 * Conséquence exacte, mesurée en production : 100 % des audits perdus pendant
 * trois jours. `runQatAudit` recevait '', jugeait la réponse illisible, rejouait
 * ses 3 essais — tous facturés (~0,55 $ par article) — et écrivait un audit vide.
 * La réparation de JSON tronqué du 3ᵉ essai ne rattrapait rien : un JSON coupé se
 * répare, une chaîne vide non. C'était la signature du bug.
 *
 * Ignorer les blocs `thinking` / `redacted_thinking` et concaténer le reste rend
 * l'extraction indifférente au raisonnement : l'activer volontairement (étape 2
 * de la bascule) ne pourra plus casser la chaîne.
 */
const textFromAnthropic = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(b => b && (b.type === 'text' || (b.type === undefined && typeof b.text === 'string')))
    .map(b => b.text || '')
    .join('');
};

const callAnthropicWithApiKey = (apiKey, bodyObj) => new Promise((resolve, reject) => {
  const requestBody = {
    model: bodyObj.model,
    max_tokens: bodyObj.max_tokens || 4096,
    messages: bodyObj.messages,
  };
  // GARDE-FOU MÉMOIRE (modelKnowledge.js) : injecté pour le modèle RÉELLEMENT
  // appelé — la cascade peut descendre de Sonnet 5 à Haiku, dont la mémoire
  // s'arrête un an plus tôt. Seul le ping de testOneModel s'en dispense.
  requestBody.system = bodyObj.noKnowledgeGuard ? bodyObj.system : withKnowledgeGuard(bodyObj.system, bodyObj.model);
  if (requestBody.system == null) delete requestBody.system;
  if (bodyObj.tools?.length) requestBody.tools = bodyObj.tools;
  // Le corps est reconstruit champ par champ : tout paramètre non recopié ICI
  // est SILENCIEUSEMENT perdu. `thinking` et `output_config` gouvernent le
  // raisonnement et l'effort des modèles récents — sans ce passe-plat, le
  // client n'a aucun levier dessus (Sonnet 5 raisonne par défaut, et ce
  // raisonnement partage le plafond `max_tokens` avec le texte de l'article).
  if (bodyObj.thinking) requestBody.thinking = bodyObj.thinking;
  if (bodyObj.output_config) requestBody.output_config = bodyObj.output_config;
  const payload = JSON.stringify(requestBody);
  const req = https.request({
    hostname: 'api.anthropic.com',
    path: '/v1/messages',
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
  }, (res) => {
    res.setEncoding('utf8');   // décodage UTF-8 correct des chunks (accents é/è/à non coupés)
    let data = '';
    res.on('data', d => { data += d; });
    res.on('end', () => {
      try {
        const json = JSON.parse(data);
        if (res.statusCode === 401 || res.statusCode === 403) return reject(new Error('Clé API Anthropic invalide ou expirée'));
        if (res.statusCode === 429) return reject(new Error('RATE_LIMITED'));
        if (res.statusCode !== 200) return reject(new Error(json.error?.message || `HTTP ${res.statusCode}`));
        // Voir textFromAnthropic : lire `content[0].text` perdait TOUTE la réponse
        // dès que Sonnet 5 la faisait précéder d'un bloc de raisonnement.
        const text = textFromAnthropic(json.content);
        const usage = json.usage || {};
        // ── DIAGNOSTIC TEMPORAIRE (2) — le bloc 0 est-il VRAIMENT identique ? ──
        // Deux audits reels, memes longueurs de bloc 0 (28057), meme
        // cache_creation_input_tokens (9674) a chaque fois : le second n'a PAS
        // lu le cache ecrit par le premier. Un test controle a longueur egale a
        // pourtant bien LU le cache. Donc soit le bloc 0 n'est pas identique a
        // l'octet malgre une longueur egale, soit autre chose distingue les
        // deux requetes. On empreinte le bloc 0 et on compare a l'empreinte du
        // dernier appel — le serveur tranche, pas moi a l'oeil sur 28 Ko.
        const s = requestBody.system;
        const b0 = Array.isArray(s) && s[0] ? String(s[0].text || '') : (typeof s === 'string' ? s : '');
        const empreinteB0 = sha256Hex(b0);
        // Le client envoie bien `system` en deux blocs avec `cache_control`
        // (capture reseau a l'appui), et un test controle sur ce meme endpoint a
        // mis 4081 tokens en cache. Pourtant les audits reels ne cachent rien.
        // Deux audits reels de meme longueur de bloc 0 (28057) ont chacun ECRIT
        // le cache (jamais lu) : soit le bloc 0 n'est pas identique a l'octet
        // malgre une longueur egale, soit autre chose distingue les requetes.
        // On empreinte le bloc 0 et on compare au dernier appel — le serveur
        // tranche, plutot que de comparer 28 Ko a l'oeil.
        usage.__debug = {
          systemType: Array.isArray(s) ? 'array' : typeof s,
          blocs: Array.isArray(s) ? s.length : null,
          b0Len: b0.length,
          b0Cc: Array.isArray(s) && s[0] ? JSON.stringify(s[0].cache_control || null) : null,
          modelEnvoye: requestBody.model,
          empreinteB0,
          identiqueAuPrecedent: global.__lastB0Hash ? (empreinteB0 === global.__lastB0Hash) : null,
          precedentPresent: !!global.__lastB0Hash,
        };
        global.__lastB0Hash = empreinteB0;
        console.log('[cache-debug]', JSON.stringify(usage.__debug), '→ usage',
          JSON.stringify({ i: usage.input_tokens, w: usage.cache_creation_input_tokens, r: usage.cache_read_input_tokens }));
        resolve({ text, modelUsed: json.model || bodyObj.model, usage });
      } catch (e) {
        // Constaté en production (4 sept. 2026) : une passe de style échouée
        // avec le seul message "Réponse API invalide", sans aucun indice sur
        // CE QUI n'a pas pu être parsé -- ni la vraie erreur JSON.parse, ni un
        // extrait du corps reçu. `callAnthropicDirect` juste en dessous portait
        // déjà ce diagnostic (`data.substring(0, 100)`) ; il manquait ici.
        reject(new Error(`Réponse API invalide (${e.message}) : ${data.slice(0, 200)}`));
      }
    });
  });
  const timer = setTimeout(() => { req.destroy(); reject(new Error('Timeout (>10min)')); }, 600000);
  req.on('close', () => clearTimeout(timer));
  req.on('error', reject);
  req.write(payload);
  req.end();
});

// ─── Appel API Anthropic direct ───────────────────────────────────────────────
// Passe `system` comme paramètre top-level (meilleure qualité qu'intégrer dans le user content)
// Retourne la réponse complète incluant `usage` pour le suivi des tokens
const callAnthropicDirect = (token, bodyObj) => new Promise((resolve, reject) => {
  // Construire le corps de la requête avec system en top-level si fourni
  const requestBody = {
    model: bodyObj.model,
    max_tokens: bodyObj.max_tokens || 4096,
    messages: bodyObj.messages,
  };
  // GARDE-FOU MÉMOIRE (modelKnowledge.js) : injecté pour le modèle RÉELLEMENT
  // appelé — la cascade peut descendre de Sonnet 5 à Haiku, dont la mémoire
  // s'arrête un an plus tôt. Seul le ping de testOneModel s'en dispense.
  requestBody.system = bodyObj.noKnowledgeGuard ? bodyObj.system : withKnowledgeGuard(bodyObj.system, bodyObj.model);
  if (requestBody.system == null) delete requestBody.system;
  if (bodyObj.tools?.length) requestBody.tools = bodyObj.tools;
  // Le corps est reconstruit champ par champ : tout paramètre non recopié ICI
  // est SILENCIEUSEMENT perdu. `thinking` et `output_config` gouvernent le
  // raisonnement et l'effort des modèles récents — sans ce passe-plat, le
  // client n'a aucun levier dessus (Sonnet 5 raisonne par défaut, et ce
  // raisonnement partage le plafond `max_tokens` avec le texte de l'article).
  if (bodyObj.thinking) requestBody.thinking = bodyObj.thinking;
  if (bodyObj.output_config) requestBody.output_config = bodyObj.output_config;

  const payload = JSON.stringify(requestBody);
  const req = https.request({
    hostname: 'api.anthropic.com',
    path: '/v1/messages',
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'Content-Length': Buffer.byteLength(payload),
    },
  }, (res) => {
    res.setEncoding('utf8');   // décodage UTF-8 correct des chunks (accents é/è/à non coupés)
    let data = '';
    res.on('data', d => { data += d; });
    res.on('end', () => {
      try {
        const json = JSON.parse(data);
        if (res.statusCode === 401 || res.statusCode === 403) {
          tokenCache = { token: null, expiresAt: 0 };
          return reject(new Error('AUTH_REQUIRED'));
        }
        if (res.statusCode === 429) {
          return reject(new Error('RATE_LIMITED'));
        }
        if (res.statusCode !== 200) {
          return reject(new Error(json.error?.message || `HTTP ${res.statusCode}: ${data}`));
        }
        resolve(json); // réponse complète avec usage inclus
      } catch (e) { reject(new Error('Réponse API invalide: ' + data.substring(0, 100))); }
    });
  });
  const timer = setTimeout(() => { req.destroy(); reject(new Error('Timeout (>10min)')); }, 600000);
  req.on('close', () => clearTimeout(timer));
  req.on('error', reject);
  req.write(payload);
  req.end();
});

/**
 * Tente d'appeler l'API avec le modèle demandé, puis cascade automatiquement
 * vers des modèles moins coûteux si le modèle est indisponible (HTTP 429).
 * Retourne { text, modelUsed, usage }.
 */
const callWithModelCascade = async (token, bodyObj) => {
  const requestedModel = bodyObj.model || MODEL_FALLBACK;

  const cascadeIdx = MODEL_CASCADE.indexOf(requestedModel);
  const toTry = cascadeIdx === -1
    ? [requestedModel, MODEL_FALLBACK]
    : MODEL_CASCADE.slice(cascadeIdx);

  const modelsToTry = [...new Set(toTry)];

  for (const model of modelsToTry) {
    try {
      const result = await callAnthropicDirect(token, { ...bodyObj, model });
      // Extraire text + usage depuis la réponse complète
      // Voie OAuth — celle de la production. Même correctif que sur la voie clé
      // API : voir textFromAnthropic. C'est ICI que les audits se perdaient.
      const text = textFromAnthropic(result.content);
      const usage = result.usage || {};
      // DIAGNOSTIC TEMPORAIRE — voie OAuth (voir le bloc jumeau plus haut).
      const sO = bodyObj.system;
      usage.__debug = {
        voie: 'oauth',
        systemType: Array.isArray(sO) ? 'array' : typeof sO,
        blocs: Array.isArray(sO) ? sO.length : null,
        b0Len: Array.isArray(sO) && sO[0] ? String(sO[0].text || '').length : (typeof sO === 'string' ? sO.length : null),
        b0Cc: Array.isArray(sO) && sO[0] ? JSON.stringify(sO[0].cache_control || null) : null,
        modelEnvoye: model,
      };
      console.log('[cache-debug oauth]', JSON.stringify(usage.__debug), '→ usage',
        JSON.stringify({ i: usage.input_tokens, w: usage.cache_creation_input_tokens, r: usage.cache_read_input_tokens }));
      if (model !== requestedModel) {
        console.log(`[proxy] Cascade : ${requestedModel} → ${model} (utilisé)`);
      } else {
        console.log(`[proxy] Modèle : ${model}`);
      }
      return { text, modelUsed: model, usage };
    } catch (e) {
      if (e.message === 'RATE_LIMITED') {
        console.log(`[proxy] Modèle ${model} indisponible (429), cascade...`);
        continue;
      }
      throw e;
    }
  }

  throw new Error(`Tous les modèles ont échoué (cascade depuis ${requestedModel})`);
};

/**
 * Disponibilité RÉELLE d'un modèle — à la demande, jamais en tâche de fond.
 *
 * `GET /api/models` ne dit que ce qu'Anthropic CONNAÎT (API Modèles) : un
 * modèle peut y figurer et pourtant échouer à l'usage (429, quota, non activé
 * sur ce compte). Constaté en conditions réelles le 25/08/2026 : `claude-opus-4-5`
 * configuré sur la passe Audit QAT a silencieusement cascadé vers Haiku
 * (`callWithModelCascade`, 429) — le coût affiché a trahi la bascule, rien
 * d'autre. Ce test appelle CHAQUE modèle INDIVIDUELLEMENT (sans cascade) pour
 * distinguer « ce modèle précis répond » de « un modèle de la liste a répondu ».
 *
 * Toujours déclenché par un clic (`POST /api/models/check-availability`) : un
 * appel Anthropic réel par modèle testé, donc jamais automatique ni sur un
 * simple chargement de page.
 */
const _modelAvailabilityCache = { data: {}, fetchedAt: 0 };

const classifyModelError = (message = '') => {
  if (message === 'RATE_LIMITED') return 'rate_limited';
  if (/not.?found|does not exist|invalid model|no such model|unknown model/i.test(message)) return 'not_found';
  return 'error';
};

const testOneModel = async (modelId) => {
  const serverSettings = readServerSettings();
  const clientApiKey = serverSettings.anthropicKey && serverSettings.anthropicKey !== 'local'
    ? serverSettings.anthropicKey
    : null;
  // max_tokens minimal, un seul message court : le test doit coûter le moins
  // possible tout en touchant réellement l'API (pas un ping local).
  // `noKnowledgeGuard` : un ping n'est pas une génération, et le garde-fou y
  // coûterait plus que le ping lui-même. Les routes ne lisent jamais ce champ
  // depuis le client (corps reconstruit champ par champ) : impossible à forcer.
  const body = { model: modelId, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }], noKnowledgeGuard: true };
  try {
    if (clientApiKey) {
      await callAnthropicWithApiKey(clientApiKey, body);
    } else {
      await callAnthropicDirect(getOAuthToken(), body);
    }
    return { ok: true, checkedAt: Date.now() };
  } catch (e) {
    return { ok: false, reason: classifyModelError(e.message), message: e.message, checkedAt: Date.now() };
  }
};

// POST /api/models/check-availability — teste tous les modèles (curated +
// découverts) un par un, avec un court délai entre chaque appel : en rafale,
// une vraie limite de débit serait amplifiée et se lirait comme une panne
// générale au lieu d'une mesure par modèle.
app.post('/api/models/check-availability', requireAuth, requireRole('super_admin'), async (req, res) => {
  try {
    const discovered = await fetchAvailableModels();
    const allIds = [...new Set([...MODEL_CASCADE, ...(discovered || []).map(m => m.id)])];
    const results = {};
    for (const id of allIds) {
      results[id] = await testOneModel(id);
      await new Promise(r => setTimeout(r, 300));
    }
    _modelAvailabilityCache.data      = results;
    _modelAvailabilityCache.fetchedAt = Date.now();
    res.json({ availability: results, checkedAt: _modelAvailabilityCache.fetchedAt });
  } catch (e) {
    console.error('[proxy] /api/models/check-availability erreur:', e.message);
    res.status(500).json({ error: safeError(e, 'Test de disponibilité échoué') });
  }
});

/**
 * POST /api/internal/run-article-pipeline — endpoint de VÉRIFICATION
 * TEMPORAIRE (chantier batch GSheet, Phase 1). Exécute le pipeline complet
 * (Audit → Génération → Obsolescence → Relecture) sur UN article réel, sans
 * passer par l'UI, pour comparer le résultat au comportement de
 * ArticleResult.jsx — voir `src/server/pipeline.js` pour l'orchestration.
 *
 * Ne publie JAMAIS : la relecture humaine reste le dernier geste, exactement
 * comme un article lancé depuis l'UI. super_admin seulement — chaque appel
 * déclenche plusieurs passes IA réelles, donc un coût réel.
 *
 * Le pipeline tourne dans un PROCESS SÉPARÉ (`pipelineCli.js`) qui simule le
 * strict nécessaire (jsdom, sessionStorage) pour exécuter tel quel le code
 * ESM écrit pour le navigateur (`src/services/agentQat.js` et ses
 * dépendances) — jamais dans CE process, qui casserait sa propre instance
 * axios partagée (voir le commentaire de pipelineCli.js).
 */
app.post('/api/internal/run-article-pipeline', requireAuth, requireRole('super_admin'), async (req, res) => {
  const { articleUrl, targetKeyword, instruction, modelSelections } = req.body || {};
  if (!articleUrl || !targetKeyword) {
    return res.status(400).json({ error: 'articleUrl et targetKeyword requis' });
  }

  // Jeton interne, même forme que ceux du login (voir plus haut) — courte
  // durée de vie, jamais stocké, ne sert qu'au temps de ce run.
  const internalToken = jwt.sign(
    { uid: req.user.uid, username: req.user.username, role: req.user.role, jti: require('crypto').randomUUID() },
    JWT_SECRET,
    { expiresIn: '20m' }
  );
  const modelPricing = await fetchModelPricing();

  try {
    const outcome = await spawnPipeline({
      articleUrl, targetKeyword,
      instruction: instruction || '',
      modelSelections: modelSelections || null,
      modelPricing: modelPricing || null,
      launchedByUid: req.user.uid,
      launchedByName: req.user.username,
      // JAMAIS 127.0.0.1:PORT — l'hébergement Passenger de n0c ne garantit pas
      // que le process écoute un port TCP local joignable en boucle ; le
      // process enfant ne partage pas forcément l'environnement réseau du
      // process parent. Même URL publique que le navigateur, comme partout
      // ailleurs dans ce fichier (ligne ~431 et suivantes).
      apiBaseUrl: `${IS_PROD ? 'https://maj.stomos.net' : `http://127.0.0.1:${PORT}`}/api`,
      authToken: internalToken,
    }, { onStep: (text) => console.log('[pipeline]', text) });
    res.json(outcome);
  } catch (e) {
    res.status(500).json({ error: e.message, steps: e.steps || [], stderr: e.stderr });
  }
});

/**
 * POST /api/internal/gsheet-sync — synchronisation immédiate du Google Sheet
 * de suivi (bouton "Synchroniser maintenant", écrans /lots et Paramètres).
 * Fait exactement ce que fait le cron 5 min (src/server/googleSheetSync.js),
 * une fois, tout de suite -- détecte les lignes neuves et les met en
 * attente, ne lance JAMAIS de lot toute seule.
 */
app.post('/api/internal/gsheet-sync', requireAuth, requireRole('super_admin', 'manager', 'cq_ia'), async (req, res) => {
  if (DATA_BACKEND !== 'mysql' || !googleSheetSyncInstance) {
    return res.status(400).json({ error: 'Indisponible dans ce mode' });
  }
  const settings = readServerSettings();
  if (!settings.googleSheetsServiceAccountJson || !settings.googleSheetsId) {
    return res.status(400).json({ error: 'Google Sheets non configuré -- renseigne la clé et l\'identifiant du Sheet dans Paramètres.' });
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(settings.googleSheetsServiceAccountJson);
  } catch {
    return res.status(500).json({ error: 'Clé de compte de service Google illisible (JSON invalide) -- vérifie Paramètres.' });
  }
  try {
    const result = await googleSheetSyncInstance.runSync(serviceAccount, settings.googleSheetsId);
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[proxy] /api/internal/gsheet-sync erreur:', e.message);
    res.status(500).json({ error: safeError(e, 'Synchronisation Google Sheet échouée') });
  }
});

/**
 * POST /api/internal/maj-plateforme-export — export immédiat de l'onglet
 * « Mises à jour plateforme » (src/server/majPlateformeExport.js), exactement
 * comme le cron quotidien. Sert au premier remplissage et aux vérifications.
 */
app.post('/api/internal/maj-plateforme-export', requireAuth, requireRole('super_admin', 'manager'), async (req, res) => {
  if (DATA_BACKEND !== 'mysql' || !majPlateformeExportInstance) {
    return res.status(400).json({ error: 'Indisponible dans ce mode' });
  }
  const settings = readServerSettings();
  const { serviceAccount, error } = loadGoogleServiceAccount(settings);
  if (!serviceAccount) {
    return res.status(500).json({ error: `Clé de compte de service Google ${error} -- vérifie Paramètres.` });
  }
  try {
    const result = await majPlateformeExportInstance.runExport(serviceAccount, plateformeSheetId(settings));
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[proxy] /api/internal/maj-plateforme-export erreur:', e.message);
    res.status(500).json({ error: safeError(e, 'Export « Mises à jour plateforme » échoué') });
  }
});

/**
 * POST /api/internal/maj-sheet-export — export immédiat de l'état des MAJ vers
 * l'onglet « MAJ » du Google Sheet cible (Paramètres -> googleSheetsMajExportId).
 * Fait exactement ce que fait le cron 15 min (src/server/majSheetExport.js).
 */
app.post('/api/internal/maj-sheet-export', requireAuth, requireRole('super_admin', 'manager'), async (req, res) => {
  if (DATA_BACKEND !== 'mysql' || !majSheetExportInstance) {
    return res.status(400).json({ error: 'Indisponible dans ce mode' });
  }
  const settings = readServerSettings();
  if (!settings.googleSheetsMajExportId) {
    return res.status(400).json({ error: 'Export MAJ non configuré -- renseigne l\'identifiant du Sheet cible dans Paramètres.' });
  }
  const { serviceAccount, error } = loadGoogleServiceAccount(settings);
  if (!serviceAccount) {
    return res.status(500).json({ error: `Clé de compte de service Google ${error} -- vérifie Paramètres.` });
  }
  try {
    const result = await majSheetExportInstance.runExport(serviceAccount, settings.googleSheetsMajExportId);
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[proxy] /api/internal/maj-sheet-export erreur:', e.message);
    res.status(500).json({ error: safeError(e, 'Export des MAJ vers Google Sheets échoué') });
  }
});

/**
 * POST /api/internal/commande-maj-sync — lecture immédiate de l'onglet
 * « Commande MAJ » (rempli par la console) : détecte les commandes neuves et les
 * met en attente sur /lots. Ne lance JAMAIS de lot toute seule.
 */
app.post('/api/internal/commande-maj-sync', requireAuth, requireRole('super_admin', 'manager', 'cq_ia'), async (req, res) => {
  if (DATA_BACKEND !== 'mysql' || !commandeMajSyncInstance) {
    return res.status(400).json({ error: 'Indisponible dans ce mode' });
  }
  const settings = readServerSettings();
  if (!settings.googleSheetsMajExportId) {
    return res.status(400).json({ error: 'Sheet MAJ non configuré -- renseigne son identifiant dans Paramètres.' });
  }
  const { serviceAccount, error } = loadGoogleServiceAccount(settings);
  if (!serviceAccount) {
    return res.status(500).json({ error: `Clé de compte de service Google ${error} -- vérifie Paramètres.` });
  }
  try {
    const result = await commandeMajSyncInstance.runSync(serviceAccount, settings.googleSheetsMajExportId);
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[proxy] /api/internal/commande-maj-sync erreur:', e.message);
    res.status(500).json({ error: safeError(e, 'Lecture de l\'onglet Commande MAJ échouée') });
  }
});

/**
 * GET /api/internal/batch-diagnostics — état en direct du traitement en lot
 * (super_admin). Incident du 01/10/2026 : des articles restaient "en_cours"
 * des heures sans qu'on puisse savoir s'ils tournaient encore, à quelle étape,
 * ni dans quel processus -- sans SSH, le seul journal (stderr.log) était hors
 * de portée. Renvoie :
 *   - process  : identité et âge du processus Node qui a répondu (Passenger
 *                peut en faire tourner plusieurs, ou les recycler -- un pid ou
 *                un startedAt qui change d'un appel à l'autre le montre),
 *   - orchestrator : items que CE processus fait tourner (dernière étape de
 *                pipeline, depuis combien de temps), dernier bilan de réclamation,
 *   - db       : ce que la base voit (items en_cours, tous processus confondus),
 *   - logs     : les dernières lignes de console de CE processus.
 */
app.get('/api/internal/batch-diagnostics', requireAuth, requireRole('super_admin'), async (req, res) => {
  const mem = process.memoryUsage();
  const toMb = (n) => Math.round(n / 1024 / 1024);
  const payload = {
    // Horloge du serveur : celle du poste qui consulte peut dériver (constaté
    // le 01/10/2026 : 1 min 43 s d'avance) -- l'écran calcule les "il y a"
    // par rapport à CETTE heure, pas à la sienne.
    serverNow: Date.now(),
    process: {
      pid: process.pid,
      startedAt: PROCESS_STARTED_AT,
      uptimeS: Math.round(process.uptime()),
      memoryMb: { rss: toMb(mem.rss), heapUsed: toMb(mem.heapUsed) },
      node: process.version,
    },
    orchestrator: batchOrchestratorInstance ? batchOrchestratorInstance.getDiagnostics() : null,
    db: null,
    logs: recentLogs.slice(-Math.min(parseInt(req.query.logs, 10) || 150, RECENT_LOG_MAX)),
  };
  if (DATA_BACKEND === 'mysql') {
    try {
      const { getPool: getDiagPool } = require('./db');
      const pool = getDiagPool();
      const [[counts]] = await pool.query(
        `SELECT SUM(status='en_cours') AS enCours, SUM(status='en_attente') AS enAttente FROM batch_items`,
      );
      const hbCol = batchHeartbeatAvailable ? ', heartbeat_at' : '';
      const [enCoursRows] = await pool.query(
        `SELECT id, batch_id, article_url, started_at${hbCol}, retry_count
           FROM batch_items WHERE status='en_cours' ORDER BY started_at LIMIT 50`,
      );
      payload.db = {
        enCours: Number(counts.enCours) || 0,
        enAttente: Number(counts.enAttente) || 0,
        heartbeatColumn: batchHeartbeatAvailable,
        enCoursItems: enCoursRows.map((r) => ({
          id: r.id,
          batchId: r.batch_id,
          articleUrl: r.article_url,
          startedAt: r.started_at,
          heartbeatAt: r.heartbeat_at ?? null,
          retryCount: r.retry_count,
          // Item en base mais inconnu de CE processus : tourne ailleurs, ou orphelin.
          runningHere: !!(batchOrchestratorInstance
            && batchOrchestratorInstance.getDiagnostics().items.some((i) => i.id === r.id)),
        })),
      };
    } catch (e) {
      payload.db = { error: e.message };
    }
  }
  res.json(payload);
});

// ─── Fallback : claude.exe CLI ────────────────────────────────────────────────
const callClaude = (prompt) => new Promise((resolve, reject) => {
  const tmp = path.join(os.tmpdir(), `claude_${Date.now()}.txt`);
  try { fs.writeFileSync(tmp, prompt, 'utf8'); }
  catch (e) { return reject(new Error('Fichier temp: ' + e.message)); }

  const bin = CLAUDE_BIN.replace(/'/g, "''");
  const tmpPs = tmp.replace(/'/g, "''");
  // OutputEncoding UTF-8 : PowerShell sort sinon en codepage Windows (850/1252) → accents cassés.
  const ps1 = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $p = Get-Content -Raw -Path '${tmpPs}'; & '${bin}' -p $p --output-format text`;

  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps1], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env },
  });

  let stdout = '', stderr = '';
  proc.stdout.setEncoding('utf8');   // chunks décodés en UTF-8 (accents non coupés entre morceaux)
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', d => { stdout += d; });
  proc.stderr.on('data', d => { stderr += d; });

  const timer = setTimeout(() => {
    try { proc.kill(); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    reject(new Error('Timeout CLI (>10min)'));
  }, 600000);

  proc.on('close', (code) => {
    clearTimeout(timer);
    try { fs.unlinkSync(tmp); } catch {}
    const errMsg = (stderr + stdout).toLowerCase();
    if (errMsg.includes('not logged') || errMsg.includes('/login') || errMsg.includes('run /login')) {
      return reject(new Error('AUTH_REQUIRED'));
    }
    if (code !== 0) return reject(new Error(stderr || `Code ${code}`));
    const text = stdout.trim();
    if (!text) return reject(new Error('Réponse vide'));
    resolve(text);
  });

  proc.on('error', (e) => { clearTimeout(timer); try { fs.unlinkSync(tmp); } catch {} reject(e); });
});

// ─── Traduction des erreurs d'appel IA en message clair pour l'utilisateur ────
// Le motif technique reste dans les logs serveur ; le client reçoit un message
// actionnable. On NE renvoie JAMAIS la clé API (sanitisée par sécurité même si
// les messages d'Anthropic n'en contiennent pas).
const friendlyAiError = (rawMsg = '') => {
  const m = String(rawMsg);
  const low = m.toLowerCase();
  const safe = m.replace(/sk-ant[\w-]+/gi, '***').slice(0, 160);
  if (/invalide ou expir|invalid.*api.?key|authentication|unauthor|401|403/.test(low))
    return { status: 401, error: 'Clé API Anthropic invalide ou expirée — prévenez un administrateur.' };
  if (/credit|balance|quota|payment|billing|402/.test(low))
    return { status: 402, error: 'Crédits Anthropic épuisés — le compte doit être rechargé.' };
  if (/too long|maximum.*token|prompt is too long|context|request too large|413/.test(low))
    return { status: 413, error: "Article trop volumineux pour le modèle — réduisez le contenu (ou désactivez des skills) puis réessayez." };
  if (/overload|unavailable|bad gateway|gateway timeout|529|503|502|500/.test(low))
    return { status: 503, error: "L'IA (Anthropic) est momentanément surchargée — réessayez dans quelques instants." };
  if (/timeout|timed out|>\s*\d+\s*min/.test(low))
    return { status: 504, error: "Délai dépassé (analyse > 10 min) — réessayez, ou réduisez la taille de l'article." };
  if (/rate.?limit|tous les mod|429/.test(low))
    return { status: 429, error: 'Limite de requêtes atteinte — patientez une minute puis réessayez.' };
  return { status: 500, error: `Erreur lors de l'appel à l'IA — ${safe}` };
};

// ─── Cœur de l'appel Claude (partagé : route directe + jobs asynchrones) ───────
// Reprend les 3 stratégies historiques : clé API settings.json → OAuth+cascade → CLI.
// Retourne { ok:true, data:{ content, modelUsed, usage } } ou { ok:false, status, error }.
const executeClaudeCall = async ({ system, messages, max_tokens = 4096, model, thinking, output_config }) => {
  if (!messages?.length) return { ok: false, status: 400, error: 'messages requis' };

  // Clé Anthropic : lire uniquement depuis data/settings.json (jamais depuis le client).
  const serverSettings = readServerSettings();
  const clientApiKey = serverSettings.anthropicKey && serverSettings.anthropicKey !== 'local'
    ? serverSettings.anthropicKey
    : null;

  // Prompt CLI (seulement si OAuth échoue — le CLI reçoit le tout en une chaîne)
  // Repli CLI : on ignore quel modèle répondra → garde-fou au plus prudent.
  const systemCli = withKnowledgeGuard(system, 'cli-fallback');
  const systemTexte = Array.isArray(systemCli) ? systemCli.map(b => (b && b.text) || '').join('\n\n') : systemCli;
  const systemBlock = `[SYSTEM]\n${systemTexte}\n\n[USER]\n`;
  const cliContent = systemBlock + messages.map(m => m.content).join('\n');

  const requestedModel = resolveRequestedModel(model);

  // ── Stratégie 0 : clé API du serveur ───────────────────────────────────────
  // Le call est fait ici côté serveur (Node.js) → la clé Anthropic ne transite
  // jamais vers api.anthropic.com depuis le navigateur (invisible dans DevTools).
  if (clientApiKey && clientApiKey !== 'local') {
    try {
      const toTry = (() => {
        const idx = MODEL_CASCADE.indexOf(requestedModel);
        return idx === -1 ? [requestedModel, MODEL_FALLBACK] : MODEL_CASCADE.slice(idx);
      })();
      for (const m of [...new Set(toTry)]) {
        try {
          const { text, modelUsed, usage } = await callAnthropicWithApiKey(clientApiKey, { model: m, max_tokens, system, messages, thinking, output_config });
          return { ok: true, data: { content: [{ text }], modelUsed, usage } };
        } catch (e) {
          if (e.message === 'RATE_LIMITED') { console.log(`[proxy] Cascade clé API : ${m} → suivant`); continue; }
          throw e;
        }
      }
      return { ok: false, status: 429, error: 'Limite de requêtes atteinte sur tous les modèles — patientez une minute puis réessayez.' };
    } catch (e) {
      console.error('[proxy] Erreur clé API fournie :', e.message);
      const f = friendlyAiError(e.message);
      return { ok: false, status: f.status, error: f.error };
    }
  }

  try {
    // Stratégie 1 : OAuth token DPAPI → API directe avec cascade de modèles
    // Le system prompt est passé comme paramètre top-level (meilleure qualité)
    try {
      const token = getOAuthToken();
      const { text, modelUsed, usage } = await callWithModelCascade(token, {
        model: requestedModel,
        max_tokens,
        system,    // ← top-level system parameter (pas intégré dans user content)
        messages,  // ← messages d'origine (structure correcte)
        // Dernier maillon du passe-plat : sans ces deux lignes, tout le reste de
        // la chaîne aurait été corrigé pour rien sur la voie de production.
        ...(thinking ? { thinking } : {}),
        ...(output_config ? { output_config } : {}),
      });
      // usage ← { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens }
      return { ok: true, data: { content: [{ text }], modelUsed, usage } };
    } catch (e) {
      if (e.message !== 'AUTH_REQUIRED') {
        console.error('[proxy] API OAuth échouée:', e.message);
        const f = friendlyAiError(e.message);
        return { ok: false, status: f.status, error: f.error };
      }
      console.log('[proxy] Token OAuth invalide, tentative CLI...');
    }

    // Stratégie 2 : claude.exe CLI (fallback auth uniquement)
    const text = await callClaude(cliContent);
    return { ok: true, data: { content: [{ text }], modelUsed: 'cli-fallback', usage: {} } };

  } catch (e) {
    if (e.message === 'AUTH_REQUIRED') {
      return {
        ok: false, status: 401,
        error: `Claude non connecté.\n\nOuvre un terminal PowerShell et lance :\n"${CLAUDE_BIN}" login\n\nPuis relance npm start.`,
      };
    }
    console.error('[proxy] Erreur:', e.message);
    const f = friendlyAiError(e.message);
    return { ok: false, status: f.status, error: f.error };
  }
};

// ─── Route principale (réponse synchrone — conservée pour compatibilité) ───────
app.post('/api/claude', requireAuth, async (req, res) => {
  // `thinking` / `output_config` : le corps est réécrit champ par champ jusqu'à
  // l'API, et CHAQUE étape qui les oublie les supprime en silence. La bascule
  // Sonnet 5 avait ouvert le passe-plat dans callAnthropicDirect /
  // callAnthropicWithApiKey, mais PAS dans les routes qui les appellent : le
  // `thinking: disabled` du client mourait ici, sur le pas de la porte.
  const { system, messages, max_tokens = 4096, model, thinking, output_config } = req.body;
  const r = await executeClaudeCall({ system, messages, max_tokens, model, thinking, output_config });
  // Toujours retourner une réponse HTTP, ne jamais laisser Express crasher
  if (!res.headersSent) {
    if (r.ok) res.json(r.data);
    else res.status(r.status).json({ error: r.error });
  }
});

// ─── Jobs Claude asynchrones (job + polling) ───────────────────────────────────
// Le proxy n0c coupe les connexions HTTP/2 restées silencieuses (~30 s sans
// octet) : un POST /api/claude qui attend Anthropic 1-5 min se fait tuer
// (ERR_HTTP2_PROTOCOL_ERROR côté navigateur). Solution : POST /api/claude-job
// répond immédiatement { jobId }, l'appel Anthropic continue côté serveur, et le
// client interroge GET /api/claude-job/:id toutes les 2 s — chaque requête dure
// moins de 2 s, plus aucune connexion muette à couper.
// Jobs en mémoire : perdus si l'app redémarre (le client voit 404 → retry complet).
const claudeJobs = new Map(); // jobId → { status, createdAt, doneAt?, result?, httpStatus?, error? }
const CLAUDE_JOB_MAX_AGE_MS   = 20 * 60 * 1000; // filet : purge tout job > 20 min
const CLAUDE_JOB_DONE_TTL_MS  = 10 * 60 * 1000; // résultat livrable pendant 10 min (re-poll possible)
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of claudeJobs) {
    if (now - j.createdAt > CLAUDE_JOB_MAX_AGE_MS || (j.doneAt && now - j.doneAt > CLAUDE_JOB_DONE_TTL_MS)) {
      claudeJobs.delete(id);
    }
  }
}, 60000).unref();

app.post('/api/claude-job', requireAuth, (req, res) => {
  // Même passe-plat que /api/claude — et c'est la route la PLUS importante : le
  // proxy n0c bufferise le flux SSE, donc TOUS les appels de production passent
  // ici. C'était donc la porte décisive où `thinking: disabled` disparaissait.
  const { system, messages, max_tokens = 4096, model, thinking, output_config } = req.body;
  if (!messages?.length) return res.status(400).json({ error: 'messages requis' });

  const jobId = require('crypto').randomUUID();
  const job = { status: 'running', createdAt: Date.now() };
  claudeJobs.set(jobId, job);

  executeClaudeCall({ system, messages, max_tokens, model, thinking, output_config })
    .then(r => {
      if (r.ok) { job.status = 'done'; job.result = r.data; }
      else { job.status = 'error'; job.httpStatus = r.status; job.error = r.error; }
    })
    .catch(e => {
      // executeClaudeCall ne rejette jamais en théorie — filet de sécurité
      job.status = 'error'; job.httpStatus = 500; job.error = friendlyAiError(e.message).error;
    })
    .finally(() => { job.doneAt = Date.now(); });

  res.json({ jobId });
});

app.get('/api/claude-job/:id', requireAuth, (req, res) => {
  const job = claudeJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND' });
  if (job.status === 'running') return res.json({ status: 'running' });
  // Le job reste en mémoire (purge TTL) : si la réponse se perd, un re-poll re-livre le résultat.
  if (job.status === 'done') return res.json({ status: 'done', ...job.result });
  return res.json({ status: 'error', httpStatus: job.httpStatus || 500, error: job.error || 'Erreur inconnue' });
});

// ─── Route streaming Claude — SSE token counter ──────────────────────────────
// Même interface que /api/claude mais retourne des Server-Sent Events.
// Le client reçoit en temps réel :
//   data: {"type":"delta","chars":N}          ← progression (N chars reçus)
//   data: {"type":"done","text":"…","usage":{…}}   ← fin de génération
//   data: {"type":"error","error":"…"}        ← erreur
app.post('/api/claude-stream', requireAuth, (req, res) => {
  const { system, messages, max_tokens = 32000, model, thinking, output_config } = req.body;
  const bodyApiKey = null; // clé API jamais acceptée depuis le client — lire uniquement settings.json
  if (!messages?.length) return res.status(400).json({ error: 'messages requis' });

  // Clé Anthropic : lire depuis data/settings.json en priorité, fallback sur la clé du body.
  const serverSettings = readServerSettings();
  const serverApiKey = serverSettings.anthropicKey && serverSettings.anthropicKey !== 'local'
    ? serverSettings.anthropicKey
    : null;
  const clientApiKey = serverApiKey || bodyApiKey;

  // ── SSE headers ──────────────────────────────────────────────────────────────
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // désactive le buffering nginx/reverse-proxy
  res.flushHeaders();

  const send = (data) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`); };

  // ── Corps de la requête Anthropic (streaming activé) ──────────────────────────
  const requestedModel = resolveRequestedModel(model);
  const requestBody = { model: requestedModel, max_tokens, messages, stream: true };
  // GARDE-FOU MÉMOIRE — voie de l'audit et de la refonte (mode QAT).
  requestBody.system = withKnowledgeGuard(system, requestedModel);
  // Voie réellement empruntée par l'audit et la refonte (cf. diagnostic ci-dessous) :
  // c'est ICI que le passe-plat compte. Sans lui, `thinking` est perdu et Sonnet 5
  // raisonne sur le budget `max_tokens` destiné à l'article.
  if (thinking) requestBody.thinking = thinking;
  if (output_config) requestBody.output_config = output_config;
  const payload = JSON.stringify(requestBody);
  // DIAGNOSTIC TEMPORAIRE — c'est CETTE voie qu'emprunte l'audit (les voies job
  // et OAuth n'ont jamais ete atteintes : leur `__debug` revenait a null).
  const sS = requestBody.system;
  const debugCache = {
    voie: 'stream',
    systemType: Array.isArray(sS) ? 'array' : typeof sS,
    blocs: Array.isArray(sS) ? sS.length : null,
    b0Len: Array.isArray(sS) && sS[0] ? String(sS[0].text || '').length : (typeof sS === 'string' ? sS.length : null),
    b0Cc: Array.isArray(sS) && sS[0] ? JSON.stringify(sS[0].cache_control || null) : null,
    modelEnvoye: requestedModel,
    payloadKo: Math.round(payload.length / 1024),
  };
  console.log('[cache-debug stream]', JSON.stringify(debugCache));

  // ── Auth : clé API fournie par le client OU token OAuth serveur ───────────────
  let authHeaders;
  if (clientApiKey && clientApiKey !== 'local') {
    authHeaders = { 'x-api-key': clientApiKey };
  } else {
    try {
      authHeaders = { 'Authorization': `Bearer ${getOAuthToken()}` };
    } catch {
      send({ type: 'error', error: 'AUTH_REQUIRED' });
      return res.end();
    }
  }

  let fullText = '';
  let charCount = 0;
  let lastSentAt = 0;
  let usage = {};
  let sseBuffer = '';
  // Fragment accumulé depuis le dernier envoi : transmis au client pour qu'il
  // affiche le texte en cours de rédaction (effet « frappe au clavier »).
  // Sans lui, le client ne recevait qu'un compteur de caractères et ne pouvait
  // rien montrer du contenu avant l'événement « done ».
  let pending = '';

  const apiReq = https.request({
    hostname: 'api.anthropic.com',
    path: '/v1/messages',
    method: 'POST',
    headers: {
      ...authHeaders,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
  }, (apiRes) => {
    apiRes.setEncoding('utf8');   // chunks SSE décodés en UTF-8 (accents non coupés entre morceaux)
    // Erreur HTTP de l'API Anthropic
    if (apiRes.statusCode !== 200) {
      let errData = '';
      apiRes.on('data', d => { errData += d; });
      apiRes.on('end', () => {
        let detail;
        try { detail = JSON.parse(errData).error?.message || `HTTP ${apiRes.statusCode}`; }
        catch { detail = `HTTP ${apiRes.statusCode}`; }
        console.error('[proxy] stream API erreur:', apiRes.statusCode, detail);
        send({ type: 'error', error: friendlyAiError(`${detail} ${apiRes.statusCode}`).error });
        res.end();
      });
      return;
    }

    // Lecture du flux SSE Anthropic
    apiRes.on('data', (chunk) => {
      sseBuffer += chunk;
      const lines = sseBuffer.split('\n');
      sseBuffer = lines.pop() || ''; // conserver la ligne incomplète

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') continue;
        try {
          const event = JSON.parse(raw);
          if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            const delta = event.delta.text || '';
            fullText += delta;
            charCount += delta.length;
            pending += delta;
            // Throttle : envoyer au max toutes les 120 chars (~30 tokens)
            if (charCount - lastSentAt >= 120) {
              lastSentAt = charCount;
              send({ type: 'delta', chars: charCount, text: pending });
              pending = '';
            }
          } else if (event.type === 'message_start' && event.message?.usage) {
            usage.input_tokens = event.message.usage.input_tokens || 0;
            // Compteurs de PROMPT CACHING. Ils n'arrivent que dans message_start ;
            // les omettre rendait le cache invisible — et `input_tokens` seul est
            // trompeur, puisqu'il ne compte que le reste NON caché.
            usage.cache_creation_input_tokens = event.message.usage.cache_creation_input_tokens || 0;
            usage.cache_read_input_tokens = event.message.usage.cache_read_input_tokens || 0;
          } else if (event.type === 'message_delta' && event.usage) {
            usage.output_tokens = event.usage.output_tokens || 0;
          }
        } catch { /* ligne SSE mal formée — ignorée */ }
      }
    });

    apiRes.on('end', () => {
      // Reste sous le seuil de throttle : envoyé avant « done » pour que le
      // client ait vu passer l'intégralité du texte en direct.
      if (pending) { send({ type: 'delta', chars: charCount, text: pending }); pending = ''; }
      send({
        type: 'done',
        text: fullText,
        usage: {
          input_tokens:  usage.input_tokens  || 0,
          output_tokens: usage.output_tokens || Math.round(charCount / 4),
          cache_creation_input_tokens: usage.cache_creation_input_tokens || 0,
          cache_read_input_tokens:     usage.cache_read_input_tokens     || 0,
          model: requestedModel,
          // DIAGNOSTIC TEMPORAIRE — sa seule presence prouve deja que le proxy
          // deploye est bien celui-ci, et non une version anterieure.
          __debug: { ...debugCache, usageBrut: JSON.stringify(usage).slice(0, 300) },
        },
      });
      res.end();
    });

    apiRes.on('error', (e) => { send({ type: 'error', error: friendlyAiError(e.message).error }); res.end(); });
  });

  const timer = setTimeout(() => {
    apiReq.destroy();
    send({ type: 'error', error: friendlyAiError('Timeout 10min dépassé').error });
    res.end();
  }, 600000);

  apiReq.on('close', () => clearTimeout(timer));
  apiReq.on('error', (e) => {
    clearTimeout(timer);
    send({ type: 'error', error: friendlyAiError(e.message).error });
    if (!res.writableEnded) res.end();
  });

  // Libérer si le navigateur ferme la connexion
  req.on('close', () => { clearTimeout(timer); apiReq.destroy(); });

  apiReq.write(payload);
  apiReq.end();
});

// ─── Transcription Groq Whisper ───────────────────────────────────────────────

/** Envoie un buffer audio à Groq Whisper et retourne la transcription */
async function transcribeWithGroq(audioBuffer, filename, groqKey, language = 'fr') {
  const formData = new FormData();
  // Groq accepte : flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm
  const ext = (filename || 'audio.webm').split('.').pop().toLowerCase();
  const mime = ext === 'webm' ? 'audio/webm'
    : ext === 'mp3' ? 'audio/mpeg'
    : ext === 'mp4' ? 'audio/mp4'
    : ext === 'wav' ? 'audio/wav'
    : ext === 'ogg' ? 'audio/ogg'
    : 'audio/webm';

  formData.append('file', audioBuffer, { filename: filename || 'audio.webm', contentType: mime });
  formData.append('model', 'whisper-large-v3-turbo');
  formData.append('language', language);
  formData.append('response_format', 'text');

  const resp = await axios.post(
    'https://api.groq.com/openai/v1/audio/transcriptions',
    formData,
    {
      headers: { 'Authorization': `Bearer ${groqKey}`, ...formData.getHeaders() },
      timeout: 120000,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    }
  );

  return typeof resp.data === 'string' ? resp.data.trim()
    : (resp.data?.text || '').trim();
}

/**
 * POST /api/transcribe/file  (multipart/form-data)
 * Champs : audio (fichier), groqKey, language?
 * Transcrit un fichier audio/vidéo uploadé directement.
 */
app.post('/api/transcribe/file', requireAuth, upload.single('audio'), async (req, res) => {
  const { groqKey: bodyGroqKey, language = 'fr' } = req.body;
  // Clé Groq : lire depuis data/settings.json en priorité (partagé équipe), fallback body
  const groqKey = readServerSettings().groqKey || bodyGroqKey;
  if (!req.file) return res.status(400).json({ error: 'Fichier audio requis' });
  if (!groqKey)  return res.status(400).json({ error: 'Clé API Groq requise — configurez-la dans Paramètres' });

  try {
    console.log(`[transcribe] ↑ Fichier local : ${req.file.originalname} (${(req.file.size / 1024 / 1024).toFixed(1)} Mo)`);
    const transcript = await transcribeWithGroq(req.file.buffer, req.file.originalname, groqKey, language);
    console.log(`[transcribe] ${transcript.length} caractères`);
    res.json({ transcript, chars: transcript.length, mb: (req.file.size / 1024 / 1024).toFixed(1) });
  } catch (e) {
    console.error('[transcribe/file]', e.response?.data || e.message);
    res.status(500).json({ error: 'Erreur lors de la transcription audio' });
  }
});

// ─── Scraping article ──────────────────────────────────────────────────────────
// Utilise @mozilla/readability (même algo que le mode lecture Firefox)
// pour n'extraire que le contenu de l'article : titre + corps, sans nav/footer/pub
/**
 * Contenu ENREGISTRÉ d'une page WordPress (`content.rendered` de l'API REST
 * publique), pour le comparer à la page affichée (voir injectedBlocks.js).
 * Jamais bloquant : la moindre erreur rend `null` et le scraping continue
 * exactement comme avant.
 */
const lireContenuWordPress = async (pageUrl) => {
  for (const restUrl of urlsRestWordPress(pageUrl)) {
    try {
      await assertSafeUrl(restUrl, 'URL API WordPress');
      const r = await fetchFollowingSafeRedirects(restUrl, {
        timeout: 10000,
        headers: { Accept: 'application/json' },
      });
      const rows = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      const html = Array.isArray(rows) && rows[0]?.content?.rendered;
      if (html) return html;
    } catch (e) {
      console.warn('[scrape] API WordPress illisible :', restUrl, '—', e.message);
    }
  }
  return null;
};

app.post('/api/scrape', requireAuth, async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'URL manquante' });

  // Protection SSRF : rejette les URLs pointant vers des ressources internes
  try { await assertSafeUrl(url, 'URL de l\'article'); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  try {
    // 1. Fetch du HTML brut -- redirections suivies (revalidées SSRF à chaque
    // saut), voir fetchFollowingSafeRedirects().
    const response = await fetchFollowingSafeRedirects(url, {
      // 45 s et plus 20 — décision Andrianina, 16/09/2026. Six articles d'un lot
      // de 20 sont morts sur « timeout of 20000ms exceeded ». Le site distant
      // n'est pas seul en cause : cette route fait un `new JSDOM(...)` DANS le
      // process de proxy.js, et JSDOM est synchrone. Quatre scrapes concurrents
      // sur des pages de 100 Ko bloquent la boucle d'événements, et le serveur
      // ne répond plus assez vite à ses propres requêtes. Le plafond couvre
      // désormais ce temps d'attente ; le réessai (services/scraper.js) couvre
      // le reste.
      timeout: 45000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
      },
    });

    // 2. Extraire l'image à la une AVANT que Readability modifie le DOM
    //    Ordre de priorité : og:image → twitter:image → première grande image de la page
    const rawDom = new JSDOM(response.data, { url });
    const rawDoc = rawDom.window.document;
    const baseUrl = new URL(url);

    const toAbs = (src) => {
      if (!src) return '';
      if (src.startsWith('http') || src.startsWith('//')) return src.startsWith('//') ? 'https:' + src : src;
      try { return new URL(src, baseUrl).href; } catch { return ''; }
    };

    let featuredImageUrl = '';
    // og:image
    const ogImg = rawDoc.querySelector('meta[property="og:image"], meta[name="og:image"]');
    if (ogImg) featuredImageUrl = toAbs(ogImg.getAttribute('content') || '');
    // twitter:image
    if (!featuredImageUrl) {
      const twImg = rawDoc.querySelector('meta[name="twitter:image"], meta[name="twitter:image:src"]');
      if (twImg) featuredImageUrl = toAbs(twImg.getAttribute('content') || '');
    }
    // Première grande image du document (largeur >= 300 ou sans attribut width)
    if (!featuredImageUrl) {
      const imgs = Array.from(rawDoc.querySelectorAll('img[src]'));
      for (const img of imgs) {
        const src = toAbs(img.getAttribute('src') || img.getAttribute('data-src') || '');
        if (!src || src.includes('logo') || src.includes('icon') || src.includes('avatar') || src.includes('data:image')) continue;
        const w = parseInt(img.getAttribute('width') || '0', 10);
        if (!w || w >= 300) { featuredImageUrl = src; break; }
      }
    }

    // 3. Parsing DOM + extraction Readability
    const dom = new JSDOM(response.data, { url });

    // 3a. Blocs AJOUTÉS PAR LE THÈME à l'affichage (encart « Nous recommandons
    //     Philibert » sur ludikbazar.com, incident du 13/10/2026) : absents du
    //     contenu WordPress, ils ne font pas partie de l'article. Retirés AVANT
    //     Readability — c'est lui qui les mêlait au texte — avec les copies
    //     qu'une MAJ précédente avait déjà enregistrées. Voir injectedBlocks.js.
    let blocsInjectes = null;
    if (estPageWordPress(response.data)) {
      const contenuWp = await lireContenuWordPress(url);
      if (contenuWp) {
        blocsInjectes = retirerBlocsInjectes(dom.window.document, contenuWp);
        if (blocsInjectes.retires.length || blocsInjectes.copies.length) {
          console.log('[scrape] blocs du thème retirés :', JSON.stringify(blocsInjectes));
        }
      }
    }

    const reader = new Readability(dom.window.document, {
      charThreshold: 100,
      keepClasses: true,
    });
    const article = reader.parse();

    if (!article || !article.textContent || article.textContent.trim().length < 100) {
      return res.status(422).json({ error: 'Impossible d\'extraire l\'article depuis cette page.' });
    }

    // 3. Nettoyage du HTML : supprimer scripts/styles inline mais garder la structure
    //    (tableaux, titres, listes, gras, italique, liens, images, iframes vidéos…)
    const cleanDom = new JSDOM(article.content, { url });
    const doc = cleanDom.window.document;

    // Supprimer les éléments inutiles — on conserve iframe (YouTube/Vimeo) et video
    ['script', 'style', 'form', 'button', 'input', 'svg', 'noscript', 'canvas'].forEach(tag => {
      doc.querySelectorAll(tag).forEach(el => el.remove());
    });

    // ── Absolutiser les URLs relatives (img, iframe, a, video, source) ──────────
    const absolutize = (el, attr) => {
      const val = el.getAttribute(attr);
      if (!val || val.startsWith('http') || val.startsWith('//') ||
          val.startsWith('data:') || val.startsWith('#') || val.startsWith('mailto:')) return;
      try { el.setAttribute(attr, new URL(val, baseUrl).href); } catch {}
    };
    doc.querySelectorAll('img').forEach(el => {
      // Récupérer le src réel pour les images lazy-loaded (data-src, data-lazy…)
      const lazySrc = el.getAttribute('data-src')
        || el.getAttribute('data-lazy')
        || el.getAttribute('data-original')
        || el.getAttribute('data-lazy-src');
      const currentSrc = el.getAttribute('src') || '';
      if (lazySrc && (!currentSrc || currentSrc.includes('data:image') || currentSrc.length < 10)) {
        try { el.setAttribute('src', new URL(lazySrc, baseUrl).href); } catch {}
      } else {
        absolutize(el, 'src');
      }
      // Non-éditable dans le contentEditable de la vue diff
      el.setAttribute('contenteditable', 'false');
      el.setAttribute('loading', 'lazy');
    });
    doc.querySelectorAll('iframe').forEach(el => absolutize(el, 'src'));
    doc.querySelectorAll('a[href]').forEach(el => absolutize(el, 'href'));
    doc.querySelectorAll('video[src], source[src]').forEach(el => absolutize(el, 'src'));

    // ── Wrapper responsive pour les iframes (YouTube, Vimeo, etc.) ──────────────
    // On enveloppe chaque iframe dans un div 16:9 pour qu'elles s'adaptent au
    // conteneur sans débordement, et on les marque non-éditables.
    doc.querySelectorAll('iframe').forEach(el => {
      const src = el.getAttribute('src') || '';
      if (!src) { el.remove(); return; }      // iframe sans src = inutile
      const wrapper = doc.createElement('div');
      wrapper.setAttribute('data-media', 'iframe-wrapper');
      wrapper.setAttribute('contenteditable', 'false');
      el.setAttribute('contenteditable', 'false');
      el.setAttribute('allowfullscreen', '');
      el.parentNode.insertBefore(wrapper, el);
      wrapper.appendChild(el);
    });

    // ── Garder uniquement les attributs utiles ──────────────────────────────────
    const KEEP_ATTRS = new Set([
      'href', 'src', 'srcset', 'sizes', 'alt', 'title',
      'colspan', 'rowspan', 'scope', 'headers',
      'width', 'height', 'frameborder', 'allowfullscreen', 'allow',
      'controls', 'autoplay', 'loop', 'muted', 'poster', 'preload', 'type',
      'loading', 'target', 'data-media', 'data-featured', 'contenteditable',
    ]);
    doc.querySelectorAll('*').forEach(el => {
      Array.from(el.attributes).forEach(attr => {
        if (!KEEP_ATTRS.has(attr.name)) el.removeAttribute(attr.name);
      });
    });

    // Supprimer les éléments vides (sauf médias et tableaux)
    const STRUCTURAL = new Set(['table', 'thead', 'tbody', 'tr', 'td', 'th', 'img', 'iframe', 'video', 'source', 'br', 'hr']);
    doc.querySelectorAll('*').forEach(el => {
      if (!STRUCTURAL.has(el.tagName.toLowerCase()) && !el.textContent.trim() && el.children.length === 0) {
        el.remove();
      }
    });

    // Convertir les <div> "feuilles" (sans enfants block) en <p>
    const BLOCK_TAGS = new Set(['p','h1','h2','h3','h4','h5','h6','div','ul','ol','table','blockquote','pre','figure','section','article','iframe','video','img']);
    doc.querySelectorAll('div:not([data-media])').forEach(div => {
      const hasBlockChild = Array.from(div.children).some(c => BLOCK_TAGS.has(c.tagName.toLowerCase()));
      if (!hasBlockChild && div.textContent.trim()) {
        const p = doc.createElement('p');
        p.innerHTML = div.innerHTML;
        if (div.parentNode) div.parentNode.replaceChild(p, div);
      }
    });

    let htmlContent = doc.body ? doc.body.innerHTML.trim() : article.content;

    const hasBlocks = /<(p|h[1-6]|table|ul|ol|img|iframe|video)\b/i.test(htmlContent);
    if (!hasBlocks) {
      htmlContent = article.textContent
        .trim()
        .split(/\n{2,}/)
        .map(chunk => chunk.trim().replace(/\n/g, '<br>'))
        .filter(Boolean)
        .map(chunk => `<p>${chunk}</p>`)
        .join('\n');
    }

    // ── Injecter l'image à la une en tête si elle n'est pas déjà dans le contenu ──
    if (featuredImageUrl) {
      const alreadyPresent = htmlContent.includes(featuredImageUrl)
        || htmlContent.includes(featuredImageUrl.split('?')[0]); // ignorer les query strings
      if (!alreadyPresent) {
        const featuredImgHtml = `<figure data-featured="true"><img src="${featuredImageUrl}" alt="${article.title || ''}" contenteditable="false" loading="lazy" /></figure>`;
        htmlContent = featuredImgHtml + '\n' + htmlContent;
      }
    }

    // ── TextContent enrichi pour Claude (texte brut + références médias) ────────
    const mediaRefs = [];
    doc.querySelectorAll('img[src]').forEach(el => {
      const alt = (el.getAttribute('alt') || '').trim();
      mediaRefs.push(alt ? `[Image: "${alt}"]` : '[Image sans légende]');
    });
    doc.querySelectorAll('[data-media="iframe-wrapper"] iframe[src]').forEach(el => {
      const src = el.getAttribute('src') || '';
      const label = /youtube|youtu\.be/i.test(src) ? 'Vidéo YouTube'
                  : /vimeo/i.test(src)             ? 'Vidéo Vimeo'
                  : 'Vidéo intégrée';
      mediaRefs.push(`[${label}: ${src}]`);
    });

    const rawText = article.textContent
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();

    const textContent = mediaRefs.length > 0
      ? `${rawText}\n\n--- Médias présents dans l'article ---\n${mediaRefs.join('\n')}`
      : rawText;

    return res.json({
      success: true,
      title:       article.title    || '',
      content:     htmlContent,      // ← HTML structuré (tableaux, titres, listes…)
      textContent: textContent,      // ← texte brut (fallback / usage Claude)
      byline:      article.byline   || '',
      siteName:    article.siteName || '',
      length:      textContent.length,
      // Blocs du thème retirés (et copies déjà enregistrées) — affichés à l'étape.
      injected:    blocsInjectes,
    });

  } catch (err) {
    console.error('[scrape]', err.message);
    const status = err.response?.status;
    if (status === 403 || status === 401) {
      return res.status(403).json({ error: 'Ce site bloque le scraping (403). Copiez-collez le contenu manuellement.' });
    }
    // Constaté en production (4 sept. 2026) : plusieurs lots en échec avec
    // seulement "HTTP 500 sur POST /scrape — Erreur de récupération : Request
    // failed with status code 404" -- message technique qui ne dit pas la
    // VRAIE cause (l'URL de l'article n'existe plus sur le site) et laisse
    // croire à un souci côté Tonton plutôt qu'à une URL à corriger.
    if (status === 404) {
      return res.status(404).json({ error: "Cette page n'existe pas (404) sur le site -- vérifiez l'URL de l'article." });
    }
    return res.status(500).json({ error: `Erreur de récupération : ${err.message}` });
  }
});

// ─── Sitemap du site : liste réelle des URLs "post" ─────────────────────────
// Ancre le maillage interne (audit + tissage, agentQat.js) dans des pages qui
// existent VRAIMENT plutôt que des slugs devinés par l'IA. Voir
// src/server/sitemapFetch.js pour le détail (cascade sitemap.xml →
// sitemap_index.xml → sous-sitemap "post", échec silencieux).
// Cache mémoire par origine : un lot traite souvent plusieurs articles du
// MÊME site à la suite, inutile de re-télécharger le même sitemap à chaque
// article. Volontairement en mémoire (pas en base) -- une entrée périmée de
// quelques heures n'a aucune conséquence, ce n'est qu'un GROUNDING de
// suggestions, jamais la vérité finale (revérifiée au tissage, voir
// /api/check-links juste en dessous).
const SITE_URLS_CACHE_TTL_MS = 60 * 60 * 1000;
const siteUrlsCache = new Map(); // origin -> { urls, at }
app.post('/api/site-urls', requireAuth, async (req, res) => {
  const { articleUrl } = req.body || {};
  if (!articleUrl) return res.status(400).json({ error: 'articleUrl manquant' });
  let origin;
  try { origin = new URL(articleUrl).origin; }
  catch { return res.status(400).json({ error: 'articleUrl invalide' }); }

  const cached = siteUrlsCache.get(origin);
  if (cached && (Date.now() - cached.at) < SITE_URLS_CACHE_TTL_MS) {
    return res.json({ urls: cached.urls });
  }
  // Non bloquant : un sitemap indisponible ne doit jamais faire échouer
  // l'audit ou la génération -- liste vide, dégradation propre en amont
  // (fetchSitePostUrls dégrade déjà silencieusement, ce .catch est un filet).
  const urls = await fetchSitePostUrls(articleUrl).catch(() => []);
  siteUrlsCache.set(origin, { urls, at: Date.now() });
  res.json({ urls });
});

// ─── Vérification de statut d'une liste de liens (200 vs 404) ───────────────
// Utilisé au tissage (agentQat.js) pour les NOUVELLES suggestions de maillage
// ET les liens internes déjà présents dans l'article -- jamais pour un lien
// externe (règle 8, jamais touché par ce mécanisme).
// `dead` seulement sur une vraie réponse 4xx du serveur cible ; toute autre
// panne (timeout, DNS, site qui bloque les robots, 5xx) renvoie `unknown` --
// on ne pénalise JAMAIS un lien pour un problème de VÉRIFICATION plutôt que
// de destination, même principe que le reste du projet (non bloquant).
const CHECK_LINKS_MAX = 30;
app.post('/api/check-links', requireAuth, async (req, res) => {
  const urls = Array.isArray(req.body?.urls) ? req.body.urls.slice(0, CHECK_LINKS_MAX) : [];
  const results = {};
  await Promise.all(urls.map(async (url) => {
    try {
      await assertSafeUrl(url, 'URL à vérifier');
      await fetchFollowingSafeRedirects(url, { timeout: 8000 });
      results[url] = 'live'; // n'a pu résoudre que vers un 2xx final (voir safeFetch.js)
    } catch (e) {
      const status = e.response?.status;
      results[url] = (status >= 400 && status < 500) ? 'dead' : 'unknown';
    }
  }));
  res.json({ results });
});

// ─── Adresse finale d'un article (redirections suivies) ──────────────────────
// Route AJOUTÉE le 24/12/2026 — aucune route existante n'est modifiée.
// Sert à la PUBLICATION (findPostByUrl, src/services/wordpress.js) : quand
// l'adresse d'un article a changé sur le site après son traitement, l'ancienne
// redirige vers la nouvelle, et c'est le seul lien entre les deux (l'API
// WordPress ne cherche pas par ancien slug). Le navigateur ne peut pas suivre
// cette redirection ; le serveur le fait, avec la même protection SSRF que
// /api/scrape, et ne rend QUE l'adresse d'arrivée — jamais le contenu de la page.
// Toujours 200 : `finalUrl: null` quand on ne sait pas (page qui ne répond pas,
// adresse refusée), et la recherche de l'article se termine alors comme avant.
// Voir src/server/adresseFinale.js.
app.post('/api/resolve-url', requireAuth, async (req, res) => {
  res.json(await adresseFinale(req.body?.url));
});

// ─── Proxy Jina AI (scraping & search) ───────────────────────────────────────
// Jina est appelé ici côté serveur pour que le navigateur n'expose pas les URLs
// des articles traités directement à un service tiers (confidentialité).
app.post('/api/jina', requireAuth, async (req, res) => {
  const { url, mode = 'reader' } = req.body;  // mode: 'reader' | 'search'
  if (!url) return res.status(400).json({ error: 'url manquante' });
  // Vérification SSRF sur tous les modes (reader et search)
  try { await assertSafeUrl(url, 'URL Jina'); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  try {
    const base = mode === 'search' ? 'https://s.jina.ai/' : 'https://r.jina.ai/';
    const response = await axios.get(`${base}${encodeURIComponent(url)}`, {
      headers: {
        'Accept': mode === 'search' ? 'application/json' : 'text/plain',
        'X-Return-Format': mode === 'search' ? 'json' : 'text',
      },
      timeout: 30000,
    });
    return res.json({ success: true, data: response.data });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Traitement du HTML WordPress (contenu brut de l'API REST) ───────────────
// Le contenu `content.rendered` de l'API WP n'est pas passé par Readability.
// On applique les mêmes traitements que le scraper :
//   • Résolution lazy-loading (data-src → src)
//   • Wrapper responsive 16:9 pour les iframes
//   • contenteditable="false" sur les médias
const processWpHtml = (html, siteUrl) => {
  if (!html) return '';
  let dom;
  try { dom = new JSDOM(html, { url: siteUrl }); } catch { return html; }
  const doc = dom.window.document;
  const base = (() => { try { return new URL(siteUrl); } catch { return null; } })();

  const toAbs = (src) => {
    if (!src || src.startsWith('http') || src.startsWith('//')) return src;
    if (!base) return src;
    try { return new URL(src, base).href; } catch { return src; }
  };

  // Résolution lazy-loading + absolutisation
  doc.querySelectorAll('img').forEach(el => {
    const lazySrc = el.getAttribute('data-src') || el.getAttribute('data-lazy-src')
      || el.getAttribute('data-original') || el.getAttribute('data-lazy')
      || el.getAttribute('data-srcset');
    const currentSrc = el.getAttribute('src') || '';
    if (lazySrc && (!currentSrc || currentSrc.includes('data:image') || currentSrc.length < 10)) {
      el.setAttribute('src', toAbs(lazySrc));
    } else if (currentSrc && !currentSrc.startsWith('http') && !currentSrc.startsWith('data:')) {
      el.setAttribute('src', toAbs(currentSrc));
    }
    // Résoudre aussi srcset si relatif
    const srcset = el.getAttribute('srcset') || el.getAttribute('data-srcset') || '';
    if (srcset && !el.getAttribute('srcset')) el.setAttribute('srcset', srcset);
    el.setAttribute('contenteditable', 'false');
    el.setAttribute('loading', 'lazy');
  });

  // Wrapper responsive 16:9 pour les iframes (YouTube, Vimeo, etc.)
  doc.querySelectorAll('iframe').forEach(el => {
    const src = el.getAttribute('src') || '';
    if (!src) { el.remove(); return; }
    // Déjà wrappé
    if (el.parentNode?.getAttribute?.('data-media') === 'iframe-wrapper') return;
    const wrapper = doc.createElement('div');
    wrapper.setAttribute('data-media', 'iframe-wrapper');
    wrapper.setAttribute('contenteditable', 'false');
    el.setAttribute('contenteditable', 'false');
    el.setAttribute('allowfullscreen', '');
    el.parentNode.insertBefore(wrapper, el);
    wrapper.appendChild(el);
  });

  // Non-éditabilité des vidéos
  doc.querySelectorAll('video').forEach(el => {
    el.setAttribute('contenteditable', 'false');
  });

  /* R3-DOFOLLOW-WP:START */
  // ── R3 — DOFOLLOW à l'ingestion WordPress ───────────────────────────────────
  // C'est LA seule porte d'entrée d'un rel="nofollow" dans l'outil : le contenu
  // de l'API REST arrivait ici INTACT, alors que le chemin scraping supprime
  // déjà tout rel via sa liste blanche KEEP_ATTRS. Les deux chemins étaient
  // incohérents — on les aligne.
  // On normalise dès l'ingestion (et non à la sortie) pour que le lien reste
  // IDENTIQUE de bout en bout à l'intérieur de l'outil : le verrou de la règle 8,
  // qui promet une restitution du lien externe à l'identique, n'est pas effleuré.
  // Retirés : "nofollow", "ugc", "sponsored" — DÉCISION EXPLICITE d'Andrianina
  // (« tous, internes et externes »). "sponsored" a d'abord été conservé par
  // précaution ; c'était une erreur de contexte : LES LIENS EXTERNES DE CES
  // ARTICLES SONT LES ARTICLES SPONSORISÉS — PAYANTS. Conserver un
  // rel="sponsored" posé par WordPress retire au client ce qu'il a payé.
  // Conservés : "noopener"/"noreferrer" (sécurité navigateur, pas des directives
  // de suivi) et tout autre jeton. rel supprimé s'il ne reste rien ; non réécrit
  // si rien à retirer. Miroir de stripFollowBlockers (src/utils/export.js) — les
  // deux implémentations doivent rester d'accord (voir dofollowRel.test.js, qui
  // extrait ce bloc entre ses marqueurs et le rejoue).
  const normalizeRelDofollowWp = (scope) => {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const BLOCKERS = new Set(['nofollow', 'ugc', 'sponsored']);
    scope.querySelectorAll('a[rel]').forEach((a) => {
      const tokens = (a.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
      const kept = tokens.filter((t) => !BLOCKERS.has(t.toLowerCase()));
      if (kept.length === tokens.length) return;
      if (kept.length === 0) a.removeAttribute('rel');
      else a.setAttribute('rel', kept.join(' '));
    });
  };
  /* R3-DOFOLLOW-WP:END */
  normalizeRelDofollowWp(doc);

  return doc.body ? doc.body.innerHTML.trim() : html;
};

// ─── Extraction des polices déclarées sur une page du site ───────────────────
// Récupère la page publique rendue (post.link) PUIS ses feuilles CSS de même
// origine + Google Fonts, et parse les familles déclarées : font-family,
// @font-face, et paramètre family= des liens Google Fonts.
// Les polices dominantes (Montserrat, Poppins, Lato, Roboto…) sont presque
// toujours déclarées dans le CSS externe du thème → on doit le fetcher.
// Garde-fous : seules les CSS de MÊME ORIGINE ou fonts.googleapis.com sont
// récupérées (assertSafeUrl sur chacune), max 6 fichiers, taille/timeout plafonnés.
// Lecture seule, résultat plafonné, fallback [] silencieux.
const GENERIC_FONTS = new Set([
  'inherit', 'initial', 'unset', 'revert', 'sans-serif', 'serif', 'monospace',
  'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace',
  '-apple-system', 'blinkmacsystemfont', 'auto', 'none',
]);

const FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const extractSiteFonts = async (pageUrl) => {
  if (!pageUrl) return [];
  try {
    await assertSafeUrl(pageUrl, 'URL page article');
    const resp = await axios.get(pageUrl, {
      timeout: 10000,
      maxRedirects: 2,
      headers: { 'User-Agent': FETCH_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    });
    const html = typeof resp.data === 'string' ? resp.data : '';
    if (!html) return [];

    const pageOrigin = (() => { try { return new URL(pageUrl).origin; } catch { return null; } })();
    const fonts = new Map(); // clé normalisée (lowercase) → libellé d'origine

    const addFamily = (raw) => {
      if (!raw) return;
      const first = raw.split(',')[0].trim().replace(/^["']|["']$/g, '').trim();
      if (!first || first.length > 40) return;
      const key = first.toLowerCase();
      if (GENERIC_FONTS.has(key) || key.startsWith('var(')) return;
      if (!/[a-z]/i.test(first)) return; // ignore valeurs non textuelles
      if (!fonts.has(key)) fonts.set(key, first);
    };

    // Parse un bloc de texte CSS/HTML : font-family + @font-face
    const parseCss = (text) => {
      if (!text) return;
      let m;
      const reFF = /font-family\s*:\s*([^;}{"]+)/gi;
      while ((m = reFF.exec(text)) && fonts.size < 60) addFamily(m[1]);
      const reFace = /@font-face[^}]*font-family\s*:\s*([^;}]+)/gi;
      while ((m = reFace.exec(text)) && fonts.size < 60) addFamily(m[1]);
    };

    // Parse les liens Google Fonts (family=Roboto:wght@400;700&family=Lora)
    const parseGoogleLinks = (text) => {
      const reGoogle = /fonts\.googleapis\.com\/css2?\?([^"'\s>)]+)/gi;
      let m;
      while ((m = reGoogle.exec(text))) {
        const qs = m[1].replace(/&amp;/g, '&');
        for (const fam of qs.matchAll(/family=([^&:]+)/gi)) {
          addFamily(decodeURIComponent(fam[1].replace(/\+/g, ' ')));
        }
      }
    };

    // 1) Page elle-même : styles inline + <style> + liens Google Fonts
    parseCss(html);
    parseGoogleLinks(html);

    // 2) Feuilles CSS référencées (<link rel="stylesheet" href="...">)
    //    On ne garde que MÊME ORIGINE ou fonts.googleapis.com, max 6 fichiers.
    const cssUrls = [];
    const reLink = /<link\b[^>]*rel\s*=\s*["']?stylesheet["']?[^>]*>/gi;
    let lm;
    while ((lm = reLink.exec(html)) && cssUrls.length < 12) {
      const hrefMatch = lm[0].match(/href\s*=\s*["']([^"']+)["']/i);
      if (!hrefMatch) continue;
      let abs;
      try { abs = new URL(hrefMatch[1], pageUrl).href; } catch { continue; }
      let host;
      try { host = new URL(abs); } catch { continue; }
      const sameOrigin = pageOrigin && host.origin === pageOrigin;
      const isGoogle   = /(^|\.)fonts\.googleapis\.com$/i.test(host.hostname);
      if ((sameOrigin || isGoogle) && !cssUrls.includes(abs)) cssUrls.push(abs);
    }

    // Liens Google Fonts directement (family= dans l'URL) — sans fetch
    cssUrls.filter(u => /fonts\.googleapis\.com/i.test(u)).forEach(parseGoogleLinks);

    // Fetch des feuilles à parser (CSS classiques same-origin + CSS Google Fonts)
    const toFetch = cssUrls.slice(0, 6);
    await Promise.all(toFetch.map(async (cssUrl) => {
      try {
        await assertSafeUrl(cssUrl, 'URL feuille CSS');
        const r = await axios.get(cssUrl, {
          timeout: 6000,
          maxRedirects: 2,
          maxContentLength: 2 * 1024 * 1024, // 2 Mo max par feuille
          responseType: 'text',
          headers: { 'User-Agent': FETCH_UA, 'Accept': 'text/css,*/*;q=0.1' },
        });
        if (typeof r.data === 'string') parseCss(r.data);
      } catch { /* feuille ignorée */ }
    }));

    return [...fonts.values()].slice(0, 20);
  } catch {
    return [];
  }
};

// Détection du type d'image par signature binaire (magic bytes) — fiable même
// quand le serveur source renvoie un content-type générique (ex. Pixabay →
// "octet-stream"). Retourne { mime, ext } ou null si ce n'est pas une image connue.
const detectImageType = (buf) => {
  if (!buf || buf.length < 12) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  // JPEG
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { mime: 'image/jpeg', ext: 'jpg' };
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return { mime: 'image/gif', ext: 'gif' };
  // WebP : "RIFF"...."WEBP"
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return { mime: 'image/webp', ext: 'webp' };
  return null;
};

// ─── MCP WordPress : exécution d'outils ──────────────────────────────────────
// Appelé soit directement (/api/wp-tool) soit depuis la boucle /api/claude-tools.
// wpSites : liste des sites configurés dans l'app, avec credentials complets.
async function executeWpTool(toolName, toolInput, wpSites = []) {
  const getSite = (siteId) => {
    const site = (wpSites || []).find(s => s.id === siteId);
    if (!site) throw new Error(`Site WordPress "${siteId}" non trouvé`);
    return site;
  };

  const wpApi = async (site, method, wpPath, body = null) => {
    await assertSafeUrl(site.url, 'URL du site WP');
    const url = `${site.url.replace(/\/$/, '')}${wpPath}`;
    const auth = Buffer.from(`${site.username}:${site.password}`).toString('base64');
    const resp = await axios({
      method, url,
      headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/json' },
      data: body || undefined,
      timeout: 20000,
    });
    return resp.data;
  };

  switch (toolName) {

    case 'wp_get_post': {
      const { site_id, post_url } = toolInput;
      const site = getSite(site_id);

      let slug = '';
      try {
        const parts = new URL(post_url).pathname.replace(/\/$/, '').split('/').filter(Boolean);
        slug = parts.pop() || '';
      } catch {
        slug = post_url.split('?')[0].replace(/\/$/, '').split('/').pop() || '';
      }
      if (!slug) return { error: 'Impossible d\'extraire le slug depuis l\'URL' };

      let post = null;
      for (const type of ['posts', 'pages']) {
        try {
          const rows = await wpApi(site, 'GET',
            `/wp-json/wp/v2/${type}?slug=${encodeURIComponent(slug)}&_fields=id,title,content,featured_media,status,link,type,categories,tags`);
          if (Array.isArray(rows) && rows.length > 0) { post = { ...rows[0], postType: type }; break; }
        } catch {}
      }
      if (!post) return { error: `Aucun article trouvé pour le slug "${slug}"` };

      // Image à la une + polices du site récupérées en parallèle (gain de latence)
      const [featuredMediaUrl, siteFonts] = await Promise.all([
        (async () => {
          if (!post.featured_media) return null;
          try {
            const media = await wpApi(site, 'GET',
              `/wp-json/wp/v2/media/${post.featured_media}?_fields=id,source_url,alt_text`);
            return media.source_url || null;
          } catch { return null; }
        })(),
        extractSiteFonts(post.link),
      ]);

      let processedContent = processWpHtml(post.content?.rendered || '', site.url);
      // Injecter l'image à la une en tête — même logique que le scraper (ligne ~706)
      if (featuredMediaUrl) {
        const alreadyIn = processedContent.includes(featuredMediaUrl.split('?')[0]);
        if (!alreadyIn) {
          processedContent = `<figure data-featured="true"><img src="${featuredMediaUrl}" alt="" contenteditable="false" loading="lazy" /></figure>\n` + processedContent;
        }
      }

      return {
        post_id:            post.id,
        title:              decodeHtmlEntities(post.title?.rendered || ''),
        content:            processedContent,
        status:             post.status,
        post_type:          post.postType,
        link:               post.link,
        featured_media_id:  post.featured_media || null,
        featured_media_url: featuredMediaUrl,
        categories:         post.categories || [],
        tags:               post.tags || [],
        site_fonts:         siteFonts || [],
      };
    }

    case 'wp_upload_media': {
      const { site_id, image_url, alt_text = '' } = toolInput;
      const site = getSite(site_id);
      await assertSafeUrl(image_url, 'URL image');

      let imgResp;
      try {
        imgResp = await axios.get(image_url, {
          responseType: 'arraybuffer', timeout: 30000, maxRedirects: 3,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'image/*,*/*;q=0.8',
          },
          validateStatus: (s) => s >= 200 && s < 300,
        });
      } catch (e) {
        const st = e.response?.status;
        throw new Error(`Impossible de télécharger l'image${st ? ` (HTTP ${st})` : ''}. Les liens temporaires (Discord, etc.) ne fonctionnent pas côté serveur — téléversez le fichier ou utilisez une URL d'image directe (Unsplash, Pexels, Pixabay…).`);
      }

      // Validation par signature binaire (ne se fie pas au content-type : Pixabay
      // renvoie "octet-stream" tout en étant une vraie image). Rejette HTML/erreurs.
      const buf = Buffer.from(imgResp.data);
      const detected = detectImageType(buf);
      if (!detected) {
        throw new Error("L'URL ne renvoie pas une image valide (lien temporaire/expiré, page web, ou format non supporté : png/jpg/gif/webp attendus). Téléversez le fichier ou utilisez une URL d'image directe.");
      }
      const contentType = detected.mime;
      const ext = detected.ext;
      const fname = `featured-${Date.now()}.${ext}`;

      const auth = Buffer.from(`${site.username}:${site.password}`).toString('base64');
      // L'API REST WP attend du binaire brut + Content-Disposition, pas du multipart
      const uploadResp = await axios.post(
        `${site.url.replace(/\/$/, '')}/wp-json/wp/v2/media`,
        Buffer.from(imgResp.data),
        {
          headers: {
            'Authorization': `Basic ${auth}`,
            'Content-Type': contentType,
            'Content-Disposition': `attachment; filename="${fname}"`,
            ...(alt_text ? { 'X-WP-Alt-Text': alt_text } : {}),
          },
          timeout: 60000,
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
        }
      );
      return { media_id: uploadResp.data.id, url: uploadResp.data.source_url };
    }

    case 'wp_update_post': {
      const { site_id, post_id, content, featured_media_id, status } = toolInput;
      const site = getSite(site_id);

      // Règles de mise à jour :
      // • Jamais de `title`  — le titre WP est conservé tel quel
      // • Jamais de `author` — l'auteur de l'article ne change jamais
      // • Jamais de champs SEO (meta, _seopress_*, _yoast_*) — gérés par SEOPRESS séparément
      const { categories, tags } = toolInput;
      const body = {};
      if (content           !== undefined) {
        // VERROU SERVEUR — liens EXTERNES en nofollow, INTERNES en dofollow
        // (décision Andrianina du 21/10/2026, « point très important »). Le client
        // applique déjà la politique (exportAsHtml) ; ici, c'est la dernière porte
        // avant WordPress, que rien ne contourne. Voir src/server/linkFollowPolicy.js.
        const suivi = typeof content === 'string' ? politiqueSuiviHtml(content, site.url) : { html: content };
        if (suivi.nofollowAjoutes || suivi.bloqueursRetires) {
          console.warn(`[wp_update_post] politique des liens appliquée côté serveur (post ${post_id}) : ${suivi.nofollowAjoutes} externe(s) passé(s) en nofollow, ${suivi.bloqueursRetires} interne(s) repassé(s) en dofollow`);
        }
        body.content = suivi.html;
      }
      if (status            !== undefined) body.status         = status;
      if (featured_media_id !== undefined) body.featured_media = featured_media_id;
      if (Array.isArray(categories))       body.categories     = categories;
      if (Array.isArray(tags))             body.tags           = tags;

      // Détection du type (post ou page)
      let postType = 'posts';
      try { await wpApi(site, 'GET', `/wp-json/wp/v2/posts/${post_id}?_fields=id`); }
      catch { postType = 'pages'; }

      const result = await wpApi(site, 'POST', `/wp-json/wp/v2/${postType}/${post_id}`, body);
      return { post_id: result.id, link: result.link, status: result.status, featured_media: result.featured_media };
    }

    default:
      throw new Error(`Outil MCP inconnu : ${toolName}`);
  }
}

// ─── POST /api/wp-categories — récupère catégories + tags d'un site WP ──────
// Body : { siteId, wpSites: [{ id, url, username, password }] }
app.post('/api/wp-categories', requireAuth, async (req, res) => {
  const { siteId, wpSites = [] } = req.body;
  const site = wpSites.find(s => s.id === siteId);
  if (!site || !site.url || !site.username || !site.password) {
    return res.status(400).json({ error: 'Site introuvable ou credentials manquants' });
  }
  try {
    await assertSafeUrl(site.url, 'URL du site WP');
    const auth    = Buffer.from(`${site.username}:${site.password}`).toString('base64');
    const headers = { 'Authorization': `Basic ${auth}` };
    const base    = site.url.replace(/\/$/, '');

    const [catsResp, tagsResp] = await Promise.all([
      axios.get(`${base}/wp-json/wp/v2/categories?per_page=100&_fields=id,name,parent,count`, { headers, timeout: 10000 }),
      axios.get(`${base}/wp-json/wp/v2/tags?per_page=100&_fields=id,name,count`, { headers, timeout: 10000 }),
    ]);

    const decodeList = (arr) => (arr || []).map(item => ({ ...item, name: decodeHtmlEntities(item.name) }));
    res.json({
      categories: decodeList(catsResp.data),
      tags:       decodeList(tagsResp.data),
    });
  } catch (e) {
    console.error('[wp-categories]', e.message);
    res.status(500).json({ error: safeError(e, 'Impossible de récupérer les catégories') });
  }
});

// ─── POST /api/wp-related-posts — recherche des articles liés pour liens internes ─
// Body : { siteId, wpSites, queries: string[], excludeUrl?: string }
// Retourne : { posts: [{ id, title, url, excerpt }] }
app.post('/api/wp-related-posts', requireAuth, async (req, res) => {
  const { siteId, wpSites = [], queries = [], excludeUrl = '' } = req.body;
  const site = wpSites.find(s => s.id === siteId);
  if (!site || !site.url) {
    return res.status(400).json({ error: 'Site introuvable' });
  }
  try {
    await assertSafeUrl(site.url, 'URL du site WP');
    // Auth optionnelle — les posts publiés sont accessibles publiquement via WP REST API
    const authHeader = (site.username && site.password)
      ? { 'Authorization': `Basic ${Buffer.from(`${site.username}:${site.password}`).toString('base64')}` }
      : {};
    const headers = { ...authHeader };
    const base    = site.url.replace(/\/$/, '');

    // Recherche en parallèle pour chaque query (max 3 queries × 5 résultats)
    const searches = queries.slice(0, 3).map(q =>
      axios.get(
        `${base}/wp-json/wp/v2/posts?search=${encodeURIComponent(q)}&per_page=5&status=publish&_fields=id,title,link,excerpt`,
        { headers, timeout: 10000 }
      ).then(r => r.data).catch(() => [])
    );
    const results = await Promise.all(searches);

    // Top-up : si la recherche par mots-clés ramène trop peu d'articles, compléter
    // avec les articles publiés les plus récents pour atteindre un minimum exploitable.
    let flat = results.flat();
    const uniqueCount = new Set(flat.map(p => p.id)).size;
    if (uniqueCount < 5) {
      const recent = await axios.get(
        `${base}/wp-json/wp/v2/posts?per_page=10&status=publish&orderby=date&order=desc&_fields=id,title,link,excerpt`,
        { headers, timeout: 10000 }
      ).then(r => r.data).catch(() => []);
      flat = [...flat, ...recent];
    }

    // Dédupliquer par ID, exclure l'article en cours
    const seen = new Set();
    const posts = flat
      .filter(p => {
        if (seen.has(p.id)) return false;
        seen.add(p.id);
        if (excludeUrl && p.link && p.link.replace(/\/$/, '') === excludeUrl.replace(/\/$/, '')) return false;
        return true;
      })
      .slice(0, 15)
      .map(p => ({
        id:      p.id,
        title:   p.title?.rendered ? p.title.rendered.replace(/<[^>]+>/g, '') : '',
        url:     p.link || '',
        excerpt: p.excerpt?.rendered ? p.excerpt.rendered.replace(/<[^>]+>/g, '').substring(0, 120) : '',
      }));

    res.json({ posts });
  } catch (e) {
    console.error('[wp-related-posts]', e.message);
    res.status(500).json({ error: safeError(e, 'Impossible de récupérer les articles liés') });
  }
});

// ─── POST /api/wp-tool — exécution directe d'un outil WordPress (sans Claude) ─
app.post('/api/wp-tool', requireAuth, async (req, res) => {
  const { toolName, toolInput, wpSites = [] } = req.body;
  if (!toolName) return res.status(400).json({ success: false, error: 'toolName requis' });
  try {
    const result = await executeWpTool(toolName, toolInput || {}, wpSites);
    res.json({ success: true, result });
  } catch (e) {
    console.error('[proxy] /api/wp-tool erreur:', e.message);
    res.status(500).json({ success: false, error: safeError(e, 'Erreur lors de l\'exécution de l\'outil WordPress') });
  }
});

// ─── Commentaires WordPress ───────────────────────────────────────────────────
// Lecture + modération des commentaires via l'API REST WP (Application Passwords).
// Les statuts non publics (hold/spam/trash) exigent un utilisateur WordPress avec
// la capacité `moderate_comments`. Accès app réservé à manager/super_admin/support.
const WP_COMMENT_FILTER_STATUSES = ['hold', 'approve', 'spam', 'trash'];
const stripHtmlTags = (h = '') => String(h).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

// POST /api/wp-comments — liste paginée multi-statuts d'un site.
// Body : { siteId, wpSites, statuses?: string[], page?, perPage? }
app.post('/api/wp-comments', requireAuth, requireRole('super_admin', 'manager', 'support'), async (req, res) => {
  const { siteId, wpSites = [], statuses = ['hold'], page = 1, perPage = 20 } = req.body;
  const site = wpSites.find(s => s.id === siteId);
  if (!site || !site.url || !site.username || !site.password) {
    return res.status(400).json({ error: 'Site introuvable ou identifiants WordPress manquants' });
  }
  try {
    await assertSafeUrl(site.url, 'URL du site WP');
    const base = site.url.replace(/\/$/, '');
    const auth = { 'Authorization': `Basic ${Buffer.from(`${site.username}:${site.password}`).toString('base64')}` };
    const wanted = statuses.filter(s => WP_COMMENT_FILTER_STATUSES.includes(s));
    const stList = wanted.length ? wanted : ['hold'];
    const pp = Math.min(Math.max(parseInt(perPage, 10) || 20, 1), 100);
    const pg = Math.max(parseInt(page, 10) || 1, 1);

    // Une requête par statut (l'API WP ne combine pas plusieurs statuts) → fusion.
    const perStatus = await Promise.all(stList.map(st =>
      axios.get(
        `${base}/wp-json/wp/v2/comments?status=${st}&per_page=${pp}&page=${pg}&orderby=date&order=desc` +
        `&_fields=id,post,author_name,author_email,author_url,content,date,status,link,parent`,
        { headers: auth, timeout: 15000 }
      ).then(r => r.data).catch(() => [])
    ));
    const comments = perStatus.flat().filter(c => c && c.id);

    // Résoudre les titres d'articles en un seul appel (include) pour l'affichage.
    const postIds = [...new Set(comments.map(c => c.post).filter(Boolean))].slice(0, 100);
    let postsById = {};
    if (postIds.length) {
      try {
        const posts = await axios.get(
          `${base}/wp-json/wp/v2/posts?include=${postIds.join(',')}&per_page=${postIds.length}&_fields=id,title,link`,
          { headers: auth, timeout: 15000 }
        ).then(r => r.data);
        postsById = Object.fromEntries((posts || []).map(p => [p.id, p]));
      } catch { /* titres non bloquants */ }
    }

    const out = comments.map(c => ({
      id:          c.id,
      postId:      c.post,
      postTitle:   stripHtmlTags(postsById[c.post]?.title?.rendered || '') || `Article #${c.post}`,
      postLink:    postsById[c.post]?.link || '',
      author:      c.author_name || 'Anonyme',
      authorEmail: c.author_email || '',
      authorUrl:   c.author_url || '',
      contentHtml: c.content?.rendered || '',
      content:     stripHtmlTags(c.content?.rendered || ''),
      date:        c.date || '',
      status:      c.status || '',
      link:        c.link || '',
      parent:      c.parent || 0,
    }));

    res.json({ comments: out });
  } catch (e) {
    console.error('[wp-comments]', e.message);
    res.status(500).json({ error: safeError(e, 'Impossible de récupérer les commentaires') });
  }
});

// POST /api/wp-comments/moderate — change le statut d'un commentaire.
// Body : { siteId, wpSites, commentId, action: 'approve'|'hold'|'spam'|'trash' }
// 'trash' = DELETE sans force → corbeille WP (récupérable). Jamais de suppression définitive.
app.post('/api/wp-comments/moderate', requireAuth, requireRole('super_admin', 'manager', 'support'), async (req, res) => {
  const { siteId, wpSites = [], commentId, action } = req.body;
  const site = wpSites.find(s => s.id === siteId);
  if (!site || !site.url || !site.username || !site.password) {
    return res.status(400).json({ error: 'Site introuvable ou identifiants WordPress manquants' });
  }
  if (!commentId || !['approve', 'hold', 'spam', 'trash'].includes(action)) {
    return res.status(400).json({ error: 'commentId et action (approve/hold/spam/trash) requis' });
  }
  try {
    await assertSafeUrl(site.url, 'URL du site WP');
    const base = site.url.replace(/\/$/, '');
    const auth = { 'Authorization': `Basic ${Buffer.from(`${site.username}:${site.password}`).toString('base64')}` };

    let result;
    if (action === 'trash') {
      // DELETE sans force=true : déplace en corbeille (récupérable). Jamais de hard delete.
      result = await axios.delete(`${base}/wp-json/wp/v2/comments/${commentId}`,
        { headers: auth, timeout: 15000 }).then(r => r.data);
    } else {
      result = await axios.post(`${base}/wp-json/wp/v2/comments/${commentId}`, { status: action },
        { headers: { ...auth, 'Content-Type': 'application/json' }, timeout: 15000 }).then(r => r.data);
    }
    const newStatus = result?.status || (action === 'trash' ? 'trash' : action);
    res.json({ id: commentId, status: newStatus, ok: true });
  } catch (e) {
    console.error('[wp-comments/moderate]', e.message);
    res.status(500).json({ error: safeError(e, 'Action de modération impossible') });
  }
});

// POST /api/wp-comments/reply — publie une réponse de marque à un commentaire.
// La réponse est créée sous l'utilisateur Application Password du site (voix de la marque).
// Toujours déclenchée après validation humaine dans l'UI (brouillon édité puis publié).
// Body : { siteId, wpSites, postId, parentId, content, status? }
app.post('/api/wp-comments/reply', requireAuth, requireRole('super_admin', 'manager', 'support'), async (req, res) => {
  const { siteId, wpSites = [], postId, parentId, content, status = 'approve' } = req.body;
  const site = wpSites.find(s => s.id === siteId);
  if (!site || !site.url || !site.username || !site.password) {
    return res.status(400).json({ error: 'Site introuvable ou identifiants WordPress manquants' });
  }
  if (!postId || !content || !String(content).trim()) {
    return res.status(400).json({ error: 'postId et content requis' });
  }
  try {
    await assertSafeUrl(site.url, 'URL du site WP');
    const base = site.url.replace(/\/$/, '');
    const auth = { 'Authorization': `Basic ${Buffer.from(`${site.username}:${site.password}`).toString('base64')}` };
    const body = { post: postId, content: String(content), status };
    if (parentId) body.parent = parentId;
    const result = await axios.post(`${base}/wp-json/wp/v2/comments`, body,
      { headers: { ...auth, 'Content-Type': 'application/json' }, timeout: 15000 }).then(r => r.data);
    res.json({ id: result.id, link: result.link, status: result.status, ok: true });
  } catch (e) {
    console.error('[wp-comments/reply]', e.message);
    res.status(500).json({ error: safeError(e, 'Publication de la réponse impossible') });
  }
});

// ─── Validation des types de fichiers pour les PJ tickets ─────────────────────
// Blocklist des extensions pouvant servir de vecteur XSS ou d'exécution de code.
// Vecteurs bloqués : SVG (inline JS), HTML, scripts côté serveur/client, binaires.
const TICKET_BLOCKED_EXTENSIONS = new Set([
  'html', 'htm', 'xhtml', 'svg', 'xml', 'mxml',
  'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx',
  'php', 'php3', 'php4', 'php5', 'phtml', 'phar',
  'asp', 'aspx', 'ashx', 'jsp', 'jspx', 'cfm',
  'exe', 'dll', 'com', 'bat', 'cmd', 'msi', 'msp',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'psd1',
  'vbs', 'vbe', 'wsf', 'wsh', 'hta', 'swf',
  'jar', 'class', 'war', 'ear',
  'py', 'rb', 'pl', 'cgi', 'lua',
]);

// Magic bytes pour les types visuels — détecte le spoofing d'extension
const TICKET_IMG_MAGIC = [
  { exts: ['jpg', 'jpeg'], magic: [0xFF, 0xD8, 0xFF] },
  { exts: ['png'],         magic: [0x89, 0x50, 0x4E, 0x47] },
  { exts: ['gif'],         magic: [0x47, 0x49, 0x46] },
  { exts: ['webp'],        magic: [0x52, 0x49, 0x46, 0x46] }, // RIFF…WEBP
  { exts: ['pdf'],         magic: [0x25, 0x50, 0x44, 0x46] }, // %PDF
];

const validateTicketFile = (buffer, filename) => {
  const ext = (filename || '').split('.').pop().toLowerCase();
  if (TICKET_BLOCKED_EXTENSIONS.has(ext)) {
    return `Type de fichier interdit (.${ext}) — SVG, HTML et scripts ne sont pas acceptés`;
  }
  const magicEntry = TICKET_IMG_MAGIC.find(e => e.exts.includes(ext));
  if (magicEntry) {
    const valid = magicEntry.magic.every((b, i) => buffer[i] === b);
    if (!valid) return `Contenu incohérent avec l'extension .${ext} — fichier corrompu ou déguisé`;
  }
  return null; // OK
};

// ─── PJ Tickets — stockage local serveur (data/uploads/) ────────────────────
// Firebase Storage inaccessible via service account → fichiers sur le serveur.
// Persistance : data/ n'est jamais écrasé par le CI/CD.
// Sécurité : préfixe aléatoire + path.basename() anti-traversal.
const UPLOADS_DIR = path.join(__dirname, 'data', 'uploads', 'ticket-attachments');
const ticketUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

// POST /api/upload-ticket-file
app.post('/api/upload-ticket-file', requireAuth, ticketUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Fichier requis' });
  const { ticketId } = req.body;
  if (!ticketId || ticketId.includes('..')) return res.status(400).json({ error: 'ticketId invalide' });

  try {
    // multer reçoit les noms en Latin-1 même si le fichier est UTF-8 → décodage explicite
    const decodedName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    // C2 — Validation type de fichier (blocklist extensions + magic bytes)
    const validationError = validateTicketFile(req.file.buffer, decodedName);
    if (validationError) return res.status(400).json({ error: validationError });
    const safeName    = path.basename(decodedName).replace(/[^a-zA-Z0-9._\-àáâãäåèéêëìíîïòóôõöùúûüýÿ]/g, '_');
    const prefix      = require('crypto').randomBytes(8).toString('hex');
    const filename    = `${prefix}_${safeName}`;
    const dir         = path.join(UPLOADS_DIR, ticketId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, filename), req.file.buffer);

    const url = `/api/ticket-attachments/${ticketId}/${filename}`;
    console.log(`[upload-ticket-file] ${decodedName} → ${url}`);
    res.json({ url, name: decodedName, type: req.file.mimetype, size: req.file.size });
  } catch (e) {
    console.error('[upload-ticket-file]', e.message);
    res.status(500).json({ error: safeError(e, 'Erreur lors de la sauvegarde du fichier') });
  }
});

// GET /api/ticket-attachments/:ticketId/:filename — sert les PJ (auth JWT requise)
// Le frontend fetche via fetch()+blob URL pour envoyer le Bearer token.
// X-Content-Type-Options : nosniff → empêche le MIME sniffing.
// Content-Disposition : attachment pour les non-médias → empêche l'exécution inline.
app.get('/api/ticket-attachments/:ticketId/:filename', requireAuth, (req, res) => {
  const ticketId = path.basename(req.params.ticketId);
  const filename = path.basename(req.params.filename);
  if (!ticketId || !filename) return res.status(400).send('Paramètres invalides');
  const filePath = path.join(UPLOADS_DIR, ticketId, filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('Fichier introuvable');

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  // Images et vidéos → affichage inline (blob URL côté client, pas de risque XSS direct)
  // Autres types → forcer téléchargement pour bloquer toute exécution navigateur
  const ext = filename.split('.').pop().toLowerCase();
  const INLINE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'mp4', 'webm', 'ogg', 'mov']);
  if (!INLINE_EXTS.has(ext)) {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  }

  res.sendFile(filePath);
});

// ─── Nom de fichier envoyé à la médiathèque WordPress ───────────────────────
// Le nom d'origine partait TEL QUEL dans l'en-tête `Content-Disposition`, avec
// deux conséquences mesurées en production le 15 septembre 2026 :
//
//   1. multer décode les noms en Latin-1 même quand le fichier est en UTF-8
//      (déjà corrigé pour les PJ de tickets, jamais ici) → « été.jpg » arrivait
//      « Ã©tÃ©.jpg » dans la médiathèque ;
//   2. surtout, WordPress conservait les caractères non-ASCII dans le nom du
//      fichier stocké. L'URL publique de l'image contenait alors un `®` ou un
//      accent BRUT — parfaitement affichable dans un navigateur, mais
//      intéléchargeable par l'API Vision : « Unable to download the file ».
//      Résultat : plus aucune suggestion ALT/Légende sur ces images (relevé sur
//      circuits-culture.com/…/Heliosol®-2-scaled.jpg).
//
// On translitère donc en ASCII AVANT l'envoi : les accents perdent leur signe
// diacritique (« été » → « ete »), le reste devient un tiret. Le nom reste
// lisible et le fichier reste retrouvable dans la médiathèque. Seuls les
// NOUVEAUX téléversements sont concernés — aucun média existant n'est renommé.
// `encodeMediaUrl` (côté client) reste le filet pour tout ce qui est déjà en
// ligne : les deux se complètent, ils ne font pas double emploi.
const EXT_PAR_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/svg+xml': 'svg', 'video/mp4': 'mp4', 'video/webm': 'webm',
  'video/quicktime': 'mov',
};
const wpMediaFilename = (originalname, mimetype = '') => {
  const decoded = originalname
    ? Buffer.from(originalname, 'latin1').toString('utf8')
    : '';
  const base = path.basename(decoded).trim();
  const ascii = (s) => s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')          // accents : é → e
    .replace(/[^A-Za-z0-9._-]+/g, '-')         // tout le reste : un tiret
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  // L'EXTENSION EST TRAITÉE À PART, et c'est le point délicat : sur un nom
  // entièrement non-ASCII (grec, cyrillique), un nettoyage en un seul passage
  // mange le point avec le reste et « Ελλάδα.jpg » sortait « jpg » — un fichier
  // sans extension, que WordPress refuse. Nom et extension sont donc séparés
  // AVANT nettoyage, et l'extension est reconstruite telle quelle.
  const ext  = ascii(path.extname(base)).toLowerCase();          // « .jpg » → « .jpg »
  const nom  = ascii(base.slice(0, base.length - path.extname(base).length));
  const sain = /[A-Za-z0-9]/.test(nom) ? nom : `image-${Date.now()}`;
  // Extension illisible ou absente : on la déduit du type MIME reçu plutôt que
  // d'imposer « .jpg » — cette route accepte aussi les VIDÉOS, et renommer un
  // .webm en .jpg le ferait refuser par WordPress.
  const repli = EXT_PAR_MIME[String(mimetype).toLowerCase()] || 'jpg';
  return /^\.?[a-z0-9]{1,5}$/.test(ext) ? `${sain}.${ext.replace(/^\./, '')}` : `${sain}.${repli}`;
};

// ─── POST /api/wp-upload-file — upload d'un fichier local vers la médiathèque WP ─
// Accepte multipart/form-data : file (image), site (JSON site object).
// Utilisé pour le téléversement direct depuis le PC (bouton "Parcourir") dans l'UI.
app.post('/api/wp-upload-file', requireAuth, wpMediaUpload, async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'Fichier requis (image ou vidéo)' });

  let site;
  try { site = JSON.parse(req.body.site || '{}'); } catch { return res.status(400).json({ success: false, error: 'Paramètre site invalide' }); }
  if (!site.url || !site.username || !site.password) {
    return res.status(400).json({ success: false, error: 'Paramètres site incomplets (url, username, password)' });
  }

  try {
    await assertSafeUrl(site.url, 'URL du site WP');
    const auth     = Buffer.from(`${site.username}:${site.password}`).toString('base64');
    const fname    = wpMediaFilename(req.file.originalname, req.file.mimetype);
    const mime     = req.file.mimetype     || 'image/jpeg';

    // L'API REST WordPress exige du binaire brut + Content-Disposition (pas multipart)
    const uploadResp = await axios.post(
      `${site.url.replace(/\/$/, '')}/wp-json/wp/v2/media`,
      req.file.buffer,
      {
        headers: {
          'Authorization':   `Basic ${auth}`,
          'Content-Type':    mime,
          'Content-Disposition': `attachment; filename="${fname}"`,
        },
        timeout: 180000,   // vidéos potentiellement lourdes
        maxContentLength: Infinity,
        maxBodyLength:    Infinity,
      }
    );
    res.json({ success: true, media_id: uploadResp.data.id, url: uploadResp.data.source_url });
  } catch (e) {
    const msg = e.response?.data?.message || e.response?.data?.code || e.message;
    console.error('[proxy] /api/wp-upload-file erreur:', e.response?.status, msg);
    // msg provient de l'API WordPress (erreur métier) — acceptable en prod
    res.status(500).json({ success: false, error: msg || safeError(e) });
  }
});

// ─── POST /api/wp-update-media — met à jour alt_text/caption d'un média déjà en médiathèque ─
// Body : { site_id, wpSites, media_id, alt_text?, caption? }
// Utilisé par le panneau Alt/Légende (image à la une) : contrairement à l'upload,
// l'API REST WP n'accepte alt_text/caption que via une requête POST/PATCH dédiée
// sur /wp/v2/media/{id} (un header à l'upload n'est pas un champ REST standard).
app.post('/api/wp-update-media', requireAuth, async (req, res) => {
  const { site_id, wpSites = [], media_id, alt_text, caption } = req.body;
  const site = wpSites.find(s => s.id === site_id);
  if (!site || !site.url || !site.username || !site.password) {
    return res.status(400).json({ success: false, error: 'Site introuvable ou identifiants WordPress manquants' });
  }
  if (!media_id) return res.status(400).json({ success: false, error: 'media_id requis' });
  try {
    await assertSafeUrl(site.url, 'URL du site WP');
    const auth = Buffer.from(`${site.username}:${site.password}`).toString('base64');
    const body = {};
    if (alt_text !== undefined) body.alt_text = alt_text;
    if (caption  !== undefined) body.caption  = caption;
    const resp = await axios.post(
      `${site.url.replace(/\/$/, '')}/wp-json/wp/v2/media/${media_id}`,
      body,
      { headers: { 'Authorization': `Basic ${auth}` }, timeout: 20000 }
    );
    res.json({ success: true, media_id: resp.data.id, alt_text: resp.data.alt_text, caption: resp.data.caption?.raw || '' });
  } catch (e) {
    console.error('[proxy] /api/wp-update-media erreur:', e.response?.status, e.message);
    res.status(500).json({ success: false, error: safeError(e, 'Impossible de mettre à jour le média WordPress') });
  }
});

// ─── POST /api/image-base64 — télécharge une image et la rend en base64 ───────
//
// POURQUOI CETTE ROUTE EXISTE — correctif du 16 septembre 2026.
//
// Les suggestions ALT/Légende envoyaient à l'API Vision une `source` de type
// `url` : c'est ALORS ANTHROPIC qui allait chercher l'image sur le site du
// client. Relevé en production sur circuits-culture.com, réponse serveur
// capturée : « Unable to download the file. Please verify the URL and try
// again. » — deux fois de suite, puis plus du tout le lendemain sur la MÊME
// image et la MÊME URL. Donc ni l'URL ni son encodage : c'est le
// TÉLÉCHARGEMENT par un tiers qui est fragile.
//
// Ce projet le savait déjà sans en tirer la conséquence : `wp_upload_media`
// envoie un User-Agent de navigateur quand il télécharge une image, justement
// parce que ces hébergeurs WordPress bloquent les robots inconnus. Un pare-feu
// qui se réveille, une propagation de cache en retard, et la suggestion tombe —
// sans qu'aucun réglage de notre côté n'y change quoi que ce soit.
//
// On reprend donc le téléchargement à notre charge, avec le User-Agent qui
// marche déjà ailleurs, et on transmet les OCTETS. Plus de dépendance au fait
// qu'un tiers joigne le site du client.
//
// NON BLOQUANT : en cas d'échec, le client repart sur la `source` de type `url`
// (comportement historique) — on ne perd pas une suggestion pour un
// téléchargement raté de notre côté.
const IMAGE_B64_MAX_BYTES = Math.floor(5 * 1024 * 1024 * 3 / 4); // ≈ 3,75 Mo : 5 Mo une fois en base64, le plafond de l'API Vision
app.post('/api/image-base64', requireAuth, async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ success: false, error: 'url requise' });
  try {
    await assertSafeUrl(url, 'URL image');
    const resp = await axios.get(url, {
      responseType: 'arraybuffer', timeout: 30000, maxRedirects: 3,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'image/*,*/*;q=0.8',
      },
      maxContentLength: IMAGE_B64_MAX_BYTES,
      validateStatus: (st) => st >= 200 && st < 300,
    });
    const buf = Buffer.from(resp.data);
    // Signature BINAIRE, jamais le content-type annoncé : un hébergeur qui rend
    // "octet-stream" sur une vraie image est courant, et une page d'erreur HTML
    // servie en 200 passerait pour une image (même garde que wp_upload_media).
    const detected = detectImageType(buf);
    if (!detected) {
      return res.status(415).json({ success: false, error: "L'URL ne renvoie pas une image valide (png, jpg, gif ou webp attendus)." });
    }
    if (buf.length > IMAGE_B64_MAX_BYTES) {
      return res.status(413).json({ success: false, error: `Image trop lourde pour l'analyse (${(buf.length / 1048576).toFixed(1)} Mo, maximum ${(IMAGE_B64_MAX_BYTES / 1048576).toFixed(1)} Mo).` });
    }
    res.json({ success: true, media_type: detected.mime, data: buf.toString('base64') });
  } catch (e) {
    const st = e.response?.status;
    console.error('[proxy] /api/image-base64 erreur:', st, e.message, '—', url);
    // Le message REMONTE au client : c'est le silence de ce chemin qui a coûté
    // une enquête entière (« Suggestion impossible — réessayez » à l'écran,
    // pendant que le serveur savait exactement ce qui n'allait pas).
    res.status(502).json({
      success: false,
      error: st ? `Téléchargement de l'image refusé par le site (HTTP ${st}).` : `Image inaccessible : ${safeError(e, 'téléchargement impossible')}.`,
    });
  }
});

// ─── POST /api/claude-tools — boucle agentique Claude + outils WordPress MCP ──
// Gère la boucle tool_use → exécution → tool_result jusqu'à end_turn.
// Accepte les mêmes paramètres que /api/claude + { tools, wpSites }.
app.post('/api/claude-tools', requireAuth, async (req, res) => {
  const { system, messages, max_tokens = 4096, model, tools = [], wpSites = [] } = req.body;
  const bodyApiKey = null; // clé API jamais acceptée depuis le client — lire uniquement settings.json
  // Clé Anthropic : lire depuis data/settings.json en priorité, fallback sur la clé du body.
  const { anthropicKey: _sak } = readServerSettings();
  const clientApiKey = (_sak && _sak !== 'local') ? _sak : bodyApiKey;
  if (!messages?.length) return res.status(400).json({ error: 'messages requis' });

  const requestedModel = resolveRequestedModel(model);
  const toolCallLog = [];
  let currentMessages = [...messages];
  let totalUsage = { input_tokens: 0, output_tokens: 0 };
  let finalText = '';
  let finalModel = requestedModel;

  try {
    for (let iter = 0; iter < 10; iter++) {
      let response;
      if (clientApiKey && clientApiKey !== 'local') {
        response = await callAnthropicWithApiKey(clientApiKey, {
          model: requestedModel, max_tokens, system, messages: currentMessages, tools,
        });
        // callAnthropicWithApiKey retourne { text, modelUsed, usage } — si tool_use, il faut la réponse brute
        // On utilise callAnthropicDirect à la place pour avoir le stop_reason
        const token = (() => { try { return getOAuthToken(); } catch { return null; } })();
        if (token) {
          response = await callAnthropicDirect(token, {
            model: requestedModel, max_tokens, system, messages: currentMessages, tools,
          });
        } else {
          // Pas d'OAuth : on ne peut pas faire la boucle tool_use avec clé API seule pour l'instant
          finalText = response.text || '';
          finalModel = response.modelUsed || requestedModel;
          totalUsage = response.usage || totalUsage;
          break;
        }
      } else {
        const token = getOAuthToken();
        response = await callAnthropicDirect(token, {
          model: requestedModel, max_tokens, system, messages: currentMessages, tools,
        });
      }

      totalUsage.input_tokens  += response.usage?.input_tokens  || 0;
      totalUsage.output_tokens += response.usage?.output_tokens || 0;
      finalModel = response.model || requestedModel;

      if (response.stop_reason !== 'tool_use') {
        finalText = response.content?.find(c => c.type === 'text')?.text || '';
        break;
      }

      // Exécution des outils demandés par Claude
      const tuBlocks = (response.content || []).filter(c => c.type === 'tool_use');
      const toolResults = [];
      for (const tu of tuBlocks) {
        toolCallLog.push({ name: tu.name, input: tu.input });
        try {
          const r = await executeWpTool(tu.name, tu.input, wpSites);
          toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(r) });
        } catch (e) {
          toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify({ error: e.message }), is_error: true });
        }
      }

      currentMessages = [
        ...currentMessages,
        { role: 'assistant', content: response.content },
        { role: 'user',      content: toolResults },
      ];
    }

    res.json({
      content:     [{ text: finalText }],
      modelUsed:   finalModel,
      usage:       totalUsage,
      toolCallLog,
    });
  } catch (e) {
    console.error('[proxy] /api/claude-tools erreur:', e.message);
    if (e.message === 'AUTH_REQUIRED')
      return res.status(401).json({ error: 'Claude non connecté. Lance `claude login` puis relance npm start.' });
    res.status(500).json({ error: e.message });
  }
});

// ─── Proxy WordPress REST API ─────────────────────────────────────────────────
// Toutes les requêtes WP passent par ici pour éviter les blocages CORS du navigateur.
// Le proxy Node.js n'a pas de restriction cross-origin → les appels avec Authorization
// header fonctionnent même si le site WP n'a pas configuré CORS.
app.post('/api/wordpress', requireAuth, async (req, res) => {
  const { wpUrl, username, password, method = 'GET', path: wpPath, body } = req.body;
  const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH']);
  if (!ALLOWED_METHODS.has((method || '').toUpperCase())) {
    return res.status(400).json({ success: false, error: 'Méthode HTTP non autorisée' });
  }
  if (!wpUrl || !username || !password || !wpPath) {
    return res.status(400).json({ success: false, error: 'Paramètres manquants (wpUrl, username, password, path)' });
  }

  // Protection SSRF : le wpUrl ne doit pas pointer vers des ressources internes
  try { await assertSafeUrl(wpUrl, 'URL du site WordPress'); }
  catch (e) { return res.status(400).json({ success: false, error: e.message }); }

  // Validation du chemin : doit commencer par /wp-json/ et ne pas contenir
  // de séquences de traversal (..) ni de caractères de contrôle (header injection)
  if (!wpPath.startsWith('/wp-json/')) {
    return res.status(400).json({ success: false, error: 'Chemin WP invalide — doit commencer par /wp-json/' });
  }
  if (/[^\x20-\x7E]/.test(wpPath) || wpPath.includes('..')) {
    return res.status(400).json({ success: false, error: 'Caractères non autorisés dans le chemin WP' });
  }

  const token = Buffer.from(`${username}:${password}`).toString('base64');
  const fullUrl = `${wpUrl.replace(/\/$/, '')}${wpPath}`;

  try {
    const response = await axios({
      method,
      url: fullUrl,
      headers: {
        'Authorization': `Basic ${token}`,
        'Content-Type': 'application/json',
      },
      data: body || undefined,
      timeout: 15000,
    });
    return res.json({ success: true, data: response.data });
  } catch (e) {
    const status  = e.response?.status;
    const message = e.response?.data?.message || e.message;
    return res.status(status || 500).json({ success: false, error: message });
  }
});

// ─── Test SMTP ────────────────────────────────────────────────────────────────
// POST /api/settings/test-email — prouver que le SMTP ENVOIE, et pas seulement
// qu'il est renseigné.
//
// Pourquoi cette route existe. Partout ailleurs dans le projet, un envoi qui
// échoue se contente d'un `console.warn` et d'un `return` — `sendTicketEmail`,
// `sendResetEmail`, `sendInviteEmail`. On apprend donc qu'un mail n'est pas parti
// le jour où quelqu'un s'étonne de ne rien avoir reçu, ou jamais. Le cas précis
// qui a motivé cette route : `smtpConfigure`, sur la page Budget API, vaut
// `!!(host && user && pass)`. C'est « les trois champs sont remplis », PAS
// « l'envoi aboutit ». Avec des identifiants faux, la page afficherait un état
// rassurant et on ne découvrirait la panne qu'au premier franchissement du
// seuil — dans plusieurs mois.
//
// super_admin uniquement : la réponse renvoie le message d'erreur SMTP BRUT, qui
// peut citer l'hôte et l'utilisateur. Ce rôle lit déjà ces valeurs en clair par
// `GET /api/settings` (`smtpPass` compris) — rien de nouveau n'est exposé, et un
// message maquillé ne permettrait pas de diagnostiquer.
app.post('/api/settings/test-email', requireAuth, requireRole('super_admin'), async (req, res) => {
  const to = String((req.body || {}).to || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return res.status(400).json({ etape: 'saisie', error: 'Adresse destinataire invalide.' });
  }

  // Les réglages ENREGISTRÉS, jamais ceux encore dans le formulaire : le test
  // doit porter sur ce que le serveur utilisera vraiment. Valider des valeurs
  // non sauvegardées donnerait un vert qui ne prouve rien.
  const s = readServerSettings();
  if (!s.smtpHost || !s.smtpUser || !s.smtpPass) {
    return res.status(400).json({
      etape: 'configuration',
      error: "SMTP incomplet — hôte, utilisateur et mot de passe sont requis. Enregistrez d'abord les paramètres.",
    });
  }

  const port = Number(s.smtpPort) || 587;
  const from = s.smtpFrom || DEFAULT_MAIL_FROM;

  // Délais EXPLICITES, et seulement ici. Les envois ordinaires partent en
  // arrière-plan et peuvent attendre ; celui-ci répond à quelqu'un qui regarde
  // son écran, et une requête qui ne revient jamais est exactement aussi peu
  // informative que l'échec silencieux qu'on cherche à supprimer. Les quatre
  // autres transporteurs ne sont pas touchés.
  const transporter = nodemailer.createTransport({
    host: s.smtpHost, port, secure: port === 465,
    auth: { user: s.smtpUser, pass: s.smtpPass },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
  });

  // DEUX étapes séparées, parce qu'elles échouent pour des raisons différentes et
  // qu'un unique « ça n'a pas marché » n'indiquerait pas où chercher :
  //   verify()   → hôte, port, TLS, identifiants
  //   sendMail() → expéditeur refusé, destinataire rejeté, quota dépassé
  try {
    await transporter.verify();
  } catch (e) {
    return res.status(502).json({
      etape: 'connexion', error: e.message, code: e.code || null, host: s.smtpHost, port,
    });
  }

  const quand = new Date().toLocaleString('fr-FR');
  const par = req.user.username || req.user.uid || 'inconnu';
  const pied = 'Si vous le recevez, les envois de TONTON AI aboutissent : alerte budget API, tickets, invitations, réinitialisation de mot de passe.';

  try {
    const info = await transporter.sendMail({
      from,
      to,
      subject: 'TONTON AI — test SMTP',
      text: [
        "Cet e-mail prouve que la configuration SMTP de TONTON AI fonctionne.",
        '',
        `Demandé par : ${par}`,
        `Le : ${quand}`,
        `Serveur : ${s.smtpHost}:${port}`,
        `Expéditeur : ${from}`,
        '',
        pied,
      ].join('\n'),
      html: `<p>Cet e-mail prouve que la configuration SMTP de <strong>TONTON AI</strong> fonctionne.</p>
<ul style="color:#444;font-size:14px;line-height:1.7">
  <li>Demandé par : <strong>${escapeHtml(par)}</strong></li>
  <li>Le : ${escapeHtml(quand)}</li>
  <li>Serveur : ${escapeHtml(s.smtpHost)}:${port}</li>
  <li>Expéditeur : ${escapeHtml(from)}</li>
</ul>
<p style="color:#999;font-size:13px">${escapeHtml(pied)}</p>`,
    });

    // Un serveur peut ACCEPTER le message et REFUSER le destinataire : sans ce
    // contrôle, `sendMail` ne lève pas et on afficherait un succès pour un mail
    // qui n'arrivera nulle part — le faux vert que toute cette route combat.
    const rejected = info.rejected || [];
    if (rejected.length) {
      return res.status(502).json({
        etape: 'destinataire',
        error: `Le serveur SMTP a refusé ${rejected.join(', ')}.`,
        code: info.response || null, from, to, host: s.smtpHost, port,
      });
    }

    return res.json({
      ok: true, to, from, host: s.smtpHost, port,
      accepted: info.accepted || [],
      messageId: info.messageId || null,
    });
  } catch (e) {
    return res.status(502).json({
      etape: 'envoi', error: e.message, code: e.code || null, from, to, host: s.smtpHost, port,
    });
  }
});

// ─── Budget API Anthropic — recharges, restant, alerte sous seuil ────────────
//
// POURQUOI UNE SOUSTRACTION ET PAS UNE LECTURE
// Anthropic n'expose aucun point d'entrée « solde restant ». Le seul chiffre
// officiel approchant est `GET /v1/organizations/cost_report`, qui exige une
// clé Admin (`sk-ant-admin…`) que ce projet n'a pas — il ne détient qu'une clé
// d'API ordinaire. Le restant est donc calculé : recharges saisies à la main,
// moins la consommation mesurée par `model_call_log`.
//
// La route ne décide RIEN : toute la règle (fenêtre de départ, facturation du
// cache, ventilations, décision d'alerte) vit dans `src/server/apiBudget.js`,
// testée sans base ni réseau. Elle l'APPLIQUE, en revanche, au lieu de servir
// des lignes brutes à agréger côté navigateur : la page et le cron lisent ainsi
// le même nombre, calculé une seule fois, et ne peuvent pas diverger.
// L'en-tête d'`apiBudget.js` dit pourquoi ce module ne pouvait pas vivre dans
// `src/utils/` comme `seoEffect.js`.
//
// MySQL uniquement : `api_recharges` n'existe pas côté Firestore, et la prod
// est en MySQL depuis le 27/07/2026.
const {
  calculerBudget, decisionAlerte, projection: _projection,
  derniereRechargeMs: _derniereRechargeMs,
  SEUIL_ALERTE_USD, ALERTE_RAPPEL,
} = require('./src/server/apiBudget');

const budgetAlertEmails = () => {
  const brut = readServerSettings().budgetAlertEmail;
  // Repli sur l'adresse déjà codée en dur pour les mails de fin de lot : à la
  // première mise en service le champ de Paramètres est vide, et une alerte qui
  // n'a personne à qui parler ne sert à rien. Le champ reprend la main dès
  // qu'il est renseigné.
  const liste = String(brut || BATCH_EMAIL_TEST_CC)
    .split(/[,;\s]+/).map((s) => s.trim()).filter((s) => s.includes('@'));
  return [...new Set(liste)];
};

// Lecture brute. `depuis` borne la requête : `model_call_log` porte des mois
// d'historique antérieur à la première recharge, et tout ramener ferait un
// SELECT inutilement large à chaque ouverture de page.
const _budgetDonnees = async () => {
  const { getPool } = require('./db');
  const pool = getPool();

  const [recharges] = await pool.query(
    'SELECT id, amount_usd, recharged_on, note, created_by, created_at FROM api_recharges ORDER BY recharged_on ASC, id ASC');

  // `recharged_on` revient en objet Date avec mysql2 : on le rend en
  // 'YYYY-MM-DD' LOCAL, forme attendue par apiBudget.js. `toISOString()`
  // passerait par UTC et ferait reculer la date d'un jour à l'est de Greenwich.
  const jour = (v) => {
    if (!v) return null;
    if (typeof v === 'string') return v.slice(0, 10);
    const p = (n) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  };
  const rechargesOut = recharges.map((r) => ({
    id: r.id,
    amount_usd: Number(r.amount_usd),
    recharged_on: jour(r.recharged_on),
    note: r.note || null,
    created_by: r.created_by || null,
    created_at: Number(r.created_at) || null,
  }));

  let appels = [];
  if (rechargesOut.length) {
    const dates = rechargesOut.map((r) => r.recharged_on).filter(Boolean).sort();
    const [a, m, j] = dates[0].split('-').map(Number);
    const depuis = new Date(a, m - 1, j, 0, 0, 0, 0).getTime();
    // PAS de LIMIT, volontairement — contrairement à GET /model-call-log, qui en
    // porte un à 5 000. Là-bas une liste tronquée reste une liste ; ici une
    // consommation tronquée devient un budget restant GONFLÉ, et l'alerte ne
    // partirait jamais. Un chiffre faux dans le sens rassurant est exactement ce
    // que ce dispositif doit empêcher. La requête est bornée par la date de la
    // première recharge et sert l'index idx_model_call_log_date.
    const [rows] = await pool.query(
      `SELECT article_id, sub_pass, model, input_tokens, output_tokens, cost_usd,
              cache_write_tokens, cache_read_tokens, logged_at
         FROM model_call_log WHERE logged_at >= ? ORDER BY logged_at ASC`, [depuis]);
    appels = rows;
  }

  const [alertes] = await pool.query(
    'SELECT id, sent_at, kind, status, remaining_usd, threshold_usd, recipients, error FROM api_budget_alerts ORDER BY sent_at DESC LIMIT 50');

  return { recharges: rechargesOut, appels, alertes };
};

// L'envoi, et SURTOUT sa trace. Le piège documenté de ce projet : tous les
// envois SMTP existants (sendTicketEmail, sendResetEmail, sendInviteEmail) se
// contentent d'un console.warn et d'un `return` quand SMTP n'est pas configuré.
// Une alerte budget qui ne part jamais sans que personne ne le sache serait
// pire que pas d'alerte : on se croirait prévenu. Ici CHAQUE tentative écrit
// sa ligne dans `api_budget_alerts` — y compris `smtp_absent` et `echec` — et
// la page affiche cette ligne telle quelle.
const _budgetEnvoyerAlerte = async ({ kind, restant, seuil, projectionJours }) => {
  const { getPool } = require('./db');
  const destinataires = budgetAlertEmails();
  const tracer = async (status, erreur) => {
    try {
      await getPool().query(
        `INSERT INTO api_budget_alerts (sent_at, kind, status, remaining_usd, threshold_usd, recipients, error)
         VALUES (?,?,?,?,?,?,?)`,
        [Date.now(), kind, status, restant, seuil,
          destinataires.join(', ').slice(0, 512), erreur ? String(erreur).slice(0, 500) : null]);
    } catch (e) {
      console.error("[budget-api] journal d'alerte NON écrit —", e.message);
    }
    return { status, erreur: erreur || null, destinataires };
  };

  const s = readServerSettings();
  if (!s.smtpHost || !s.smtpUser || !s.smtpPass) {
    console.warn('[budget-api] SMTP non configuré — alerte NON envoyée (tracée en base)');
    return tracer('smtp_absent', 'SMTP non configuré dans les paramètres');
  }
  if (!destinataires.length) return tracer('echec', 'Aucun destinataire valide');

  const appUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
  const usd = (n) => `$${Number(n || 0).toFixed(2)}`;
  const titre = kind === ALERTE_RAPPEL ? 'Budget API toujours bas' : 'Budget API bas';
  const projLigne = projectionJours != null
    ? `Au rythme actuel, il reste environ ${Math.floor(projectionJours)} jour(s) avant épuisement.`
    : "Pas assez de recul pour estimer la date d'épuisement.";

  try {
    const transporter = nodemailer.createTransport({
      host: s.smtpHost, port: s.smtpPort || 587, secure: (s.smtpPort || 587) === 465,
      auth: { user: s.smtpUser, pass: s.smtpPass },
    });
    await transporter.sendMail({
      from: s.smtpFrom || DEFAULT_MAIL_FROM,
      to: destinataires.join(', '),
      subject: `TONTON AI — ${titre} : ${usd(restant)} restants`,
      text: [
        `${titre}.`, '',
        `Restant estimé : ${usd(restant)} (seuil d'alerte : ${usd(seuil)}).`,
        projLigne, '',
        `Détail et saisie d'une recharge : ${appUrl}/budget-api`, '',
        "Rappel : ce montant est une estimation — recharges saisies dans Tonton moins la consommation mesurée. Un solde antérieur à la première recharge n'est pas compté.",
        '', "L'équipe PUBLITHINGS",
      ].join('\n'),
      html: `
      <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb">
        <div style="background:#111;padding:32px 36px 24px">
          <p style="margin:0;color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.02em">TONTON AI</p>
          <p style="margin:4px 0 0;color:#aaa;font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:0.08em">BUDGET API</p>
        </div>
        <div style="padding:32px 36px">
          <p style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111">${escapeHtml(titre)}</p>
          <div style="background:#fef2f2;border-radius:12px;padding:18px;text-align:center;margin:0 0 20px">
            <div style="font-size:30px;font-weight:800;color:#dc2626">${escapeHtml(usd(restant))}</div>
            <div style="font-size:11px;color:#dc2626;text-transform:uppercase;font-weight:700;letter-spacing:0.04em">restants — seuil ${escapeHtml(usd(seuil))}</div>
          </div>
          <p style="margin:0 0 24px;color:#555;font-size:14px;line-height:1.6">${escapeHtml(projLigne)}</p>
          <a href="${appUrl}/budget-api" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:14px 28px;border-radius:999px">
            Voir le budget →
          </a>
          <p style="margin:24px 0 0;color:#9ca3af;font-size:12px;line-height:1.5">
            Estimation : recharges saisies dans Tonton moins la consommation mesurée. Un solde antérieur à la première recharge n'est pas compté.
          </p>
        </div>
      </div>`,
    });
    console.log(`[budget-api] alerte « ${kind} » envoyée à ${destinataires.join(', ')}`);
    return tracer('envoye', null);
  } catch (e) {
    console.error("[budget-api] envoi de l'alerte en ÉCHEC —", e.message);
    return tracer('echec', e.message);
  }
};

// Passe du cron. Ne décide de rien : lit, délègue la décision à
// `decisionAlerte` (testée), puis envoie si elle le dit.
const _budgetAlerteCheck = async () => {
  if (DATA_BACKEND !== 'mysql') return;
  try {
    const { recharges, appels, alertes } = await _budgetDonnees();
    if (!recharges.length) return; // aucune recharge saisie : rien à surveiller

    const grille = await fetchModelPricing();
    const b = calculerBudget({ recharges, appels, grille });
    const d = decisionAlerte({
      restant: b.restant,
      alertes,
      derniereRechargeMs: _derniereRechargeMs(recharges),
    });
    if (!d.envoyer) return;

    // La même projection que celle affichée sur la page — pas une seconde
    // formule recopiée ici, qui finirait par annoncer dans le mail un délai
    // différent de celui lu à l'écran.
    const proj = _projection({ consomme: b.consomme, restant: b.restant, depuis: b.depuis });

    console.log(`[budget-api] ${d.motif} — restant ${b.restant.toFixed(2)} $`);
    await _budgetEnvoyerAlerte({
      kind: d.kind, restant: b.restant, seuil: SEUIL_ALERTE_USD, projectionJours: proj.jours,
    });
  } catch (e) {
    // Une table pas encore migrée ne doit pas remplir les logs d'une trace
    // complète toutes les 6 h — le message suffit à dire quoi faire.
    console.warn("[budget-api] passe d'alerte ignorée —", e.message);
  }
};

// Ordonnanceur SÉPARÉ de ceux de _seoSnapshotCheck (30 s) et _seoDashboardRefresh
// (90 s), décalé à 150 s : chacun son `setInterval`, pour qu'une panne de l'un
// n'emporte pas les autres. Toutes les 6 h — le réarmement hebdomadaire de
// `decisionAlerte` fait le reste du travail.
setTimeout(() => {
  _budgetAlerteCheck();
  setInterval(_budgetAlerteCheck, 6 * 60 * 60 * 1000);
}, 150000);

// GET /api/budget-api — matière PREMIÈRE de la page budget.
app.get('/api/budget-api', requireAuth, requireRole('super_admin'), async (_req, res) => {
  if (DATA_BACKEND !== 'mysql') {
    return res.status(501).json({ error: 'Le suivi du budget API nécessite le backend MySQL' });
  }
  try {
    const { recharges, appels, alertes } = await _budgetDonnees();
    const s = readServerSettings();
    const budget = calculerBudget({ recharges, appels, grille: await fetchModelPricing() });
    res.json({
      recharges,
      alertes,
      budget,
      projection: _projection({ consomme: budget.consomme, restant: budget.restant, depuis: budget.depuis }),
      // Ce que le cron DÉCIDERAIT à cet instant. Servi à la page pour qu'elle
      // puisse dire où en est l'alerte : sans ça, voir « 42 $ restants » et
      // n'avoir reçu aucun mail ne permet pas de distinguer « déjà alerté »,
      // « rappel pas encore dû » et « en panne ».
      alerte: decisionAlerte({
        restant: budget.restant, alertes, derniereRechargeMs: _derniereRechargeMs(recharges),
      }),
      seuil: SEUIL_ALERTE_USD,
      // La page doit pouvoir dire « l'alerte ne partira pas » AVANT qu'un
      // franchissement ne le prouve. C'est le piège SMTP du projet, pris à
      // l'envers : on annonce la panne au lieu de la constater après coup.
      smtpConfigure: !!(s.smtpHost && s.smtpUser && s.smtpPass),
      destinataires: budgetAlertEmails(),
    });
  } catch (e) {
    const manquant = /doesn't exist|Unknown column/i.test(e.message || '');
    res.status(manquant ? 503 : 500).json({
      error: manquant
        ? 'Base non migrée — passer migration/alter-add-api-budget.sql dans phpMyAdmin.'
        : 'Erreur lecture du budget',
      detail: e.message,
    });
  }
});

// POST /api/budget-api/recharges — saisir une recharge.
app.post('/api/budget-api/recharges', requireAuth, requireRole('super_admin'), async (req, res) => {
  if (DATA_BACKEND !== 'mysql') return res.status(501).json({ error: 'Backend MySQL requis' });
  const { amountUsd, rechargedOn, note } = req.body || {};
  const montant = Number(amountUsd);
  // Un montant à zéro ou négatif n'est pas une recharge ; le laisser passer
  // fausserait le restant sans que rien ne le dise. Plafond à 100 000 $ : une
  // faute de frappe sur le pavé numérique ne doit pas éteindre l'alerte pour
  // des années.
  if (!Number.isFinite(montant) || montant <= 0 || montant > 100000) {
    return res.status(400).json({ error: 'Montant invalide (attendu : entre 0 et 100 000 $)' });
  }
  const date = String(rechargedOn || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Date invalide (attendu : AAAA-MM-JJ)' });
  }
  try {
    const { getPool } = require('./db');
    const [r] = await getPool().query(
      'INSERT INTO api_recharges (amount_usd, recharged_on, note, created_by, created_at) VALUES (?,?,?,?,?)',
      [montant, date, (note ? String(note).slice(0, 255) : null), req.user?.email || req.user?.uid || null, Date.now()]);
    res.json({ success: true, id: r.insertId });
  } catch (e) {
    const manquant = /doesn't exist/i.test(e.message || '');
    res.status(manquant ? 503 : 500).json({
      error: manquant ? 'Base non migrée — passer migration/alter-add-api-budget.sql.' : 'Erreur enregistrement',
      detail: e.message,
    });
  }
});

// DELETE /api/budget-api/recharges/:id — corriger une saisie.
// Un montant mal tapé fausse le restant ET le seuil d'alerte : sans recours
// depuis l'interface, il faudrait phpMyAdmin pour réparer une faute de frappe.
app.delete('/api/budget-api/recharges/:id', requireAuth, requireRole('super_admin'), async (req, res) => {
  if (DATA_BACKEND !== 'mysql') return res.status(501).json({ error: 'Backend MySQL requis' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Identifiant invalide' });
  try {
    const { getPool } = require('./db');
    const [r] = await getPool().query('DELETE FROM api_recharges WHERE id=?', [id]);
    if (!r.affectedRows) return res.status(404).json({ error: 'Recharge introuvable' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Erreur suppression', detail: e.message });
  }
});

// ─── Route racine ─────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  if (IS_PROD) {
    res.sendFile(path.join(__dirname, 'build', 'index.html'));
  } else {
    res.redirect(302, 'http://localhost:3000');
  }
});

// ─── Health check ─────────────────────────────────────────────────────────────
// Public (utilisé par ProxyDetector avant login) — réponse minimale sans infos de config.
app.get('/health', (_, res) => {
  res.json({ status: 'ok' });
});

// ─── SPA fallback (prod) — toute route non-API renvoie index.html ─────────────
// ── Notifications email tickets ──────────────────────────────────────────────

// POST /api/notify/ticket-created — email au responsable assigné
app.post('/api/notify/ticket-created', requireAuth, async (req, res) => {
  const { ticketTitle, assigneeEmail, assigneeUsername, creatorUsername } = req.body;
  if (!assigneeEmail || !ticketTitle) return res.json({ ok: false, reason: 'missing data' });
  try {
    const appUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
    await sendTicketEmail(
      [assigneeEmail],
      `TONTON AI — Nouveau ticket assigné : "${ticketTitle}"`,
      [
        `Bonjour ${assigneeUsername || ''},`,
        '',
        `Un nouveau ticket vous a été assigné par ${creatorUsername || "un membre de l'équipe"}.`,
        `Ticket : ${ticketTitle}`,
        `Lien : ${appUrl}/tickets`,
        '',
        "L'équipe PUBLITHINGS",
      ].join('\n'),
      `<div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb">
        <div style="background:#111;padding:32px 36px 24px">
          <p style="margin:0;color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.02em">TONTON AI</p>
          <p style="margin:4px 0 0;color:#aaa;font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:0.08em">TICKETS</p>
        </div>
        <div style="padding:32px 36px">
          <p style="margin:0 0 8px;font-size:20px;font-weight:700;color:#111">Nouveau ticket assigné</p>
          <p style="margin:0 0 20px;color:#555;font-size:14px;line-height:1.6">
            <strong>${creatorUsername || 'Un membre'}</strong> a ouvert un ticket et vous a désigné comme responsable.
          </p>
          <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:20px 24px;margin-bottom:24px">
            <p style="margin:0 0 6px;font-size:12px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:0.06em">Ticket</p>
            <p style="margin:0;font-size:15px;font-weight:700;color:#111">${ticketTitle}</p>
          </div>
          <a href="${appUrl}/tickets" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:14px 28px;border-radius:999px">
            Voir le ticket →
          </a>
        </div>
      </div>`
    );
    res.json({ ok: true });
  } catch (e) {
    console.error('[notify/ticket-created]', e.message);
    res.json({ ok: false, reason: e.message });
  }
});

// POST /api/notify/ticket-comment — email au créateur + commentateurs précédents + assigné
app.post('/api/notify/ticket-comment', requireAuth, async (req, res) => {
  const { ticketTitle, recipientEmails, commenterUsername, commentContent } = req.body;
  if (!recipientEmails?.length || !ticketTitle) return res.json({ ok: false, reason: 'missing data' });
  try {
    const appUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
    const preview = (commentContent || '').substring(0, 200);
    await sendTicketEmail(
      recipientEmails,
      `TONTON AI — Nouveau commentaire : "${ticketTitle}"`,
      [
        `${commenterUsername || "Quelqu'un"} a commenté le ticket "${ticketTitle}".`,
        '',
        preview ? `"${preview}"` : '',
        `Voir : ${appUrl}/tickets`,
        '',
        "L'équipe PUBLITHINGS",
      ].join('\n'),
      `<div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb">
        <div style="background:#111;padding:32px 36px 24px">
          <p style="margin:0;color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.02em">TONTON AI</p>
          <p style="margin:4px 0 0;color:#aaa;font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:0.08em">TICKETS</p>
        </div>
        <div style="padding:32px 36px">
          <p style="margin:0 0 8px;font-size:20px;font-weight:700;color:#111">Nouveau commentaire</p>
          <p style="margin:0 0 20px;color:#555;font-size:14px;line-height:1.6">
            <strong>${commenterUsername || 'Un membre'}</strong> a commenté le ticket <strong>"${ticketTitle}"</strong>.
          </p>
          ${preview ? `<div style="background:#f9fafb;border-left:4px solid #d1d5db;padding:16px 20px;margin-bottom:24px;border-radius:0 8px 8px 0">
            <p style="margin:0;font-size:14px;color:#444;line-height:1.6;font-style:italic">${preview}</p>
          </div>` : ''}
          <a href="${appUrl}/tickets" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:14px 28px;border-radius:999px">
            Répondre →
          </a>
        </div>
      </div>`
    );
    res.json({ ok: true });
  } catch (e) {
    console.error('[notify/ticket-comment]', e.message);
    res.json({ ok: false, reason: e.message });
  }
});

// POST /api/notify/ticket-status — email au créateur du ticket
app.post('/api/notify/ticket-status', requireAuth, async (req, res) => {
  const { ticketTitle, creatorEmail, newStatus, changerUsername } = req.body;
  if (!creatorEmail || !ticketTitle) return res.json({ ok: false, reason: 'missing data' });
  const STATUS_LABELS = { in_progress: 'En cours', resolved: 'Résolu', closed: 'Fermé' };
  const statusLabel = STATUS_LABELS[newStatus] || newStatus;
  try {
    const appUrl = IS_PROD ? 'https://maj.stomos.net' : 'http://localhost:3000';
    await sendTicketEmail(
      [creatorEmail],
      `TONTON AI — Ticket mis à jour : "${ticketTitle}"`,
      [
        `Votre ticket "${ticketTitle}" a changé de statut.`,
        '',
        `Nouveau statut : ${statusLabel}`,
        `Modifié par : ${changerUsername || "l'équipe"}`,
        `Voir : ${appUrl}/tickets`,
        '',
        "L'équipe PUBLITHINGS",
      ].join('\n'),
      `<div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e5e7eb">
        <div style="background:#111;padding:32px 36px 24px">
          <p style="margin:0;color:#fff;font-size:20px;font-weight:800;letter-spacing:-0.02em">TONTON AI</p>
          <p style="margin:4px 0 0;color:#aaa;font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:0.08em">TICKETS</p>
        </div>
        <div style="padding:32px 36px">
          <p style="margin:0 0 8px;font-size:20px;font-weight:700;color:#111">Statut mis à jour</p>
          <p style="margin:0 0 20px;color:#555;font-size:14px;line-height:1.6">
            Votre ticket <strong>"${ticketTitle}"</strong> a été mis à jour par <strong>${changerUsername || "l'équipe"}</strong>.
          </p>
          <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:20px 24px;margin-bottom:24px">
            <p style="margin:0 0 6px;font-size:12px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:0.06em">Nouveau statut</p>
            <p style="margin:0;font-size:18px;font-weight:700;color:#111">${statusLabel}</p>
          </div>
          <a href="${appUrl}/tickets" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:700;padding:14px 28px;border-radius:999px">
            Voir le ticket →
          </a>
        </div>
      </div>`
    );
    res.json({ ok: true });
  } catch (e) {
    console.error('[notify/ticket-status]', e.message);
    res.json({ ok: false, reason: e.message });
  }
});

// ── Tickets admin (Admin SDK — bypass règles Firestore) ──────────────────────
// GET /api/admin/tickets — tous les tickets sans restriction (super_admin + manager)
app.get('/api/admin/tickets', requireAuth, async (req, res) => {
  if (!firebaseAdmin) return res.status(503).json({ error: 'Firebase Admin non initialisé' });
  const { role } = req.user;
  if (role !== 'super_admin' && role !== 'manager' && role !== 'support') {
    return res.status(403).json({ error: 'Accès refusé' });
  }
  try {
    const db = firebaseAdmin.firestore();
    const snap = await db.collection('tickets').orderBy('createdAt', 'desc').get();
    const tickets = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json({ tickets });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Doit être APRÈS toutes les routes /api/* pour ne pas les intercepter.
// app.use() sans chemin = catch-all compatible toutes versions de path-to-regexp.
if (IS_PROD) {
  app.use((_, res) => {
    res.sendFile(path.join(__dirname, 'build', 'index.html'));
  });
}

// ─── Démarrage ─────────────────────────────────────────────────────────────────
const HOST = IS_PROD ? '0.0.0.0' : '127.0.0.1';
const server = app.listen(PORT, HOST, () => {
  let authOk = false;
  try { getOAuthToken(); authOk = true; } catch {}
  console.log(`\n  Proxy ArticleAI actif → http://localhost:${PORT}`);
  if (authOk) {
    console.log(`  Auth : OAuth Claude Desktop (déchiffrement DPAPI)`);
    console.log(`  Aucune configuration supplémentaire requise.\n`);
  } else {
    console.log(`  Auth : fallback CLI → ${CLAUDE_BIN}`);
    console.log(`\n  ATTENTION Si l'agent échoue avec une erreur d'auth :`);
    console.log(`  → Ouvre un terminal et lance : "${CLAUDE_BIN}" login\n`);
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} déjà occupé. Libère le port et relance.\n`);
    process.exit(1);
  } else {
    console.error('\n  Erreur serveur proxy :', err.message);
    process.exit(1);
  }
});
