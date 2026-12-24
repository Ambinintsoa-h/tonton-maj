/**
 * adresseFinale.js — à quelle adresse aboutit une URL d'article, une fois ses
 * redirections suivies.
 *
 * ── POURQUOI ────────────────────────────────────────────────────────────────
 * Constaté le 24 décembre 2026 sur supply-chain.net : deux articles traités par
 * Tonton ne pouvaient plus être publiés (« Aucun article trouvé avec le slug… »).
 * Leur adresse avait changé sur le site entre-temps — l'ancienne redirige vers
 * la nouvelle — et la publication cherche l'article par le dernier segment de
 * l'adresse connue de Tonton. WordPress n'a aucun moyen de retrouver un article
 * par son ANCIEN slug via son API : la seule source qui relie l'ancienne adresse
 * à la nouvelle est la redirection elle-même.
 *
 * Le navigateur ne peut pas la suivre (CORS). Le serveur le peut : c'est tout
 * ce que fait ce module, et il ne rend QUE l'adresse — ni le contenu de la page
 * ni ses en-têtes. La recherche de l'article reste faite par l'API WordPress,
 * côté client (`findPostByUrl`, services/wordpress.js), avec ses garde-fous.
 *
 * ── CE QUI EST GARANTI ──────────────────────────────────────────────────────
 * • Même protection SSRF que /api/scrape : `assertSafeUrl` sur l'adresse de
 *   départ, puis `fetchFollowingSafeRedirects`, qui revalide CHAQUE saut. Rien
 *   n'est dupliqué ici — un second suivi de redirections serait un second
 *   endroit où oublier la revalidation.
 * • JAMAIS bloquant : une page qui ne répond pas, qui refuse le serveur (403)
 *   ou une adresse invalide rendent `{ finalUrl: null, raison }`. L'appelant se
 *   comporte alors exactement comme avant ce module.
 */
const axios = require('axios');
const { assertSafeUrl, fetchFollowingSafeRedirects } = require('./safeFetch');

// Mêmes en-têtes que /api/scrape : c'est avec eux que l'article a été lu au
// moment du traitement, donc avec eux que le site répond à Tonton.
const EN_TETES = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
};

const DELAI_MS = 15000;

/**
 * @param {string} url — adresse de l'article telle que Tonton la connaît
 * @param {{axiosGet?: function, lookup?: function, maxRedirects?: number}} [deps]
 * @returns {Promise<{finalUrl: string|null, redirected: boolean, raison?: string}>}
 */
const adresseFinale = async (url, deps = {}) => {
  const depart = String(url || '').trim();
  if (!depart) return { finalUrl: null, redirected: false, raison: 'URL manquante' };
  try {
    await assertSafeUrl(depart, "URL de l'article", { lookup: deps.lookup });
    // Les adresses réellement interrogées, dans l'ordre : la dernière est celle
    // qui a répondu. Relevées ici plutôt que lues dans la réponse d'axios, pour
    // ne dépendre d'aucun détail interne de la bibliothèque.
    const vues = [];
    const axiosGet = deps.axiosGet || axios.get;
    await fetchFollowingSafeRedirects(
      depart,
      { timeout: DELAI_MS, headers: EN_TETES },
      {
        lookup: deps.lookup,
        ...(deps.maxRedirects !== undefined ? { maxRedirects: deps.maxRedirects } : {}),
        axiosGet: (u, o) => { vues.push(u); return axiosGet(u, o); },
      },
    );
    const finalUrl = vues[vues.length - 1] || depart;
    return { finalUrl, redirected: vues.length > 1 };
  } catch (e) {
    const statut = e && e.response && e.response.status;
    return {
      finalUrl: null,
      redirected: false,
      raison: statut ? `la page a répondu ${statut}` : String((e && e.message) || 'erreur inconnue'),
    };
  }
};

module.exports = { adresseFinale, EN_TETES, DELAI_MS };
