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
    return { success: false, error: msg };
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
 * Cherche un post WordPress par son slug, dans les posts ET les pages.
 * Retourne { success, post: { id, title, link, slug, postType } }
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

    // Chercher dans posts puis pages (les types les plus courants)
    for (const type of ['posts', 'pages']) {
      const result = await wpRequest(
        site, 'GET',
        `/wp-json/wp/v2/${type}?slug=${encodeURIComponent(slug)}&_fields=id,link,title,slug,status,type`
      );
      if (result.success && Array.isArray(result.data) && result.data.length > 0) {
        return { success: true, post: { ...result.data[0], postType: type } };
      }
    }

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
