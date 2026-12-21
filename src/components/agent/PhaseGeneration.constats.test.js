/**
 * Verrou : les mesures de la génération sont AFFICHÉES, plus seulement calculées.
 *
 * `phrasesTropLongues`, `suroptimisationMotCle` et `elisionsOrphelines` étaient
 * calculées à la génération, émises une fois en `onStep`… et abandonnées là. Or
 * `onStep` meurt avec l'écran : les étapes se replient et rien n'est conservé.
 * C'est le défaut déjà corrigé pour `constatGras` et `boldPass` — trois mesures
 * avaient été oubliées dans ce geste, et le rapport de R5 (`missingBold`) était
 * la quatrième.
 *
 * Le plafond de 20 mots restait au moins RECALCULABLE en phase 4. La
 * suroptimisation et les élisions, elles, étaient perdues pour de bon.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import PhaseGeneration from './PhaseGeneration';
import { MOTS_MAX_PHRASE, MAX_H2_AVEC_MOT_CLE } from '../../utils/stylePatterns';

// Le bloc ne s'affiche qu'une fois la génération faite : il décrit le texte
// produit, et n'aurait rien à dire avant.
const base = {
  scope: 'refonte',
  onScopeChange: () => {},
  onGenerate: () => {},
  linkRows: [],
  onLinkRowsChange: () => {},
  originalHtml: '<p>Ancien texte.</p>',
  generatedHtml: '<p>Nouveau texte, plus long que le precedent.</p>',
};

const avec = (qatArticle) => render(
  <PhaseGeneration {...base} qatArticle={{ html: base.generatedHtml, ...qatArticle }} />,
);

describe('les mesures de la génération sont dites au rédacteur', () => {
  it('les phrases trop longues sont comptées, et la plus longue est nommée', () => {
    avec({ phrasesLongues: [{ mots: 34 }, { mots: 27 }, { mots: 22 }] });
    expect(screen.getByText(/Sur le texte produit/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`3 phrase\\(s\\) de plus de ${MOTS_MAX_PHRASE} mots`))).toBeInTheDocument();
    expect(screen.getByText(/la plus longue en compte 34/)).toBeInTheDocument();
  });

  it('la suroptimisation donne le RAPPORT, pas une densité', () => {
    // Le chiffre qui trahit, c'est le nombre de H2 portant la forme exacte :
    // 1,1 % de densité passe inaperçu, 8 titres sur 9 non.
    avec({ suroptimisation: { h2AvecMotCle: 8, h2Total: 9, excesH2: 6 } });
    expect(screen.getByText(/8 titres H2 sur 9/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`maximum ${MAX_H2_AVEC_MOT_CLE}`))).toBeInTheDocument();
  });

  it('les élisions orphelines sont CITÉES — signalées, jamais réparées', () => {
    // Choisir entre « le » et « la » demande le genre, et un code qui devine
    // écrit « le toiture ». On montre les mots, le rédacteur tranche.
    avec({ elisions: ['l apos toiture', 'd apos isolant', 'l apos autre'] });
    expect(screen.getByText(/3 élision\(s\) orpheline\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/l apos toiture/)).toBeInTheDocument();
  });

  it('le gras d\'origine non replacé est un CONSTAT (R5)', () => {
    avec({ missingBold: ['coefficient Rw', 'budget au metre carre'] });
    expect(screen.getByText(/2 terme\(s\) en gras d'origine non replacé\(s\)/)).toBeInTheDocument();
  });

  it('les quatre constats cohabitent dans le même bloc', () => {
    avec({
      phrasesLongues: [{ mots: 25 }],
      suroptimisation: { h2AvecMotCle: 5, h2Total: 6, excesH2: 3 },
      elisions: ['l apos ouvrage'],
      missingBold: ['norme NF'],
    });
    expect(screen.getByText(/1 phrase\(s\) de plus de/)).toBeInTheDocument();
    expect(screen.getByText(/5 titres H2 sur 6/)).toBeInTheDocument();
    expect(screen.getByText(/1 élision\(s\) orpheline\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/1 terme\(s\) en gras d'origine/)).toBeInTheDocument();
  });
});

describe('ce qui ne doit PAS s\'afficher', () => {
  it('une mesure à ZÉRO reste muette — sinon on apprend à ne plus lire le bloc', () => {
    // Une ligne « 0 élision orpheline » à chaque génération est un bruit qui
    // finit par masquer le jour où le chiffre monte.
    avec({ phrasesLongues: [], elisions: [], suroptimisation: { h2AvecMotCle: 1, h2Total: 9, excesH2: 0 }, missingBold: [] });
    expect(screen.queryByText(/Sur le texte produit/)).not.toBeInTheDocument();
  });

  it('un audit sans ces champs (article ancien) n\'affiche rien et ne casse rien', () => {
    // Les articles générés avant ce correctif ne portent aucun de ces champs.
    avec({});
    expect(screen.queryByText(/Sur le texte produit/)).not.toBeInTheDocument();
  });

  it('avant génération, aucun constat — il n\'y a pas encore de texte produit', () => {
    render(<PhaseGeneration {...base} generatedHtml="" qatArticle={null} />);
    expect(screen.queryByText(/Sur le texte produit/)).not.toBeInTheDocument();
  });

  it('la suroptimisation ne s\'affiche pas quand l\'excès est nul, même avec des H2', () => {
    avec({ suroptimisation: { h2AvecMotCle: 2, h2Total: 9, excesH2: 0 } });
    expect(screen.queryByText(/titres H2 sur/)).not.toBeInTheDocument();
  });
  // La consigne nommait des passages et ils sont restés trop proches malgré les
  // relances automatiques : le rédacteur doit le savoir, sinon il croit l'introduction changée.
  it('une cible restée trop proche après les relances est DITE au rédacteur', () => {
    avec({ constatConsigne: { cibles: ['intro'], relance: true, relances: 2, apres: { insuffisantes: ['intro'] } } });
    expect(screen.getByText(/demandait de changer l'introduction/)).toBeInTheDocument();
    expect(screen.getByText(/malgré 2 reprise\(s\) automatique\(s\)/)).toBeInTheDocument();
  });

  it("une consigne suivie (avec ou sans relance) n'affiche rien : ce n'est pas une anomalie", () => {
    avec({ constatConsigne: { cibles: ['intro'], relance: true, relances: 1, apres: { insuffisantes: [] } } });
    expect(screen.queryByText(/demandait de changer/)).not.toBeInTheDocument();
  });

  // LA CONSIGNE DEMANDAIT UNE SECTION DE PLUS (15/12/2026). Cas mesuré en
  // production : « ajoutes un nouveau H2 » en MAJ ciblée, 8 titres avant, 8 après
  // — et rien ne le disait au rédacteur.
  it('une section demandée et toujours absente est DITE, avec les deux comptes', () => {
    avec({ constatConsigne: {
      cibles: ['ajout'], relance: true, relances: 2,
      apres: { insuffisantes: ['ajout'], mesures: { ajout: { avant: 7, apres: 7 } } },
    } });
    expect(screen.getByText(/La consigne demandait d'ajouter une section H2 : l'article en compte 7 contre 7 à l'origine, malgré 2 reprise\(s\) automatique\(s\)\. À ajouter en relecture\./)).toBeInTheDocument();
    // Jamais la phrase des passages « restés trop proches » : rien n'était à changer.
    expect(screen.queryByText(/demandait de changer/)).not.toBeInTheDocument();
  });

  it('la section ajoutée (avec ou sans reprise) n\'affiche rien', () => {
    avec({ constatConsigne: {
      cibles: ['ajout'], relance: true, relances: 1,
      apres: { insuffisantes: [], mesures: { ajout: { avant: 7, apres: 8 } } },
    } });
    expect(screen.queryByText(/demandait d'ajouter/)).not.toBeInTheDocument();
  });

  it('titres restés proches ET section absente : deux lignes, chacune pour son défaut', () => {
    avec({ constatConsigne: {
      cibles: ['titres', 'ajout'], relance: true, relances: 2,
      apres: { insuffisantes: ['titres', 'ajout'], mesures: { titres: { eligibles: 7, changes: 2 }, ajout: { avant: 7, apres: 7 } } },
    } });
    expect(screen.getByText(/demandait de changer les titres H2 : resté/)).toBeInTheDocument();
    expect(screen.getByText(/demandait d'ajouter une section H2/)).toBeInTheDocument();
  });

  // UNE REFONTE QUI A RECOPIÉ L'ARTICLE (15/12/2026). Quatre articles de lot sont
  // arrivés en relecture étiquetés « refonte » avec jusqu'à 94 % de phrases
  // reprises de l'original ; le rédacteur l'a découvert en comparant avec le site.
  // Les chiffres des deux cas ci-dessous sont ceux des articles charpentebois.
  it('une refonte restée recopiée après les reprises est DITE, avec ses chiffres', () => {
    avec({ constatConsigne: {
      cibles: ['corps'], relance: true, relances: 2,
      apres: { insuffisantes: ['corps'], mesures: { corps: { phrases: 125, reprises: 117, part: 0.94 } } },
    } });
    expect(screen.getByText(/Refonte peu réécrite : 117 phrase\(s\) sur 125 \(94 %\)/)).toBeInTheDocument();
    expect(screen.getByText(/malgré 2 reprise\(s\) automatique\(s\)/)).toBeInTheDocument();
    // Aucune consigne n'a été saisie : la ligne « la consigne demandait » serait fausse.
    expect(screen.queryByText(/demandait de changer/)).not.toBeInTheDocument();
  });

  it('consigne ET refonte en défaut : deux lignes, chacune avec son motif', () => {
    avec({ constatConsigne: {
      cibles: ['titres', 'corps'], relance: true, relances: 2,
      apres: { insuffisantes: ['titres', 'corps'], mesures: { corps: { phrases: 160, reprises: 139, part: 0.87 } } },
    } });
    expect(screen.getByText(/demandait de changer les titres H2 :/)).toBeInTheDocument();
    expect(screen.queryByText(/demandait de changer.*corps/)).not.toBeInTheDocument();
    expect(screen.getByText(/Refonte peu réécrite : 139 phrase\(s\) sur 160 \(87 %\)/)).toBeInTheDocument();
  });

  it("une refonte qui réécrit n'affiche rien : une mesure saine n'est pas une anomalie", () => {
    avec({ constatConsigne: {
      cibles: ['corps'], relance: false, relances: 0,
      apres: { insuffisantes: [], mesures: { corps: { phrases: 120, reprises: 2, part: 0.02 } } },
    } });
    expect(screen.queryByText(/Refonte peu réécrite/)).not.toBeInTheDocument();
  });

  // RÈGLE 14 — une phrase a été retirée par le code : le rédacteur doit le savoir.
  it('signature d\'auteur inventée retirée : dite, avec le nom', () => {
    avec({ constatSignature: { retirees: [{ nom: 'Julien Marchetti', phrase: 'Article rédigé avec la relecture technique de Julien Marchetti, expert certifié.' }], signalees: [] } });
    expect(screen.getByText(/1 signature\(s\) d'auteur inventée\(s\) retirée\(s\) par le code \(« Julien Marchetti »\)/)).toBeInTheDocument();
    expect(screen.getByText(/donnez le nom réel dans la consigne/)).toBeInTheDocument();
  });

  it('signature laissée en place (paragraphe à lien) : signalée, phrase citée', () => {
    avec({ constatSignature: { retirees: [], signalees: [{ nom: 'Julien Meyrand', phrase: 'Article rédigé par Julien Meyrand, expert certifié RGE.' }] } });
    expect(screen.getByText(/non retirée \(son paragraphe porte un lien\)/)).toBeInTheDocument();
    expect(screen.getByText(/Article rédigé par Julien Meyrand, expert certifié RGE\./)).toBeInTheDocument();
  });

  it('aucune signature : aucune ligne', () => {
    avec({ constatSignature: null, phrasesLongues: [{ mots: 30 }] });
    expect(screen.queryByText(/signature/i)).not.toBeInTheDocument();
  });

  // PASSE DE RÉÉCRITURE CIBLÉE — des paragraphes ont été réécrits après la génération.
  it('réécriture ciblée : dite même quand elle a suffi, avec l\'avant et l\'après', () => {
    avec({ constatConsigne: {
      cibles: ['corps'], relances: 2,
      apres: { insuffisantes: [], mesures: { corps: { phrases: 121, reprises: 18, part: 0.15 } } },
      reecriture: { tours: 1, soumis: 44, appliques: 41, rejets: { chiffres: 3 }, avant: { phrases: 121, reprises: 80, part: 0.66 }, apres: { phrases: 121, reprises: 18, part: 0.15 } },
    } });
    expect(screen.getByText(/Réécriture ciblée : 41 paragraphe\(s\) encore calqué\(s\) sur l'article d'origine ont été réécrits par une passe dédiée — phrases calquées 66 % → 15 %/)).toBeInTheDocument();
    expect(screen.getByText(/le sens est à relire/)).toBeInTheDocument();
    expect(screen.queryByText(/Refonte peu réécrite/)).not.toBeInTheDocument();
  });

  it('réécriture ciblée insuffisante : les deux lignes, et « peu réécrite » nomme la passe', () => {
    avec({ constatConsigne: {
      cibles: ['corps'], relances: 2,
      apres: { insuffisantes: ['corps'], mesures: { corps: { phrases: 121, reprises: 40, part: 0.33 } } },
      reecriture: { tours: 2, soumis: 60, appliques: 25, rejets: {}, avant: { part: 0.66 }, apres: { part: 0.33 } },
    } });
    expect(screen.getByText(/Réécriture ciblée : 25 paragraphe\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/Refonte peu réécrite : 40 phrase\(s\) sur 121 \(33 %\).*malgré 2 reprise\(s\) automatique\(s\) et la passe de réécriture ciblée/)).toBeInTheDocument();
  });

  it('passe tentée sans rien poser : aucune ligne « réécriture ciblée »', () => {
    avec({ constatConsigne: {
      cibles: ['corps'], relances: 2,
      apres: { insuffisantes: ['corps'], mesures: { corps: { phrases: 14, reprises: 14, part: 1 } } },
      reecriture: { tours: 1, soumis: 5, appliques: 0, rejets: {}, echec: 'appel en échec (529)' },
    } });
    expect(screen.queryByText(/Réécriture ciblée :/)).not.toBeInTheDocument();
    expect(screen.getByText(/Refonte peu réécrite/)).toBeInTheDocument();
  });
});

// ── PLAFOND DE COÛT DE L'ARTICLE (21/12/2026) ─────────────────────────────────
// Sur une ligne de lot MAJ ciblée ou Refonte avec consigne, une reprise complète
// ou un tour de réécriture ciblée ne part que si le budget de l'article le couvre.
// Quand le plafond a empêché quelque chose, le texte est MOINS réécrit : le
// rédacteur doit lire pourquoi, sinon il croira à un oubli ou à une panne.
describe('le plafond de coût dit ce qu\'il a empêché', () => {
  const budget = (arrets) => ({ plafondUsd: 0.6, depenseAvantUsd: 0.16, reserveUsd: 0.18, depensePhaseUsd: 0.2, arrets });

  it('la passe d\'abord, pas de nouvelle rédaction complète', () => {
    avec({ constatBudget: budget([{ quoi: 'reprise', motif: 'passe_dabord', cibles: ['corps'], resteUsd: 0.11, besoinUsd: 0.19 }]) });
    expect(screen.getByText(/Plafond de coût \(0,60 \$ par article\) : pas de nouvelle rédaction complète \(la réécriture ciblée, moins chère, est passée d'abord\)\. Le texte est moins réécrit qu'il ne l'aurait été sans plafond/)).toBeInTheDocument();
  });

  it('reprise de la consigne non lancée, et un tour de réécriture qui n\'est pas parti : les deux sont dits', () => {
    avec({ constatBudget: budget([
      { quoi: 'reprise', motif: 'plafond', cibles: ['ajout'], resteUsd: 0.11, besoinUsd: 0.165 },
      { quoi: 'reecriture', motif: 'plafond', arret: true, nonSoumis: 37 },
    ]) });
    expect(screen.getByText(/la reprise de la consigne n'a pas été lancée ; un tour de réécriture ciblée n'est pas parti \(37 paragraphe\(s\) calqué\(s\) non soumis\)/)).toBeInTheDocument();
  });

  it('lot de paragraphes réduit : dit avec le nombre resté hors de la passe', () => {
    avec({ constatBudget: budget([{ quoi: 'reecriture', motif: 'plafond', arret: false, nonSoumis: 30 }]) });
    expect(screen.getByText(/la réécriture ciblée n'a pris que les paragraphes les plus calqués \(30 non soumis\)/)).toBeInTheDocument();
  });

  it('autres saisons : pas de nouvelle rédaction, c\'est dit', () => {
    avec({ constatBudget: budget([{ quoi: 'reprise_exclusion', motif: 'plafond', resteUsd: 0, besoinUsd: 0.17 }]) });
    expect(screen.getByText(/pas de nouvelle rédaction pour les passages sur d'autres saisons/)).toBeInTheDocument();
  });

  it('le plafond n\'a rien empêché, ou l\'article n\'est pas sous plafond : aucune ligne', () => {
    avec({ constatBudget: budget([]), phrasesLongues: [{ mots: 30 }] });
    expect(screen.queryByText(/Plafond de coût/)).not.toBeInTheDocument();
    avec({ constatBudget: null, phrasesLongues: [{ mots: 30 }] });
    expect(screen.queryByText(/Plafond de coût/)).not.toBeInTheDocument();
  });

  // La passe n'est pas partie du tout (`tours: 0`) : « malgré … et la passe de
  // réécriture ciblée » serait faux — elle n'a rien tenté.
  it('passe empêchée par le plafond : « peu réécrite » ne lui prête pas un essai', () => {
    avec({
      constatConsigne: {
        cibles: ['corps'], relances: 0,
        apres: { insuffisantes: ['corps'], mesures: { corps: { phrases: 14, reprises: 14, part: 1 } } },
        reecriture: { tours: 0, soumis: 0, appliques: 0, rejets: {}, budget: { arret: true, nonSoumis: 5 } },
      },
      constatBudget: budget([
        { quoi: 'reprise', motif: 'passe_dabord', cibles: ['corps'], resteUsd: 0, besoinUsd: 0.17 },
        { quoi: 'reecriture', motif: 'plafond', arret: true, nonSoumis: 5 },
      ]),
    });
    const ligne = screen.getByText(/Refonte peu réécrite : 14 phrase\(s\) sur 14 \(100 %\)/);
    expect(ligne.textContent).not.toMatch(/passe de réécriture ciblée/);
    expect(screen.getByText(/un tour de réécriture ciblée n'est pas parti \(5 paragraphe\(s\) calqué\(s\) non soumis\)/)).toBeInTheDocument();
  });
});

// ── CE QUE TONTON A COMPRIS DE LA CONSIGNE DE LA LIGNE (15/12/2026) ────────────
// La consigne d'un lot est lue par l'IA et transformée en instructions avant
// l'audit ; le code y ajoute la part de l'audit. Le rédacteur n'a pas saisi ces
// instructions : il doit pouvoir les lire.
describe('la consigne de la ligne, telle que Tonton l\'a lue', () => {
  const PLAN = {
    consigne: 'Enlèves les infos obsolètes et ajoutes un nouveau H2',
    instructions: [
      { type: 'retirer', cible: 'paragraphes', ou: 'tout l\'article', quoi: 'Retirer les mentions datées.', extrait: 'Enlèves les infos obsolètes', passages: [] },
      { type: 'ajouter', cible: 'section', ou: 'avant la FAQ', quoi: 'Ajouter une section H2 sur le coût.', extrait: 'ajoutes un nouveau H2', passages: [] },
    ],
    rapport: { proposees: 2, retenues: 2, rejets: {} },
    audit: { quota: 1, total: 8, actions: [{ priority: 'P1', texte: 'Ajouter un TL;DR après l\'intro' }] },
  };

  it('la consigne, ses instructions numérotées et la part de l\'audit sont affichées', () => {
    avec({ planConsigne: PLAN });
    expect(screen.getByText(/Consigne de la ligne — ce que Tonton en a compris/)).toBeInTheDocument();
    expect(screen.getByText(/« Enlèves les infos obsolètes et ajoutes un nouveau H2 »/)).toBeInTheDocument();
    expect(screen.getByText('[RETIRER — paragraphes] Retirer les mentions datées. (Où : tout l\'article)')).toBeInTheDocument();
    expect(screen.getByText('[AJOUTER — section H2] Ajouter une section H2 sur le coût. (Où : avant la FAQ)')).toBeInTheDocument();
    expect(screen.getByText(/Audit en complément : 1 action\(s\) sur 8 — « Ajouter un TL;DR après l'intro »\./)).toBeInTheDocument();
    expect(screen.getByText(/elles ne doivent rien demander que la consigne ne demande pas/)).toBeInTheDocument();
  });

  it('lecture en échec : dit, avec le motif — la consigne est partie telle quelle', () => {
    avec({ planConsigne: { consigne: PLAN.consigne, instructions: [], rapport: { proposees: 0, retenues: 0, rejets: {}, echec: 'appel en échec (529)' }, audit: null } });
    expect(screen.getByText(/Consigne de la ligne — ce que Tonton en a compris/)).toBeInTheDocument();
    expect(screen.getByText(/n'a rien rendu d'exploitable\s+\(appel en échec \(529\)\)\s*:\s+la consigne est partie telle quelle à la rédaction/)).toBeInTheDocument();
    expect(screen.queryByText(/Audit en complément/)).not.toBeInTheDocument();
  });

  it('aucune action d\'audit retenue : c\'est dit, sans liste vide', () => {
    avec({ planConsigne: { ...PLAN, audit: { quota: 1, total: 2, actions: [] } } });
    expect(screen.getByText(/Audit en complément : 0 action\(s\) sur 2\./)).toBeInTheDocument();
  });

  it('article sans consigne de ligne (écran interactif, lot sans consigne, article ancien) : aucun bloc', () => {
    avec({});
    expect(screen.queryByText(/Consigne de la ligne/)).not.toBeInTheDocument();
    avec({ planConsigne: null });
    expect(screen.queryByText(/Consigne de la ligne/)).not.toBeInTheDocument();
    avec({ planConsigne: { instructions: [] } });          // forme inattendue : pas de texte de consigne
    expect(screen.queryByText(/Consigne de la ligne/)).not.toBeInTheDocument();
  });

  it('le bloc n\'empêche pas les constats sur le texte produit', () => {
    avec({ planConsigne: PLAN, phrasesLongues: [{ mots: 25 }] });
    expect(screen.getByText(/Consigne de la ligne/)).toBeInTheDocument();
    expect(screen.getByText(/1 phrase\(s\) de plus de/)).toBeInTheDocument();
  });
});
