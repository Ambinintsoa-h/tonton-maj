/**
 * Options de publication d'une MAJ propres aux sites « spam update »
 * (décision Andrianina, 04/12/2026).
 *
 * Ces sites portent trois mu-plugins maison, que Tonton pilote par l'API REST :
 *   • controle-date-maj.php — la date de MODIFICATION (lastmod, « Mis à jour le »)
 *     ne bouge que si la méta-interrupteur `_lmc_update_modified` est envoyée à
 *     `true`. Les rédacs allaient la cocher à la main sur le site après chaque
 *     publication Tonton : c'est cette étape qui disparaît.
 *   • maj-par.php — crédite la MAJ à un compte (onglet « Articles mis à jour par »
 *     des pages auteur). Tonton publie avec UN compte technique par site : il
 *     envoie `_cs_maj_par_email` = e-mail du membre, pour que la MAJ soit créditée
 *     au RÉDACTEUR et pas au compte technique (sinon : mauvais signal E-E-A-T).
 *   • redacteur-en-chef.php — `_cs_reviewed_by` = ID du rédacteur en chef →
 *     « Relu, corrigé et validé par … ». Liste lue sur GET /wp-json/cs/v1/chefs.
 *     Case DÉCOCHÉE par défaut : c'est une affirmation publique, elle n'est posée
 *     que si le rédacteur la coche (option 2 retenue par Andrianina).
 *
 * Un site SANS ces mu-plugins n'expose pas ces métas : rien n'est affiché, rien
 * n'est envoyé — la publication reste exactement celle d'avant.
 */

export const META_DATE_MAJ   = '_lmc_update_modified';
export const META_MAJ_PAR    = '_cs_maj_par_email';
export const META_VALIDE_PAR = '_cs_reviewed_by';

const aLaCle = (obj, cle) => !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, cle);

/**
 * Lit ce que le site sait faire, à partir du post (context=edit) et de la liste
 * des rédacteurs en chef. Seuls les ARTICLES déjà PUBLIÉS sont concernés : le
 * mu-plugin de date ignore les pages et les brouillons.
 */
export const parseMajOptions = (post, chefs) => {
  const meta = post?.meta;
  const article = (post?.type || 'post') === 'post' && post?.status === 'publish';
  const listeChefs = Array.isArray(chefs)
    ? chefs.filter(c => c && Number.isInteger(Number(c.id)) && Number(c.id) > 0)
        .map(c => ({ id: Number(c.id), name: String(c.name || `#${c.id}`) }))
    : [];
  return {
    postId:          post?.id ?? null,
    supportsDateMaj: article && aLaCle(meta, META_DATE_MAJ),
    supportsMajPar:  article && aLaCle(meta, META_MAJ_PAR),
    supportsValidation: article && aLaCle(meta, META_VALIDE_PAR) && listeChefs.length > 0,
    chefs:           listeChefs,
    reviewedBy:      aLaCle(meta, META_VALIDE_PAR) ? (Number(meta[META_VALIDE_PAR]) || 0) : 0,
  };
};

/**
 * Métas à joindre à la publication. Vide = publication inchangée.
 * - Brouillon : rien (la date ne bouge pas sur un brouillon, et « validé par »
 *   sur un article hors ligne n'a pas de sens).
 * - Cible différente de celle dont on a lu les options : rien (garde-fou, la
 *   publication peut retrouver un autre post par son slug).
 * - Case de validation décochée : on ne TOUCHE PAS à `_cs_reviewed_by`
 *   (une validation déjà posée sur le site est conservée).
 */
export const buildMajMeta = ({ options, postId, wantDraft, cocherValidation, chefId, email }) => {
  if (!options || wantDraft || options.postId == null || String(options.postId) !== String(postId)) return {};
  const meta = {};
  // Date de MAJ : TOUJOURS, à chaque publication Tonton (décision Andrianina, 11/12/2026).
  // Plus de case à cocher : la date bouge à chaque MAJ, sans choix du rédacteur.
  meta[META_DATE_MAJ] = true;
  // Crédit au rédacteur : seulement sur les sites qui portent maj-par.php.
  const mail = (email || '').trim();
  if (options.supportsMajPar && mail) meta[META_MAJ_PAR] = mail;
  if (options.supportsValidation && cocherValidation) {
    const id = Number(chefId);
    if (options.chefs.some(c => c.id === id)) meta[META_VALIDE_PAR] = id;
  }
  return meta;
};
