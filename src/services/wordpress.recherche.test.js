/**
 * Verrou : la recherche de l'article à publier (24/12/2026).
 *
 * Deux défauts, relevés sur trois articles impossibles à publier :
 *   1. l'adresse de l'article avait changé sur le site — l'ancienne redirige
 *      vers la nouvelle, et la recherche par slug ne trouvait plus rien ;
 *   2. tout échec de la requête (connexion refusée, pare-feu, délai) s'affichait
 *      « Aucun article trouvé avec le slug… » — un message faux.
 *
 * `wordpress.findPostByUrl.test.js` (recherche par ID et par slug) n'est pas
 * modifié : il continue de passer tel quel.
 */
import axios from 'axios';
import { findPostByUrl, retrouveParRedirection, testWordPressConnection } from './wordpress';

jest.mock('axios');

const SITE = { name: 'SUPPLY CHAIN', url: 'https://supply-chain.net', username: 'u', password: 'p' };
const CHAMPS = '_fields=id,link,title,slug,status,type';
const parSlug = (type, slug) => `/wp-json/wp/v2/${type}?slug=${slug}&${CHAMPS}`;
const parId = (type, id) => `/wp-json/wp/v2/${type}/${id}?${CHAMPS}`;

// Un échec tel que le proxy le relaie depuis WordPress (`success: false`).
const refusWp = (status, message) => {
  const e = new Error(`Request failed with status code ${status}`);
  e.response = { status, data: { success: false, error: message } };
  return e;
};
// Un refus de Tonton lui-même (requireAuth) : corps `{ error }`, sans `success`.
const refusTonton = () => {
  const e = new Error('Request failed with status code 401');
  e.response = { status: 401, data: { error: 'Token JWT invalide ou expiré' } };
  return e;
};

/**
 * Simule le serveur de Tonton.
 *   wp       : chemin WordPress → réponse (ou Error à lever). Un chemin absent
 *              répond comme WordPress : liste vide pour une recherche par slug,
 *              404 pour un ID inconnu.
 *   finales  : adresse d'article → adresse d'arrivée (ou Error à lever).
 */
const serveur = ({ wp = {}, finales = {} } = {}) => {
  axios.post.mockImplementation(async (route, corps) => {
    if (route === '/api/resolve-url') {
      const f = finales[corps.url];
      if (f instanceof Error) throw f;
      return { data: f === undefined ? { finalUrl: corps.url, redirected: false } : { finalUrl: f, redirected: f !== corps.url } };
    }
    const r = wp[corps.path];
    if (r instanceof Error) throw r;
    if (r !== undefined) return { data: { success: true, data: r } };
    if (/\?slug=/.test(corps.path)) return { data: { success: true, data: [] } };
    throw refusWp(404, 'ID de publication non valide.');
  });
};
const appelsWp = () => axios.post.mock.calls.filter((c) => c[0] === '/api/wordpress').map((c) => c[1].path);
const appelsAdresse = () => axios.post.mock.calls.filter((c) => c[0] === '/api/resolve-url').map((c) => c[1].url);

beforeEach(() => axios.post.mockReset());

const ANCIENNE = 'https://supply-chain.net/kuehnenagel/';
const NOUVELLE = 'https://supply-chain.net/kuehne-nagel-international-leader-logistique-mondiale/';
const POST = {
  id: 4802, slug: 'kuehne-nagel-international-leader-logistique-mondiale', status: 'publish', type: 'post',
  link: NOUVELLE, title: { rendered: 'Kuehne+Nagel International' },
};

describe('adresse de l\'article changée sur le site — la redirection est suivie', () => {
  it('retrouve l\'article à sa nouvelle adresse (cas supply-chain.net)', async () => {
    serveur({
      wp: { [parSlug('posts', POST.slug)]: [POST] },
      finales: { [ANCIENNE]: NOUVELLE },
    });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(true);
    expect(r.post.id).toBe(4802);
    expect(r.post.postType).toBe('posts');
    expect(r.post.adresseChangee).toEqual({ de: ANCIENNE, vers: NOUVELLE });
    // L'ancien slug a d'abord été cherché, dans les posts ET les pages.
    expect(appelsWp().slice(0, 2)).toEqual([parSlug('posts', 'kuehnenagel'), parSlug('pages', 'kuehnenagel')]);
    expect(appelsAdresse()).toEqual([ANCIENNE]);
  });

  it('retrouve aussi une PAGE', async () => {
    const page = { ...POST, id: 77, type: 'page' };
    serveur({ wp: { [parSlug('pages', POST.slug)]: [page] }, finales: { [ANCIENNE]: NOUVELLE } });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(true);
    expect(r.post.postType).toBe('pages');
  });

  it('retrouve un article dont la nouvelle adresse se termine par son ID', async () => {
    const vers = 'https://supply-chain.net/actus/kuehne-nagel/4802/';
    serveur({ wp: { [parId('posts', 4802)]: { ...POST, link: vers } }, finales: { [ANCIENNE]: vers } });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(true);
    expect(r.post.id).toBe(4802);
    expect(r.post.adresseChangee.vers).toBe(vers);
  });

  it('accepte « www. » en plus ou en moins, et le changement http → https', async () => {
    serveur({
      wp: { [parSlug('posts', POST.slug)]: [{ ...POST, link: NOUVELLE.replace('https://', 'https://www.') }] },
      finales: { 'http://supply-chain.net/kuehnenagel/': NOUVELLE.replace('https://', 'https://www.') },
    });
    expect((await findPostByUrl(SITE, 'http://supply-chain.net/kuehnenagel/')).success).toBe(true);
  });

  it('accepte un autre sous-domaine quand WordPress y place le post', async () => {
    const de = 'https://fr.site.com/ancien/';
    const vers = 'https://site.com/nouveau/';
    serveur({
      wp: { [parSlug('posts', 'nouveau')]: [{ id: 5, slug: 'nouveau', link: vers }] },
      finales: { [de]: vers },
    });
    expect((await findPostByUrl({ ...SITE, url: 'https://fr.site.com' }, de)).success).toBe(true);
  });
});

describe('garde-fous — jamais le mauvais article', () => {
  it('refuse un post dont le lien n\'est PAS l\'adresse d\'arrivée', async () => {
    serveur({
      // La redirection mène à une rubrique ; un article porte par hasard ce slug.
      wp: { [parSlug('posts', 'logistique')]: [{ id: 9, slug: 'logistique', link: 'https://supply-chain.net/2020/logistique/' }] },
      finales: { [ANCIENNE]: 'https://supply-chain.net/categorie/logistique/' },
    });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(false);
    expect(r.error).toBe('Aucun article trouvé avec le slug "kuehnenagel"');
  });

  it('cherche dans les pages quand le post homonyme n\'est pas à la bonne adresse', async () => {
    serveur({
      wp: {
        [parSlug('posts', POST.slug)]: [{ ...POST, id: 1, link: 'https://supply-chain.net/archives/' + POST.slug + '/' }],
        [parSlug('pages', POST.slug)]: [{ ...POST, id: 2 }],
      },
      finales: { [ANCIENNE]: NOUVELLE },
    });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(true);
    expect(r.post.id).toBe(2);
    expect(r.post.postType).toBe('pages');
  });

  it('ne suit pas une redirection vers l\'accueil', async () => {
    serveur({ finales: { [ANCIENNE]: 'https://supply-chain.net/' } });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(false);
    expect(r.error).toBe('Aucun article trouvé avec le slug "kuehnenagel"');
    expect(appelsWp()).toHaveLength(2); // l'ancien slug, rien d'autre
  });

  it('refuse une redirection vers un AUTRE site, même si un chemin y coïncide', async () => {
    serveur({
      wp: { [parSlug('posts', POST.slug)]: [POST] },
      finales: { [ANCIENNE]: NOUVELLE.replace('supply-chain.net', 'autre-site.com') },
    });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(false);
  });

  it('ne refait aucune recherche quand seule la forme de l\'adresse change', async () => {
    serveur({ finales: { [ANCIENNE]: 'https://www.supply-chain.net/kuehnenagel' } });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.success).toBe(false);
    expect(appelsWp()).toHaveLength(2);
  });
});

describe('un article à son adresse habituelle — rien ne change', () => {
  it('est trouvé par son slug, sans aucun appel de plus', async () => {
    serveur({ wp: { [parSlug('posts', 'mon-article')]: [{ id: 5, slug: 'mon-article', link: 'https://supply-chain.net/mon-article/' }] } });
    const r = await findPostByUrl(SITE, 'https://supply-chain.net/mon-article/');
    expect(r.success).toBe(true);
    expect(r.post).toEqual({ id: 5, slug: 'mon-article', link: 'https://supply-chain.net/mon-article/', postType: 'posts' });
    expect(r.post.adresseChangee).toBeUndefined();
    expect(appelsWp()).toEqual([parSlug('posts', 'mon-article')]);
    expect(appelsAdresse()).toEqual([]);
  });

  it('un article réellement absent garde le message d\'avant, mot pour mot', async () => {
    serveur();
    const r = await findPostByUrl(SITE, 'https://supply-chain.net/disparu/');
    expect(r).toEqual({ success: false, error: 'Aucun article trouvé avec le slug "disparu"' });
  });

  it('un serveur pas encore à jour (route absente) ne casse rien', async () => {
    const absente = new Error('Request failed with status code 404'); absente.response = { status: 404, data: 'Cannot POST /api/resolve-url' };
    serveur({ finales: { [ANCIENNE]: absente } });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r).toEqual({ success: false, error: 'Aucun article trouvé avec le slug "kuehnenagel"' });
  });

  it('une réponse inattendue de la route ne casse rien', async () => {
    axios.post.mockImplementation(async (route, corps) => {
      if (route === '/api/resolve-url') return { data: '<!doctype html>…' };
      return { data: { success: true, data: /\?slug=/.test(corps.path) ? [] : null } };
    });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r).toEqual({ success: false, error: 'Aucun article trouvé avec le slug "kuehnenagel"' });
  });
});

describe('WordPress n\'a pas pu être interrogé — la vraie raison est dite', () => {
  const URL_ART = 'https://supply-chain.net/mon-article/';
  const tout = (erreur) => ({ wp: { [parSlug('posts', 'mon-article')]: erreur, [parSlug('pages', 'mon-article')]: erreur } });

  it('connexion refusée par WordPress (401)', async () => {
    serveur(tout(refusWp(401, "Désolé, vous n'avez pas la permission d'émettre une requête pour l'API REST.")));
    const r = await findPostByUrl(SITE, URL_ART);
    expect(r.success).toBe(false);
    expect(r.rechercheEchouee).toBe(true);
    expect(r.status).toBe(401);
    expect(r.error).toMatch(/^L'article n'a pas pu être recherché sur SUPPLY CHAIN : WordPress a refusé la connexion de Tonton \(erreur 401 : Désolé/);
    expect(r.error).toMatch(/mot de passe d'application/);
    expect(r.error).not.toMatch(/Aucun article trouvé/);
    // Inutile de suivre une redirection : la recherche suivante échouerait pareil.
    expect(appelsAdresse()).toEqual([]);
  });

  it('accès interdit par une protection du site (403)', async () => {
    serveur(tout(refusWp(403, 'Forbidden')));
    const r = await findPostByUrl(SITE, URL_ART);
    expect(r.rechercheEchouee).toBe(true);
    expect(r.error).toMatch(/WordPress a refusé la connexion de Tonton \(erreur 403 : Forbidden\)/);
    expect(r.error).toMatch(/aucune protection du site ne bloque Tonton/);
  });

  it('site qui ne répond pas (délai dépassé)', async () => {
    serveur(tout(new Error('timeout of 20000ms exceeded')));
    const r = await findPostByUrl(SITE, URL_ART);
    expect(r.rechercheEchouee).toBe(true);
    expect(r.error).toBe("L'article n'a pas pu être recherché sur SUPPLY CHAIN : le site n'a pas répondu (timeout of 20000ms exceeded). Réessayez dans un instant.");
  });

  it('erreur du site (500)', async () => {
    serveur(tout(refusWp(500, 'timeout of 15000ms exceeded')));
    const r = await findPostByUrl(SITE, URL_ART);
    expect(r.error).toMatch(/la demande a échoué \(erreur 500 : timeout of 15000ms exceeded\)\. Réessayez dans un instant\./);
  });

  it('session Tonton expirée : ce n\'est PAS WordPress qui refuse', async () => {
    serveur(tout(refusTonton()));
    const r = await findPostByUrl(SITE, URL_ART);
    expect(r.rechercheEchouee).toBe(true);
    expect(r.error).toMatch(/votre session Tonton a expiré\. Reconnectez-vous/);
    expect(r.error).not.toMatch(/WordPress a refusé/);
    expect(r.error).not.toMatch(/mot de passe d'application/);
  });

  it('page de protection servie à la place de la liste (statut 200)', async () => {
    serveur({ wp: { [parSlug('posts', 'mon-article')]: '<html>Vérification…</html>', [parSlug('pages', 'mon-article')]: '<html>Vérification…</html>' } });
    const r = await findPostByUrl(SITE, URL_ART);
    expect(r.rechercheEchouee).toBe(true);
    expect(r.error).toMatch(/a répondu autre chose que la liste attendue/);
  });

  it('recherche à moitié faite : « rien » dans les posts, échec dans les pages', async () => {
    serveur({ wp: { [parSlug('pages', 'mon-article')]: refusWp(403, 'Forbidden') } });
    const r = await findPostByUrl(SITE, URL_ART);
    expect(r.success).toBe(false);
    expect(r.rechercheEchouee).toBe(true);
    expect(r.error).toMatch(/^Aucun article trouvé avec le slug "mon-article" — mais la recherche est incomplète sur SUPPLY CHAIN : WordPress a refusé/);
  });

  it('la recherche à la nouvelle adresse échoue : c\'est dit aussi', async () => {
    serveur({
      wp: { [parSlug('posts', POST.slug)]: new Error('timeout of 20000ms exceeded'), [parSlug('pages', POST.slug)]: new Error('timeout of 20000ms exceeded') },
      finales: { [ANCIENNE]: NOUVELLE },
    });
    const r = await findPostByUrl(SITE, ANCIENNE);
    expect(r.rechercheEchouee).toBe(true);
    expect(r.error).toMatch(/la recherche est incomplète.*le site n'a pas répondu/);
  });

  it('sans nom de site, l\'hôte est cité', async () => {
    serveur(tout(refusWp(403, 'Forbidden')));
    const r = await findPostByUrl({ url: 'https://www.supply-chain.net', username: 'u', password: 'p' }, URL_ART);
    expect(r.error).toMatch(/recherché sur supply-chain\.net :/);
  });

  it('un post trouvé dans les posts n\'attend pas les pages (inchangé)', async () => {
    serveur({ wp: { [parSlug('posts', 'mon-article')]: [{ id: 5, slug: 'mon-article', link: 'x' }], [parSlug('pages', 'mon-article')]: refusWp(403, 'Forbidden') } });
    expect((await findPostByUrl(SITE, URL_ART)).success).toBe(true);
    expect(appelsWp()).toHaveLength(1);
  });
});

describe('retrouveParRedirection', () => {
  const post = { id: 4802, link: NOUVELLE, adresseChangee: { de: ANCIENNE, vers: NOUVELLE } };
  it('vrai pour l\'URL dont la redirection a été suivie, quelle que soit sa forme', () => {
    expect(retrouveParRedirection(ANCIENNE, post)).toBe(true);
    expect(retrouveParRedirection('http://www.supply-chain.net/kuehnenagel?utm=x', post)).toBe(true);
  });
  it('faux pour une autre URL, un post ordinaire ou rien', () => {
    expect(retrouveParRedirection('https://supply-chain.net/autre/', post)).toBe(false);
    expect(retrouveParRedirection(ANCIENNE, { id: 1, link: NOUVELLE })).toBe(false);
    expect(retrouveParRedirection(ANCIENNE, null)).toBe(false);
    expect(retrouveParRedirection('', post)).toBe(false);
    expect(retrouveParRedirection('https://supply-chain.net/', { ...post, adresseChangee: { de: 'https://supply-chain.net/', vers: NOUVELLE } })).toBe(false);
  });
});

describe('les autres appels à WordPress gardent leur contrat', () => {
  it('un test de connexion refusé rend toujours success:false et le message de WordPress', async () => {
    axios.post.mockRejectedValue(refusWp(401, 'Mot de passe d’application incorrect.'));
    const r = await testWordPressConnection(SITE);
    expect(r.success).toBe(false);
    expect(r.error).toBe('Mot de passe d’application incorrect.');
  });
  it('un test de connexion réussi est inchangé', async () => {
    axios.post.mockResolvedValue({ data: { success: true, data: { id: 3, name: 'Annick' } } });
    expect(await testWordPressConnection(SITE)).toEqual({ success: true, user: { id: 3, name: 'Annick' } });
  });
});

describe('le branchement est verrouillé', () => {
  const fs = require('fs');
  const path = require('path');
  const lire = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');

  it('la route du serveur existe, exige une session et ne rend que l\'adresse', () => {
    const src = lire('proxy.js');
    const i = src.indexOf("app.post('/api/resolve-url'");
    expect(i).toBeGreaterThan(-1);
    const route = src.slice(i, i + 200);
    expect(route).toMatch(/app\.post\('\/api\/resolve-url', requireAuth, async \(req, res\) => \{\s*res\.json\(await adresseFinale\(req\.body\?\.url\)\);\s*\}\);/);
    expect(src).toMatch(/const \{ adresseFinale \} = require\('\.\/src\/server\/adresseFinale'\);/);
  });

  it('la publication ne dit plus « aucun article ne correspond » quand la recherche a échoué', () => {
    const src = lire('src', 'components', 'agent', 'ArticleResult.jsx');
    expect(src).toMatch(/if \(!found\.success && found\.rechercheEchouee\) rechercheEchouee = found\.error \|\| '';/);
    expect(src).toMatch(/\} else if \(rechercheEchouee\) \{[\s\S]{0,400}toast\.error\(`Publication annulée\. \$\{rechercheEchouee\}`/);
  });

  it('l\'image à la une part aussi pour un article retrouvé par redirection', () => {
    const src = lire('src', 'components', 'agent', 'ArticleResult.jsx');
    expect(src).toMatch(/slugOfUrl\(articleUrl\) === slugOfUrl\(postToUse\?\.link\)\s*\|\| retrouveParRedirection\(articleUrl, postToUse\)\);/);
  });

  it('le changement d\'adresse est affiché au rédacteur avant de publier', () => {
    const src = lire('src', 'components', 'agent', 'ArticleResult.jsx');
    expect(src).toMatch(/wpFoundPost\?\.adresseChangee && !wpSearching && showWP === site\.id/);
    expect(src).toMatch(/L'adresse de cet article a changé sur le site/);
  });
});
