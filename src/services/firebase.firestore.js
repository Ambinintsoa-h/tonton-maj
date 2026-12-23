import { initializeApp, getApps, getApp } from 'firebase/app';
import { getFirestore, initializeFirestore, collection, doc, getDocs, addDoc, updateDoc, deleteDoc, setDoc, getDoc, orderBy, query, onSnapshot, where, limit, increment, arrayUnion, deleteField, documentId } from 'firebase/firestore';
import { getStorage, ref as storageRef, uploadString, uploadBytes, getDownloadURL, deleteObject } from 'firebase/storage';
import { getAuth, signInWithEmailAndPassword, signOut as firebaseSignOut } from 'firebase/auth';

let app = null;
let db = null;
let storage = null;
let auth = null;

// ── Firebase Storage DÉSACTIVÉ (décision équipe, 2026-07-17) ──────────────────
// Le projet est sur le forfait Spark (gratuit) : Google exige le forfait Blaze
// pour créer un bucket Storage → le bucket n'existe pas, chaque appel échouait
// en CORS/404. Le HTML des articles vit dans Firestore (fallback inline de
// saveArticle/updateArticleHtml, limite 800 000 caractères) — suffisant pour
// l'usage actuel. Si le projet passe un jour en Blaze : créer le bucket dans
// la console (Storage → Get started + règles authentifiées) puis remettre
// cette constante à true — les uploads reprennent sans autre changement.
const STORAGE_ENABLED = false;

export const initFirebase = (config) => {
  try {
    // Réutiliser l'instance existante si déjà initialisée (évite l'erreur HMR/double-init)
    app = getApps().length > 0 ? getApp() : initializeApp(config);
    // Transport Firestore : on AUTO-DÉTECTE le long-polling. Le transport WebChannel
    // (streaming) par défaut est cassé par certains pare-feu d'entreprise, VPN, proxys
    // et antivirus à scan HTTPS — ce qui empêchait des utilisateurs (ex. cq_ia) de lire
    // Firestore → pas de skill cerveau → pas d'audit, MAJ legacy. Le long-polling utilise
    // de simples requêtes HTTPS POST qui passent partout ; l'auto-détection ne l'active
    // que là où le streaming échoue (transparent ailleurs).
    try {
      // initializeFirestore lève si Firestore est déjà démarré pour cette app
      // (HMR / double-init) → on retombe alors sur l'instance existante.
      // ignoreUndefinedProperties : Firestore REFUSE la valeur undefined (partout,
      // y compris dans les éléments de tableaux — updates/sources générés par
      // l'agent IA) et l'écriture ENTIÈRE échouait : « Unsupported field value:
      // undefined » → archivage automatique de fin d'analyse en repli local.
      // Avec cette option, undefined est traité comme « champ omis » (≈ null).
      db = initializeFirestore(app, {
        experimentalAutoDetectLongPolling: true,
        ignoreUndefinedProperties: true,
      });
    } catch {
      db = getFirestore(app);
    }
    // storage reste null tant que STORAGE_ENABLED est false → uploadHtml et le
    // nettoyage de deleteArticle se replient sans AUCUN appel réseau Storage.
    storage = STORAGE_ENABLED ? getStorage(app) : null;
    auth = getAuth(app);
    return true;
  } catch (e) {
    console.error('[firebase] Erreur init :', e.message);
    return false;
  }
};

export const getDb = () => db;
export const getStorageRef = () => storage;
export const getFirebaseAuth = () => auth;

export const loginWithUsernameOrEmail = async (identifier, password) => {
  if (!auth) throw new Error('Firebase Auth non initialisé');

  let email = identifier;
  // Si c'est un username (pas d'@), résoudre en email via le proxy
  if (!identifier.includes('@')) {
    const res = await fetch(`/api/auth/resolve-username?u=${encodeURIComponent(identifier.toLowerCase())}`);
    if (!res.ok) throw new Error('Identifiant introuvable');
    const data = await res.json();
    email = data.email;
  }

  // Firebase Auth sign-in
  const credential = await signInWithEmailAndPassword(auth, email, password);
  const idToken = await credential.user.getIdToken();

  // Échanger contre un JWT interne
  const resp = await fetch('/api/auth/firebase-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  if (!resp.ok) throw new Error('Échec authentification serveur');
  return await resp.json(); // { token, role, username, uid }
};

export const firebaseLogout = async () => {
  if (auth) await firebaseSignOut(auth);
};

// Skills
export const getSkills = async () => {
  if (!db) return [];
  const q = query(collection(db, 'skills'), orderBy('createdAt', 'desc'));
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

export const saveSkill = async (skill) => {
  if (!db) throw new Error('Firebase non initialisé');
  if (skill.id) {
    await updateDoc(doc(db, 'skills', skill.id), { ...skill, updatedAt: Date.now() });
    return skill.id;
  }
  const ref = await addDoc(collection(db, 'skills'), { ...skill, createdAt: Date.now() });
  return ref.id;
};

export const deleteSkill = async (id) => {
  if (!db) throw new Error('Firebase non initialisé');
  await deleteDoc(doc(db, 'skills', id));
};

// ── Storage helpers ──────────────────────────────────────────────────────────

// Disjoncteur Storage : le bucket du projet n'a jamais été activé (console
// Firebase) — chaque upload échoue en CORS/404 et pollue la console à CHAQUE
// autosave, en retardant l'enregistrement de 25 s de timeout. Après un échec,
// on cesse de tenter pendant STORAGE_RETRY_MS : le fallback HTML inline
// Firestore (saveArticle/updateArticleHtml) prend le relais immédiatement.
// Dès que le bucket existera, les uploads reprendront d'eux-mêmes au plus
// tard après ce délai (ou au prochain rechargement de page).
let storageDownUntil = 0;
const STORAGE_RETRY_MS = 10 * 60 * 1000;

// Upload d'un fichier HTML vers Firebase Storage.
// Retourne l'URL de téléchargement, ou null si Storage indisponible / erreur.
const uploadHtml = async (path, html) => {
  if (!storage || !html) return null;
  if (Date.now() < storageDownUntil) return null; // disjoncté → fallback inline direct
  try {
    const r = storageRef(storage, path);
    const timeoutMs = 25000;
    const timer = new Promise((_, rej) =>
      setTimeout(() => rej(new Error('Firebase Storage timeout')), timeoutMs)
    );
    await Promise.race([
      uploadString(r, html, 'raw', { contentType: 'text/html; charset=utf-8' }),
      timer,
    ]);
    return await getDownloadURL(r);
  } catch {
    // Bucket absent, règles, réseau ou timeout : pause des tentatives — un
    // souci transitoire coûte au pire 10 min de fallback inline (sans perte).
    storageDownUntil = Date.now() + STORAGE_RETRY_MS;
    return null;
  }
};

// Télécharge un fichier HTML depuis une URL Firebase Storage (ou toute URL publique).
export const fetchArticleHtml = async (url) => {
  if (!url) return '';
  try {
    const res = await fetch(url);
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  }
};

// Normalise un horodatage (nombre ms OU chaîne ISO) en millisecondes, pour un
// tri client sûr quand le champ mélange les deux formats selon le flux.
const toMs = (v) => {
  if (typeof v === 'number') return v;
  const t = v ? Date.parse(v) : 0;
  return Number.isNaN(t) ? 0 : t;
};

// Articles history
// ⚠️ PAS d'orderBy Firestore : certains docs (articles CQ créés par setDoc merge
// depuis l'id du pending) n'ont que `updatedAt`, pas `createdAt` → orderBy les
// aurait EXCLUS silencieusement (article disparu de l'historique après un vidage
// de cache). On récupère tous les docs et on trie côté client.
export const getArticles = async () => {
  if (!db) return [];
  const snap = await getDocs(collection(db, 'articles'));
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) =>
      Math.max(toMs(b.lastModifiedAt), toMs(b.updatedAt), toMs(b.createdAt))
      - Math.max(toMs(a.lastModifiedAt), toMs(a.updatedAt), toMs(a.createdAt)));
};

// UN seul article. Évite de lire la collection entière quand on n'en veut qu'un
// (réouverture d'une review). `null` si le document n'existe pas.
export const getArticle = async (id) => {
  if (!db || !id) return null;
  const snap = await getDoc(doc(db, 'articles', id));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
};

// Sauvegarde un article : HTML → Firebase Storage, métadonnées + URLs → Firestore.
// Retourne { id, originalContentUrl, updatedContentUrl }
export const saveArticle = async (article) => {
  if (!db) throw new Error('Firebase non initialisé');

  const { originalContent, updatedContent, ...metadata } = article;

  // Pré-générer un ID pour construire le chemin Storage avant d'écrire Firestore
  const docRef = article.id
    ? doc(db, 'articles', article.id)
    : doc(collection(db, 'articles'));
  const docId = docRef.id;

  // Upload HTML vers Storage en parallèle
  const [originalContentUrl, updatedContentUrl] = await Promise.all([
    uploadHtml(`articles/${docId}/original.html`, originalContent),
    uploadHtml(`articles/${docId}/updated.html`, updatedContent),
  ]);

  // Firestore : URLs si Storage OK, sinon HTML inline en fallback
  // Sécurité : si le contenu dépasse 800 000 chars, ne pas l'inclure en fallback inline
  const MAX_INLINE_SIZE = 800000;
  const origTooLarge = (originalContent || '').length > MAX_INLINE_SIZE;
  const updTooLarge  = (updatedContent  || '').length > MAX_INLINE_SIZE;
  if (origTooLarge) console.warn('[firebase] originalContent trop volumineux (>800 000 chars) — exclut du fallback Firestore');
  if (updTooLarge)  console.warn('[firebase] updatedContent trop volumineux (>800 000 chars) — exclut du fallback Firestore');

  let firestoreData = {
    ...metadata,
    ...(originalContentUrl ? { originalContentUrl }
        : (originalContent && !origTooLarge) ? { originalContent } : {}),
    ...(updatedContentUrl  ? { updatedContentUrl  }
        : (updatedContent  && !updTooLarge)  ? { updatedContent  } : {}),
  };

  // Filet anti-undefined (ceinture en plus d'ignoreUndefinedProperties, qui ne
  // s'applique pas si l'init est retombée sur getFirestore) : le JSON round-trip
  // supprime les propriétés undefined et convertit les éléments de tableau
  // undefined en null — sans quoi setDoc rejette le document ENTIER et
  // l'archivage automatique de fin d'analyse part en repli local.
  // Sans risque ici : firestoreData ne contient que des données JSON simples
  // (pas de sentinelles serverTimestamp/deleteField ni d'objets Date).
  try { firestoreData = JSON.parse(JSON.stringify(firestoreData)); } catch { /* données non sérialisables — laisser setDoc trancher */ }

  // Filet limite Firestore (1 Mo/document) : sur les gros articles, updates/audit/
  // analysis peuvent dépasser la limite → l'écriture ENTIÈRE échouait (et l'archivage
  // automatique de fin d'analyse avec). On retire les champs les plus lourds du
  // DOCUMENT UNIQUEMENT (Redux/localStorage conservent tout), un par un.
  const MAX_DOC_CHARS = 800_000;
  // Ordre volontaire : les champs de DIAGNOSTIC (audit, qatArticle) partent
  // avant le CONTENU de l'article. Sans qatArticle/auditJson dans cette liste,
  // un article produit en mode QAT faisait sauter originalContent et
  // updatedContent tout en conservant ses métadonnées d'audit — l'inverse de
  // ce qu'on veut préserver.
  for (const heavy of ['updates', 'audit', 'auditJson', 'qatArticle', 'analysis', 'originalContent', 'updatedContent']) {
    let size;
    try { size = JSON.stringify(firestoreData).length; } catch { break; }
    if (size <= MAX_DOC_CHARS) break;
    if (heavy in firestoreData) {
      console.warn(`[firebase] articles/${docId} dépasse ~1 Mo — champ "${heavy}" exclu du document Firestore`);
      delete firestoreData[heavy];
    }
  }

  if (article.id) {
    // setDoc merge (upsert) plutôt qu'updateDoc : crée le doc s'il n'existe pas encore
    // (cas flux CQ où l'id vient du pending et n'a jamais été écrit en base — updateDoc
    // échouait alors « No document to update »). Merge = ne touche pas aux champs non fournis
    // (ex. seoTracking maintenu par le cron, volontairement absent de firestoreData).
    await setDoc(docRef, { ...firestoreData, updatedAt: Date.now() }, { merge: true });
  } else {
    await setDoc(docRef, { ...firestoreData, createdAt: Date.now() });
  }

  return { id: docId, originalContentUrl, updatedContentUrl };
};

// Mise à jour légère d'un article existant : re-upload uniquement updated.html.
// Appelée par l'autosave (throttlé ≥12 s via le remote draft) — évite de
// re-uploader l'originalContent inchangé à chaque keystroke.
// editorMeta (optionnel) : { lastModifiedAt, lastModifiedBy } — trace de la
// DERNIÈRE MODIFICATION HUMAINE (affichée + triée dans l'Historique). Non
// renseignée pour les synchronisations automatiques (fin d'analyse).
// extraFields (optionnel) : champs additionnels à persister dans le doc article
// (seoMeta, publishDate, instruction, editedTitle…) — restaurés à la réouverture
// depuis « MAJ en attente » (handleViewDiff), quel que soit le poste/membre.
export const updateArticleHtml = async (articleId, updatedContent, editorMeta = null, extraFields = null) => {
  if (!db || !articleId || !updatedContent) return;
  const docRef = doc(db, 'articles', articleId);
  let updatedContentUrl = null;
  try { updatedContentUrl = await uploadHtml(`articles/${articleId}/updated.html`, updatedContent); } catch {}
  const patch = { updatedAt: Date.now() };
  if (editorMeta?.lastModifiedAt) {
    patch.lastModifiedAt = editorMeta.lastModifiedAt;
    patch.lastModifiedBy = editorMeta.lastModifiedBy || '';
  }
  if (extraFields && typeof extraFields === 'object') Object.assign(patch, extraFields);
  if (updatedContentUrl) {
    patch.updatedContentUrl = updatedContentUrl;
  } else if (updatedContent.length <= 800_000) {
    patch.updatedContent = updatedContent;
  }
  await updateDoc(docRef, patch);
};

// ── Verrou d'édition collaboratif (façon WordPress « Prendre la main ») ──────
// Champ editingLock { uid, name, since, heartbeat } sur articles/{id}.
// Un verrou est ACTIF si son heartbeat date de moins de LOCK_STALE_MS : une
// session fermée brutalement (crash, onglet tué) expire donc toute seule —
// personne ne reste bloqué. Verrouillage APPLICATIF (les règles Firestore
// autorisent déjà l'écriture articles à tout membre authentifié).
export const LOCK_STALE_MS = 90_000;     // périmé après 3 heartbeats manqués
export const LOCK_HEARTBEAT_MS = 30_000; // battement pendant l'édition

export const isLockActive = (lock) =>
  !!(lock && lock.uid && Date.now() - (lock.heartbeat || 0) < LOCK_STALE_MS);

// Tente de prendre le verrou. → { ok:true } si obtenu (libre, périmé, déjà à
// moi, ou force=true « Prendre la main ») · { ok:false, lock } si un AUTRE
// membre édite. Ne crée jamais le document (article pas encore archivé →
// rien à verrouiller, l'acquisition sera retentée via watchEditLock).
export const acquireEditLock = async (articleId, { uid, name }, { force = false } = {}) => {
  if (!db || !articleId || !uid) return { ok: true, offline: true };
  const ref = doc(db, 'articles', articleId);
  const snap = await getDoc(ref);
  if (!snap.exists()) return { ok: true, missing: true };
  const lock = snap.data().editingLock || null;
  if (isLockActive(lock) && lock.uid !== uid && !force) return { ok: false, lock };
  const since = isLockActive(lock) && lock.uid === uid ? (lock.since || Date.now()) : Date.now();
  await updateDoc(ref, { editingLock: { uid, name: name || '', since, heartbeat: Date.now() } });
  return { ok: true };
};

// Prolonge le verrou si (et seulement si) il m'appartient encore — ne JAMAIS
// écraser le verrou d'un membre qui a pris la main entre-temps.
export const heartbeatEditLock = async (articleId, uid) => {
  if (!db || !articleId || !uid) return;
  const ref = doc(db, 'articles', articleId);
  const snap = await getDoc(ref);
  if (!snap.exists()) return;
  const lock = snap.data().editingLock;
  if (!lock || lock.uid !== uid) return;
  await updateDoc(ref, { 'editingLock.heartbeat': Date.now() });
};

// Libère le verrou s'il m'appartient (fermeture propre de l'éditeur).
export const releaseEditLock = async (articleId, uid) => {
  if (!db || !articleId || !uid) return;
  try {
    const ref = doc(db, 'articles', articleId);
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    const lock = snap.data().editingLock;
    if (!lock || lock.uid !== uid) return;
    await updateDoc(ref, { editingLock: deleteField() });
  } catch { /* best-effort */ }
};

// Observe le verrou en temps réel. Retourne la fonction de désabonnement.
export const watchEditLock = (articleId, callback) => {
  if (!db || !articleId) return () => {};
  return onSnapshot(
    doc(db, 'articles', articleId),
    (snap) => callback(snap.exists() ? (snap.data().editingLock || null) : null),
    () => {},
  );
};

export const deleteArticle = async (id) => {
  if (!db) throw new Error('Firebase non initialisé');
  await deleteDoc(doc(db, 'articles', id));
  // Nettoyage Storage (best-effort — ignorer les erreurs si fichiers absents)
  if (storage) {
    await Promise.allSettled([
      deleteObject(storageRef(storage, `articles/${id}/original.html`)),
      deleteObject(storageRef(storage, `articles/${id}/updated.html`)),
    ]);
  }
};

// WordPress sites
export const getWordPressSites = async () => {
  if (!db) return [];
  const snap = await getDocs(collection(db, 'wordpress_sites'));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

export const saveWordPressSite = async (site) => {
  if (!db) throw new Error('Firebase non initialisé');
  // WordPress Application Password : token révocable (≠ mot de passe admin).
  // Persisté dans Firestore pour survie au vidage de cache — révocable depuis WP Admin → Users → Application Passwords.
  // Le vrai mot de passe admin n'est jamais stocké ici.
  const { id, ...data } = site;
  if (id) {
    await updateDoc(doc(db, 'wordpress_sites', id), data);
    return id;
  }
  const ref = await addDoc(collection(db, 'wordpress_sites'), { ...data, createdAt: Date.now() });
  return ref.id;
};

export const deleteWordPressSite = async (id) => {
  if (!db) throw new Error('Firebase non initialisé');
  await deleteDoc(doc(db, 'wordpress_sites', id));
};

// JOURNAL DES SITES (23/12/2026). Le vrai journal — ajouts ET suppressions, avec
// la personne — est tenu par le serveur, en mode MySQL (src/server/sitesJournal.js).
// En mode Firestore il n'existe pas : on rend ce que les fiches disent encore,
// c'est-à-dire l'ajout de chaque site PRÉSENT, daté de sa fiche. Une suppression
// n'y laisse aucune trace — c'est précisément le défaut que le journal corrige.
export const getWordPressSitesJournal = async () => {
  const sites = await getWordPressSites();
  return sites
    .map((s) => ({
      id: `ajout-${s.id}`, siteId: s.id, action: 'ajout',
      siteName: s.name || '', siteUrl: s.url || '',
      userId: null, userName: null, userRole: null,
      at: Number(s.createdAt) || 0, source: 'reprise',
    }))
    .sort((a, b) => b.at - a.at);
};

// ── Brouillon d'autosave de MAJ (1 doc par utilisateur) ─────────────────────
// Sauvegarde en ligne du travail en cours pour reprise apres rechargement /
// navigation / changement d'appareil. Echec silencieux (localStorage = filet).
export const saveArticleDraftRemote = async (userId, draft) => {
  if (!db || !userId || !draft) return;
  await setDoc(doc(db, 'article_drafts', userId), draft);
};
export const getArticleDraftRemote = async (userId) => {
  if (!db || !userId) return null;
  const snap = await getDoc(doc(db, 'article_drafts', userId));
  return snap.exists() ? snap.data() : null;
};
export const deleteArticleDraftRemote = async (userId) => {
  if (!db || !userId) return;
  await deleteDoc(doc(db, 'article_drafts', userId));
};

// Persiste les polices détectées d'un site (champ `fonts` uniquement).
// Survit au vidage du cache / localStorage : rechargé au boot via getWordPressSites.
// Mise à jour ciblée (updateDoc d'un seul champ) → ne réécrit pas le reste du doc.
export const saveSiteFonts = async (siteId, fonts) => {
  if (!db || !siteId || !Array.isArray(fonts) || fonts.length === 0) return;
  await updateDoc(doc(db, 'wordpress_sites', siteId), { fonts });
};

// Knowledge base
export const getKnowledge = async () => {
  if (!db) return [];
  const q = query(collection(db, 'knowledge'), orderBy('createdAt', 'desc'));
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

export const saveKnowledge = async (item) => {
  if (!db) throw new Error('Firebase non initialisé');
  if (item.id) {
    await updateDoc(doc(db, 'knowledge', item.id), { ...item, updatedAt: Date.now() });
    return item.id;
  }
  const ref = await addDoc(collection(db, 'knowledge'), { ...item, createdAt: Date.now() });
  return ref.id;
};

export const deleteKnowledge = async (id) => {
  if (!db) throw new Error('Firebase non initialisé');
  await deleteDoc(doc(db, 'knowledge', id));
};

// ── Commentaires : cache de l'analyse IA (collection comment_ai) ──────────────
// Un doc par commentaire (id = `${siteId}__${commentId}`) : catégorie, sentiment,
// priorité, résumé, brouillon de réponse. Évite de relancer l'IA à chaque ouverture
// de la page. Les commentaires eux-mêmes vivent dans WordPress (lus en direct).
export const getCommentAi = async (siteId) => {
  if (!db || !siteId) return [];
  const q = query(collection(db, 'comment_ai'), where('siteId', '==', siteId));
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

export const saveCommentAi = async (siteId, commentId, data) => {
  if (!db || !siteId || commentId == null) return;
  await setDoc(
    doc(db, 'comment_ai', `${siteId}__${commentId}`),
    { siteId, commentId, ...data, updatedAt: Date.now() },
    { merge: true }
  );
};

// ── Commentaires : réglages par site (collection comment_settings) ────────────
// Un doc par site (id = siteId). Ex. autoSpam : passe en spam automatiquement les
// commentaires détectés spam à HAUTE confiance (réversible). OFF par défaut.
export const getCommentSettings = async (siteId) => {
  if (!db || !siteId) return {};
  const snap = await getDoc(doc(db, 'comment_settings', siteId));
  return snap.exists() ? snap.data() : {};
};

export const saveCommentSettings = async (siteId, data) => {
  if (!db || !siteId) return;
  await setDoc(
    doc(db, 'comment_settings', siteId),
    { siteId, ...data, updatedAt: Date.now() },
    { merge: true }
  );
};

// Settings
export const getSettings = async () => {
  if (!db) return {};
  const snap = await getDoc(doc(db, 'settings', 'main'));
  return snap.exists() ? snap.data() : {};
};

// Équipe (membres)
export const getUsers = async () => {
  if (!db) return [];
  const q = query(collection(db, 'users'), orderBy('createdAt', 'desc'));
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

// Création / modification / suppression de membres : voir les routes Admin SDK
// du proxy (/api/users/create, PUT /api/users/:uid, DELETE /api/users/:uid) —
// elles synchronisent Firebase Auth (email, mot de passe, rôle) avec Firestore.

// Pending items (file d'attente partagée entre membres de l'équipe)
// ⚠️ PAS d'orderBy Firestore : les items de la file sont horodatés par `addedAt`
// (ajout manuel / import / requeue) et n'ont PAS toujours de `createdAt`. Or
// orderBy('createdAt') EXCLUT silencieusement tout document dépourvu du champ →
// après un vidage de cache, la file entière semblait disparaître alors que les
// docs étaient bien en base (juste jamais relus). On récupère donc TOUS les
// docs et on trie côté client (aucun item ne peut être omis).
export const getPendingItems = async () => {
  if (!db) return [];
  const snap = await getDocs(collection(db, 'pending'));
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.addedAt || b.createdAt || 0) - (a.addedAt || a.createdAt || 0));
};

// Allège un item de file pour Firestore. Les HTML COMPLETS de majResult
// (avant/après) font facilement dépasser la limite de 1 Mo/document →
// setDoc rejetait le document ENTIER en silence : l'item « À valider »
// n'existait alors QUE dans le navigateur du lanceur et disparaissait au
// premier vidage de cache / sur les autres postes. Les contenus lourds sont
// déjà archivés dans articles/{id} (archivage automatique de fin d'analyse) :
// la review les y retrouve (repli dans handleViewDiff).
const slimPendingItem = (item) => {
  if (!item?.majResult) return { ...item };
  const { originalContent, updatedContent, ...rest } = item.majResult;
  let slim = { ...item, majResult: { ...rest, contentInHistory: true } };
  // Filet 1 Mo : retirer aussi les champs restants les plus lourds si besoin
  for (const heavy of ['audit', 'analysis', 'updates', 'sources']) {
    let size;
    try { size = JSON.stringify(slim).length; } catch { break; }
    if (size <= 900_000) break;
    slim = { ...slim, majResult: { ...slim.majResult, [heavy]: null } };
  }
  return slim;
};

// Abonnement TEMPS RÉEL à la file d'attente partagée. Firestore = source de
// vérité live : la liste se recharge automatiquement après login / logout /
// rechargement / sur un autre poste, sans dépendre du timing du bootstrap.
// Pas d'orderBy (voir getPendingItems) → aucun item omis. Retourne la fonction
// de désabonnement.
export const subscribeToPending = (callback) => {
  if (!db) return () => {};
  return onSnapshot(
    collection(db, 'pending'),
    (snap) => {
      const items = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.addedAt || b.createdAt || 0) - (a.addedAt || a.createdAt || 0));
      callback(items);
    },
    () => {}, // erreur (permission/réseau) : on garde l'état local, pas de crash
  );
};

// Remplace la totalité de la liste pending en Firestore (full-replace debounced)
export const savePendingList = async (items) => {
  if (!db || !Array.isArray(items)) return;
  const snap = await getDocs(collection(db, 'pending'));
  // Supprimer les docs qui ne sont plus dans la liste
  const currentIds = new Set(items.map(i => String(i.id)));
  await Promise.all(snap.docs.filter(d => !currentIds.has(d.id)).map(d => deleteDoc(d.ref)));
  // Upsert tous les items courants (allégés — voir slimPendingItem).
  // Filet : garantir un `addedAt` sur chaque doc → horodatage stable pour le tri
  // à la relecture (et cohérence même pour d'anciens items sans createdAt).
  await Promise.all(items.map(item => {
    const slim = slimPendingItem(item);
    if (!slim.addedAt) slim.addedAt = slim.createdAt || Date.now();
    return setDoc(doc(db, 'pending', String(item.id)), slim);
  }));
};

// Stats globales (document unique partagé par toute l'équipe)
export const getStats = async () => {
  if (!db) return null;
  const snap = await getDoc(doc(db, 'stats', 'main'));
  return snap.exists() ? snap.data() : null;
};

export const saveStats = async (stats) => {
  if (!db) return;
  await setDoc(doc(db, 'stats', 'main'), {
    totalArticles:     stats.totalArticles     || 0,
    totalInputTokens:  stats.totalInputTokens  || 0,
    totalOutputTokens: stats.totalOutputTokens || 0,
    totalCostUsd:      stats.totalCostUsd      || 0,
    history:           stats.history           || [],
    totalByPass:       stats.totalByPass       || {},
    updatedAt: Date.now(),
  });
};

export const saveSettings = async (settings) => {
  if (!db) throw new Error('Firebase non initialisé');
  // Ne jamais persister les clés API en cloud Firestore — elles restent dans localStorage.
  // Seule la config Firebase elle-même est utile à synchroniser.
  // eslint-disable-next-line no-unused-vars
  const { anthropicKey, braveKey, tavilyKey, groqKey, ...safeSettings } = settings;
  await setDoc(doc(db, 'settings', 'main'), safeSettings, { merge: true });
};

// ── Tickets ──────────────────────────────────────────────────────────────────

export const getTickets = async (userId, role) => {
  // super_admin, manager et support passent par le proxy Admin SDK (bypass règles Firestore)
  if (role === 'super_admin' || role === 'manager' || role === 'support') {
    const token = sessionStorage.getItem('tonton_auth_token');
    const resp = await fetch('/api/admin/tickets', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!resp.ok) throw new Error(`Erreur chargement tickets : ${resp.status}`);
    const data = await resp.json();
    return data.tickets || [];
  }

  if (!db) return [];
  // cq_ia : seulement ses propres tickets
  const q = query(collection(db, 'tickets'), where('creatorId', '==', userId));
  const snap = await getDocs(q);
  const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  docs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return docs;
};

export const createTicket = async (ticket) => {
  if (!db) throw new Error('Firebase non initialisé');
  const ref = await addDoc(collection(db, 'tickets'), {
    ...ticket,
    status: 'open',
    commentCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    resolvedAt: null,
    closedAt: null,
  });
  return ref.id;
};

export const updateTicketDoc = async (ticketId, updates) => {
  if (!db) throw new Error('Firebase non initialisé');
  await updateDoc(doc(db, 'tickets', ticketId), { ...updates, updatedAt: Date.now() });
};

export const deleteTicketDoc = async (ticketId) => {
  if (!db) throw new Error('Firebase non initialisé');
  await deleteDoc(doc(db, 'tickets', ticketId));
};

export const getComments = async (ticketId) => {
  if (!db) return [];
  const q = query(collection(db, 'ticket_comments'), where('ticketId', '==', ticketId));
  const snap = await getDocs(q);
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
};

// Abonnement temps réel aux commentaires d'un ticket.
// Lit d'abord depuis le cache Firestore local (quasi-instantané), puis sync serveur.
// Retourne la fonction de désabonnement (à appeler au unmount).
export const subscribeToComments = (ticketId, onUpdate, onError = () => {}) => {
  if (!db) return () => {};
  const q = query(collection(db, 'ticket_comments'), where('ticketId', '==', ticketId));
  return onSnapshot(
    q,
    { includeMetadataChanges: false },
    (snap) => {
      const comments = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      onUpdate(comments);
    },
    onError,
  );
};

// ticketStatusUpdate : objet optionnel calculé côté client (ex: { status: 'in_progress' })
// Évite un getDoc() inutile → addDoc + updateDoc lancés en parallèle
export const addComment = async (comment, ticketStatusUpdate = {}) => {
  if (!db) throw new Error('Firebase non initialisé');
  const [ref] = await Promise.all([
    addDoc(collection(db, 'ticket_comments'), { ...comment, createdAt: Date.now() }),
    updateDoc(doc(db, 'tickets', comment.ticketId), {
      commentCount: increment(1),
      updatedAt:    Date.now(),
      ...ticketStatusUpdate,
    }),
  ]);
  return ref.id;
};

// Upload PJ via proxy serveur — stockage local data/uploads/, fonctionne pour tous les rôles.
export const uploadTicketFile = async (ticketId, file) => {
  const token    = sessionStorage.getItem('tonton_auth_token');
  const formData = new FormData();
  formData.append('file', file);
  formData.append('ticketId', ticketId);

  const resp = await fetch('/api/upload-ticket-file', {
    method:  'POST',
    headers: token ? { 'Authorization': `Bearer ${token}` } : {},
    body:    formData,
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
    throw new Error(err.error || `Erreur upload HTTP ${resp.status}`);
  }

  return resp.json(); // { url: '/api/ticket-attachments/...', name, type, size }
};

// Met à jour les PJ d'un commentaire après upload en arrière-plan
export const updateCommentAttachments = async (commentId, attachments) => {
  if (!db || !commentId) return;
  await updateDoc(doc(db, 'ticket_comments', commentId), { attachments });
};

// ── Notifications ─────────────────────────────────────────────────────────────

export const createNotification = async (notif) => {
  if (!db) return;
  try {
    await addDoc(collection(db, 'notifications'), {
      ...notif,
      read: false,
      createdAt: Date.now(),
    });
  } catch {}
};

export const getNotifications = async (userId) => {
  if (!db) return [];
  // where seul — tri client-side pour éviter l'index composite
  const q = query(collection(db, 'notifications'), where('toUserId', '==', userId), limit(50));
  const snap = await getDocs(q);
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
};

export const subscribeToNotifications = (userId, callback) => {
  if (!db) return () => {};
  // where seul — tri client-side pour éviter l'index composite
  const q = query(collection(db, 'notifications'), where('toUserId', '==', userId), limit(50));
  return onSnapshot(q, (snap) => {
    const sorted = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    callback(sorted);
  });
};

export const markNotificationRead = async (notifId) => {
  if (!db) return;
  await updateDoc(doc(db, 'notifications', notifId), { read: true });
};

export const markAllNotificationsRead = async (userId) => {
  if (!db) return;
  const q = query(
    collection(db, 'notifications'),
    where('toUserId', '==', userId),
    where('read', '==', false)
  );
  const snap = await getDocs(q);
  await Promise.all(snap.docs.map(d => updateDoc(d.ref, { read: true })));
};

// ── Activity Tracking (invisible — manager / cq_ia uniquement) ────────────────

const _localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Crée le document de session du jour OU enregistre une reconnexion.
 *
 * CRÉATION (première activité du jour) :
 *   - setDoc complet avec firstActivityAt, connections[0]
 *
 * RECONNEXION (document déjà existant) :
 *   - NE JAMAIS écraser firstActivityAt
 *   - Ajouter la reconnexion dans connections[] via arrayUnion
 *
 * Structure connections[] : [{at: timestamp}] — une entrée par connexion du jour.
 * Permet de déduire les périodes hors-ligne (gap entre lastActivityAt et connections[n].at).
 */
export const saveActivitySession = async (data) => {
  if (!db) return;
  const ref = doc(db, 'activity_sessions', `${data.userId}_${data.date}`);
  // Pas de lecture préalable : un get sur un doc INEXISTANT peut être refusé
  // par les règles (resource null) et la session du jour n'était alors JAMAIS
  // créée (tracking mort). Reconnexion = update ; doc absent = première
  // connexion du jour → création du document complet.
  //
  // ⚠️ PIÈGE (tracking mort du 10/07 au 17/07) : sur un doc INEXISTANT, la
  // règle `request.resource.data.userId == request.auth.uid` évalue le patch
  // SEUL (rien à fusionner) — sans userId dedans, Firestore renvoie
  // 'permission-denied' (jamais 'not-found', l'existence est masquée) et le
  // repli setDoc ne s'exécutait pas. D'où : userId TOUJOURS dans le patch
  // (la règle passe → un doc absent renvoie le vrai 'not-found'), et le
  // repli accepte les deux codes par ceinture de sécurité.
  try {
    await updateDoc(ref, {
      userId:         data.userId,
      lastActivityAt: data.lastActivityAt,
      connections:    arrayUnion({ at: data.firstActivityAt }),
    });
  } catch (e) {
    if (e?.code !== 'not-found' && e?.code !== 'permission-denied') throw e;
    await setDoc(ref, {
      userId:             data.userId,
      userRole:           data.userRole,
      userName:           data.userName,
      date:               data.date,
      firstActivityAt:    data.firstActivityAt,
      lastActivityAt:     data.lastActivityAt,
      totalActiveMinutes: 0,
      pauses:             [],
      connections:        [{ at: data.firstActivityAt }],
      hourlyActivity:     {},
      actions: {
        articlesUpdated:  0,
        ticketsCreated:   0,
        ticketsCommented: 0,
        ticketsResolved:  0,
        total:            0,
      },
    });
  }
};

/**
 * Heartbeat toutes les 2 min — incrémente l'activité horaire et le temps actif.
 */
export const updateActivityHeartbeat = async (userId, date, hour) => {
  if (!db) return;
  await updateDoc(doc(db, 'activity_sessions', `${userId}_${date}`), {
    lastActivityAt:                    Date.now(),
    totalActiveMinutes:                increment(2),
    [`hourlyActivity.${hour}`]:        increment(1),
  });
};

/**
 * Enregistre une pause complète {start, end} dans le tableau Firestore.
 */
export const recordActivityPause = async (userId, date, pause) => {
  if (!db) return;
  await updateDoc(doc(db, 'activity_sessions', `${userId}_${date}`), {
    pauses: arrayUnion(pause),
  });
};

/**
 * Enregistre l'heure de fermeture du navigateur pour cette connexion.
 * Peuplé par beforeunload/pagehide → permet de calculer les vraies périodes hors-ligne.
 * closes[] est un tableau parallèle à connections[] (même ordre chronologique).
 */
export const recordSessionClose = async (userId, date, closeTime) => {
  if (!db) return;
  await updateDoc(doc(db, 'activity_sessions', `${userId}_${date}`), {
    closes: arrayUnion(closeTime),
  });
};

/**
 * Incrémente le compteur d'une action métier spécifique + le total.
 * actionType : 'articlesUpdated' | 'ticketsCreated' | 'ticketsCommented' | 'ticketsResolved'
 */
export const recordActivityAction = async (userId, date, actionType) => {
  if (!db) return;
  await updateDoc(doc(db, 'activity_sessions', `${userId}_${date}`), {
    [`actions.${actionType}`]: increment(1),
    'actions.total':           increment(1),
    lastActivityAt:            Date.now(),
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// article_time — temps ACTIF passé par éditeur sur chaque article (analyse →
// publication). Un doc par couple article × éditeur : `{articleId}_{userId}`.
// Alimenté par services/articleTimeTracker.js (heartbeat 1 min).
// ─────────────────────────────────────────────────────────────────────────────

/** Crée le doc temps s'il n'existe pas (startedAt figé au premier passage). */
export const ensureArticleTimeDoc = async (articleId, { userId, userName = '', userRole = '', title = '', url = '' }) => {
  if (!db || !articleId || !userId) return;
  const ref = doc(db, 'article_time', `${articleId}_${userId}`);
  // SANS lecture préalable : les règles Firestore refusaient le get d'un doc
  // INEXISTANT aux non-admins (resource == null) → le doc n'était jamais créé
  // et aucune minute ne s'écrivait. On tente la mise à jour des métas (doc
  // existant) et on ne crée le doc que s'il est absent.
  // ⚠️ Même piège que saveActivitySession : sur un doc INEXISTANT, un patch
  // SANS userId fait échouer la règle (request.resource.data.userId) →
  // 'permission-denied', jamais 'not-found' → le repli setDoc ne tournait
  // jamais (temps par article mort depuis le 13/07). userId TOUJOURS dans le
  // patch + repli tolérant aux deux codes.
  const patch = { userId, lastActivityAt: Date.now() };
  if (title)    patch.title = title;
  if (url)      patch.url = url;
  if (userName) patch.userName = userName;
  if (userRole) patch.userRole = userRole;
  try {
    await updateDoc(ref, patch);
  } catch (e) {
    if (e?.code !== 'not-found' && e?.code !== 'permission-denied') throw e;
    await setDoc(ref, {
      articleId, userId, userName, userRole, title, url,
      totalActiveMinutes: 0,
      startedAt:          Date.now(),   // lancement de la 1re session de travail
      lastActivityAt:     Date.now(),
      publishedAt:        null,
    });
  }
};

/** Crédite `minutes` de travail actif (increment atomique — pas de lecture). */
export const recordArticleTime = async (articleId, userId, minutes = 1) => {
  if (!db || !articleId || !userId || minutes <= 0) return;
  await updateDoc(doc(db, 'article_time', `${articleId}_${userId}`), {
    totalActiveMinutes: increment(minutes),
    lastActivityAt:     Date.now(),
  });
};

/** Horodate la publication WordPress sur le doc temps de l'éditeur. */
export const markArticleTimePublished = async (articleId, userId) => {
  if (!db || !articleId || !userId) return;
  await updateDoc(doc(db, 'article_time', `${articleId}_${userId}`), {
    publishedAt: Date.now(),
  });
};

/** Tous les docs temps (page « Temps équipe » — super_admin). Tri client-side. */
export const getArticleTimeAll = async () => {
  if (!db) return [];
  const snap = await getDocs(collection(db, 'article_time'));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

// ─────────────────────────────────────────────────────────────────────────────
// relecture_time — temps de RELECTURE (phases 3 Obsolescence + 4 Relecture
// UNIQUEMENT, jamais l'audit ni la génération), par JOUR, séparé hors Tonton /
// avec Tonton. Un doc par triplet article × éditeur × jour :
// `{articleId}_{userId}_{date}`. Table/collection INDÉPENDANTE d'article_time
// (qui reste inchangée). Alimenté par services/relectureTimeTracker.js.
// ─────────────────────────────────────────────────────────────────────────────

/** Crée le doc du jour s'il n'existe pas — même piège/repli qu'ensureArticleTimeDoc. */
export const ensureRelectureTimeDoc = async (articleId, userId, date, { userName = '', userRole = '', title = '', url = '' } = {}) => {
  if (!db || !articleId || !userId || !date) return;
  const ref = doc(db, 'relecture_time', `${articleId}_${userId}_${date}`);
  const patch = { userId, lastActivityAt: Date.now() };
  if (title)    patch.title = title;
  if (url)      patch.url = url;
  if (userName) patch.userName = userName;
  if (userRole) patch.userRole = userRole;
  try {
    await updateDoc(ref, patch);
  } catch (e) {
    if (e?.code !== 'not-found' && e?.code !== 'permission-denied') throw e;
    await setDoc(ref, {
      articleId, userId, date, userName, userRole, title, url,
      horsTontonSeconds: 0,
      avecTontonSeconds: 0,
      startedAt:         Date.now(),
      lastActivityAt:    Date.now(),
      publishedAt:       null,
    });
  }
};

/** Crédite `seconds` sur LES DEUX compteurs (temps actif normal, hors appel IA). */
export const recordRelectureTime = async (articleId, userId, date, seconds = 1) => {
  if (!db || !articleId || !userId || !date || seconds <= 0) return;
  await updateDoc(doc(db, 'relecture_time', `${articleId}_${userId}_${date}`), {
    horsTontonSeconds: increment(seconds),
    avecTontonSeconds: increment(seconds),
    lastActivityAt:    Date.now(),
  });
};

/** Crédite `seconds` sur avecTontonSeconds SEUL (durée d'un appel IA en phase 3/4). */
export const recordRelectureAiTime = async (articleId, userId, date, seconds = 1) => {
  if (!db || !articleId || !userId || !date || seconds <= 0) return;
  await updateDoc(doc(db, 'relecture_time', `${articleId}_${userId}_${date}`), {
    avecTontonSeconds: increment(seconds),
    lastActivityAt:    Date.now(),
  });
};

/** Tous les docs de relecture (page « Équipe » — super_admin). Tri/groupage client-side. */
export const getRelectureTimeAll = async () => {
  if (!db) return [];
  const snap = await getDocs(collection(db, 'relecture_time'));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

// ─────────────────────────────────────────────────────────────────────────────
// Archivage des articles de l'Historique (flag sur le doc — l'article et ses
// HTML Storage sont conservés ; seule la visibilité change).
// ─────────────────────────────────────────────────────────────────────────────

export const archiveArticle = async (id, archivedBy = '') => {
  if (!db || !id) return;
  await updateDoc(doc(db, 'articles', id), {
    archived:   true,
    archivedAt: Date.now(),
    archivedBy,
  });
};

export const restoreArticle = async (id) => {
  if (!db || !id) return;
  await updateDoc(doc(db, 'articles', id), {
    archived:   false,
    archivedAt: deleteField(),
    archivedBy: deleteField(),
  });
};

/**
 * Sessions de TOUS les utilisateurs pour aujourd'hui — pour le dashboard super_admin.
 * @deprecated Utiliser getActivitySessionsRange à la place
 */
export const getTodayActivitySessions = async () => getActivitySessionsRange(_localDate(), _localDate());

/**
 * Sessions de TOUS les utilisateurs sur une plage de dates (incluse).
 * startDate / endDate : strings 'YYYY-MM-DD'
 * Tri client-side (pas d'index composite nécessaire — range sur champ unique `date`).
 */
export const getActivitySessionsRange = async (startDate, endDate) => {
  if (!db) return [];
  const snap = await getDocs(
    query(
      collection(db, 'activity_sessions'),
      where('date', '>=', startDate),
      where('date', '<=', endDate)
    )
  );
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
};

/**
 * Sessions récentes d'un utilisateur — pour la fiche membre.
 * orderBy(documentId(), 'desc') : les ids sont `{uid}_{YYYY-MM-DD}` → ordre
 * chronologique inversé = les PLUS RÉCENTES d'abord. Sans ce tri, limit()
 * renvoyait les N plus ANCIENNES (ordre par défaut = id croissant) : dès
 * qu'un membre dépassait `days + 3` sessions, les récentes disparaissaient.
 * (Équalité sur userId + tri sur __name__ : aucun index composite requis.)
 */
export const getUserActivitySessions = async (userId, days = 7) => {
  if (!db) return [];
  const snap = await getDocs(
    query(
      collection(db, 'activity_sessions'),
      where('userId', '==', userId),
      orderBy(documentId(), 'desc'),
      limit(days + 3)
    )
  );
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, days);
};

// ─── Haloscan SEO Tracking ────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Initialise le tracking SEO pour un article (appelé après saveArticle).
 * Enregistre les mots-clés cibles et l'URL de l'article.
 */
export const initArticleSeoTracking = async (articleId, { keywords, articleUrl }) => {
  if (!db || !articleId) return;
  const now = Date.now();
  // setDoc + merge : crée le document s'il n'existe pas encore (ex: item MAJ en attente
  // dont le doc Firestore articles/{id} n'est pas encore créé au moment du tracking J+0)
  await setDoc(doc(db, 'articles', articleId), {
    seoTracking: {
      enabled:          true,
      keywords,
      articleUrl:       articleUrl || '',
      snapshots:        [],
      completed:        false,
      nextSnapshotType: 'after_7d',
      nextSnapshotAt:   now + 7 * DAY_MS,
      createdAt:        now,
    },
  }, { merge: true });
};

/**
 * Ajoute un snapshot SEO à un article (J+0, J+7 ou J+30).
 * nextType : 'after_7d' | 'after_30d' | null (terminé)
 */
export const saveSeoSnapshot = async (articleId, snapshot) => {
  if (!db || !articleId) return;
  const now      = Date.now();
  const type     = snapshot.type;
  const isLast   = type === 'after_30d';
  const nextType = type === 'before' ? 'after_7d' : type === 'after_7d' ? 'after_30d' : null;
  const nextAt   = type === 'before'   ? now + 7  * DAY_MS
                 : type === 'after_7d' ? now + 23 * DAY_MS  // 30 - 7 = 23 jours restants
                 : Number.MAX_SAFE_INTEGER;                  // terminé

  await updateDoc(doc(db, 'articles', articleId), {
    'seoTracking.snapshots':        arrayUnion(snapshot),
    'seoTracking.lastSnapshotAt':   snapshot.capturedAt,
    'seoTracking.completed':        isLast,
    'seoTracking.nextSnapshotType': nextType,
    'seoTracking.nextSnapshotAt':   nextAt,
  });
};

/**
 * Récupère le seoTracking d'un article.
 */
export const getArticleSeoTracking = async (articleId) => {
  if (!db || !articleId) return null;
  const snap = await getDoc(doc(db, 'articles', articleId));
  return snap.exists() ? (snap.data().seoTracking || null) : null;
};

/**
 * Tous les articles avec un suivi de position ACTIF (page dédiée, super_admin).
 * Volontairement léger : les docs `articles` portent le HTML complet, mais on
 * ne lit ici que `title`/`url`/`seoTracking` par champ projeté côté client
 * (Firestore ne permet pas une projection serveur simple sur un where imbriqué,
 * donc le filtrage `enabled` se fait via la requête, la légèreté vient de ne
 * PAS relire `originalContent`/`updatedContent` explicitement côté appelant).
 */
export const getSeoTrackingOverview = async () => {
  if (!db) return [];
  const snap = await getDocs(query(collection(db, 'articles'), where('seoTracking.enabled', '==', true)));
  return snap.docs.map((d) => {
    const data = d.data();
    return { articleId: d.id, title: data.title || '', url: data.url || '', seoTracking: data.seoTracking };
  });
};
