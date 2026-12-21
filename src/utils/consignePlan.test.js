/* eslint-env jest */
// LA CONSIGNE EST LUE AVANT L'AUDIT, PUIS MÉLANGÉE À LUI (15/12/2026).
// Décision d'Andrianina : « faire une analyse / compréhension de la consigne en
// lisant l'article donné, et ensuite générer des instructions bien claires avant
// même de faire l'audit. Ensuite mixer l'instruction et l'audit (70 % instruction
// et 30 % audit) avant la génération » — « 3 actions de l'audit pour 7 instructions ».
import {
  articleEnTexte, promptLecture, lireInstructions, ciblesDuPlan, blocInstructions, ligneInstruction,
  quotaAudit, melangerAudit, texteAction, horsPortee,
  MAX_INSTRUCTIONS, MAX_CARS_ARTICLE, SEUIL_EXTRAIT, TYPES, CIBLES_PLAN, MOTIFS_LECTURE,
} from './consignePlan';
import { CIBLE_AJOUT, rappelConsigne } from './consigneCibles';

// La consigne mesurée en production (fosseseptique, MAJ ciblée) : aucun H2 ajouté,
// 7 titres réécrits sans demande — elle était lue par mots-clés, et mal.
const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
const ARTICLE = `<h1>Comment dissimuler une fosse septique</h1>
<p>Votre jardin respire la tranquillité, jusqu'à ce qu'un couvercle gris s'impose.</p>
<h2>Pourquoi créer un massif pour cacher la fosse septique ?</h2>
<p>Un massif végétal masque le couvercle. Les normes 2026 imposent un accès libre.</p>
<ul><li>Des vivaces peu exigeantes</li><li>Des graminées</li></ul>
<h2>Une bonne accessibilité pour l'entretien technique</h2>
<p>La vidange a lieu tous les quatre ans. Un tarif de 150 euros était constaté en 2021.</p>
<figure class="wp-block-table"><table><tr><td>Solution</td><td>Coût</td></tr><tr><td>Massif</td><td>—</td></tr></table></figure>
<figure><img src="a.jpg" alt=""><figcaption>Un massif en été</figcaption></figure>
<blockquote><p>« Un regard doit rester visible », rappelle le SPANC.</p></blockquote>
<h2>Foire aux questions</h2>
<details><summary>Peut-on planter un arbre ?</summary><p>Non, ses racines abîment la cuve.</p></details>`;

const I_RETIRER = {
  extrait: 'Enlèves les infos obsolètes', type: 'retirer', cible: 'paragraphes', ou: 'tout l\'article',
  quoi: 'Retirer les mentions datées qui ne sont plus vérifiables.', passages: ['Les normes 2026 imposent un accès libre', 'Un tarif de 150 euros était constaté en 2021'],
};
const I_AJOUTER = {
  extrait: 'ajoutes un nouveau H2', type: 'ajouter', cible: 'section',
  ou: 'après la section "Une bonne accessibilité pour l\'entretien technique"',
  quoi: 'Ajouter une section H2 sur le coût d\'un aménagement pour cacher la fosse, sujet absent de l\'article.', passages: [],
};
const lire = (instructions) => lireInstructions({ instructions }, { consigne: CONSIGNE, sourceHtml: ARTICLE });

describe('articleEnTexte — ce que la lecture voit de l\'article', () => {
  const texte = articleEnTexte(ARTICLE);

  test('titres et paragraphes, dans l\'ordre, sans une seule balise', () => {
    expect(texte).toContain('# Comment dissimuler une fosse septique');
    expect(texte).toContain('## Pourquoi créer un massif pour cacher la fosse septique ?');
    expect(texte).toContain('Un massif végétal masque le couvercle.');
    expect(texte).toContain('- Des vivaces peu exigeantes');
    expect(texte).not.toMatch(/<[a-z/]/i);
    expect(texte.indexOf('## Pourquoi')).toBeLessThan(texte.indexOf('## Une bonne accessibilité'));
  });

  test('tableau et image sont SIGNALÉS, pas reproduits ; la légende n\'est pas de la prose', () => {
    expect(texte).toContain('[TABLEAU — 2 ligne(s)]');
    expect(texte).toContain('[IMAGE OU VIDÉO]');
    expect(texte).not.toContain('Solution');
    expect(texte).not.toContain('Un massif en été');
  });

  test('une citation est lue une seule fois, avec son conteneur', () => {
    expect(texte).toContain('> « Un regard doit rester visible », rappelle le SPANC.');
    expect(texte.match(/Un regard doit rester visible/g)).toHaveLength(1);
  });

  test('une FAQ en accordéon garde ses questions, chacune suivie de sa réponse', () => {
    expect(texte).toContain('? Peut-on planter un arbre ?\nNon, ses racines abîment la cuve.');
  });

  test('un article très long est borné, et c\'est dit', () => {
    const long = `<h2>Titre</h2>${'<p>Une phrase de remplissage assez longue pour peser.</p>'.repeat(1200)}`;
    const t = articleEnTexte(long);
    expect(t.length).toBeLessThan(MAX_CARS_ARTICLE + 60);
    expect(t).toMatch(/\[… suite de l'article non montrée\]$/);
  });

  test('rien à lire : chaîne vide', () => {
    expect(articleEnTexte('')).toBe('');
    expect(articleEnTexte(undefined)).toBe('');
  });
});

describe('promptLecture — le message de la lecture', () => {
  const p = promptLecture({ consigne: CONSIGNE, sourceHtml: ARTICLE, motCle: 'cacher fosse septique jardin', dateFr: '15 décembre 2026' });

  test('il porte la consigne mot pour mot, le mot-clé, la date et l\'article en texte', () => {
    expect(p).toContain(CONSIGNE);
    expect(p).toContain('cacher fosse septique jardin');
    expect(p).toMatch(/^Nous sommes le 15 décembre 2026\./);
    expect(p).toContain('## Une bonne accessibilité pour l\'entretien technique');
    expect(p).not.toMatch(/<h2|<p>/);
  });

  test('une instruction par demande, et AUCUNE demande ajoutée', () => {
    expect(p).toMatch(/Une instruction par DEMANDE de la consigne — une demande par verbe/);
    expect(p).toMatch(/tu n'ajoutes AUCUNE demande que\s+la consigne ne contient pas/);
    expect(p).toMatch(/"extrait" : les mots de la consigne dont elle vient, recopiés TELS QUELS/);
  });

  test('il interdit de rédiger, d\'avancer un fait et d\'inventer une personne', () => {
    expect(p).toMatch(/Tu n'écris PAS le nouveau texte/);
    expect(p).toMatch(/Tu n'avances AUCUN fait, chiffre, date ou nom/);
    expect(p).toMatch(/Tu n'inventes aucune personne/);
  });

  test('les types et les cibles annoncés sont ceux que le code accepte', () => {
    TYPES.forEach((t) => expect(p).toContain(`"${t}"`));
    CIBLES_PLAN.forEach((c) => expect(p).toContain(`"${c}"`));
    expect(p).toContain(`${MAX_INSTRUCTIONS} instructions au plus`);
  });

  test('sans consigne ou sans article : aucun message, donc aucun appel', () => {
    expect(promptLecture({ consigne: '', sourceHtml: ARTICLE })).toBe('');
    expect(promptLecture({ consigne: '   ', sourceHtml: ARTICLE })).toBe('');
    expect(promptLecture({ consigne: CONSIGNE, sourceHtml: '' })).toBe('');
  });

  test('sans date ni mot-clé, le message tient quand même', () => {
    const nu = promptLecture({ consigne: CONSIGNE, sourceHtml: ARTICLE });
    expect(nu).toMatch(/^## CONSIGNE DU RÉDACTEUR/);
    expect(nu).toContain('(non précisé)');
  });
});

describe('lireInstructions — la réponse du modèle, vérifiée par le code', () => {
  test('le cas réel : deux demandes, deux instructions typées', () => {
    const { instructions, rejets, proposees } = lire([I_RETIRER, I_AJOUTER]);
    expect(proposees).toBe(2);
    expect(rejets).toEqual({});
    expect(instructions).toEqual([I_RETIRER, I_AJOUTER].map((i) => ({
      type: i.type, cible: i.cible, ou: i.ou, quoi: i.quoi, extrait: i.extrait, passages: i.passages,
    })));
  });

  test('HORS CONSIGNE : une demande que le rédacteur n\'a pas écrite ne part pas', () => {
    const inventee = { ...I_AJOUTER, extrait: 'Ajouter un tableau comparatif des prix', quoi: 'Ajouter un tableau des prix.' };
    const sansExtrait = { ...I_AJOUTER, extrait: '', quoi: 'Réécrire l\'introduction.' };
    const { instructions, rejets } = lire([I_RETIRER, inventee, sansExtrait]);
    expect(instructions.map((i) => i.quoi)).toEqual([I_RETIRER.quoi]);
    expect(rejets).toEqual({ hors_consigne: 2 });
    expect(MOTIFS_LECTURE.hors_consigne).toMatch(/consigne/);
  });

  test('une faute corrigée au passage (« Enlèves » → « Enlève ») reste une demande du rédacteur', () => {
    const { instructions } = lire([{ ...I_RETIRER, extrait: 'Enlève les infos obsolètes' }]);
    expect(instructions).toHaveLength(1);
    expect(SEUIL_EXTRAIT).toBeGreaterThan(0.5);
  });

  test('accents, casse et ponctuation de l\'extrait sont indifférents', () => {
    expect(lire([{ ...I_AJOUTER, extrait: 'AJOUTES UN NOUVEAU H2 !' }]).instructions).toHaveLength(1);
  });

  test('un passage cité qui ne figure PAS dans l\'article est retiré ; l\'instruction reste', () => {
    const { instructions } = lire([{ ...I_RETIRER, passages: ['Les normes 2026 imposent un accès libre', 'Un prix de 300 euros en 2019', '', 42] }]);
    expect(instructions[0].passages).toEqual(['Les normes 2026 imposent un accès libre']);
  });

  test('type ou cible inconnus : « autre », jamais une valeur libre', () => {
    const { instructions } = lire([{ ...I_AJOUTER, type: 'Supprimer tout', cible: 'constructor' }]);
    expect(instructions[0].type).toBe('autre');
    expect(instructions[0].cible).toBe('autre');
  });

  test('casse et espaces du type et de la cible sont tolérés', () => {
    const { instructions } = lire([{ ...I_AJOUTER, type: ' Ajouter ', cible: 'SECTION' }]);
    expect(instructions[0]).toMatchObject({ type: 'ajouter', cible: 'section' });
  });

  test('aucune balise ne passe : le texte est nu, borné, sur une ligne', () => {
    const { instructions } = lire([{ ...I_AJOUTER, quoi: 'Ajouter <strong>une section</strong>\n  sur le <a href="x">coût</a>.', ou: '<em>à la fin</em>' }]);
    expect(instructions[0].quoi).toBe('Ajouter une section sur le coût .');
    expect(instructions[0].ou).toBe('à la fin');
    const long = lire([{ ...I_AJOUTER, quoi: 'Ajouter une section. '.repeat(100) }]).instructions[0];
    expect(long.quoi.length).toBeLessThanOrEqual(400);
  });

  test('instruction sans texte, doublon : refusés et comptés', () => {
    const { instructions, rejets } = lire([I_AJOUTER, { ...I_AJOUTER }, { ...I_RETIRER, quoi: '   ' }, null, 'texte']);
    expect(instructions).toHaveLength(1);
    expect(rejets).toEqual({ doublon: 1, vide: 1 });
  });

  test(`jamais plus de ${MAX_INSTRUCTIONS} instructions`, () => {
    const beaucoup = Array.from({ length: 15 }, (_, i) => ({ ...I_AJOUTER, quoi: `Ajouter la section numéro ${i + 1}.` }));
    expect(lire(beaucoup).instructions).toHaveLength(MAX_INSTRUCTIONS);
  });

  test('le tableau nu est accepté ; une réponse illisible rend une liste vide, sans lever', () => {
    expect(lireInstructions([I_AJOUTER], { consigne: CONSIGNE, sourceHtml: ARTICLE }).instructions).toHaveLength(1);
    [null, undefined, 'texte', 42, {}, { instructions: 'non' }].forEach((brut) => {
      expect(lireInstructions(brut, { consigne: CONSIGNE, sourceHtml: ARTICLE })).toEqual({ instructions: [], rejets: {}, proposees: 0 });
    });
  });
});

describe('ciblesDuPlan — ce que le code vérifiera après la rédaction', () => {
  test('« ajoutes un nouveau H2 » est un AJOUT — jamais « changer les titres »', () => {
    expect(ciblesDuPlan([I_RETIRER, I_AJOUTER])).toEqual([CIBLE_AJOUT]);
    expect(ciblesDuPlan([{ type: 'ajouter', cible: 'titres_h2' }])).toEqual([CIBLE_AJOUT]);
  });

  test('changer les titres, le chapô, l\'introduction : les trois cibles mesurées, dans l\'ordre habituel', () => {
    expect(ciblesDuPlan([
      { type: 'changer', cible: 'introduction' }, { type: 'changer', cible: 'titres_h2' }, { type: 'changer', cible: 'chapo' },
    ])).toEqual(['titres', 'chapo', 'intro']);
  });

  test('ce qui n\'est pas mesurable part au modèle, mais ne pose aucune cible', () => {
    expect(ciblesDuPlan([
      { type: 'changer', cible: 'paragraphes' }, { type: 'ajouter', cible: 'tableau' }, { type: 'retirer', cible: 'titres_h2' },
      { type: 'mettre_a_jour', cible: 'introduction' }, { type: 'autre', cible: 'autre' },
    ])).toEqual([]);
  });

  test('entrée vide ou malformée : aucune cible, sans lever', () => {
    expect(ciblesDuPlan([])).toEqual([]);
    expect(ciblesDuPlan(undefined)).toEqual([]);
    expect(ciblesDuPlan([undefined, {}])).toEqual([]);
  });
});

describe('blocInstructions — les instructions, écrites pour la rédaction', () => {
  test('numérotées, typées, avec le lieu et les passages visés', () => {
    const bloc = blocInstructions(lire([I_RETIRER, I_AJOUTER]).instructions);
    expect(bloc).toMatch(/^1\. \[RETIRER — paragraphes\] Retirer les mentions datées/);
    expect(bloc).toContain('(Où : tout l\'article)');
    expect(bloc).toContain('Passages visés dans l\'article : « Les normes 2026 imposent un accès libre » ; « Un tarif de 150 euros était constaté en 2021 »');
    expect(bloc).toMatch(/\n2\. \[AJOUTER — section H2\] Ajouter une section H2 sur le coût/);
  });

  test('une cible « autre » ne laisse pas de tiret orphelin ; sans lieu, pas de parenthèse', () => {
    expect(ligneInstruction({ type: 'autre', cible: 'autre', quoi: 'Soigner le ton.', ou: '' })).toBe('[FAIRE] Soigner le ton.');
    expect(ligneInstruction({ type: 'mettre_a_jour', cible: 'tableau', quoi: 'Actualiser les prix.' })).toBe('[METTRE À JOUR — tableau] Actualiser les prix.');
  });

  test('sans instruction : chaîne vide', () => {
    expect(blocInstructions([])).toBe('');
    expect(blocInstructions(undefined)).toBe('');
    expect(blocInstructions([null, { quoi: '' }])).toBe('');
  });

  test('dans le bloc de fin de message : sous la consigne, qui reste l\'autorité', () => {
    const r = rappelConsigne(CONSIGNE, 'ciblee', blocInstructions(lire([I_RETIRER, I_AJOUTER]).instructions));
    expect(r.indexOf(CONSIGNE)).toBeLessThan(r.indexOf('1. [RETIRER'));
    expect(r).toMatch(/les instructions numérotées\s+ci-dessous en sont le détail\. Exécute CHACUNE/);
    expect(r).toMatch(/En cas d'écart entre une instruction et la consigne, la consigne l'emporte/);
    expect(r).toMatch(/numéro par\s+numéro/);
    // Le modèle n'a plus à la découper lui-même.
    expect(r).not.toMatch(/Découpe-la en demandes/);
    // Ce qui valait sans instructions vaut toujours.
    expect(r).toMatch(/C'est une MAJ CIBLÉE/);
    expect(r).toMatch(/Seul le verrou des liens passe avant elle/);
  });

  test('sans instructions, le bloc de fin de message est celui d\'avant', () => {
    expect(rappelConsigne(CONSIGNE, 'refonte', '')).toBe(rappelConsigne(CONSIGNE, 'refonte'));
    expect(rappelConsigne(CONSIGNE, 'refonte')).toMatch(/Découpe-la en demandes — une par verbe/);
  });
});

describe('quotaAudit — « 3 actions de l\'audit pour 7 instructions »', () => {
  test('la proportion, arrondie, et au moins une action', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(quotaAudit)).toEqual([1, 1, 1, 2, 2, 3, 3, 3, 4, 4]);
  });

  test('sans instruction : pas de mélange', () => {
    expect(quotaAudit(0)).toBe(0);
  });

  test('la part de l\'audit reste proche de 30 % sur toute la plage', () => {
    [2, 3, 5, 7, 10].forEach((n) => {
      const part = quotaAudit(n) / (n + quotaAudit(n));
      expect(part).toBeGreaterThanOrEqual(0.25);
      expect(part).toBeLessThanOrEqual(0.34);
    });
  });
});

describe('melangerAudit — le mélange, fait par le code', () => {
  // Les actions réelles de l'audit de l'article mesuré (titres seuls).
  const AUDIT = {
    scores: { global: 6 },
    recent_context: { donnees_obsoletes: [{ element: 'normes 2026' }] },
    priority_actions: [
      { priority: 'P1', title: 'Intégrer le mot-clé exact dans titre, H1 et premier paragraphe', detail: 'd1' },
      { priority: 'P1', title: 'Ajouter un TL;DR après l\'intro', detail: 'd2' },
      { priority: 'P1', title: 'Étoffer l\'article à 2500 mots cible', detail: 'd3' },
      { priority: 'P1', title: 'Identifier un auteur expert avec date de publication/MàJ', detail: 'd4' },
      { priority: 'P2', title: 'Corriger le fragment de phrase mal balisé', detail: 'd5' },
      { priority: 'P3', title: 'Ajouter un tableau comparatif des solutions de camouflage', detail: 'd6' },
    ],
  };
  const n = (k) => Array.from({ length: k }, (_, i) => ({ ...I_AJOUTER, quoi: `Instruction ${i + 1}.` }));

  test('2 instructions → 1 action : la première P1 de l\'audit', () => {
    const m = melangerAudit(n(2), AUDIT);
    expect(m.quota).toBe(1);
    expect(m.total).toBe(6);
    expect(m.actions.map((a) => a.title)).toEqual(['Intégrer le mot-clé exact dans titre, H1 et premier paragraphe']);
    expect(m.priorites).toEqual(['P1']);
  });

  test('7 instructions → 3 actions, toutes P1, dans l\'ordre de l\'audit', () => {
    const m = melangerAudit(n(7), AUDIT);
    expect(m.actions.map((a) => a.title)).toEqual([
      'Intégrer le mot-clé exact dans titre, H1 et premier paragraphe', 'Ajouter un TL;DR après l\'intro', 'Étoffer l\'article à 2500 mots cible',
    ]);
  });

  test('RÈGLE 14 : « identifier un auteur expert » ne prend jamais une place du mélange', () => {
    const m = melangerAudit(n(10), AUDIT);               // quota 4 : 3 P1 exécutables, puis la P2
    expect(m.actions.map((a) => a.title)).toEqual([
      'Intégrer le mot-clé exact dans titre, H1 et premier paragraphe', 'Ajouter un TL;DR après l\'intro',
      'Étoffer l\'article à 2500 mots cible', 'Corriger le fragment de phrase mal balisé',
    ]);
    expect(m.priorites).toEqual(['P1', 'P2']);
    const signature = melangerAudit(n(2), { priority_actions: [{ priority: 'P1', title: 'Ajouter un bloc auteur identifiable' }, { priority: 'P1', action: 'Ajouter une signature d\'expert' }] });
    expect(signature.actions).toEqual([]);
  });

  test('P1 avant P2 avant P3, même quand l\'audit les rend dans le désordre', () => {
    const desordre = { priority_actions: [
      { priority: 'P3', title: 'c' }, { priority: 'P2', title: 'b' }, { priority: 'P1', title: 'a' }, { priority: 'P1', title: 'a2' },
    ] };
    expect(melangerAudit(n(4), desordre).actions.map((a) => a.title)).toEqual(['a', 'a2']);
    // …et rendues dans l'ordre de l'audit : le modèle les lit comme l'audit les a écrites.
    expect(melangerAudit(n(7), desordre).actions.map((a) => a.title)).toEqual(['b', 'a', 'a2']);
  });

  test('l\'audit qui part est une COPIE réduite ; l\'audit d\'origine n\'est pas touché', () => {
    const m = melangerAudit(n(2), AUDIT);
    expect(m.audit.priority_actions).toHaveLength(1);
    expect(m.audit.recent_context).toBe(AUDIT.recent_context);
    expect(m.audit.scores).toBe(AUDIT.scores);
    expect(AUDIT.priority_actions).toHaveLength(6);
    expect(m.audit).not.toBe(AUDIT);
  });

  test('une action sans priorité connue ne part pas : le filtre de l\'audit ne la laisserait pas passer', () => {
    const m = melangerAudit(n(7), { priority_actions: [{ title: 'sans priorité' }, { priority: 'constructor', title: 'piégée' }, null, 'texte', { priority: 'P2', title: 'bonne' }] });
    expect(m.actions.map((a) => a.title)).toEqual(['bonne']);
    expect(m.total).toBe(5);
  });

  test('audit sans action : le mélange existe, avec zéro action', () => {
    const m = melangerAudit(n(3), { scores: {} });
    expect(m).toMatchObject({ quota: 1, total: 0, actions: [], priorites: [] });
    expect(m.audit.priority_actions).toEqual([]);
  });

  test('sans instruction, ou sans audit : pas de mélange — le comportement d\'avant s\'applique', () => {
    expect(melangerAudit([], AUDIT)).toBeNull();
    expect(melangerAudit(undefined, AUDIT)).toBeNull();
    expect(melangerAudit(n(2), null)).toBeNull();
  });

  test('texteAction : le titre, sinon l\'action, toujours en texte nu', () => {
    expect(texteAction({ title: 'Ajouter un <b>TL;DR</b>', action: '' })).toBe('Ajouter un TL;DR');
    expect(texteAction({ title: '', action: 'Densifier' })).toBe('Densifier');
    expect(texteAction(null)).toBe('');
  });
});

// ── LES DATES AFFICHÉES PAR LA PAGE NE PRENNENT PLUS UNE PLACE DU MÉLANGE ─────
// Relevé au premier lot en production (17/12/2026, refonte avec consigne) : la
// seule action d'audit retenue était « Afficher les dates de publication et de
// mise à jour ». Ces dates sont posées par le thème du site, hors du contenu :
// la rédaction ne peut rien y faire, et la part de l'audit valait donc zéro.
describe('horsPortee — ce que la rédaction ne peut pas exécuter', () => {
  const titre = (t) => horsPortee({ priority: 'P1', title: t });

  test.each([
    'Afficher les dates de publication et de mise à jour',
    'Ajouter une date de mise à jour visible en haut de l’article',
    'Indiquer la date de dernière mise à jour de l\'article',
    'Date de publication et date de mise à jour non affichées : les rendre visibles',
    'Mentionner la date de modification de la page',
  ])('date de la page à afficher — « %s » : hors de portée', (t) => {
    expect(titre(t)).toBe(true);
  });

  // Motif ÉTROIT : une date qui est un FAIT de l'article reste du contenu.
  test.each([
    'Mettre à jour les dates de sortie des jeux cités',
    'Corriger la date de publication du décret de 2024',
    'Ajouter la date de publication de l’étude ADEME citée',
    'Indiquer la date de mise à jour du barème MaPrimeRénov',
    'Actualiser les prix et les dates',
    'Ajouter un tableau comparatif des modèles 2026',
    'Étendre l\'article à 2500 mots avec 5-6 nouveaux H2',
  ])('contenu de l\'article — « %s » : reste exécutable', (t) => {
    expect(titre(t)).toBe(false);
  });

  test('lu dans le titre OU dans le texte de l\'action ; la règle 14 (auteur, signature) tient toujours', () => {
    expect(horsPortee({ title: 'E-E-A-T', action: 'Afficher les dates de publication et de mise à jour.' })).toBe(true);
    expect(titre('Ajouter un auteur expert identifiable')).toBe(true);
    expect(horsPortee(null)).toBe(false);
    expect(horsPortee({})).toBe(false);
  });

  test('melangerAudit : l\'action sur les dates est sautée, la suivante prend la place', () => {
    const audit = {
      priority_actions: [
        { priority: 'P1', title: 'Afficher les dates de publication et de mise à jour' },
        { priority: 'P1', title: 'Étendre l\'article à 2500 mots avec 5-6 nouveaux H2' },
        { priority: 'P2', title: 'Ajouter un tableau comparatif' },
      ],
    };
    // Trois instructions → une action d'audit : c'était celle des dates.
    const m = melangerAudit([{ quoi: 'a' }, { quoi: 'b' }, { quoi: 'c' }], audit);
    expect(m.quota).toBe(1);
    expect(m.actions.map((a) => a.title)).toEqual(['Étendre l\'article à 2500 mots avec 5-6 nouveaux H2']);
    expect(m.audit.priority_actions).toHaveLength(1);
    // Le total reste celui de l'audit : il est affiché tel quel au rédacteur.
    expect(m.total).toBe(3);
    // L'audit d'origine n'est pas touché.
    expect(audit.priority_actions).toHaveLength(3);
  });
});
