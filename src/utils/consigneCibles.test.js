/* eslint-env jest */
import {
  detecterCibles, mesurerCibles, proximite, repriseConsigne,
  SEUIL_PROXIMITE_PARAGRAPHE, CIBLE_CORPS, SEUIL_PART_PHRASES_REPRISES, SEUIL_PHRASE_REPRISE,
  consigneRefonte, rappelConsigne, CIBLE_AJOUT,
} from './consigneCibles';

describe('detecterCibles — ce que la consigne demande de changer', () => {
  test('la consigne réelle du cas evenement.com', () => {
    expect(detecterCibles('Change les H2 et le châpo et l\'introduction'))
      .toEqual(['titres', 'chapo', 'intro']);
  });

  test('une seule cible nommée = une seule cible contrôlée', () => {
    expect(detecterCibles('Réécris l\'introduction.')).toEqual(['intro']);
    expect(detecterCibles('Nouveau chapeau stp')).toEqual(['chapo']);
    expect(detecterCibles('Modifie les intertitres')).toEqual(['titres']);
  });

  test('une consigne qui ne nomme rien ne déclenche aucun contrôle', () => {
    expect(detecterCibles('Mets à jour les prix 2026 et ajoute la source INSEE.')).toEqual([]);
    expect(detecterCibles('')).toEqual([]);
    expect(detecterCibles(undefined)).toEqual([]);
  });

  test('une cible NIÉE n\'est jamais contrôlée', () => {
    expect(detecterCibles('Garde les H2, change l\'introduction')).toEqual(['intro']);
    expect(detecterCibles('Ne change pas le chapô')).toEqual([]);
    expect(detecterCibles('Conserve les titres mais réécris le chapô et l\'intro'))
      .toEqual(['chapo', 'intro']);
    expect(detecterCibles('Laisse l\'introduction inchangée')).toEqual([]);
  });

  test('« titre SEO » et H1 ne sont pas des H2', () => {
    expect(detecterCibles('Change le titre SEO')).toEqual([]);
    expect(detecterCibles('Reformule le H1')).toEqual([]);
    expect(detecterCibles('Change le titre SEO et les H2')).toEqual(['titres']);
  });

  test('accents et casse sont indifférents', () => {
    expect(detecterCibles('CHANGE LE CHAPÔ')).toEqual(['chapo']);
    expect(detecterCibles('change le chapô')).toEqual(['chapo']);
  });
});

describe('proximite', () => {
  test('identique = 1, rien en commun = 0, apostrophes et accents ignorés', () => {
    expect(proximite('Le chat dort', 'le chat dort')).toBe(1);
    expect(proximite('alpha beta', 'gamma delta')).toBe(0);
    expect(proximite('L’entité française', "L'entite francaise")).toBe(1);
  });
});

const P_CHAPO = 'Fondée en 1976 aux États-Unis et implantée en France via Ticketnet en 1997, la plateforme distribue des millions de places.';
const P_INTRO = 'Acheter une place de concert sur une billetterie en ligne semble d’une simplicité enfantine, mais le parcours reste complexe pour beaucoup.';
const SOURCE = `<p>Suivez EVENEMENT.COM</p><p>${P_CHAPO}</p><p>${P_INTRO}</p>
<h2>Ticketnet, l'entité française</h2><p>a</p>
<h2>Compte et inscription</h2><p>b</p>
<h2>Transférer un billet</h2><p>c</p>
<h2>Sécurité et tarification</h2><p>d</p>
<h2>FAQ</h2><p>e</p>`;

describe('mesurerCibles', () => {
  test('sans cible : rien n\'est mesuré', () => {
    expect(mesurerCibles(SOURCE, SOURCE, []).insuffisantes).toEqual([]);
  });

  test('un article IDENTIQUE à l\'original échoue sur les trois cibles', () => {
    const m = mesurerCibles(SOURCE, SOURCE, ['chapo', 'intro', 'titres']);
    expect(m.insuffisantes).toEqual(['chapo', 'intro', 'titres']);
    expect(m.mesures.chapo).toBe(1);
    expect(m.mesures.titres).toEqual({ eligibles: 4, changes: 0 });
  });

  test('l\'en-tête « Suivez … » (paragraphe court) n\'est pas pris pour le chapô', () => {
    const m = mesurerCibles(SOURCE, SOURCE, ['chapo']);
    expect(m.originaux.chapo).toBe(P_CHAPO);
  });

  test('un article réellement réécrit passe', () => {
    const neuf = `<p>Un clic suffit parfois pour réserver, mais la mécanique derrière reste méconnue des acheteurs et de leurs proches.</p>
<p>Voici comment réserver, transférer et se faire rembourser sans stress ni mauvaise surprise sur la billetterie officielle.</p>
<h2>Qui se cache derrière la billetterie</h2><p>a</p>
<h2>Créer son profil client</h2><p>b</p>
<h2>Passer un billet à un ami</h2><p>c</p>
<h2>Prix dynamiques et protection</h2><p>d</p>
<h2>FAQ</h2><p>e</p>`;
    const m = mesurerCibles(SOURCE, neuf, ['chapo', 'intro', 'titres']);
    expect(m.insuffisantes).toEqual([]);
    expect(m.mesures.titres.changes).toBe(4);
  });

  test('une introduction reformulée à la marge est rejetée', () => {
    const marge = SOURCE.replace('semble d’une simplicité enfantine', 'paraît très simple en apparence');
    const m = mesurerCibles(SOURCE, marge, ['intro']);
    expect(m.mesures.intro).toBeGreaterThan(SEUIL_PROXIMITE_PARAGRAPHE);
    expect(m.insuffisantes).toEqual(['intro']);
  });

  test('FAQ et résumé ne comptent pas parmi les titres à changer', () => {
    const m = mesurerCibles(SOURCE, SOURCE, ['titres']);
    expect(m.originaux.titres).not.toContain('FAQ');
  });

  test('moins de 3 titres éligibles : on ne tranche pas', () => {
    const court = '<p>' + P_CHAPO + '</p><h2>Un</h2><p>x</p><h2>FAQ</h2><p>y</p>';
    expect(mesurerCibles(court, court, ['titres']).insuffisantes).toEqual([]);
  });

  test('chapô/intro introuvables (un seul paragraphe long) : on ne tranche pas', () => {
    const un = `<p>${P_CHAPO}</p><h2>A</h2><p>x</p>`;
    expect(mesurerCibles(un, un, ['chapo', 'intro']).insuffisantes).toEqual(['chapo']);
  });

  test('le score baisse quand l\'article s\'éloigne de l\'original', () => {
    let i = 0;
    const neuf = SOURCE.replace(/<h2>[^<]*<\/h2>/g, () => `<h2>Rubrique inédite numéro ${i += 1}</h2>`);
    expect(mesurerCibles(SOURCE, neuf, ['titres']).score)
      .toBeLessThan(mesurerCibles(SOURCE, SOURCE, ['titres']).score);
  });
});

describe('repriseConsigne', () => {
  test('nomme ce qui a échoué et donne le texte d\'origine à ne pas reprendre', () => {
    const m = mesurerCibles(SOURCE, SOURCE, ['intro', 'titres']);
    const r = repriseConsigne(m);
    expect(r).toMatch(/LA CONSIGNE DE L'ÉQUIPE N'A PAS ÉTÉ APPLIQUÉE/);
    expect(r).toMatch(/l'INTRODUCTION : trop proche de l'original \(100 % de mots communs\)/);
    expect(r).toContain(P_INTRO);
    expect(r).toMatch(/les TITRES H2 : seulement 0 titre\(s\) sur 4/);
    expect(r).toContain('Compte et inscription');
    expect(r).not.toMatch(/le CHAPÔ/);   // pas demandé, pas cité
  });
});

// ── UNE REFONTE RÉÉCRIT LE CORPS (15/12/2026) ─────────────────────────────────
// Quatre articles de lot lancés en « Refonte » avec la consigne « change
// l'introduction, les H2 et les paragraphes » sont arrivés en relecture avec
// jusqu'à 94 % de phrases reprises de l'original. Le contrôle des cibles ne
// tournait que pour une MAJ ciblée, et rien ne mesurait le corps.
describe('cible « corps » — une refonte qui recopie est mesurée', () => {
  // Quatorze phrases rédigées, réparties en sections : au-dessus du plancher de 12.
  const PHRASES = [
    'Le chevron en épicéa traité classe 2 reste la pièce de base des charpentes couvertes.',
    'Sa section standard mesure 75 par 63 millimètres pour une longueur de 4 mètres.',
    'Le traitement autoclave protège le bois contre les champignons et les insectes xylophages.',
    'La norme NF DTU 31.1 encadre la mise en œuvre des charpentes en bois massif.',
    'Un entraxe de 60 centimètres convient à la plupart des couvertures en tuiles mécaniques.',
    'Le douglas offre une meilleure tenue naturelle en extérieur que le sapin du Nord.',
    'Les magasins de bricolage vendent surtout des sections courantes en longueur de 3 ou 4 mètres.',
    'Un bois stocké à plat et sous abri conserve sa rectitude jusqu’à la pose.',
    'Le marquage CE atteste que le classement mécanique a été contrôlé en scierie.',
    'Une charpente sous-dimensionnée fléchit sous le poids de la neige et de la couverture.',
    'Les sabots métalliques fixent solidement chaque chevron sur la panne sablière.',
    'La certification PEFC garantit une gestion durable de la forêt d’origine.',
    'Le prix au mètre linéaire varie selon l’essence, la section et le traitement.',
    'Un devis détaillé évite les mauvaises surprises au moment de passer en caisse.',
  ];
  const article = (phrases) => `<p>${phrases.slice(0, 2).join(' ')}</p>`
    + `<h2>Essences</h2><p>${phrases.slice(2, 6).join(' ')}</p>`
    + `<h2>Pose</h2><p>${phrases.slice(6, 10).join(' ')}</p><ul><li>${phrases[10]}</li><li>${phrases[11]}</li></ul>`
    + `<h2>Budget</h2><p>${phrases.slice(12).join(' ')}</p>`;
  const SOURCE_LONGUE = article(PHRASES);
  const NEUVES = [
    'Pour une toiture couverte, l’épicéa de classe 2 s’impose comme le choix le plus courant.',
    'On le trouve le plus souvent en barres de quatre mètres, au format 75 x 63.',
    'Passé en autoclave, il résiste aux moisissures comme aux larves qui creusent le bois.',
    'Sa pose obéit au NF DTU 31.1, le texte de référence du bois massif en charpente.',
    'Sous des tuiles mécaniques, soixante centimètres d’écart entre deux pièces suffisent.',
    'Dehors, mieux vaut du douglas : il vieillit bien sans traitement lourd.',
    'En grande surface, l’offre se limite aux formats que tout le monde achète.',
    'Avant le chantier, rangez les pièces bien à plat, au sec, pour qu’elles restent droites.',
    'Cherchez l’étiquette CE : elle prouve qu’un tri mécanique a eu lieu à la scierie.',
    'Trop fine, une pièce plie dès que la neige s’ajoute au poids des tuiles.',
    'Sur la sablière, un sabot en acier tient chaque pièce bien mieux qu’un simple clou.',
    'Le logo PEFC signale un bois issu d’une forêt exploitée avec mesure.',
    'Essence, section, traitement : trois critères qui font bouger le tarif au mètre.',
    'Demandez un chiffrage ligne par ligne avant de charger le chariot.',
  ];
  const REECRITE = article(NEUVES);

  test('un article rendu TEL QUEL échoue : 100 % de phrases reprises', () => {
    const m = mesurerCibles(SOURCE_LONGUE, SOURCE_LONGUE, [CIBLE_CORPS]);
    expect(m.mesures.corps).toEqual({ phrases: 14, reprises: 14, part: 1 });
    expect(m.insuffisantes).toEqual([CIBLE_CORPS]);
  });

  test('un article réellement réécrit passe : aucune phrase reprise', () => {
    const m = mesurerCibles(SOURCE_LONGUE, REECRITE, [CIBLE_CORPS]);
    expect(m.mesures.corps).toEqual({ phrases: 14, reprises: 0, part: 0 });
    expect(m.insuffisantes).toEqual([]);
  });

  test('une phrase retouchée d\'un seul mot compte comme reprise', () => {
    // Le cas réel : « …des pollutions sanitaires » devenu « …des risques sanitaires ».
    const retouche = SOURCE_LONGUE.replace('fixent solidement chaque chevron', 'maintiennent solidement chaque chevron');
    expect(mesurerCibles(SOURCE_LONGUE, retouche, [CIBLE_CORPS]).mesures.corps.reprises).toBe(14);
  });

  test('le seuil : un quart de phrases reprises passe, au-delà c\'est rejeté', () => {
    // 3 sur 14 (21 %) : sous le seuil. 5 sur 14 (36 %) : au-dessus.
    const trois = article([...PHRASES.slice(0, 3), ...NEUVES.slice(3)]);
    const cinq = article([...PHRASES.slice(0, 5), ...NEUVES.slice(5)]);
    const mTrois = mesurerCibles(SOURCE_LONGUE, trois, [CIBLE_CORPS]);
    const mCinq = mesurerCibles(SOURCE_LONGUE, cinq, [CIBLE_CORPS]);
    expect(mTrois.mesures.corps.part).toBeLessThanOrEqual(SEUIL_PART_PHRASES_REPRISES);
    expect(mTrois.insuffisantes).toEqual([]);
    expect(mCinq.mesures.corps.part).toBeGreaterThan(SEUIL_PART_PHRASES_REPRISES);
    expect(mCinq.insuffisantes).toEqual([CIBLE_CORPS]);
  });

  test('des sections NEUVES ajoutées à un article recopié ne le sauvent pas', () => {
    // La part se calcule sur le NOUVEAU texte : 14 reprises sur 20 phrases = 70 %.
    const gonfle = `${SOURCE_LONGUE}<h2>Nouveau</h2><p>${NEUVES.slice(0, 6).join(' ')}</p>`;
    const m = mesurerCibles(SOURCE_LONGUE, gonfle, [CIBLE_CORPS]);
    expect(m.mesures.corps).toEqual({ phrases: 20, reprises: 14, part: 0.7 });
    expect(m.insuffisantes).toEqual([CIBLE_CORPS]);
  });

  test('tableau, FAQ en accordéon, citation et légende ne sont pas de la prose recopiée', () => {
    const horsProse = `<table><tr><td>${PHRASES[0]}</td></tr></table>`
      + `<details><summary>Question</summary><p>${PHRASES[1]}</p></details>`
      + `<blockquote><p>${PHRASES[2]}</p></blockquote>`
      + `<figure><img src="a.jpg" alt=""><figcaption><p>${PHRASES[3]}</p></figcaption></figure>`;
    const m = mesurerCibles(SOURCE_LONGUE, `${REECRITE}${horsProse}`, [CIBLE_CORPS]);
    expect(m.mesures.corps).toEqual({ phrases: 14, reprises: 0, part: 0 });
  });

  test('un renvoi fait de son ancre n\'est pas de la prose : la règle 9 impose de le reproduire', () => {
    // Encart « À lire aussi » et sommaire : repris tels quels, et c'est voulu.
    const renvois = '<p>À lire aussi : <a href="/prix">prix du mètre cube de bois de charpente</a>.</p>'
      + '<ul><li><a href="#essences">Les essences de bois disponibles en magasin de bricolage</a></li></ul>';
    const m = mesurerCibles(`${SOURCE_LONGUE}${renvois}`, `${REECRITE}${renvois}`, [CIBLE_CORPS]);
    expect(m.mesures.corps).toEqual({ phrases: 14, reprises: 0, part: 0 });
  });

  test('une phrase qui porte un lien parmi d\'autres mots reste de la prose', () => {
    const avecLien = SOURCE_LONGUE.replace('le classement mécanique', '<a href="/classement">le classement mécanique</a>');
    const m = mesurerCibles(avecLien, avecLien, [CIBLE_CORPS]);
    expect(m.mesures.corps).toEqual({ phrases: 14, reprises: 14, part: 1 });
  });

  test('des propos rapportés entre guillemets ne sont jamais comptés', () => {
    // Sans cette exception, la relance pousserait le modèle à déformer une citation.
    const propos = '<p>Le charpentier résume : « Un bois mal séché finit toujours par travailler une fois posé sous la couverture ».</p>';
    const m = mesurerCibles(`${SOURCE_LONGUE}${propos}`, `${REECRITE}${propos}`, [CIBLE_CORPS]);
    expect(m.mesures.corps).toEqual({ phrases: 14, reprises: 0, part: 0 });
  });

  test('un point décimal ne coupe pas la phrase (« NF DTU 31.1 »)', () => {
    const m = mesurerCibles(SOURCE_LONGUE, SOURCE_LONGUE, [CIBLE_CORPS]);
    expect(m.originaux.corps.map((e) => e.avant).join('\n')).not.toMatch(/31\.$/m);
    expect(m.mesures.corps.phrases).toBe(14);   // 14 phrases, pas 15
  });

  test('article trop court pour conclure : on ne tranche pas', () => {
    const court = `<p>${PHRASES.slice(0, 5).join(' ')}</p>`;
    const m = mesurerCibles(court, court, [CIBLE_CORPS]);
    expect(m.mesures.corps).toBeUndefined();
    expect(m.insuffisantes).toEqual([]);
  });

  test('sans la cible, le corps n\'est jamais mesuré (une MAJ ciblée garde son texte)', () => {
    const m = mesurerCibles(SOURCE_LONGUE, SOURCE_LONGUE, ['titres']);
    expect(m.mesures.corps).toBeUndefined();
    expect(m.insuffisantes).not.toContain(CIBLE_CORPS);
  });

  test('la consigne ne pose JAMAIS la cible « corps » : c\'est l\'ampleur qui la pose', () => {
    // La consigne réelle des quatre articles. « les paragraphes » n'y est pas lu
    // comme une cible : sur une MAJ ciblée, « ajoute un paragraphe » ferait sinon
    // réécrire tout l'article.
    expect(detecterCibles('Changes l\'introduction, les H2 et les paragraphes')).toEqual(['titres', 'intro']);
    expect(detecterCibles('Ajoute un paragraphe sur les aides')).not.toContain(CIBLE_CORPS);
  });

  // ── LE CALQUE PHRASE À PHRASE (15/12/2026) ──────────────────────────────────
  // Premier lot relancé après le correctif : la relance disait « ni telle quelle
  // ni à un ou deux mots près », le modèle a changé TROIS mots par phrase. Le
  // compteur (seuil 0,80) annonçait 13 % de phrases reprises ; 70 % restaient
  // alignables une à une sur l'original, et le rédacteur n'a vu aucune refonte.
  describe('le calque : la même phrase, quelques synonymes', () => {
    // Trois mots changés sur une quinzaine : sous l'ancien seuil, au-dessus du nouveau.
    const calquer = (ph) => ph.split(' ')
      .map((mot, i) => (i === 2 ? 'vraiment' : i === 5 ? 'souvent' : i === 8 ? 'ainsi' : mot)).join(' ');
    const CALQUE = article(PHRASES.map(calquer));

    test('la paire relevée en production est bien un calque, pas une copie', () => {
      const avant = 'La ferme absorbe les charges et les transmet aux murs porteurs.';
      const apres = 'La ferme encaisse les charges puis les transmet aux murs porteurs.';
      const p = proximite(avant, apres);
      expect(p).toBeLessThan(0.8);                              // invisible à l'ancien seuil
      expect(p).toBeGreaterThanOrEqual(SEUIL_PHRASE_REPRISE);   // compté par le nouveau
    });

    test('un article où chaque phrase garde sa structure est REJETÉ', () => {
      const m = mesurerCibles(SOURCE_LONGUE, CALQUE, [CIBLE_CORPS]);
      expect(m.mesures.corps).toEqual({ phrases: 14, reprises: 14, part: 1 });
      expect(m.insuffisantes).toEqual([CIBLE_CORPS]);
    });

    test('la relance met la phrase d\'origine en regard de la phrase calquée', () => {
      const r = repriseConsigne(mesurerCibles(SOURCE_LONGUE, CALQUE, [CIBLE_CORPS]));
      expect(r).toContain(`« ${PHRASES[0]} »\n      → « ${calquer(PHRASES[0])} »`);
      expect(r).toMatch(/recopiées ou\s+calquées sur l'article d'origine/);
    });

    test('une vraie réécriture reste acceptée par le seuil resserré', () => {
      expect(mesurerCibles(SOURCE_LONGUE, REECRITE, [CIBLE_CORPS]).mesures.corps.reprises).toBe(0);
    });
  });

  // Le modèle vise exactement le contrôle qu'on lui décrit : la règle écrite dans
  // le prompt doit être celle que le code mesure, chiffres compris.
  describe('consigneRefonte — la règle dite au modèle est celle de la mesure', () => {
    test('elle énonce les deux seuils, et ils sont ceux du code', () => {
      const c = consigneRefonte();
      expect(c).toMatch(/CONTRÔLE DE RÉÉCRITURE/);
      expect(c).toMatch(/partage la MOITIÉ de ses mots/);
      expect(c).toMatch(/Au-delà d'un QUART de phrases recopiées/);
      // Si un seuil change, ce texte doit changer avec lui.
      expect(SEUIL_PHRASE_REPRISE).toBe(0.5);
      expect(SEUIL_PART_PHRASES_REPRISES).toBe(0.25);
    });

    test('elle nomme le contournement constaté : garder la phrase en changeant trois mots', () => {
      expect(consigneRefonte()).toMatch(/garder la phrase en changeant trois mots/);
      expect(consigneRefonte()).not.toMatch(/un ou deux mots près/);
    });

    test('elle dit ce qui se reproduit à l\'identique, et rien d\'autre', () => {
      expect(consigneRefonte()).toMatch(/les liens \(href et texte\s+d'ancre\), les médias, les propos rapportés entre guillemets/);
    });

    test('les passages nommés par la consigne sont annoncés, avec leurs seuils', () => {
      const c = consigneRefonte(['titres', 'intro']);
      expect(c).toMatch(/demande de changer les titres H2, l'introduction/);
      expect(c).toMatch(/moins de 40 % de ses\s+mots/);
      expect(c).toMatch(/6 titres H2 sur dix/);
    });

    test('sans passage nommé : rien n\'est annoncé à leur sujet', () => {
      expect(consigneRefonte()).not.toMatch(/demande de changer/);
      expect(consigneRefonte([CIBLE_CORPS])).not.toMatch(/demande de changer/);
    });
  });

  test('le score départage deux générations : la plus réécrite a le score le plus bas', () => {
    const moitie = article([...PHRASES.slice(0, 7), ...NEUVES.slice(7)]);
    expect(mesurerCibles(SOURCE_LONGUE, moitie, [CIBLE_CORPS]).score)
      .toBeLessThan(mesurerCibles(SOURCE_LONGUE, SOURCE_LONGUE, [CIBLE_CORPS]).score);
  });

  describe('repriseConsigne — le bloc de relance d\'une refonte', () => {
    test('corps seul : le défaut est chiffré, des phrases sont citées, la consigne n\'est pas invoquée', () => {
      const r = repriseConsigne(mesurerCibles(SOURCE_LONGUE, SOURCE_LONGUE, [CIBLE_CORPS]));
      expect(r).toMatch(/LA REFONTE N'A PAS RÉÉCRIT L'ARTICLE/);
      expect(r).toMatch(/14 phrase\(s\) du corps sur 14 \(100 %\)/);
      expect(r).toContain(PHRASES[0]);
      // Ce qui se garde est séparé de ce qui se réécrit : sans cette phrase,
      // « reproduis chaque lien à l'identique » se lit « reproduis sa phrase ».
      expect(r).toMatch(/La phrase qui porte un lien est neuve ; seule son ancre est gardée/);
      expect(r).not.toMatch(/LA CONSIGNE DE L'ÉQUIPE/);
    });

    test('les exemples sont bornés et pris dans tout l\'article, pas seulement au début', () => {
      const m = mesurerCibles(SOURCE_LONGUE, SOURCE_LONGUE, [CIBLE_CORPS]);
      expect(m.originaux.corps.length).toBeLessThanOrEqual(8);
      expect(m.originaux.corps.map((e) => e.apres)).toContain(PHRASES[12]);   // une phrase de la DERNIÈRE section
    });

    test('consigne ET corps : les deux blocs, chacun sous son propre titre', () => {
      const r = repriseConsigne(mesurerCibles(SOURCE_LONGUE, SOURCE_LONGUE, ['titres', CIBLE_CORPS]));
      expect(r).toMatch(/LA CONSIGNE DE L'ÉQUIPE N'A PAS ÉTÉ APPLIQUÉE/);
      expect(r).toMatch(/les TITRES H2 : seulement 0 titre\(s\) sur 3/);
      expect(r).toMatch(/LA REFONTE N'A PAS RÉÉCRIT L'ARTICLE/);
    });

    test('rien d\'insuffisant : aucun bloc', () => {
      expect(repriseConsigne(mesurerCibles(SOURCE_LONGUE, REECRITE, [CIBLE_CORPS]))).toBe('');
    });
  });
});

// ── « AJOUTE UN NOUVEAU H2 » N'EST PAS « CHANGE LES H2 » (15/12/2026) ──────────
// Mesuré en production (fosseseptique, MAJ ciblée, consigne « Enlèves les infos
// obsolètes et ajoutes un nouveau H2 ») : le code a lu « change les titres H2 »,
// a relancé la rédaction pour les réécrire — 7 titres sur 7 réécrits, 65 phrases
// du corps sur 66 modifiées — et aucun H2 n'a été ajouté (8 avant, 8 après).
describe('cible « ajout » — une section à ajouter n\'est pas un titre à changer', () => {
  const REELLE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';

  describe('détection', () => {
    test('la consigne réelle : un ajout, et AUCUN titre à changer', () => {
      expect(detecterCibles(REELLE)).toEqual([CIBLE_AJOUT]);
    });

    test('les formes courantes d\'un ajout de section', () => {
      expect(detecterCibles('Ajoute une section sur les prix')).toEqual([CIBLE_AJOUT]);
      expect(detecterCibles('Ajoute deux H2')).toEqual([CIBLE_AJOUT]);
      expect(detecterCibles('Ajoute de nouvelles sections')).toEqual([CIBLE_AJOUT]);
      expect(detecterCibles('Crée une nouvelle partie sur les aides')).toEqual([CIBLE_AJOUT]);
      expect(detecterCibles('Insère un nouveau titre H2 sur la réglementation')).toEqual([CIBLE_AJOUT]);
      expect(detecterCibles('rajoute d\'autres sections')).toEqual([CIBLE_AJOUT]);
    });

    test('l\'ajout court dans l\'énumération : « un tableau ET un nouveau H2 »', () => {
      expect(detecterCibles('Ajoute un tableau et un nouveau H2')).toEqual([CIBLE_AJOUT]);
      expect(detecterCibles('Ajoute un tableau, une FAQ, un nouveau H2')).toEqual([CIBLE_AJOUT]);
    });

    test('changer ET ajouter : les deux cibles, chacune pour ce qu\'elle est', () => {
      expect(detecterCibles('Change les H2 et ajoute une section sur les prix'))
        .toEqual(['titres', CIBLE_AJOUT]);
      expect(detecterCibles('Ajoute un nouveau H2 et change l\'introduction'))
        .toEqual(['intro', CIBLE_AJOUT]);
      expect(detecterCibles('Garde les H2 et ajoute une section sur les aides'))
        .toEqual([CIBLE_AJOUT]);
    });

    test('un ajout NIÉ n\'est pas demandé', () => {
      expect(detecterCibles('N\'ajoute pas de section')).toEqual([]);
      expect(detecterCibles('Ne crée pas de nouveau H2')).toEqual([]);
    });

    test('« dans les H2 » : les titres sont le LIEU, pas l\'objet — comportement d\'avant, inchangé', () => {
      // Le motif d'ajout est étroit exprès : ici la consigne demande bien de toucher aux titres.
      expect(detecterCibles('Ajoute le mot-clé dans les H2')).toEqual(['titres']);
      expect(detecterCibles('Ajoute la source INSEE.')).toEqual([]);
      expect(detecterCibles('Ajoute une section prix.')).toEqual([CIBLE_AJOUT]);
    });

    test('un changement après l\'ajout met fin à l\'énumération', () => {
      expect(detecterCibles('Ajoute un tableau, change le chapô, les H2')).toEqual(['titres', 'chapo']);
    });

    test('les consignes sans ajout se lisent EXACTEMENT comme avant', () => {
      expect(detecterCibles('Changes l\'introduction, les H2 et les paragraphes')).toEqual(['titres', 'intro']);
      expect(detecterCibles('Change les H2 et le châpo et l\'introduction')).toEqual(['titres', 'chapo', 'intro']);
      expect(detecterCibles('Nouveaux H2 stp')).toEqual(['titres']);
      expect(detecterCibles('Garde les H2, change l\'introduction')).toEqual(['intro']);
      expect(detecterCibles('Mets à jour les prix 2026 et ajoute la source INSEE.')).toEqual([]);
    });
  });

  describe('mesure — l\'article compte-t-il un titre H2 de plus ?', () => {
    test('même nombre de sections : l\'ajout manque', () => {
      const m = mesurerCibles(SOURCE, SOURCE, [CIBLE_AJOUT]);
      expect(m.mesures.ajout).toEqual({ avant: 4, apres: 4 });
      expect(m.insuffisantes).toEqual([CIBLE_AJOUT]);
      expect(m.score).toBe(1);
    });

    test('le cas mesuré : tous les titres RENOMMÉS, aucun ajouté — l\'ajout manque toujours', () => {
      let i = 0;
      const renomme = SOURCE.replace(/<h2>(?!FAQ)[^<]*<\/h2>/g, () => `<h2>Rubrique inédite numéro ${i += 1}</h2>`);
      const m = mesurerCibles(SOURCE, renomme, [CIBLE_AJOUT]);
      expect(m.mesures.ajout).toEqual({ avant: 4, apres: 4 });
      expect(m.insuffisantes).toEqual([CIBLE_AJOUT]);
    });

    test('une section de plus : l\'ajout est là', () => {
      const plus = SOURCE.replace('<h2>FAQ</h2>', '<h2>Les aides disponibles</h2><p>z</p><h2>FAQ</h2>');
      const m = mesurerCibles(SOURCE, plus, [CIBLE_AJOUT]);
      expect(m.mesures.ajout).toEqual({ avant: 4, apres: 5 });
      expect(m.insuffisantes).toEqual([]);
      expect(m.score).toBe(0);
    });

    test('une FAQ ou un résumé ajoutés ne sont PAS la section demandée', () => {
      const sansFaq = SOURCE.replace('<h2>FAQ</h2><p>e</p>', '');
      const avecFaq = `${sansFaq}<h2>Foire aux questions</h2><p>e</p><h2>En bref</h2><p>f</p><h2>À retenir</h2><p>g</p>`;
      const m = mesurerCibles(sansFaq, avecFaq, [CIBLE_AJOUT]);
      expect(m.mesures.ajout).toEqual({ avant: 4, apres: 4 });
      expect(m.insuffisantes).toEqual([CIBLE_AJOUT]);
    });

    test('sans la cible, le nombre de sections n\'est jamais jugé', () => {
      const m = mesurerCibles(SOURCE, SOURCE, ['titres']);
      expect(m.mesures.ajout).toBeUndefined();
      expect(m.insuffisantes).toEqual(['titres']);
    });

    test('le score départage : la génération qui porte la section l\'emporte', () => {
      const plus = SOURCE.replace('<h2>FAQ</h2>', '<h2>Les aides disponibles</h2><p>z</p><h2>FAQ</h2>');
      expect(mesurerCibles(SOURCE, plus, [CIBLE_AJOUT]).score)
        .toBeLessThan(mesurerCibles(SOURCE, SOURCE, [CIBLE_AJOUT]).score);
    });
  });

  describe('reprise — demander l\'ajout sans faire réécrire le reste', () => {
    test('le bloc chiffre le manque, liste les titres d\'origine et demande une section NEUVE', () => {
      const r = repriseConsigne(mesurerCibles(SOURCE, SOURCE, [CIBLE_AJOUT]));
      expect(r).toMatch(/LA SECTION DEMANDÉE PAR LA CONSIGNE N'A PAS ÉTÉ AJOUTÉE/);
      expect(r).toMatch(/en compte 4 contre 4 à l'origine/);
      expect(r).toMatch(/AJOUTE une section H2 NEUVE/);
      expect(r).toContain('Compte et inscription');
      expect(r).not.toContain('« FAQ »');
      expect(r).toMatch(/elle n'en\s+remplace aucune/);
    });

    test('il ne dit JAMAIS « réécris » : c\'est cette relance qui avait fait réécrire tous les titres', () => {
      const r = repriseConsigne(mesurerCibles(SOURCE, SOURCE, [CIBLE_AJOUT]));
      expect(r).not.toMatch(/RÉÉCRIS POUR DE BON/);
      expect(r).not.toMatch(/LA CONSIGNE DE L'ÉQUIPE N'A PAS ÉTÉ APPLIQUÉE/);
      expect(r).not.toMatch(/à ne PAS reprendre/);
      expect(r).not.toMatch(/nouvel angle/);
    });

    test('titres à changer ET section à ajouter : deux blocs distincts', () => {
      const r = repriseConsigne(mesurerCibles(SOURCE, SOURCE, ['titres', CIBLE_AJOUT]));
      expect(r).toMatch(/les TITRES H2 : seulement 0 titre\(s\) sur 4/);
      expect(r).toMatch(/LA SECTION DEMANDÉE PAR LA CONSIGNE N'A PAS ÉTÉ AJOUTÉE/);
      // Aucune ligne de la liste « à réécrire » ne parle de l'ajout.
      expect(r).not.toMatch(/undefined|NaN/);
    });

    test('sans ajout en défaut, la reprise est celle d\'avant, à l\'identique', () => {
      const m = mesurerCibles(SOURCE, SOURCE, ['intro', 'titres']);
      expect(repriseConsigne(m)).not.toMatch(/SECTION DEMANDÉE/);
    });
  });
});

// ── LA CONSIGNE EST RELUE À LA FIN DU MESSAGE (15/12/2026) ─────────────────────
// Elle n'était écrite qu'à la fin du prompt système, loin au-dessus de l'article,
// de l'audit et des sources. Retour de l'équipe : « la consigne ne pèse pas
// lourd », en MAJ ciblée comme en refonte.
describe('rappelConsigne — le bloc de fin de message', () => {
  const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';

  test('le texte de la consigne y figure mot pour mot', () => {
    expect(rappelConsigne(CONSIGNE, 'ciblee')).toContain(CONSIGNE);
    expect(rappelConsigne(`  ${CONSIGNE}  `, 'ciblee')).toContain(`\n${CONSIGNE}\n`);
  });

  test('chaque demande est à exécuter, et un ajout n\'est pas un renommage', () => {
    const r = rappelConsigne(CONSIGNE, 'ciblee');
    expect(r).toMatch(/À EXÉCUTER DEMANDE PAR DEMANDE/);
    expect(r).toMatch(/exécute CHACUNE/);
    expect(r).toMatch(/AJOUTER[^\n]*: l'élément est NEUF/);
    expect(r).toMatch(/Renommer ou réécrire un élément\s+existant n'est pas un ajout/);
    expect(r).toMatch(/CHANGER, RÉÉCRIRE/);
    expect(r).toMatch(/RETIRER, ENLEVER/);
  });

  test('MAJ ciblée : le reste garde son texte, titres compris', () => {
    const r = rappelConsigne(CONSIGNE, 'ciblee');
    expect(r).toMatch(/C'est une MAJ CIBLÉE/);
    expect(r).toMatch(/texte d'origine reste tel quel — titres compris/);
    expect(r).not.toMatch(/C'est une REFONTE/);
  });

  test('refonte : la consigne s\'ajoute à la réécriture complète, elle ne la limite pas', () => {
    const r = rappelConsigne('Change l\'introduction et les H2', 'refonte');
    expect(r).toMatch(/C'est une REFONTE : la consigne S'AJOUTE à la réécriture complète/);
    expect(r).toMatch(/ne la limite pas aux passages qu'elle nomme/);
    expect(r).not.toMatch(/MAJ CIBLÉE/);
  });

  test('restructuration, ou ampleur inconnue : jamais de phrase de portée fausse', () => {
    expect(rappelConsigne(CONSIGNE, 'restructuration')).toMatch(/C'est une RESTRUCTURATION/);
    const inconnue = rappelConsigne(CONSIGNE, 'constructor');
    expect(inconnue).toContain(CONSIGNE);
    expect(inconnue).not.toMatch(/C'est une /);
    // `{…}['constructor']` rendrait une fonction, écrite telle quelle dans le prompt.
    expect(inconnue).not.toMatch(/function|native code/);
  });

  test('le verrou des liens reste au-dessus, et un compte rendu est demandé', () => {
    const r = rappelConsigne(CONSIGNE, 'refonte');
    expect(r).toMatch(/Seul le verrou des liens passe avant elle/);
    expect(r).toMatch(/Dans notes_redaction, commence par une ligne « Consigne : »/);
  });

  test('sans consigne : aucun bloc', () => {
    expect(rappelConsigne('', 'refonte')).toBe('');
    expect(rappelConsigne('   ', 'ciblee')).toBe('');
    expect(rappelConsigne(undefined, 'ciblee')).toBe('');
  });
});
