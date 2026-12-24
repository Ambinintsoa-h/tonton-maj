/**
 * Verrou : suivre les redirections d'une adresse d'article pour savoir où elle
 * aboutit — sans jamais bloquer la publication ni ouvrir de brèche SSRF.
 */
const { adresseFinale, EN_TETES, DELAI_MS } = require('./adresseFinale');

const lookupPublic = async () => ({ address: '93.184.216.34' });

// Simule un site : table adresse → réponse. Une adresse inconnue répond 404.
const site = (table) => {
  const appels = [];
  const axiosGet = async (url, opts) => {
    appels.push({ url, opts });
    const r = table[url];
    if (!r) { const e = new Error('Request failed with status code 404'); e.response = { status: 404 }; throw e; }
    if (r instanceof Error) throw r;
    return r;
  };
  return { axiosGet, appels };
};
const redirige = (vers, status = 301) => ({ status, headers: { location: vers }, data: '' });
const page = () => ({ status: 200, headers: {}, data: '<html>…</html>' });

describe('adresseFinale — adresse inchangée', () => {
  it('rend l\'adresse demandée, sans redirection', async () => {
    const s = site({ 'https://site.fr/mon-article/': page() });
    const r = await adresseFinale('https://site.fr/mon-article/', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r).toEqual({ finalUrl: 'https://site.fr/mon-article/', redirected: false });
  });
});

describe('adresseFinale — adresse redirigée', () => {
  it('rend l\'adresse à laquelle aboutit la redirection (cas supply-chain.net)', async () => {
    const s = site({
      'https://supply-chain.net/kuehnenagel/': redirige('https://supply-chain.net/kuehne-nagel-international-leader-logistique-mondiale/'),
      'https://supply-chain.net/kuehne-nagel-international-leader-logistique-mondiale/': page(),
    });
    const r = await adresseFinale('https://supply-chain.net/kuehnenagel/', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r.finalUrl).toBe('https://supply-chain.net/kuehne-nagel-international-leader-logistique-mondiale/');
    expect(r.redirected).toBe(true);
  });

  it('suit plusieurs sauts et un Location relatif', async () => {
    const s = site({
      'http://site.fr/ancien': redirige('https://site.fr/ancien/'),
      'https://site.fr/ancien/': redirige('/nouveau/', 302),
      'https://site.fr/nouveau/': page(),
    });
    const r = await adresseFinale('http://site.fr/ancien', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r).toEqual({ finalUrl: 'https://site.fr/nouveau/', redirected: true });
  });

  it('interroge le site avec les en-têtes de la lecture d\'article, et un délai borné', async () => {
    const s = site({ 'https://site.fr/a/': page() });
    await adresseFinale('https://site.fr/a/', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(s.appels[0].opts.headers).toEqual(EN_TETES);
    expect(s.appels[0].opts.timeout).toBe(DELAI_MS);
    // Chaque saut est fait à la main : axios ne suit rien tout seul.
    expect(s.appels[0].opts.maxRedirects).toBe(0);
  });
});

describe('adresseFinale — jamais bloquant', () => {
  it('une page qui refuse le serveur (403) rend null et dit pourquoi', async () => {
    const refus = new Error('Request failed with status code 403'); refus.response = { status: 403 };
    const s = site({ 'https://site.fr/a/': refus });
    const r = await adresseFinale('https://site.fr/a/', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r).toEqual({ finalUrl: null, redirected: false, raison: 'la page a répondu 403' });
  });

  it('une page disparue (404) rend null', async () => {
    const s = site({});
    const r = await adresseFinale('https://site.fr/disparu/', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r.finalUrl).toBeNull();
    expect(r.raison).toBe('la page a répondu 404');
  });

  it('un site qui ne répond pas rend null avec le message d\'origine', async () => {
    const s = site({ 'https://site.fr/a/': new Error('timeout of 15000ms exceeded') });
    const r = await adresseFinale('https://site.fr/a/', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r).toEqual({ finalUrl: null, redirected: false, raison: 'timeout of 15000ms exceeded' });
  });

  it('une adresse vide ou invalide rend null sans aucune requête', async () => {
    const s = site({});
    expect((await adresseFinale('', { axiosGet: s.axiosGet, lookup: lookupPublic })).finalUrl).toBeNull();
    expect((await adresseFinale('pas une url', { axiosGet: s.axiosGet, lookup: lookupPublic })).finalUrl).toBeNull();
    expect(s.appels).toHaveLength(0);
  });

  it('une boucle de redirections est bornée et rend null', async () => {
    const s = site({
      'https://site.fr/a/': redirige('https://site.fr/b/'),
      'https://site.fr/b/': redirige('https://site.fr/a/'),
    });
    const r = await adresseFinale('https://site.fr/a/', { axiosGet: s.axiosGet, lookup: lookupPublic, maxRedirects: 3 });
    expect(r.finalUrl).toBeNull();
    expect(r.raison).toMatch(/Trop de redirections/);
  });
});

describe('adresseFinale — protection SSRF (inchangée)', () => {
  it('refuse une adresse interne sans la moindre requête', async () => {
    const s = site({});
    const r = await adresseFinale('http://127.0.0.1/admin', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r.finalUrl).toBeNull();
    expect(r.raison).toMatch(/interne interdit/);
    expect(s.appels).toHaveLength(0);
  });

  it('refuse un domaine public qui résout vers une IP privée', async () => {
    const s = site({});
    const r = await adresseFinale('https://piege.fr/a/', { axiosGet: s.axiosGet, lookup: async () => ({ address: '10.0.0.5' }) });
    expect(r.finalUrl).toBeNull();
    expect(s.appels).toHaveLength(0);
  });

  it('refuse une redirection vers une ressource interne, et ne la suit pas', async () => {
    const s = site({ 'https://site.fr/a/': redirige('http://169.254.169.254/latest/meta-data/') });
    const r = await adresseFinale('https://site.fr/a/', { axiosGet: s.axiosGet, lookup: lookupPublic });
    expect(r.finalUrl).toBeNull();
    expect(r.raison).toMatch(/interne interdit/);
    expect(s.appels.map((a) => a.url)).toEqual(['https://site.fr/a/']);
  });
});
