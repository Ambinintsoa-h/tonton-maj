import { langueDuLot, LANGUE_DEFAUT } from './langues';
import { clauseLead } from './internalWeave';

describe('langueDuLot — langue d\'un lot lue dans batches.data', () => {
  test('un lot sans langue (historique) reste en français', () => {
    expect(langueDuLot(undefined)).toBe(LANGUE_DEFAUT);
    expect(langueDuLot(null)).toBe('fr');
    expect(langueDuLot({})).toBe('fr');
  });

  test('lit la langue depuis un objet ou depuis le JSON stocké', () => {
    expect(langueDuLot({ language: 'en-US' })).toBe('en-US');
    expect(langueDuLot('{"language":"en-GB"}')).toBe('en-GB');
  });

  test('une langue inconnue ou un JSON cassé retombe sur le français', () => {
    expect(langueDuLot({ language: 'xx' })).toBe('fr');
    expect(langueDuLot('pas du json')).toBe('fr');
  });
});

describe('clauseLead — amorce des renvois rédigés par le code', () => {
  test('français : amorce inchangée (aucune MAJ française ne bouge)', () => {
    expect(clauseLead('fr')).toBe('À lire aussi : ');
    expect(clauseLead()).toBe('À lire aussi : ');
  });

  test('anglais : amorce en anglais', () => {
    expect(clauseLead('en-US')).toBe('Read also: ');
    expect(clauseLead('en-GB')).toBe('Read also: ');
  });

  test('langue inconnue : repli sur le français', () => {
    expect(clauseLead('zz')).toBe('À lire aussi : ');
  });
});
