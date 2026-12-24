import axios from 'axios';
import { wrapOrphanJsonLd } from '../utils/publishSanitize';

const PROXY = '/api/wordpress';

/**
 * Requête générique vers l'API REST WordPress via le proxy local.
 * Contourne les blocages CORS du navigateur (Authorization header cross-origin).
 */
const wpRequest = async (site, method, path, body = null) => {
  try {
    const resp = await axios.post(
      PROXY,
      { wpUrl: site.url, username: site.username, password: site.password, method, path, body },
      { timeout: 20000 }
    );
    return { success: true, data: resp.data.data };
  } catch (e) {
    const msg = e.response?.data?.error || e.message;
    // `status` : le statut HTTP reçu (le proxy relaie celui de WordPress), absent
    // quand rien n'a répondu. `relais` : vrai quand l'échec vient de l'appel à
    // WordPress, que le proxy signe `success: false` — faux quand c'est Tonton
    // qui a refusé la requête (session expirée : corps `{ error }` seul).
    // Deux champs AJOUTÉS : `success` et `error` ne changent pas.
    return {
      success: false,
      error: msg,
      status: e.response?.status,
      relais: e.response?.data?.success === false,
    };
  }
};

/** Vérifie que les identifiants permettent de se connecter à WordPress. */
export const testWordPressConnection = async (site) => {
  const result = await wpRequest(site, 'GET', '/wp-json/wp/v2/users/me');
  if (result.success) return { success: true, user: result.data };
  return result;
};

/**
 * Extrait le slug depuis une URL d'article WordPress.
 * Gère les query params et trailing slashes.
 * Ex : https://site.fr/mon-article/?utm=google  →  "mon-article"
 */
const extractSlug = (articleUrl) => {
  try {
    const { pathname } = new URL(articleUrl);
    const parts = pathname.replace(/\/$/, '').split('/').filter(Boolean);
    return parts.pop() || '';
  } catch {
    // Fallback si URL invalide
    const clean = articleUrl.split('?')[0].replace(/\/$/, '');
    return clean.split('/').pop() || '';
  }
};

const cheminDe = (u = '') => {
  try { return new URL(String(u)).pathname.replace(/\/+$/, '').toLowerCase(); }
  catch { return ''; }
};

/**
 * ID numérique en fin de permalien (`/rubrique/slug/4063/`), ou null.
 * Exige au moins un segment avant : `/2026/` seul n'est pas un ID de post.
 */
export const extractNumericId = (articleUrl) => {
  try {
    const parts = new URL(articleUrl).pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1] || '';
    return parts.length >= 2 && /^\d+$/.test(last) ? last : null;
  } catch { return null; }
};

/**
 * Cherche le post par son ID (permaliens terminés par l'ID). Garde-fou : le
 * `link` renvoyé doit avoir le MÊME chemin que l'URL demandée — sinon un slug
 * numérique ordinaire désignerait le mauvais article. Aucun hôte comparé : un
 * même WordPress sert plusieurs sous-domaines de langue.
 * Retourne le post ({ id, link, … , postType }) ou null.
 */
const findPostByNumericId = async (site, articleUrl) => {
  const id = extractNumericId(articleUrl);
  if (!id) return null;
  const voulu = cheminDe(articleUrl);
  for (const type of ['posts', 'pages']) {
    const r = await wpRequest(
      site, 'GET',
      `/wp-json/wp/v2/${type}/${id}?_fields=id,link,title,slug,status,type`
    );
    const p = r.success ? r.data : null;
    if (p && String(p.id) === id && cheminDe(p.link) === voulu) {
      return { ...p, postType: type };
    }
  }
  return null;
};

/**
 * Cherche `slug` dans les posts puis les pages (les types les plus courants).
 * Rend le premier post accepté par `accepte` (tous, par défaut), le nombre de
 * recherches auxquelles WordPress a RÉPONDU, et celles qui ont ÉCHOUÉ.
 *
 * La distinction est le correctif du 24/12/2026 : un refus de connexion, un
 * pare-feu ou un délai dépassé se lisaient « Aucun article trouvé » — message
 * faux, qui envoyait vérifier un slug alors que l'article n'avait jamais été
 * cherché. Une liste vide et une liste INCONNUE ne doivent pas se ressembler
 * (même classe de défaut que la règle 11).
 */
const chercherParSlug = async (site, slug, accepte = () => true) => {
  const echecs = [];
  let reponses = 0;
  for (const type of ['posts', 'pages']) {
    const result = await wpRequest(
      site, 'GET',
      `/wp-json/wp/v2/${type}?slug=${encodeURIComponent(slug)}&_fields=id,link,title,slug,status,type`
    );
    if (!result.success) { echecs.push(result); continue; }
    // WordPress rend TOUJOURS une liste à cette requête. Autre chose (page de
    // protection ou de cache servie avec un statut 200) n'est pas une réponse.
    if (!Array.isArray(result.data)) { echecs.push({ illisible: true }); continue; }
    reponses += 1;
    const trouve = result.data.find((p) => accepte(p));
    if (trouve) return { post: { ...trouve, postType: type }, reponses, echecs };
  }
  return { post: null, reponses, echecs };
};

const hoteDe = (u = '') => {
  try { return new URL(String(u)).hostname.replace(/^www\./i, '').toLowerCase(); }
  catch { return ''; }
};

const nomDuSite = (site) => site?.name || hoteDe(site?.url) || 'ce site';

/** Dit en clair pourquoi une recherche n'a pas abouti. */
const decrireEchec = ({ status, error, relais, illisible } = {}) => {
  const detail = String(error || '').trim();
  const erreur = `(erreur ${status}${detail ? ` : ${detail}` : ''})`;
  if (illisible) return 'le site a répondu autre chose que la liste attendue (page de protection ou de cache ?)';
  // 401 NON relayé : c'est Tonton qui refuse, pas WordPress — la session a expiré.
  if (status === 401 && !relais) return 'votre session Tonton a expiré';
  if (status === 401 || status === 403) return `WordPress a refusé la connexion de Tonton ${erreur}`;
  if (!status) return `le site n'a pas répondu${detail ? ` (${detail})` : ''}`;
  return `la demande a échoué ${erreur}`;
};

const conseilPour = ({ status, relais, illisible } = {}) => {
  if (status === 401 && !relais) return ' Reconnectez-vous, puis rouvrez « Publier ».';
  if (status === 401 || status === 403 || illisible) {
    return " Vérifiez l'identifiant et le mot de passe d'application de ce site dans la page WordPress de Tonton,"
      + " et qu'aucune protection du site ne bloque Tonton.";
  }
  return ' Réessayez dans un instant.';
};

/**
 * Résultat d'une recherche qui n'a pas pu être menée (`partielle` : une des deux
 * a répondu « rien », l'autre a échoué). `rechercheEchouee` permet à l'appelant
 * de ne pas annoncer « aucun article ne correspond » quand on n'en sait rien.
 */
const echecDeRecherche = (site, slug, echecs, partielle) => {
  const echec = echecs[0] || {};
  const cause = `${decrireEchec(echec)}.${conseilPour(echec)}`;
  const nom = nomDuSite(site);
  return {
    success: false,
    rechercheEchouee: true,
    status: echec.status,
    error: partielle
      ? `Aucun article trouvé avec le slug "${slug}" — mais la recherche est incomplète sur ${nom} : ${cause}`
      : `L'article n'a pas pu être recherché sur ${nom} : ${cause}`,
  };
};

const RESOLVE = '/api/resolve-url';

/**
 * Adresse à laquelle aboutit `articleUrl`, redirections suivies par le serveur
 * (src/server/adresseFinale.js) — ou '' si on ne le sait pas. Jamais bloquant :
 * un serveur pas encore à jour, une page qui ne répond pas ou une réponse
 * inattendue rendent '', et la recherche se termine comme avant.
 */
const adresseFinale = async (articleUrl) => {
  try {
    const resp = await axios.post(RESOLVE, { url: articleUrl }, { timeout: 20000 });
    const finale = resp?.data?.finalUrl;
    return typeof finale === 'string' ? finale : '';
  } catch { return ''; }
};

/**
 * L'article n'est plus à l'adresse que Tonton connaît — celle-ci REDIRIGE-t-elle
 * vers lui ?
 *
 * Constaté le 24/12/2026 sur supply-chain.net : l'adresse de deux articles avait
 * changé sur le site après leur traitement (`/kuehnenagel/` →
 * `/kuehne-nagel-international-leader-logistique-mondiale/`). L'ancien slug ne
 * désigne plus rien dans l'API WordPress, qui n'offre aucune recherche par
 * ancien slug : la redirection est la seule source qui relie les deux adresses.
 *
 * GARDE-FOUS — on publie sur ce post, il ne doit pas y avoir de doute :
 *   • le post est cherché par l'API WordPress du site choisi, jamais deviné ;
 *   • son `link` doit avoir EXACTEMENT le chemin de l'adresse d'arrivée (même
 *     garde que la recherche par ID) : une redirection vers une catégorie, une
 *     page d'attente ou un article homonyme ne désigne rien ;
 *   • l'adresse d'arrivée doit être sur l'hôte de l'article ou sur celui du post
 *     (« www. » ignoré) : une redirection vers un AUTRE site ne désigne rien non
 *     plus, même si un chemin y coïncide ;
 *   • une redirection vers l'accueil (chemin vide) n'est pas suivie.
 * Le post rendu porte `adresseChangee` — c'est DIT au rédacteur avant de publier.
 */
const chercherParRedirection = async (site, articleUrl) => {
  const finale = await adresseFinale(articleUrl);
  const voulu = cheminDe(finale);
  if (!voulu || voulu === cheminDe(articleUrl)) return { post: null, echecs: [] };

  const memeArticle = (p) => cheminDe(p?.link) === voulu
    && [hoteDe(articleUrl), hoteDe(p?.link)].includes(hoteDe(finale));
  const marquer = (p) => ({ ...p, adresseChangee: { de: articleUrl, vers: finale } });

  const parId = await findPostByNumericId(site, finale);
  if (parId && memeArticle(parId)) return { post: marquer(parId), echecs: [] };

  const slug = extractSlug(finale);
  if (!slug) return { post: null, echecs: [] };
  const r = await chercherParSlug(site, slug, memeArticle);
  return { post: r.post ? marquer(r.post) : null, echecs: r.echecs };
};

/**
 * Ce post a-t-il été retrouvé en suivant la redirection de CETTE URL ?
 * Sert à la publication : le slug du post n'est alors plus celui de l'URL de
 * l'article, et un contrôle fondé sur le seul slug le prendrait pour un autre.
 */
export const retrouveParRedirection = (articleUrl, post) => {
  const voulu = cheminDe(articleUrl);
  return !!voulu && !!post?.adresseChangee && cheminDe(post.adresseChangee.de) === voulu;
};

/**
 * Retrouve le post WordPress d'un article depuis son URL, dans les posts ET les
 * pages : par ID, par slug, puis en suivant la redirection de l'adresse.
 * Retourne { success, post: { id, title, link, slug, postType, adresseChangee? } }
 * ou { success: false, error, rechercheEchouee? }.
 */
export const findPostByUrl = async (site, articleUrl) => {
  try {
    // Permalien « …/slug/12345/ » (las-motorsport.com) : le dernier segment est
    // l'ID du post, pas son slug. On le cherche d'abord par ID — mais on ne
    // retient le post que si SON lien est bien le chemin de l'URL demandée.
    const parParId = await findPostByNumericId(site, articleUrl);
    if (parParId) return { success: true, post: parParId };

    const slug = extractSlug(articleUrl);
    if (!slug) return { success: false, error: "Impossible d'extraire le slug depuis l'URL" };

    const direct = await chercherParSlug(site, slug);
    if (direct.post) return { success: true, post: direct.post };

    // WordPress n'a répondu à AUCUNE des deux recherches : on ne sait pas si
    // l'article existe. Inutile de suivre une redirection — la recherche qui
    // suivrait échouerait de la même façon.
    if (direct.reponses === 0) return echecDeRecherche(site, slug, direct.echecs, false);

    const suivi = await chercherParRedirection(site, articleUrl);
    if (suivi.post) return { success: true, post: suivi.post };

    const echecs = [...direct.echecs, ...suivi.echecs];
    if (echecs.length > 0) return echecDeRecherche(site, slug, echecs, true);
    return { success: false, error: `Aucun article trouvé avec le slug "${slug}"` };
  } catch (e) {
    return { success: false, error: e.message };
  }
};

/**
 * Met à jour un article WordPress existant (post ou page).
 * Retourne { success, postId, link }
 */
export const updatePost = async (site, postId, postData, postType = 'posts') => {
  const type = postType === 'pages' ? 'pages' : 'posts';
  // Filet de sécurité : un JSON-LD schema.org laissé nu (sans <script>, avec des
  // \uXXXX cassés) est réparé et enveloppé AVANT l'envoi -- voir publishSanitize.js
  // pour le bug réel qui a motivé ce correctif (guiderenovation.fr, 17/09/2026).
  const { html: safeContent, fixed, unresolved } = wrapOrphanJsonLd(postData.content);
  if (fixed) console.warn(`[wordpress] JSON-LD orphelin réparé avant publication (${fixed} bloc(s))`);
  if (unresolved) console.warn(`[wordpress] JSON-LD orphelin NON réparable laissé tel quel (${unresolved} bloc(s)) — à vérifier manuellement`);
  const body = {
    content: safeContent,
    status:  postData.status || 'draft',
  };
  // Titre : uniquement si explicitement fourni (modifié par l'utilisateur)
  // Ne pas envoyer de titre = WordPress conserve le titre existant
  if (postData.title !== undefined) body.title = postData.title;
  // Image à la une MCP
  if (postData.featured_media !== undefined) body.featured_media = postData.featured_media;
  // Catégories
  if (postData.categories?.length) body.categories = postData.categories;
  // Date de PUBLICATION : jamais modifiée par une mise à jour (décision
  // Andrianina, 03/12/2026). `date` / `date_gmt` ne partent pas, même si un
  // appelant les fournit. WordPress pose seul `modified` (= lastmod) à
  // l'enregistrement : c'est la date de la MAJ.
  // SEO Meta (Yoast SEO + SEOPress + RankMath) — WP ignore silencieusement les
  // champs des plugins absents. On écrit meta title/description ET le mot-clé
  // cible (« focus keyphrase » / « Expression clé principale »).
  const focusKw = (postData.focusKeyword || '').trim();
  if (postData.seoMeta?.seoTitle || postData.seoMeta?.seoDescription || focusKw) {
    body.meta = {
      ...(postData.seoMeta?.seoTitle || postData.seoMeta?.seoDescription ? {
        // Yoast SEO
        _yoast_wpseo_title:    postData.seoMeta?.seoTitle       || '',
        _yoast_wpseo_metadesc: postData.seoMeta?.seoDescription || '',
        // SEOPress
        _seopress_titles_title: postData.seoMeta?.seoTitle       || '',
        _seopress_titles_desc:  postData.seoMeta?.seoDescription || '',
        // RankMath
        rank_math_title:       postData.seoMeta?.seoTitle       || '',
        rank_math_description: postData.seoMeta?.seoDescription || '',
      } : {}),
      ...(focusKw ? {
        _yoast_wpseo_focuskw:        focusKw, // Yoast — Expression clé principale
        rank_math_focus_keyword:     focusKw, // RankMath — mot-clé focus
        _seopress_analysis_target_kw: focusKw, // SEOPress — mot-clé cible
      } : {}),
    };
  }
  // Métas des sites « spam update » (date de MAJ, crédit rédacteur, validation
  // rédacteur en chef) — voir utils/majOptions.js. Absentes = rien ne change.
  if (postData.extraMeta && Object.keys(postData.extraMeta).length) {
    body.meta = { ...(body.meta || {}), ...postData.extraMeta };
  }
  // Sécurité : jamais d'auteur ni de date de publication dans une mise à jour
  delete body.author;
  delete body.date;
  delete body.date_gmt;

  const result = await wpRequest(site, 'POST', `/wp-json/wp/v2/${type}/${postId}`, body);
  if (!result.success) return result;
  return { success: true, postId: result.data.id, link: result.data.link };
};

/**
 * Options de publication d'une MAJ (sites « spam update ») : lit les métas du post
 * (context=edit) et la liste des rédacteurs en chef (GET /wp-json/cs/v1/chefs,
 * ajoutée à redacteur-en-chef.php). Un site sans ces mu-plugins renvoie des
 * options vides — jamais une erreur bloquante.
 * Retourne { post, chefs } ; post = null si la lecture a échoué.
 */
export const getMajOptions = async (site, postId, postType = 'posts') => {
  if (postType !== 'posts' || !postId) return { post: null, chefs: [] };
  const [p, c] = await Promise.all([
    wpRequest(site, 'GET', `/wp-json/wp/v2/posts/${postId}?context=edit&_fields=id,type,status,meta`),
    wpRequest(site, 'GET', '/wp-json/cs/v1/chefs'),
  ]);
  return {
    post:  p.success ? p.data : null,
    chefs: c.success && Array.isArray(c.data) ? c.data : [],
  };
};

/**
 * Crée un nouvel article WordPress (brouillon par défaut).
 * Retourne { success, postId, link }
 */
export const publishToWordPress = async (site, postData) => {
  // Même filet de sécurité qu'updatePost -- voir publishSanitize.js.
  const { html: safeContent, fixed, unresolved } = wrapOrphanJsonLd(postData.content);
  if (fixed) console.warn(`[wordpress] JSON-LD orphelin réparé avant publication (${fixed} bloc(s))`);
  if (unresolved) console.warn(`[wordpress] JSON-LD orphelin NON réparable laissé tel quel (${unresolved} bloc(s)) — à vérifier manuellement`);
  const result = await wpRequest(site, 'POST', '/wp-json/wp/v2/posts', {
    title:   postData.title,
    content: safeContent,
    status:  postData.status || 'draft',
    ...(postData.date ? { date: postData.date } : {}),
  });
  if (!result.success) return result;
  return { success: true, postId: result.data.id, link: result.data.link };
};
