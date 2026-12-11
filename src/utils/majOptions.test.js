import { parseMajOptions, buildMajMeta, META_DATE_MAJ, META_MAJ_PAR, META_VALIDE_PAR } from './majOptions';

const POST_SPAM = { id: 25220, type: 'post', status: 'publish',
  meta: { [META_DATE_MAJ]: false, [META_MAJ_PAR]: '', [META_VALIDE_PAR]: 107, _seopress_titles_title: 'x' } };
const CHEFS = [{ id: 107, name: 'Mahery A.' }];

describe('parseMajOptions — ce que le site sait faire', () => {
  it('site « spam update » : les trois options sont détectées', () => {
    const o = parseMajOptions(POST_SPAM, CHEFS);
    expect(o).toMatchObject({ postId: 25220, supportsDateMaj: true, supportsMajPar: true, supportsValidation: true, reviewedBy: 107 });
    expect(o.chefs).toEqual([{ id: 107, name: 'Mahery A.' }]);
  });

  it('site SANS les mu-plugins : rien n est proposé', () => {
    const o = parseMajOptions({ id: 1, type: 'post', status: 'publish', meta: { _seopress_titles_title: 'x' } }, []);
    expect(o).toMatchObject({ supportsDateMaj: false, supportsMajPar: false, supportsValidation: false });
  });

  it('une page ou un brouillon : rien (le mu-plugin de date ne les gère pas)', () => {
    expect(parseMajOptions({ ...POST_SPAM, type: 'page' }, CHEFS).supportsDateMaj).toBe(false);
    expect(parseMajOptions({ ...POST_SPAM, status: 'draft' }, CHEFS).supportsValidation).toBe(false);
  });

  it('pas de rédacteur en chef sur le site : pas de case de validation', () => {
    expect(parseMajOptions(POST_SPAM, []).supportsValidation).toBe(false);
    expect(parseMajOptions(POST_SPAM, null).supportsValidation).toBe(false);
  });
});

describe('buildMajMeta — ce qui part avec la publication', () => {
  const options = parseMajOptions(POST_SPAM, CHEFS);
  const base = { options, postId: 25220, wantDraft: false, cocherValidation: false, chefId: 107, email: 'sahara@publithings.com' };

  it('date de MAJ TOUJOURS envoyée + crédit au rédacteur (sans case à cocher)', () => {
    expect(buildMajMeta(base)).toEqual({ [META_DATE_MAJ]: true, [META_MAJ_PAR]: 'sahara@publithings.com' });
  });

  it('site sans maj-par.php : la date part, mais jamais de crédit', () => {
    const o = parseMajOptions({ id: 25220, type: 'post', status: 'publish', meta: { [META_DATE_MAJ]: false } }, []);
    expect(buildMajMeta({ ...base, options: o })).toEqual({ [META_DATE_MAJ]: true });
  });

  it('validation cochée : le rédacteur en chef est posé', () => {
    expect(buildMajMeta({ ...base, cocherValidation: true })[META_VALIDE_PAR]).toBe(107);
  });

  it('validation DÉCOCHÉE : on ne touche pas à la validation existante', () => {
    expect(buildMajMeta(base)).not.toHaveProperty(META_VALIDE_PAR);
  });

  it('un ID qui n est pas un rédacteur en chef du site est refusé', () => {
    expect(buildMajMeta({ ...base, cocherValidation: true, chefId: 999 })).not.toHaveProperty(META_VALIDE_PAR);
  });

  it('publication en brouillon : rien', () => {
    expect(buildMajMeta({ ...base, cocherValidation: true, wantDraft: true })).toEqual({});
  });

  it('cible différente de celle lue : rien (garde-fou)', () => {
    expect(buildMajMeta({ ...base, postId: 999 })).toEqual({});
  });

  it('sans e-mail du membre : la date part quand même, sans crédit', () => {
    expect(buildMajMeta({ ...base, email: '' })).toEqual({ [META_DATE_MAJ]: true });
  });

  it('options pas encore lues : rien (garde-fou, on ne sait pas quelle cible)', () => {
    expect(buildMajMeta({ ...base, options: null })).toEqual({});
  });

  it('site sans aucun mu-plugin : la date part quand même (décision : tous les sites), sans validation ni crédit', () => {
    const o = parseMajOptions({ id: 25220, type: 'post', status: 'publish', meta: {} }, []);
    expect(buildMajMeta({ ...base, options: o, cocherValidation: true })).toEqual({ [META_DATE_MAJ]: true });
  });
});
