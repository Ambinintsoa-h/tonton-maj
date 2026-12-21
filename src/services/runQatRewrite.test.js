// Tests d'intégration de l'étape B (réécriture) du mode « Audit QAT + Refonte ».
// Objectif : exercer la BOUCLE DE REPRISE et le VERROU LIENS EXTERNES de bout en
// bout, avec l'appel Claude simulé — c'est le seul endroit où l'on vérifie que le
// pipeline se comporte correctement quand le modèle répond mal.
/* eslint-env jest */
import { ReadableStream as NodeReadableStream } from 'stream/web';
import { TextEncoder as NodeTextEncoder, TextDecoder as NodeTextDecoder } from 'util';

if (typeof global.ReadableStream === 'undefined') global.ReadableStream = NodeReadableStream;
if (typeof global.TextEncoder === 'undefined') global.TextEncoder = NodeTextEncoder;
if (typeof global.TextDecoder === 'undefined') global.TextDecoder = NodeTextDecoder;

// Le streaming est simulé indisponible : le pipeline doit se rabattre sur
// callClaudeWithProgress, qui porte les réponses de test.
// ⚠️ react-scripts active `resetMocks: true` : les implémentations posées dans
// cette factory sont EFFACÉES avant chaque test. Elles sont donc (re)posées dans
// le beforeEach ci-dessous, sinon les mocks renvoient undefined.
jest.mock('./agent', () => {
  const actual = jest.requireActual('./agent');
  return {
    ...actual,
    callClaudeStream: jest.fn(),
    callClaudeWithProgress: jest.fn(),
    callClaude: jest.fn(),
    scrapeSource: jest.fn(),
    // PR2 (chantier "fiabilité des liens injectés") : ces deux helpers font
    // de VRAIS appels réseau (axios) en dehors de ce mock -- sans lui, chaque
    // test déclenchait une requête réelle (échouée, silencieusement
    // absorbée par leur propre try/catch, mais bruyante et lente). Repli par
    // défaut = "aucun grounding disponible" (mêmes valeurs que le cas réel
    // d'un site sans sitemap), donc AUCUN comportement existant n'est modifié
    // par ce mock : les tests qui suivent portent sur ce qui se passait déjà
    // avant ce chantier.
    checkLinksLive: jest.fn(),
    fetchSiteUrls: jest.fn(),
  };
});

// La recherche web guidée par la consigne (gatherConsigneSources) appelle searchWeb :
// simulé, jamais de réseau réel. Retour par défaut = undefined (aucune source).
jest.mock('./search', () => ({ searchWeb: jest.fn() }));

// eslint-disable-next-line import/first
import { runQatRewrite } from './agentQat';
// eslint-disable-next-line import/first
import { searchWeb } from './search';
// eslint-disable-next-line import/first
import {
  ORIGINE as REFONTE_ORIGINE, CALQUE as REFONTE_CALQUE, REECRIT_HTML as REFONTE_REECRITE,
  propositions as refontePropositions,
} from '../utils/__fixtures__/refonteCalquee';
// eslint-disable-next-line import/first
import { callClaudeWithProgress, callClaudeStream, callClaude, scrapeSource, checkLinksLive, fetchSiteUrls } from './agent';

/**
 * Nombre d'appels de GÉNÉRATION, la passe de gras exclue.
 *
 * Depuis le 19/08/2026, `runQatRewrite` émet un SECOND appel IA — la passe de
 * gras dédiée (`agentBold.js`). Compter les appels bruts rendait donc l'assertion
 * ambiguë : « 2 » pouvait signifier « génération + gras » ou « deux tentatives de
 * génération », et c'est le second sens que ces tests protègent (un rejet relance
 * la génération, ce qui coûte cher et doit rester exceptionnel).
 * On filtre sur le LABEL, qui est le 5e argument de callClaudeWithProgress.
 */
const appelsGeneration = () => callClaudeWithProgress.mock.calls
  .filter(([, , , , label]) => !/Mise en gras|Réécriture ciblée/i.test(String(label || ''))).length;

/** Nombre d'appels de la PASSE DE RÉÉCRITURE CIBLÉE (refonte encore calquée). */
const appelsReecriture = () => callClaudeWithProgress.mock.calls
  .filter(([, , , , label]) => /Réécriture ciblée/i.test(String(label || ''))).length;

/** Nombre d'appels de la PASSE DE GRAS. */
const appelsGras = () => callClaudeWithProgress.mock.calls
  .filter(([, , , , label]) => /Mise en gras/i.test(String(label || ''))).length;

const SKILLS = [{
  name: 'tonton', format: 'skillmd', active: true,
  body: '# Méthode\nAudit puis refonte.',
  resources: [{ name: 'refonte-integrale.md', content: 'Gabarits.' }],
}];

const AUDIT = {
  ampleur: { decision: 'refonte_totale', justification: 'contenu obsolète' },
  priority_actions: [], recent_context: {}, seo_geo_gaps: [],
};

const ARTICLE_URL = 'https://isolation-phonique.com/mon-article';

const reply = (obj) => ({ text: JSON.stringify(obj), usage: { model: 'claude-sonnet-4-5', input_tokens: 10, output_tokens: 20 } });

const baseArgs = (contentHtml) => ({
  content: contentHtml,
  contentHtml,
  audit: AUDIT,
  skills: SKILLS,
  articleUrl: ARTICLE_URL,
  targetKeyword: 'isolation phonique plafond',
  depth: 'auto',
});

beforeEach(() => {
  // Streaming indisponible → le pipeline passe par callClaudeWithProgress.
  callClaudeStream.mockRejectedValue(new Error('STREAM_UNAVAILABLE'));
  callClaude.mockResolvedValue({ text: '[]', usage: {} });
  scrapeSource.mockResolvedValue(null);
  checkLinksLive.mockResolvedValue({});
  fetchSiteUrls.mockResolvedValue([]);
});

// ── Contraintes rédactionnelles tenues EN DUR (demande d'Andrianina) ──────────
// Elles vivaient côté skill sous une forme trop molle pour tenir : « MAJORITÉ de
// phrases sous 20 mots » autorise explicitement le dépassement, et le gras
// sémantique n'était nulle part dans le prompt de refonte. Un test les verrouille
// donc côté code, qu'une édition de skill ne peut plus contredire.
describe('contraintes rédactionnelles en dur dans le prompt de refonte', () => {
  const promptDeRefonte = async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      h1: 'T', article_html: '<h2>A</h2><p>B</p>', mot_cle_retenu: 'x',
    }));
    await runQatRewrite(baseArgs('<p>Ancien texte.</p>'));
    return callClaudeWithProgress.mock.calls[0][1].messages[0].content;
  };

  test('le plafond de 20 mots est un PLAFOND, pas une moyenne', async () => {
    const p = await promptDeRefonte();
    expect(p).toMatch(/AUCUNE phrase de plus de 20 mots/);
    expect(p).toMatch(/C'est un PLAFOND, pas une moyenne/);
    // La nuance qui faisait échouer la version « skill » : autoriser la variation
    // de rythme SOUS le plafond, jamais au-dessus.
    expect(p).toMatch(/EN DESSOUS de 20 mots/);
  });

  test('le gras sémantique nomme le mot-clé — sinon la consigne ne guide rien', async () => {
    const p = await promptDeRefonte();
    expect(p).toMatch(/PRIORITÉ HAUTE — mets en GRAS les mots importants liés au mot-clé/);
    expect(p).toContain('isolation phonique plafond');   // le mot-clé du brief
    expect(p).toMatch(/<strong>/);
  });

  // ── R5 (demande d'Andrianina, août 2026) ──────────────────────────────────
  test('le gras passe en PRIORITÉ HAUTE, et le gras d\'origine doit être repris', async () => {
    const p = await promptDeRefonte();
    expect(p).toMatch(/### 1\. PRIORITÉ HAUTE — mets en GRAS/);
    expect(p).toMatch(/REPRENDS LE GRAS DE L'ARTICLE D'ORIGINE/);
  });

  test('les tournures comptées en phase 4 sont listées AVANT la génération', async () => {
    // Objectif : ne plus corriger 35 points à la main après coup. Les listes
    // viennent de stylePatterns.js — MÊMES littéraux que la détection, donc la
    // consigne et le décompte ne peuvent pas diverger.
    const p = await promptDeRefonte();
    expect(p).toMatch(/TOURNURES QUI SERONT COMPTÉES APRÈS/);
    expect(p).toMatch(/Adverbes en -ment/);
    expect(p).toContain('constitue');            // un verbe interdit réel de la liste
    expect(p).toContain('permettant');           // un participe réel de la liste
    expect(p).toMatch(/Titres de plus de 10 mots/);
  });

  test('le gras est BORNÉ — un texte tout en gras ne met plus rien en avant', async () => {
    const p = await promptDeRefonte();
    expect(p).toMatch(/2 à 4 passages en gras par section H2/);
    expect(p).toMatch(/JAMAIS une phrase entière/);
    expect(p).toMatch(/jamais\*\* de gras dans un titre/);
  });

  test('les contraintes sont dans le message UTILISATEUR, pas dans le socle caché', async () => {
    // Le socle système porte `cache_control` et doit rester identique octet pour
    // octet entre l'audit et la refonte : y mettre le mot-clé invaliderait le cache
    // de préfixe à chaque article.
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      h1: 'T', article_html: '<h2>A</h2><p>B</p>', mot_cle_retenu: 'x',
    }));
    await runQatRewrite(baseArgs('<p>Ancien texte.</p>'));
    const params = callClaudeWithProgress.mock.calls[0][1];
    const socle = JSON.stringify(params.system);
    expect(socle).not.toMatch(/AUCUNE phrase de plus de/);
  });
});

// ── La consigne d'une ligne de lot est le FIL CONDUCTEUR (17/11/2026) ──────────
// Avant : « CONCLUSIONS DE L'AUDIT (elles pilotent la réécriture) » juste sous une
// consigne censée mener — deux chefs, et l'audit, plus long, l'emportait. Le
// cadrage ne s'inverse QUE sur demande explicite ; l'écran interactif, où
// l'instruction est le texte pré-rempli d'après l'audit, garde ses prompts.
describe('runQatRewrite — consigne = fil conducteur', () => {
  const lancer = async (extra) => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      h1: 'T', article_html: '<h2>A</h2><p>B</p>', mot_cle_retenu: 'x',
    }));
    await runQatRewrite({ ...baseArgs('<p>Ancien texte.</p>'), ...extra });
    const params = callClaudeWithProgress.mock.calls[0][1];
    return { systeme: JSON.stringify(params.system), message: params.messages[0].content };
  };

  test('avec le fil conducteur : la consigne est nommée ainsi et prime sur les conclusions de l\'audit', async () => {
    const { systeme } = await lancer({ instruction: 'Ajoute une section prix.', consigneFilConducteur: true });
    expect(systeme).toMatch(/FIL CONDUCTEUR DE CETTE MAJ/);
    expect(systeme).toContain('Ajoute une section prix.');
    expect(systeme).toMatch(/prime sur les règles générales et sur les conclusions de l'audit/);
    expect(systeme).not.toMatch(/INSTRUCTION SPÉCIFIQUE DE L'ÉQUIPE — PRIORITÉ HAUTE/);
  });

  test('avec le fil conducteur : l\'audit COMPLÈTE, il ne pilote plus la réécriture', async () => {
    const { message } = await lancer({ instruction: 'Ajoute une section prix.', consigneFilConducteur: true });
    expect(message).toMatch(/COMPLÉMENTAIRES \(la consigne de l'équipe mène\)/);
    expect(message).toMatch(/n'en retiens que le NÉCESSAIRE/i);
    expect(message).not.toMatch(/elles pilotent la réécriture/);
  });

  test('SANS le drapeau (écran interactif) : prompts INCHANGÉS, l\'audit pilote toujours', async () => {
    const { systeme, message } = await lancer({ instruction: 'Directives rédigées.' });
    expect(systeme).toMatch(/INSTRUCTION SPÉCIFIQUE DE L'ÉQUIPE — PRIORITÉ HAUTE/);
    expect(systeme).not.toMatch(/FIL CONDUCTEUR/);
    expect(message).toMatch(/CONCLUSIONS DE L'AUDIT \(elles pilotent la réécriture\)/);
    expect(message).not.toMatch(/COMPLÉMENTAIRES/);
  });

  test('le drapeau sans texte de consigne n\'ajoute aucun bloc : rien à faire mener', async () => {
    const { systeme } = await lancer({ instruction: '', consigneFilConducteur: true });
    expect(systeme).not.toMatch(/FIL CONDUCTEUR/);
  });

  // ── ACTIONS PRIORITAIRES TRANSMISES SOUS UNE CONSIGNE (15/12/2026) ─────────
  // Une ligne de lot « Refonte » avec consigne envoie désormais les actions P1
  // (pipeline.js). Les envoyer sous « n'en retiens que le NÉCESSAIRE […] une
  // conclusion qui dilue la consigne ne s'applique pas » aurait été les
  // transmettre pour rien. L'en-tête annonce donc ce qui est réellement en dessous.
  describe('l\'en-tête de l\'audit dit ce qui est transmis', () => {
    const P1 = { priority: 'P1', action: 'Ajouter une section sur le dimensionnement' };
    const AUDIT_P1 = { ...AUDIT, priority_actions: [P1, { priority: 'P2', action: 'Ajouter un bloc auteur' }] };
    const MINIMUM = {
      a_supprimer: false, sources_check: false, recent_context: true, priority_actions: [],
      seo_geo_gaps: false, eeat_recommendations: false, strategic_recommendation: false, tldr: false,
    };
    const AVEC_P1 = { ...MINIMUM, priority_actions: ['P1'] };
    const base = { instruction: 'Change l\'introduction.', consigneFilConducteur: true, depth: 'refonte' };

    test('actions P1 transmises : le modèle est dit de les appliquer, la consigne prime en cas de contradiction', async () => {
      const { message } = await lancer({ ...base, audit: AUDIT_P1, auditSelection: AVEC_P1 });
      expect(message).toMatch(/COMPLÉMENTAIRES \(la consigne de l'équipe mène\)/);
      expect(message).toMatch(/Applique AUSSI les actions prioritaires listées ci-dessous/);
      expect(message).toMatch(/Seule une conclusion qui CONTREDIT la consigne ne s'applique pas/);
      // L'ancien cadrage les aurait fait écarter : « nécessaire » et « dilue ».
      expect(message).not.toMatch(/n'en retiens que le NÉCESSAIRE/i);
      expect(message).not.toMatch(/ou la dilue/);
      // …et elles sont bien là : la P1 part, la P2 non.
      expect(message).toContain('Ajouter une section sur le dimensionnement');
      expect(message).not.toContain('Ajouter un bloc auteur');
    });

    test('sélection au minimum (MAJ ciblée, ligne « Selon l\'audit ») : en-tête d\'avant, à l\'identique', async () => {
      const { message } = await lancer({ ...base, depth: 'ciblee', audit: AUDIT_P1, auditSelection: MINIMUM });
      expect(message).toMatch(/n'en retiens que le NÉCESSAIRE/i);
      expect(message).toMatch(/ou la dilue, ne s'applique pas/);
      expect(message).not.toMatch(/Applique AUSSI/);
    });

    test('P1 cochées mais audit sans action P1 : rien n\'est transmis, donc rien n\'est annoncé', async () => {
      const { message } = await lancer({ ...base, audit: { ...AUDIT, priority_actions: [{ priority: 'P2', action: 'x' }] }, auditSelection: AVEC_P1 });
      expect(message).toMatch(/n'en retiens que le NÉCESSAIRE/i);
      expect(message).not.toMatch(/Applique AUSSI/);
    });

    test('écran interactif (pas de fil conducteur) : l\'audit pilote, en-tête inchangé', async () => {
      const { message } = await lancer({ instruction: 'Directives rédigées.', depth: 'refonte', audit: AUDIT_P1, auditSelection: AVEC_P1 });
      expect(message).toMatch(/CONCLUSIONS DE L'AUDIT \(elles pilotent la réécriture\)/);
      expect(message).not.toMatch(/Applique AUSSI/);
    });
  });

  // ── MAJ ciblée menée par une consigne (23/11/2026) ──────────────────────────
  // Constaté en production (article réel, consigne « Change les H2, le chapô et
  // l'introduction ») : chapô réécrit, mais introduction seulement reformulée. Le bloc
  // générique « MAJ CIBLÉE » ordonnait de conserver « à leur texte d'origine » et de se
  // limiter à une liste qui ne citait pas la consigne : deux ordres opposés.
  describe('MAJ ciblée menée par la consigne', () => {
    const ciblee = (extra) => lancer({ depth: 'ciblee', instruction: 'Change l\'introduction.', ...extra });

    test('ce que la consigne vise est RÉÉCRIT, une reformulation à la marge ne compte pas', async () => {
      const { systeme } = await ciblee({ consigneFilConducteur: true });
      expect(systeme).toMatch(/MAJ CIBLÉE, MENÉE PAR LA CONSIGNE DE L'ÉQUIPE/);
      expect(systeme).toMatch(/RÉÉCRIT POUR DE BON/);
      expect(systeme).toMatch(/reformulation à la marge/);
      expect(systeme).toMatch(/tu ne reprends aucune phrase d'origine de ce passage/);
    });

    test('le reste de l\'article reste à l\'identique, et l\'article est toujours renvoyé en entier', async () => {
      const { systeme } = await ciblee({ consigneFilConducteur: true });
      expect(systeme).toMatch(/ce que la consigne de l'équipe ne vise pas reste à son texte/);
      expect(systeme).toMatch(/l'article ENTIER/);
    });

    test('le bloc générique, qui contredisait la consigne, n\'est plus servi', async () => {
      const { systeme } = await ciblee({ consigneFilConducteur: true });
      expect(systeme).not.toMatch(/Limite-toi à : corriger/);
      expect(systeme).not.toMatch(/Conserve la structure et les sections qui fonctionnent/);
    });

    test('SANS consigne meneuse : le bloc générique est INCHANGÉ', async () => {
      const { systeme } = await ciblee({});
      expect(systeme).toMatch(/AMPLEUR RETENUE : MAJ CIBLÉE ═/);
      expect(systeme).toMatch(/Conserve la structure et les sections qui fonctionnent/);
      expect(systeme).not.toMatch(/MENÉE PAR LA CONSIGNE/);
    });

    test('le drapeau sans texte de consigne ne change rien au bloc', async () => {
      const { systeme } = await ciblee({ consigneFilConducteur: true, instruction: '' });
      expect(systeme).not.toMatch(/MENÉE PAR LA CONSIGNE/);
      expect(systeme).toMatch(/Conserve la structure et les sections qui fonctionnent/);
    });

    test('une REFONTE menée par la consigne garde son bloc de refonte', async () => {
      const { systeme } = await lancer({ depth: 'refonte', instruction: 'Change l\'angle.', consigneFilConducteur: true });
      expect(systeme).toMatch(/REFONTE TOTALE/);
      expect(systeme).not.toMatch(/MENÉE PAR LA CONSIGNE/);
    });
  });

  // ── LA CONSIGNE EST RELUE À LA FIN DU MESSAGE (15/12/2026) ──────────────────
  // Elle n'était écrite qu'à la fin du prompt système, loin au-dessus de l'article,
  // de l'audit et des sources. Retour de l'équipe après des essais en production :
  // « la consigne ne pèse pas lourd », en MAJ ciblée comme en refonte.
  describe('la consigne est relue à la fin du message utilisateur', () => {
    const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
    const lot = (depth) => lancer({ instruction: CONSIGNE, consigneFilConducteur: true, depth });

    test('MAJ ciblée : le texte de la consigne est dans le message, APRÈS l\'audit et les contraintes', async () => {
      const { message } = await lot('ciblee');
      const rappel = message.indexOf('CONSIGNE DE L\'ÉQUIPE — À EXÉCUTER DEMANDE PAR DEMANDE');
      expect(rappel).toBeGreaterThan(-1);
      expect(message.slice(rappel)).toContain(CONSIGNE);
      expect(rappel).toBeGreaterThan(message.indexOf('CONCLUSIONS DE L\'AUDIT'));
      expect(rappel).toBeGreaterThan(message.indexOf('AUCUNE phrase de plus de 20 mots'));
      // Rien d'autre après elle que la règle des personnes et la demande du JSON.
      expect(message.indexOf('AUCUNE PERSONNE INVENTÉE')).toBeGreaterThan(rappel);
      expect(message.indexOf('Produis maintenant le JSON')).toBeGreaterThan(rappel);
      expect(message).toMatch(/C'est une MAJ CIBLÉE/);
    });

    test('refonte : même bloc, après le contrôle de réécriture, et la consigne ne limite pas la refonte', async () => {
      const { message } = await lot('refonte');
      const rappel = message.indexOf('À EXÉCUTER DEMANDE PAR DEMANDE');
      expect(rappel).toBeGreaterThan(message.indexOf('CONTRÔLE DE RÉÉCRITURE'));
      expect(message.slice(rappel)).toContain(CONSIGNE);
      expect(message).toMatch(/la consigne S'AJOUTE à la réécriture complète/);
      expect(message).not.toMatch(/C'est une MAJ CIBLÉE/);
    });

    test('le bloc du prompt système ne bouge pas : la consigne y reste, avec son cadrage', async () => {
      const { systeme } = await lot('ciblee');
      expect(systeme).toMatch(/FIL CONDUCTEUR DE CETTE MAJ/);
      expect(systeme).toContain(CONSIGNE);
      expect(systeme).not.toMatch(/À EXÉCUTER DEMANDE PAR DEMANDE/);
    });

    test('écran interactif (pas de fil conducteur) : message INCHANGÉ, aucun rappel', async () => {
      const { message } = await lancer({ instruction: 'Directives rédigées d\'après l\'audit.', depth: 'ciblee' });
      expect(message).not.toMatch(/À EXÉCUTER DEMANDE PAR DEMANDE/);
      expect(message).not.toContain('Directives rédigées');
    });

    test('ligne de lot SANS consigne : aucun rappel', async () => {
      const { message } = await lancer({ instruction: '', consigneFilConducteur: true, depth: 'refonte' });
      expect(message).not.toMatch(/À EXÉCUTER DEMANDE PAR DEMANDE/);
    });

    test('le rappel n\'entre jamais dans le socle mis en cache', async () => {
      const { systeme } = await lot('refonte');
      expect(JSON.parse(systeme)[0].text).not.toContain(CONSIGNE);
    });
  });

  test('le socle système (mis en cache) n\'est PAS touché par le fil conducteur', async () => {
    const a = await lancer({ instruction: 'X.', consigneFilConducteur: true });
    callClaudeWithProgress.mockClear();
    const b = await lancer({ instruction: 'Y.', consigneFilConducteur: false });
    const socle = (s) => JSON.parse(s)[0];
    expect(socle(a.systeme)).toEqual(socle(b.systeme));
  });
});

describe('runQatRewrite — cas nominal', () => {
  test('retourne l\'article assaini, avec le chapô replacé en tête du corps', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      titre_seo: 'Isolation phonique plafond : prix 2026',
      meta_description: 'Tarifs, techniques et aides pour isoler un plafond.',
      h1: 'Isolation phonique du plafond',
      chapo_html: '<p><strong><em>Le chapô.</em></strong></p>',
      article_html: '<h2>Tarifs</h2><p>Comptez 55 €/m².</p>',
      mot_cle_retenu: 'isolation phonique plafond',
      ancres_placees: [{ ancre: 'prix au m²', url: '/prix', section: 'Tarifs' }],
    }));

    const { article } = await runQatRewrite(baseArgs('<p>Ancien texte.</p>'));

    expect(article.titreSeo).toBe('Isolation phonique plafond : prix 2026');
    expect(article.h1).toBe('Isolation phonique du plafond');
    expect(article.html).toContain('Le chapô');            // chapô intégré au corps
    expect(article.html.indexOf('Le chapô')).toBeLessThan(article.html.indexOf('Tarifs'));
    expect(article.ampleurAppliquee).toBe('refonte');
    expect(article.wordCount).toBeGreaterThan(0);
    // R2 — `ancresPlacees` n'est PLUS l'auto-déclaration du modèle mais le
    // CONSTAT sur le HTML final. Ce cas ne passe AUCUN `internalLinks` : il n'y a
    // donc aucune paire de brief à constater, et le constat est vide — même si le
    // modèle prétend (`ancres_placees`) avoir posé une ancre. C'est exactement la
    // confusion que R2 supprime : ce que le modèle DIT est conservé à part.
    expect(article.ancresPlacees).toHaveLength(0);
    expect(article.ancresDeclareesIa).toHaveLength(1);
    expect(appelsGeneration()).toBe(1);
  });

  test('l\'ampleur imposée par le rédacteur prime sur l\'audit et lève overridden', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({ article_html: '<p>Texte ciblé.</p>' }));
    const { article } = await runQatRewrite({ ...baseArgs('<p>x</p>'), depth: 'legere' });
    expect(article.ampleurAppliquee).toBe('ciblee');
    expect(article.ampleurSource).toBe('redacteur');
    expect(article.ampleurOverridden).toBe(true);
  });
});

describe('runQatRewrite — verrou liens externes', () => {
  const withLink = '<p>Voir <a href="https://ademe.fr/guide">le guide ADEME</a>.</p>';

  test('lien externe ajouté par l\'IA → retiré et signalé, la génération passe', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      article_html: '<p>Prix 2026 selon <a href="https://concurrent.com/x">cette étude</a>.</p>',
    }));
    const { article } = await runQatRewrite(baseArgs('<p>Ancien texte.</p>'));
    expect(article.html).not.toContain('concurrent.com');
    expect(article.html).toContain('cette étude');
    expect(article.strippedExternalLinks).toEqual(['https://concurrent.com/x']);
  });

  test('lien externe perdu → reprise INSTRUITE : le 2e prompt nomme le lien manquant', async () => {
    callClaudeWithProgress
      .mockResolvedValueOnce(reply({ article_html: '<p>Texte sans le lien.</p>' }))
      .mockResolvedValueOnce(reply({ article_html: `<p>Texte avec <a href="https://ademe.fr/guide">le guide ADEME</a>.</p>` }));

    const { article } = await runQatRewrite(baseArgs(withLink));

    expect(article.html).toContain('https://ademe.fr/guide');
    expect(appelsGeneration()).toBe(2);
    // Le second appel doit porter la consigne de reprise ET l'URL perdue.
    const secondPrompt = callClaudeWithProgress.mock.calls[1][1].messages[0].content;
    expect(secondPrompt).toContain('VERROU LIENS EXTERNES DÉCLENCHÉ');
    expect(secondPrompt).toContain('https://ademe.fr/guide');
  });

  test('lien externe perdu 3 fois → échec explicite, jamais un article amputé', async () => {
    callClaudeWithProgress.mockResolvedValue(reply({ article_html: '<p>Toujours sans le lien.</p>' }));
    await expect(runQatRewrite(baseArgs(withLink)))
      .rejects.toThrow(/Verrou liens externes/);
    expect(appelsGeneration()).toBe(3);
  });
});

// R1 — volet INTERNE. Sanction ASYMÉTRIQUE : un lien interne perdu ne fait
// JAMAIS rejeter la génération (un 4e motif de rejet écraserait le message de
// reprise du verrou externe et affaiblirait la règle 8).
describe('runQatRewrite — R1 liens internes', () => {
  const withInternal = '<p>Voir <a href="/prix">nos prix</a> et <a href="https://isolation-phonique.com/faq">la FAQ</a>.</p>';

  test('les liens internes existants sont NOMMÉS dans le prompt (prévenir plutôt que réparer)', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({ article_html: withInternal }));
    await runQatRewrite(baseArgs(withInternal));
    const prompt = callClaudeWithProgress.mock.calls[0][1].messages[0].content;
    expect(prompt).toContain('LIENS INTERNES DÉJÀ PRÉSENTS — À REPRODUIRE (2)');
    expect(prompt).toContain('<a href="/prix">nos prix</a>');
    expect(prompt).toContain('la FAQ');
  });

  test('lien interne délié par l\'IA → ré-enveloppé, UN SEUL appel (aucun rejet)', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      article_html: '<h2>Tarifs</h2><p>Consultez nos prix et la FAQ avant travaux.</p>',
    }));
    const { article } = await runQatRewrite(baseArgs(withInternal));
    expect(article.html).toContain('href="/prix"');
    expect(article.html).toContain('href="https://isolation-phonique.com/faq"');
    expect(article.missingInternalLinks).toEqual([]);
    expect(article.restoredInternalLinks.map(l => l.href))
      .toEqual(['/prix', 'https://isolation-phonique.com/faq']);
    expect(appelsGeneration()).toBe(1);   // jamais de relance
    // La passe de gras est INCONTOURNABLE (décision d'Andrianina) : elle part
    // automatiquement, sans bouton. Un bouton qu'on oublie de cliquer ramènerait
    // exactement le défaut mesuré — 5 sections H2 sans aucun gras.
    expect(appelsGras()).toBe(1);
  });

  test('la passe de gras ne part PAS sans mot-clé cible — on ne paie pas sans critère', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      article_html: '<h2>Tarifs</h2><p>Consultez nos prix avant de lancer les travaux.</p>',
    }));
    await runQatRewrite({ ...baseArgs(), targetKeyword: '' });
    expect(appelsGras()).toBe(0);
  });

  test('un ÉCHEC de la passe de gras ne perd PAS l\'article généré', async () => {
    // L'article a coûté un appel bien plus cher que la passe de gras. Le perdre
    // pour un gras manquant serait une très mauvaise affaire.
    callClaudeWithProgress
      .mockResolvedValueOnce(reply({
        article_html: '<h2>Tarifs</h2><p>Consultez nos prix avant de lancer les travaux.</p>',
      }))
      .mockRejectedValueOnce(new Error('surcharge API'));
    const { article } = await runQatRewrite(baseArgs());
    expect(article).toBeTruthy();
    expect(article.html).toContain('Consultez nos prix');
  });

  test('ancre disparue → AVERTISSEMENT non bloquant : l\'article est livré quand même', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      article_html: '<h2>Tarifs 2026</h2><p>Comptez 55 €/m² pose comprise.</p>',
    }));
    const { article } = await runQatRewrite(baseArgs(withInternal));
    expect(article.html).toContain('55');
    expect(article.missingInternalLinks.map(l => l.href))
      .toEqual(['/prix', 'https://isolation-phonique.com/faq']);
    expect(appelsGeneration()).toBe(1);   // aucun rejet déclenché
  });

  test('brief de maillage VIDE : la consigne distingue reproduire l\'existant d\'ajouter du neuf', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({ article_html: '<p>Texte.</p>' }));
    await runQatRewrite({ ...baseArgs('<p>x</p>'), internalLinks: [] });
    const system = callClaudeWithProgress.mock.calls[0][1].system;
    const consigne = system.map(b => b.text).join('\n');
    expect(consigne).toContain('AUCUN lien NOUVEAU');
    expect(consigne).toContain('REPRODUIRE L\'EXISTANT');
    // L'ancienne formule, contradictoire avec R1, ne doit plus apparaître.
    expect(consigne).not.toContain('n\'ajoute AUCUN lien.');
    expect(consigne).not.toContain('les seuls liens que tu ajoutes sont les liens INTERNES du brief');
  });
});

// ── R2 — GARANTIE 100 % : toutes les suggestions du brief sont dans le HTML ────
// La garantie ne valait rien tant qu'elle n'était vérifiée que sur le prompt :
// `ancres_placees` était une auto-déclaration du modèle, jamais recomptée. Ces
// tests portent sur le HTML RÉELLEMENT produit.
describe('runQatRewrite — R2 : maillage interne garanti à 100 %', () => {
  const LIENS = [
    { anchor: 'prix au m²', url: '/prix-isolation' },      // ancre présente → tissage
    { anchor: 'aides MaPrimeRénov', url: '/aides' },        // ancre ABSENTE → forçage rédigé
  ];

  test('ancre présente → tissée sur place ; ancre absente → clause RÉDIGÉE et marquée', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      // Le modèle n'a posé AUCUN des deux liens, et n'en déclare aucun.
      article_html: '<h2>Tarifs</h2><p>Le prix au m² dépend de la technique retenue et du support.</p>',
    }));

    const { article } = await runQatRewrite({ ...baseArgs('<p>Ancien texte.</p>'), internalLinks: LIENS });

    // Les DEUX liens sont dans le HTML final — c'est la garantie R2.
    expect(article.html).toContain('href="/prix-isolation"');
    expect(article.html).toContain('href="/aides"');
    expect(article.ancresPlacees).toHaveLength(2);

    // Le premier a été TISSÉ : pas de clause rédigée, l'ancre existait.
    expect(article.html).toMatch(/<a href="\/prix-isolation">prix au m²<\/a>/);

    // Le second a été RÉDIGÉ par le code → marqué pour relecture.
    expect(article.ancresRedigees).toHaveLength(1);
    expect(article.ancresRedigees[0].url).toBe('/aides');
    expect(article.html).toContain('data-lien-redige');
  });

  test('une URL HORS DOMAINE du brief est écartée, jamais posée (règle 8)', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({ article_html: '<p>Un texte de corps assez long pour accueillir une clause.</p>' }));

    const { article } = await runQatRewrite({
      ...baseArgs('<p>x</p>'),
      internalLinks: [{ anchor: 'un concurrent', url: 'https://concurrent.com/page' }],
    });

    // Poser cette URL aurait été un LIEN EXTERNE AJOUTÉ — violation de la règle 8
    // par la porte du maillage, exactement ce que filterSameSiteLinks empêche.
    expect(article.html).not.toContain('concurrent.com');
    expect(article.ancresPlacees).toHaveLength(0);
    expect(article.ancresHorsDomaine).toHaveLength(1);
  });

  test('un lien du brief DÉJÀ posé par l\'IA n\'est pas dupliqué', async () => {
    callClaudeWithProgress.mockResolvedValueOnce(reply({
      article_html: '<h2>Tarifs</h2><p>Voir le <a href="/prix-isolation">prix au m²</a> selon la technique.</p>',
    }));

    const { article } = await runQatRewrite({
      ...baseArgs('<p>x</p>'),
      internalLinks: [{ anchor: 'prix au m²', url: '/prix-isolation' }],
    });

    expect((article.html.match(/href="\/prix-isolation"/g) || [])).toHaveLength(1);
    expect(article.ancresPlacees).toHaveLength(1);
    expect(article.ancresRedigees).toHaveLength(0);   // rien à rédiger, l'IA l'avait fait
  });
});

describe('runQatRewrite — réponses non conformes', () => {
  test('3 réponses illisibles → message clair, et non une TypeError opaque', async () => {
    callClaudeWithProgress.mockResolvedValue({ text: 'Voilà votre article !', usage: {} });
    await expect(runQatRewrite(baseArgs('<p>x</p>')))
      .rejects.toThrow(/pas produit d'article exploitable après 3 essais/);
    expect(appelsGeneration()).toBe(3);
  });

  test('article_html vide → traité comme illisible, avec consigne de reprise', async () => {
    callClaudeWithProgress
      .mockResolvedValueOnce(reply({ article_html: '' }))
      .mockResolvedValueOnce(reply({ article_html: '<p>Cette fois-ci ça va.</p>' }));
    const { article } = await runQatRewrite(baseArgs('<p>x</p>'));
    expect(article.html).toContain('ça va');
    const secondPrompt = callClaudeWithProgress.mock.calls[1][1].messages[0].content;
    expect(secondPrompt).toContain("L'ESSAI PRÉCÉDENT A ÉCHOUÉ");
  });

  test('aucun skill cerveau actif → refus immédiat, sans appel à l\'IA', async () => {
    await expect(runQatRewrite({ ...baseArgs('<p>x</p>'), skills: [] }))
      .rejects.toThrow(/skill cerveau/);
    expect(callClaudeWithProgress).not.toHaveBeenCalled();
  });
});

// ── La consigne nomme des passages : on VÉRIFIE, puis on relance une fois ────────
// Mesuré en production le 23/11/2026 (même article, trois essais) : introduction
// à 0,44 / 0,54 / 0,14 de proximité avec l'original, H2 changés 0 / 4 / 1 sur 9.
// Le bloc de prompt ne suffit pas ; le code mesure et relance UNE fois.
describe('runQatRewrite — la consigne nommée est vérifiée, puis relancée (2 fois au plus)', () => {
  const CHAPO = 'Fondée en 1976 aux États-Unis et implantée en France via Ticketnet en 1997, la plateforme distribue des millions de places.';
  const INTRO = 'Acheter une place de concert sur une billetterie en ligne semble d’une simplicité enfantine, mais le parcours reste complexe pour beaucoup.';
  const SOURCE = `<p>${CHAPO}</p><p>${INTRO}</p>`
    + '<h2>Ticketnet, entité française</h2><p>a</p><h2>Compte et inscription</h2><p>b</p>'
    + '<h2>Transférer un billet</h2><p>c</p><h2>Sécurité et tarification</h2><p>d</p><h2>FAQ</h2><p>e</p>';
  const REECRIT = '<p>Un clic suffit parfois pour réserver, mais la mécanique derrière reste méconnue des acheteurs et de leurs proches.</p>'
    + '<p>Voici comment réserver, transférer et se faire rembourser sans stress ni mauvaise surprise sur la billetterie officielle.</p>'
    + '<h2>Qui se cache derrière la billetterie</h2><p>a</p><h2>Créer son profil client</h2><p>b</p>'
    + '<h2>Passer un billet à un ami</h2><p>c</p><h2>Prix dynamiques et protection</h2><p>d</p><h2>FAQ</h2><p>e</p>';

  /** Génère dans l'ordre donné ; la passe de gras reçoit une réponse vide. */
  const lancer = async (generations, extra = {}) => {
    const file = [...generations];
    callClaudeWithProgress.mockImplementation(async (...args) => {
      if (/Mise en gras/i.test(String(args[4] || ''))) return reply({ passages: [] });
      const next = file.shift();
      if (next instanceof Error) throw next;
      return reply(next);
    });
    const steps = [];
    const r = await runQatRewrite({
      ...baseArgs(SOURCE), depth: 'ciblee', consigneFilConducteur: true,
      instruction: 'Change les H2 et le chapô et l\'introduction',
      onStep: (m) => steps.push(m), ...extra,
    });
    return { ...r, steps };
  };

  const gen = (html) => ({ h1: 'T', article_html: html, mot_cle_retenu: 'x' });

  test('génération déjà conforme : AUCUNE relance, un seul appel', async () => {
    const { article } = await lancer([gen(REECRIT)]);
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne.relance).toBe(false);
  });

  test('cibles restées identiques : UNE relance, dont le prompt cite le texte d\'origine', async () => {
    const { article, steps } = await lancer([gen(SOURCE), gen(REECRIT)]);
    expect(appelsGeneration()).toBe(2);
    const second = callClaudeWithProgress.mock.calls
      .filter(([, , , , label]) => !/Mise en gras/i.test(String(label || '')))[1][1].messages[0].content;
    expect(second).toMatch(/LA CONSIGNE DE L'ÉQUIPE N'A PAS ÉTÉ APPLIQUÉE/);
    expect(second).toContain(INTRO);
    expect(article.html).toContain('Un clic suffit');
    expect(article.constatConsigne.relance).toBe(true);
    expect(article.constatConsigne.retenue).toBe('reprise');
    expect(steps.join('\n')).toMatch(/nouvelle rédaction ciblée/);
  });

  test('JAMAIS plus de deux relances, même si elles ne changent rien', async () => {
    const { article } = await lancer([gen(SOURCE), gen(SOURCE), gen(SOURCE)]);
    expect(appelsGeneration()).toBe(3);
    expect(article.constatConsigne.relances).toBe(2);
  });

  test('2e relance : l\'introduction seule restée trop proche est reprise une 2e fois', async () => {
    // 1re : tout identique ; 2e : H2 et chapô neufs mais introduction identique ; 3e : tout neuf.
    const introIdentique = REECRIT.replace(/<p>Voici comment[^<]*<\/p>/, `<p>${INTRO}</p>`);
    const { article } = await lancer([gen(SOURCE), gen(introIdentique), gen(REECRIT)]);
    expect(appelsGeneration()).toBe(3);
    const troisieme = callClaudeWithProgress.mock.calls
      .filter(([, , , , label]) => !/Mise en gras/i.test(String(label || '')))[2][1].messages[0].content;
    expect(troisieme).toMatch(/l'INTRODUCTION : trop proche/);
    expect(troisieme).not.toMatch(/les TITRES H2/);   // déjà changés à la 2e génération
    expect(article.html).toContain('Voici comment');
    expect(article.constatConsigne.relances).toBe(2);
    expect(article.constatConsigne.retenue).toBe('reprise');
  });

  test('le constat persisté ne porte pas les textes d\'origine (déjà dans l\'article d\'origine)', async () => {
    const { article } = await lancer([gen(SOURCE), gen(REECRIT)]);
    expect(JSON.stringify(article.constatConsigne)).not.toContain('Fondée en 1976');
  });

  test('une relance PIRE que la première n\'est pas retenue', async () => {
    const un = REECRIT.replace(/<h2>[^<]*<\/h2>/g, '<h2>Ticketnet, entité française</h2>');   // chapô/intro neufs, H2 identiques
    const { article } = await lancer([gen(un), gen(SOURCE), gen(SOURCE)]);
    expect(article.html).toContain('Un clic suffit');
    expect(article.constatConsigne.retenue).toBe('premiere');
  });

  test('une relance illisible : la première génération est CONSERVÉE, pas d\'erreur', async () => {
    const { article, steps } = await lancer([gen(SOURCE), { h1: 'vide' }]);
    expect(article.html).toContain('Fondée en 1976');
    expect(steps.join('\n')).toMatch(/génération précédente conservée/);
  });

  test('une relance qui perd un lien externe : la première génération est conservée', async () => {
    const avecLien = SOURCE.replace('<p>a</p>', '<p>a <a href="https://exemple.org/x">source</a></p>');
    const sansLien = REECRIT;   // le lien externe a disparu
    const { article } = await lancer([gen(avecLien), gen(sansLien)], { contentHtml: avecLien, content: avecLien });
    expect(article.html).toContain('https://exemple.org/x');
  });

  test('consigne qui ne nomme rien : aucune mesure, aucune relance', async () => {
    const { article } = await lancer([gen(SOURCE)], { instruction: 'Mets à jour les prix 2026.' });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne).toBeNull();
  });

  test('cible niée (« garde les H2 ») : les H2 identiques ne déclenchent rien', async () => {
    const memesH2 = REECRIT.replace(/<h2>[^<]*<\/h2>/g, (m, i) => m).replace('Qui se cache derrière la billetterie', 'Ticketnet, entité française');
    const { article } = await lancer([gen(SOURCE.replace(CHAPO, 'Un clic suffit parfois pour réserver, mais la mécanique derrière reste méconnue des acheteurs.').replace(INTRO, 'Voici comment réserver, transférer et se faire rembourser sans stress sur la billetterie officielle.'))],
      { instruction: 'Garde les H2, change le chapô et l\'introduction' });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne.cibles).toEqual(['chapo', 'intro']);
    expect(memesH2).toBeTruthy();
  });

  // Ce test verrouillait l'inverse jusqu'au 15/12/2026 : « hors MAJ ciblée (refonte) :
  // aucune vérification ». Il rendait la SOURCE telle quelle, en refonte, avec une
  // consigne qui demandait de changer H2, chapô et introduction — et attendait un
  // seul appel, sans constat. C'est exactement ce que quatre articles de lot ont
  // produit en production : une « refonte » rendue à l'identique, et personne
  // pour le voir.
  test('REFONTE menée par la consigne : les passages nommés sont vérifiés AUSSI', async () => {
    const { article, steps } = await lancer([gen(SOURCE), gen(REECRIT)], { depth: 'refonte' });
    expect(appelsGeneration()).toBe(2);
    const second = callClaudeWithProgress.mock.calls
      .filter(([, , , , label]) => !/Mise en gras/i.test(String(label || '')))[1][1].messages[0].content;
    expect(second).toMatch(/LA CONSIGNE DE L'ÉQUIPE N'A PAS ÉTÉ APPLIQUÉE/);
    expect(second).toContain(INTRO);
    expect(article.html).toContain('Un clic suffit');
    expect(article.constatConsigne.cibles).toEqual(['titres', 'chapo', 'intro', 'corps']);
    expect(article.constatConsigne.relance).toBe(true);
    expect(article.constatConsigne.retenue).toBe('reprise');
    expect(steps.join('\n')).toMatch(/nouvelle rédaction ciblée/);
  });

  test('REFONTE menée par la consigne, conforme du premier coup : aucune relance', async () => {
    const { article } = await lancer([gen(REECRIT)], { depth: 'refonte' });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne.relance).toBe(false);
  });
});

// ── UNE REFONTE QUI RECOPIE L'ARTICLE EST MESURÉE, PUIS RELANCÉE (15/12/2026) ───
// Mesuré en production sur deux articles charpentebois lancés en « Refonte » :
// 139 phrases du corps sur 160 et 117 sur 125 reprises de l'original. Le prompt disait
// « réécris l'intégralité » ; rien ne vérifiait. La cible `corps` est posée par
// l'AMPLEUR (refonte), consigne ou pas — jamais sur une MAJ ciblée, dont le texte
// est justement censé rester.
// ── « AJOUTE UN NOUVEAU H2 » N'EST PAS « CHANGE LES H2 » (15/12/2026) ──────────
// Cas mesuré en production (fosseseptique, MAJ ciblée, consigne ci-dessous) : le
// code a lu « change les titres H2 », a relancé pour les réécrire — 7 titres sur 7
// réécrits sans que personne l'ait demandé — et aucun H2 n'a été ajouté.
describe('runQatRewrite — la consigne demande une section de plus : comptée, puis relancée', () => {
  const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
  const P1 = 'Fondée en 1976 aux États-Unis et implantée en France via Ticketnet en 1997, la plateforme distribue des millions de places.';
  const P2 = 'Acheter une place de concert sur une billetterie en ligne semble d’une simplicité enfantine, mais le parcours reste complexe pour beaucoup.';
  const SOURCE = `<p>${P1}</p><p>${P2}</p>`
    + '<h2>Ticketnet, entité française</h2><p>a</p><h2>Compte et inscription</h2><p>b</p>'
    + '<h2>Transférer un billet</h2><p>c</p><h2>Sécurité et tarification</h2><p>d</p><h2>FAQ</h2><p>e</p>';
  // Ce que le modèle a rendu en production : chaque titre renommé, aucun ajouté.
  const RENOMME = SOURCE
    .replace('Ticketnet, entité française', 'Qui se cache derrière la billetterie')
    .replace('Compte et inscription', 'Créer son profil client')
    .replace('Transférer un billet', 'Passer un billet à un ami')
    .replace('Sécurité et tarification', 'Prix dynamiques et protection');
  // Ce que la consigne demande : les sections d'origine, plus une.
  const AVEC_AJOUT = SOURCE.replace('<h2>FAQ</h2>', '<h2>Les recours en cas d\'annulation</h2><p>z</p><h2>FAQ</h2>');

  const lancer = async (generations, extra = {}) => {
    const file = [...generations];
    callClaudeWithProgress.mockImplementation(async (...args) => {
      if (/Mise en gras/i.test(String(args[4] || ''))) return reply({ passages: [] });
      return reply(file.shift());
    });
    const steps = [];
    const r = await runQatRewrite({
      ...baseArgs(SOURCE), depth: 'ciblee', consigneFilConducteur: true, instruction: CONSIGNE,
      onStep: (m) => steps.push(m), ...extra,
    });
    return { ...r, steps };
  };
  const gen = (html) => ({ h1: 'T', article_html: html, mot_cle_retenu: 'x' });
  const promptDe = (i) => callClaudeWithProgress.mock.calls
    .filter(([, , , , label]) => !/Mise en gras|Réécriture ciblée/i.test(String(label || '')))[i][1].messages[0].content;

  test('la section est ajoutée du premier coup : un seul appel, et les titres d\'origine ne sont PAS à changer', async () => {
    const { article, steps } = await lancer([gen(AVEC_AJOUT)]);
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne.cibles).toEqual(['ajout']);
    expect(article.constatConsigne.relance).toBe(false);
    expect(article.constatConsigne.apres.mesures.ajout).toEqual({ avant: 4, apres: 5 });
    // L'ancien défaut : « titres » comptait parmi les cibles, et des titres gardés relançaient.
    expect(steps.join('\n')).not.toMatch(/demandait de changer/);
    expect(article.html).toContain('Compte et inscription');
  });

  test('titres renommés, aucune section en plus : UNE relance, qui demande l\'ajout et non une réécriture', async () => {
    const { article, steps } = await lancer([gen(RENOMME), gen(AVEC_AJOUT)]);
    expect(appelsGeneration()).toBe(2);
    const second = promptDe(1);
    expect(second).toMatch(/LA SECTION DEMANDÉE PAR LA CONSIGNE N'A PAS ÉTÉ AJOUTÉE/);
    expect(second).toMatch(/en compte 4 contre 4 à l'origine/);
    expect(second).toContain('Compte et inscription');
    expect(second).not.toMatch(/RÉÉCRIS POUR DE BON/);
    expect(second).not.toMatch(/les TITRES H2 : seulement/);
    expect(steps.join('\n')).toMatch(/demandait d'ajouter une section H2 : l'article en compte 4 contre 4/);
    expect(article.html).toContain('Les recours en cas d\'annulation');
    expect(article.constatConsigne.retenue).toBe('reprise');
    expect(article.constatConsigne.apres.insuffisantes).toEqual([]);
    expect(steps.join('\n')).toMatch(/Après reprise, la consigne est appliquée\./);
  });

  test('jamais plus de deux relances, et le manque est dit sans « trop proche de l\'original »', async () => {
    const { article, steps } = await lancer([gen(RENOMME), gen(SOURCE), gen(RENOMME)]);
    expect(appelsGeneration()).toBe(3);
    expect(article.constatConsigne.relances).toBe(2);
    expect(article.constatConsigne.apres.insuffisantes).toEqual(['ajout']);
    const journal = steps.join('\n');
    expect(journal).toMatch(/la section H2 demandée par la consigne n'est toujours pas ajoutée/);
    expect(journal).not.toMatch(/encore trop proche de l'original/);
  });

  test('le premier message porte déjà la consigne en fin de message, sans bloc de reprise', async () => {
    await lancer([gen(AVEC_AJOUT)]);
    expect(promptDe(0)).toMatch(/À EXÉCUTER DEMANDE PAR DEMANDE/);
    expect(promptDe(0)).not.toMatch(/REPRISE —/);
  });

  test('REFONTE : le compte des sections n\'est pas jugé — une refonte refait son plan', async () => {
    const { article } = await lancer([gen(RENOMME)], { depth: 'refonte' });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne.cibles).toEqual(['corps']);
    // …mais la demande reste écrite au modèle.
    expect(promptDe(0)).toContain(CONSIGNE);
  });

  test('changer les titres ET ajouter une section : les deux sont vérifiés', async () => {
    const tout = RENOMME.replace('<h2>FAQ</h2>', '<h2>Les recours en cas d\'annulation</h2><p>z</p><h2>FAQ</h2>');
    const { article } = await lancer([gen(AVEC_AJOUT), gen(tout)], { instruction: 'Change les H2 et ajoute une section sur les recours' });
    expect(article.constatConsigne.cibles).toEqual(['titres', 'ajout']);
    expect(appelsGeneration()).toBe(2);          // 1re : section ajoutée mais titres gardés
    expect(promptDe(1)).toMatch(/les TITRES H2 : seulement 0 titre\(s\) sur 4/);
    expect(promptDe(1)).not.toMatch(/SECTION DEMANDÉE/);
    expect(article.constatConsigne.apres.insuffisantes).toEqual([]);
  });

  test('écran interactif (pas de fil conducteur) : rien n\'est compté', async () => {
    const { article } = await lancer([gen(RENOMME)], { consigneFilConducteur: false });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne).toBeNull();
  });
});

// ── LA CONSIGNE LUE EN INSTRUCTIONS, ET LE MÉLANGE 70 / 30 (15/12/2026) ─────────
// Décision d'Andrianina : la consigne d'une ligne est lue à la lumière de l'article
// AVANT l'audit (`consignePlan.js`), et la rédaction reçoit ses instructions plus
// la part de l'audit (« 3 actions pour 7 instructions »). Ici : ce que la
// rédaction en fait — le message, l'en-tête de l'audit, et ce que le code mesure.
describe('runQatRewrite — la consigne lue en instructions (plan) et le mélange 70 / 30', () => {
  const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
  const SOURCE = '<p>Fondée en 1976 aux États-Unis et implantée en France via Ticketnet en 1997, la plateforme distribue des millions de places.</p>'
    + '<p>Acheter une place de concert sur une billetterie en ligne semble d’une simplicité enfantine, mais le parcours reste complexe pour beaucoup.</p>'
    + '<h2>Ticketnet, entité française</h2><p>a</p><h2>Compte et inscription</h2><p>b</p>'
    + '<h2>Transférer un billet</h2><p>c</p><h2>Sécurité et tarification</h2><p>d</p><h2>FAQ</h2><p>e</p>';
  const AVEC_AJOUT = SOURCE.replace('<h2>FAQ</h2>', '<h2>Les recours en cas d\'annulation</h2><p>z</p><h2>FAQ</h2>');
  const I_RETIRER = { type: 'retirer', cible: 'paragraphes', ou: 'tout l\'article', quoi: 'Retirer les mentions datées.', extrait: 'Enlèves les infos obsolètes', passages: ['implantée en France via Ticketnet en 1997'] };
  const I_AJOUTER = { type: 'ajouter', cible: 'section', ou: 'avant la FAQ', quoi: 'Ajouter une section H2 sur les recours en cas d\'annulation.', extrait: 'ajoutes un nouveau H2', passages: [] };
  const PLAN = [I_RETIRER, I_AJOUTER];
  const AUDIT_MELANGE = { ...AUDIT, priority_actions: [{ priority: 'P1', title: 'Ajouter un TL;DR après l\'intro' }] };
  const SELECTION = {
    a_supprimer: false, sources_check: false, recent_context: true, priority_actions: ['P1'],
    seo_geo_gaps: false, eeat_recommendations: false, strategic_recommendation: false, tldr: false,
  };

  const lancer = async (generations, extra = {}) => {
    const file = [...generations];
    callClaudeWithProgress.mockImplementation(async (...args) => {
      if (/Mise en gras/i.test(String(args[4] || ''))) return reply({ passages: [] });
      return reply(file.shift());
    });
    const steps = [];
    const r = await runQatRewrite({
      ...baseArgs(SOURCE), depth: 'ciblee', consigneFilConducteur: true, instruction: CONSIGNE,
      planConsigne: PLAN, onStep: (m) => steps.push(m), ...extra,
    });
    return { ...r, steps };
  };
  const gen = (html) => ({ h1: 'T', article_html: html, mot_cle_retenu: 'x' });
  const appel = (i = 0) => callClaudeWithProgress.mock.calls
    .filter(([, , , , label]) => !/Mise en gras|Réécriture ciblée/i.test(String(label || '')))[i][1];
  const message = (i = 0) => appel(i).messages[0].content;

  describe('le message de la rédaction', () => {
    test('les instructions sont écrites à la FIN, numérotées, SOUS le texte de la consigne', async () => {
      await lancer([gen(AVEC_AJOUT)]);
      const m = message();
      const rappel = m.indexOf('CONSIGNE DE L\'ÉQUIPE — À EXÉCUTER DEMANDE PAR DEMANDE');
      const fin = m.slice(rappel);
      expect(fin.indexOf(CONSIGNE)).toBeLessThan(fin.indexOf('1. [RETIRER — paragraphes] Retirer les mentions datées.'));
      expect(fin).toContain('2. [AJOUTER — section H2] Ajouter une section H2 sur les recours en cas d\'annulation. (Où : avant la FAQ)');
      expect(fin).toContain('Passages visés dans l\'article : « implantée en France via Ticketnet en 1997 »');
      expect(fin).toMatch(/la consigne l'emporte/);
      expect(m.indexOf('Produis maintenant le JSON')).toBeGreaterThan(m.indexOf('2. [AJOUTER'));
      expect(rappel).toBeGreaterThan(m.indexOf('CONCLUSIONS DE L\'AUDIT'));
    });

    test('l\'en-tête de l\'audit dit la proportion, le nombre d\'actions, et où sont les instructions', async () => {
      await lancer([gen(AVEC_AJOUT)], { audit: AUDIT_MELANGE, auditSelection: SELECTION });
      const m = message();
      expect(m).toMatch(/COMPLÉMENTAIRES \(la consigne de l'équipe mène\)/);
      expect(m).toMatch(/ses 2 instruction\(s\), à la fin de ce message, font l'essentiel de cette mise à jour \(environ 70 %\)/);
      expect(m).toMatch(/L'audit la complète \(environ 30 %\) : applique AUSSI les 1 action\(s\) prioritaire\(s\)/);
      expect(m).toMatch(/Seule une conclusion qui CONTREDIT la consigne ne s'applique pas/);
      expect(m).toContain('Ajouter un TL;DR après l\'intro');
      // Ni l'en-tête du minimum, ni celui d'une refonte : aucun ne décrit ce mélange.
      expect(m).not.toMatch(/n'en retiens que le NÉCESSAIRE/i);
      expect(m).not.toMatch(/pour cette refonte/);
    });

    test('plan sans action d\'audit transmise : l\'en-tête du minimum, comme avant', async () => {
      await lancer([gen(AVEC_AJOUT)], { audit: AUDIT_MELANGE, auditSelection: { ...SELECTION, priority_actions: [] } });
      expect(message()).toMatch(/n'en retiens que le NÉCESSAIRE/i);
      expect(message()).not.toMatch(/environ 70 %/);
    });

    test('le prompt système ne change pas : la consigne y reste, les instructions n\'y entrent pas', async () => {
      await lancer([gen(AVEC_AJOUT)]);
      const systeme = appel().system.map((b) => b.text).join('\n');
      expect(systeme).toMatch(/FIL CONDUCTEUR DE CETTE MAJ/);
      expect(systeme).toContain(CONSIGNE);
      expect(systeme).not.toContain('Retirer les mentions datées.');
      expect(appel().system[0].text).not.toContain(CONSIGNE);      // socle mis en cache
    });
  });

  describe('ce que le code mesure vient du PLAN, plus des mots-clés', () => {
    test('« ajouter une section » dans le plan : la section est comptée, les titres ne sont pas à changer', async () => {
      const { article } = await lancer([gen(AVEC_AJOUT)]);
      expect(appelsGeneration()).toBe(1);
      expect(article.constatConsigne.cibles).toEqual(['ajout']);
      expect(article.constatConsigne.apres.mesures.ajout).toEqual({ avant: 4, apres: 5 });
    });

    test('section absente : relance qui demande l\'ajout — et porte toujours les instructions', async () => {
      const { article } = await lancer([gen(SOURCE), gen(AVEC_AJOUT)]);
      expect(appelsGeneration()).toBe(2);
      expect(message(1)).toMatch(/LA SECTION DEMANDÉE PAR LA CONSIGNE N'A PAS ÉTÉ AJOUTÉE/);
      expect(message(1)).toContain('2. [AJOUTER — section H2]');
      expect(article.constatConsigne.apres.insuffisantes).toEqual([]);
    });

    test('le plan PRIME sur la lecture par mots-clés, dans les deux sens', async () => {
      // Mots-clés : « dans les H2 » → cible « titres ». Plan : rien de mesurable.
      const a = await lancer([gen(SOURCE)], {
        instruction: 'Ajoute le mot-clé dans les H2',
        planConsigne: [{ type: 'changer', cible: 'paragraphes', ou: '', quoi: 'Placer le mot-clé dans le texte.', extrait: 'Ajoute le mot-clé', passages: [] }],
      });
      expect(a.article.constatConsigne).toBeNull();
      expect(appelsGeneration()).toBe(1);
      callClaudeWithProgress.mockClear();
      // Mots-clés : rien. Plan : changer l'introduction → mesurée, donc relancée si identique.
      const b = await lancer([gen(SOURCE), gen(SOURCE), gen(SOURCE)], {
        instruction: 'Revois le début du texte',
        planConsigne: [{ type: 'changer', cible: 'introduction', ou: '', quoi: 'Réécrire l\'introduction.', extrait: 'Revois le début du texte', passages: [] }],
      });
      expect(b.article.constatConsigne.cibles).toEqual(['intro']);
      expect(appelsGeneration()).toBe(3);
    });

    test('REFONTE : l\'ajout du plan n\'est pas compté non plus — une refonte refait son plan', async () => {
      const { article } = await lancer([gen(SOURCE)], { depth: 'refonte' });
      expect(article.constatConsigne.cibles).toEqual(['corps']);
      expect(message()).toContain('2. [AJOUTER — section H2]');
    });
  });

  describe('repli et périmètre', () => {
    test('plan VIDE (lecture en échec) : tout se passe comme avant elle — mots-clés et bloc sans instructions', async () => {
      const { article } = await lancer([gen(AVEC_AJOUT)], { planConsigne: [] });
      expect(article.constatConsigne.cibles).toEqual(['ajout']);       // lu par `detecterCibles`
      expect(message()).toMatch(/Découpe-la en demandes — une par verbe/);
      expect(message()).not.toMatch(/instructions numérotées/);
    });

    test('plan absent ou malformé : aucun plantage', async () => {
      for (const planConsigne of [undefined, null, 'texte', [null, {}, { quoi: '' }]]) {
        callClaudeWithProgress.mockClear();
        // eslint-disable-next-line no-await-in-loop
        await lancer([gen(AVEC_AJOUT)], { planConsigne });
        expect(message()).toMatch(/Découpe-la en demandes/);
      }
    });

    test('écran interactif (pas de fil conducteur) : un plan est IGNORÉ, le message ne change pas', async () => {
      const { article } = await lancer([gen(SOURCE)], { consigneFilConducteur: false });
      expect(message()).not.toMatch(/À EXÉCUTER DEMANDE PAR DEMANDE/);
      expect(message()).not.toContain('Retirer les mentions datées.');
      expect(message()).toMatch(/CONCLUSIONS DE L'AUDIT \(elles pilotent la réécriture\)/);
      expect(article.constatConsigne).toBeNull();
    });

    test('ligne de lot sans texte de consigne : un plan est ignoré', async () => {
      await lancer([gen(SOURCE)], { instruction: '' });
      expect(message()).not.toMatch(/À EXÉCUTER DEMANDE PAR DEMANDE/);
    });
  });
});

describe('runQatRewrite — une refonte qui recopie l\'article est mesurée, puis relancée', () => {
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
  const corps = (ph) => `<p>${ph.slice(0, 2).join(' ')}</p>`
    + `<h2>Essences</h2><p>${ph.slice(2, 6).join(' ')}</p>`
    + `<h2>Pose</h2><p>${ph.slice(6, 10).join(' ')}</p><p>${ph.slice(10, 12).join(' ')}</p>`
    + `<h2>Budget</h2><p>${ph.slice(12).join(' ')}</p>`;
  const SOURCE = corps(PHRASES);
  const REECRIT = corps(NEUVES);
  const gen = (html) => ({ h1: 'T', article_html: html, mot_cle_retenu: 'x' });
  const promptDe = (n) => callClaudeWithProgress.mock.calls
    .filter(([, , , , label]) => !/Mise en gras/i.test(String(label || '')))[n][1].messages[0].content;

  const lancer = async (generations, extra = {}) => {
    const file = [...generations];
    callClaudeWithProgress.mockImplementation(async (...args) => {
      if (/Mise en gras/i.test(String(args[4] || ''))) return reply({ passages: [] });
      const next = file.shift();
      if (next instanceof Error) throw next;
      return reply(next);
    });
    const steps = [];
    const r = await runQatRewrite({
      ...baseArgs(SOURCE), depth: 'refonte', onStep: (m) => steps.push(m), ...extra,
    });
    return { ...r, steps };
  };

  test('article rendu TEL QUEL, sans aucune consigne : UNE relance, qui chiffre et cite', async () => {
    const { article, steps } = await lancer([gen(SOURCE), gen(REECRIT)]);
    expect(appelsGeneration()).toBe(2);
    expect(promptDe(1)).toMatch(/LA REFONTE N'A PAS RÉÉCRIT L'ARTICLE/);
    expect(promptDe(1)).toMatch(/14 phrase\(s\) du corps sur 14 \(100 %\)/);
    expect(promptDe(1)).toContain(PHRASES[0]);
    // Aucune consigne n'a été saisie : la reprise ne doit pas en inventer une.
    expect(promptDe(1)).not.toMatch(/LA CONSIGNE DE L'ÉQUIPE/);
    expect(article.html).toContain('Pour une toiture couverte');
    expect(article.constatConsigne).toMatchObject({ cibles: ['corps'], relance: true, relances: 1, retenue: 'reprise' });
    expect(article.constatConsigne.avant.mesures.corps).toEqual({ phrases: 14, reprises: 14, part: 1 });
    expect(article.constatConsigne.apres.mesures.corps).toEqual({ phrases: 14, reprises: 0, part: 0 });
    expect(article.constatConsigne.apres.insuffisantes).toEqual([]);
    expect(steps.join('\n')).toMatch(/Refonte : 14 phrase\(s\) du corps sur 14 recopiées ou calquées sur l'original \(100 %\)/);
    expect(steps.join('\n')).toMatch(/Après reprise, la refonte réécrit bien le texte/);
  });

  test('refonte réécrite du premier coup : un seul appel, rien à signaler', async () => {
    const { article, steps } = await lancer([gen(REECRIT)]);
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne).toMatchObject({ cibles: ['corps'], relance: false });
    expect(article.constatConsigne.apres.insuffisantes).toEqual([]);
    expect(steps.join('\n')).not.toMatch(/Refonte :/);
  });

  test('JAMAIS plus de deux relances ; l\'article est livré quand même, et le constat le DIT', async () => {
    const { article, steps } = await lancer([gen(SOURCE), gen(SOURCE), gen(SOURCE)]);
    expect(appelsGeneration()).toBe(3);
    expect(article.html).toContain('Le chevron en épicéa');          // non bloquant
    expect(article.constatConsigne.relances).toBe(2);
    expect(article.constatConsigne.apres.insuffisantes).toEqual(['corps']);
    expect(steps.join('\n')).toMatch(/encore trop proche de l'original : corps/);
  });

  test('une relance MOINS réécrite que la première n\'est pas retenue', async () => {
    const moitie = corps([...PHRASES.slice(0, 7), ...NEUVES.slice(7)]);   // 50 % : rejetée, mais meilleure
    const { article } = await lancer([gen(moitie), gen(SOURCE), gen(SOURCE)]);
    expect(article.html).toContain('Avant le chantier');   // phrase neuve : c'est bien la 1re génération
    expect(article.constatConsigne.retenue).toBe('premiere');
    expect(article.constatConsigne.apres.mesures.corps.part).toBe(0.5);
  });

  test('MAJ CIBLÉE : un texte conservé est NORMAL — aucune mesure du corps, aucune relance', async () => {
    const { article } = await lancer([gen(SOURCE)], { depth: 'ciblee' });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne).toBeNull();
  });

  test('RESTRUCTURATION : le fond se garde, le corps n\'est pas mesuré', async () => {
    const { article } = await lancer([gen(SOURCE)], { depth: 'restructuration' });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatConsigne).toBeNull();
  });

  test('une relance dont l\'APPEL échoue ne fait pas perdre la première génération', async () => {
    const { article, steps } = await lancer([gen(SOURCE), new Error('overloaded')]);
    expect(article.html).toContain('Le chevron en épicéa');
    expect(steps.join('\n')).toMatch(/génération précédente conservée/);
  });

  test('le budget d\'ÉCHECS d\'une refonte ne grandit pas : 3 réponses illisibles, 3 appels', async () => {
    // Les deux relances s'ajoutent au budget ; elles ne doivent pas offrir deux
    // essais de plus à une génération qui échoue (payés pour rien).
    callClaudeWithProgress.mockResolvedValue({ text: 'Voilà votre article !', usage: {} });
    await expect(runQatRewrite({ ...baseArgs(SOURCE), depth: 'refonte' }))
      .rejects.toThrow(/pas produit d'article exploitable après 3 essais/);
    expect(appelsGeneration()).toBe(3);
  });

  test('le constat persisté ne porte pas les phrases d\'origine', async () => {
    const { article } = await lancer([gen(SOURCE), gen(REECRIT)]);
    expect(JSON.stringify(article.constatConsigne)).not.toContain('Le chevron en épicéa');
  });

  // ── LE CALQUE PHRASE À PHRASE (15/12/2026) ──────────────────────────────────
  // Premier lot relancé en production après le correctif : chaque phrase gardée,
  // trois mots changés (« absorbe » → « encaisse »). L'ancien seuil n'y voyait
  // que 13 % de phrases reprises et laissait passer ; le rédacteur, lui, n'a vu
  // aucune refonte.
  test('un CALQUE (chaque phrase gardée, trois mots changés) est rejeté et relancé', async () => {
    const calquer = (ph) => ph.split(' ')
      .map((mot, i) => (i === 2 ? 'vraiment' : i === 5 ? 'souvent' : i === 8 ? 'ainsi' : mot)).join(' ');
    const { article } = await lancer([gen(corps(PHRASES.map(calquer))), gen(REECRIT)]);
    expect(appelsGeneration()).toBe(2);
    expect(promptDe(1)).toMatch(/LA REFONTE N'A PAS RÉÉCRIT L'ARTICLE/);
    // La relance montre la paire : phrase d'origine, puis phrase calquée.
    expect(promptDe(1)).toContain(`« ${PHRASES[0]} »\n      → « ${calquer(PHRASES[0])} »`);
    expect(article.html).toContain('Pour une toiture couverte');
    expect(article.constatConsigne.avant.mesures.corps.part).toBe(1);
  });

  // La même règle, dans le bloc d'ampleur du prompt système, a laissé la première
  // génération à 72 % de phrases reprises ; en fin de message, à la relance, elle
  // l'a fait tomber à 13 %. Elle est donc écrite en fin de message DÈS le 1er essai.
  describe('la règle du contrôle est écrite à la fin du message, dès le premier essai', () => {
    test('refonte : le bloc ferme le message, après les contraintes de rédaction', async () => {
      await lancer([gen(REECRIT)]);
      const message = promptDe(0);
      const controle = message.indexOf('CONTRÔLE DE RÉÉCRITURE');
      expect(controle).toBeGreaterThan(message.indexOf('AUCUNE phrase de plus de 20 mots'));
      expect(controle).toBeGreaterThan(message.indexOf('CONCLUSIONS DE L\'AUDIT'));
      expect(message.indexOf('Produis maintenant le JSON')).toBeGreaterThan(controle);
      expect(message).toMatch(/partage la MOITIÉ de ses mots/);
    });

    test('refonte : l\'article d\'origine est présenté comme la source des faits, pas comme un texte à polir', async () => {
      await lancer([gen(REECRIT)]);
      expect(promptDe(0)).toMatch(/ARTICLE D'ORIGINE \(HTML — source des faits, des liens et des médias ; sa prose n'est pas à reprendre\)/);
    });

    test('refonte menée par une consigne : les passages nommés sont annoncés aussi', async () => {
      await lancer([gen(REECRIT)], { consigneFilConducteur: true, instruction: 'Change l\'introduction et les H2' });
      expect(promptDe(0)).toMatch(/demande de changer les titres H2, l'introduction/);
    });

    test('MAJ ciblée : ni bloc de contrôle, ni nouvel en-tête — son message ne change pas', async () => {
      await lancer([gen(SOURCE)], { depth: 'ciblee' });
      expect(promptDe(0)).not.toMatch(/CONTRÔLE DE RÉÉCRITURE/);
      expect(promptDe(0)).toMatch(/ARTICLE D'ORIGINE \(HTML — à réécrire\)/);
    });

    test('le bloc d\'ampleur ne décrit plus le contrôle : « un ou deux mots près » avait été pris au mot', async () => {
      await lancer([gen(REECRIT)]);
      const systeme = callClaudeWithProgress.mock.calls[0][1].system.map((b) => b.text).join('\n');
      expect(systeme).toMatch(/RÉÉCRIRE N'EST PAS RECOPIER/);
      expect(systeme).not.toMatch(/un ou deux mots près/);
      expect(promptDe(0)).not.toMatch(/un ou deux mots près/);
    });

    test('le socle système mis en cache ne bouge pas : la règle vit dans le message utilisateur', async () => {
      await lancer([gen(REECRIT)]);
      const socleRefonte = callClaudeWithProgress.mock.calls[0][1].system[0];
      callClaudeWithProgress.mockClear();
      await lancer([gen(SOURCE)], { depth: 'ciblee' });
      const socleCiblee = callClaudeWithProgress.mock.calls[0][1].system[0];
      expect(socleRefonte.cache_control).toBeTruthy();
      expect(socleRefonte.text).toBe(socleCiblee.text);
      expect(socleRefonte.text).not.toMatch(/CONTRÔLE DE RÉÉCRITURE/);
    });
  });

  test('le prompt de REFONTE sépare ce qui se garde de ce qui se réécrit ; celui d\'une MAJ ciblée non', async () => {
    await lancer([gen(REECRIT)]);
    const refonte = callClaudeWithProgress.mock.calls[0][1].system.map((b) => b.text).join('\n');
    expect(refonte).toMatch(/RÉÉCRIRE N'EST PAS RECOPIER/);
    expect(refonte).toMatch(/c'est la phrase qui les porte qui est neuve/);
    // L'audit écrit parfois « refonte ciblée : conserver la structure… » : le bloc
    // dit que cela vaut pour les informations, pas pour le texte.
    expect(refonte).toMatch(/l'ampleur retenue ici prime/);
    callClaudeWithProgress.mockClear();
    await lancer([gen(SOURCE)], { depth: 'ciblee' });
    const ciblee = callClaudeWithProgress.mock.calls[0][1].system.map((b) => b.text).join('\n');
    expect(ciblee).not.toMatch(/RÉÉCRIRE N'EST PAS RECOPIER/);
  });
});

// ── RECHERCHE WEB GUIDÉE PAR LA CONSIGNE (25/11/2026) ──────────────────────────
// Article réel : consigne « parle du gagnant de la saison 2026… ». Les requêtes de
// l'audit venaient du début de l'article, jamais de la consigne : le gagnant n'était
// dans aucune source, le garde-fou « limite de mémoire » interdisait de l'affirmer.
// ── RÉÉCRITURE CIBLÉE — quand les reprises ne suffisent pas ─────────────────
// Mesuré en production le 15/12/2026 : sur un article déjà refondu par Tonton,
// deux reprises complètes laissaient 66 % de phrases calquées. Une passe dédiée
// reprend alors les seuls paragraphes fautifs.
describe('runQatRewrite — refonte encore calquée après les reprises : passe de réécriture ciblée', () => {
  const gen = (html) => ({ h1: 'T', article_html: html, mot_cle_retenu: 'x' });
  /** Générations servies dans l'ordre ; `passe` répond à la réécriture ciblée. */
  const lancer = async (generations, passe, extra = {}) => {
    const file = [...generations];
    callClaudeWithProgress.mockImplementation(async (...args) => {
      const libelle = String(args[4] || '');
      if (/Mise en gras/i.test(libelle)) return reply({ passages: [] });
      if (/Réécriture ciblée/i.test(libelle)) { if (passe instanceof Error) throw passe; return reply(passe); }
      return reply(file.shift());
    });
    const steps = [];
    const r = await runQatRewrite({
      ...baseArgs(REFONTE_ORIGINE), depth: 'refonte', onStep: (m) => steps.push(m), ...extra,
    });
    return { ...r, steps: steps.join('\n') };
  };
  const TROIS_CALQUES = [gen(REFONTE_CALQUE), gen(REFONTE_CALQUE), gen(REFONTE_CALQUE)];

  test('trois générations calquées, puis UNE passe : le texte rendu est réécrit, le constat le dit', async () => {
    const { article, steps } = await lancer(TROIS_CALQUES, refontePropositions());
    expect(appelsGeneration()).toBe(3);
    expect(appelsReecriture()).toBe(1);
    expect(article.html).toContain('Pour une toiture couverte');
    expect(article.html).not.toContain('reste la pièce de base des charpentes couvertes');
    expect(article.constatConsigne).toMatchObject({
      cibles: ['corps'], relances: 2,
      avant: { mesures: { corps: { phrases: 14, reprises: 14, part: 1 } } },
      apres: { mesures: { corps: { phrases: 14, reprises: 0, part: 0 } }, insuffisantes: [] },
      reecriture: {
        tours: 1, soumis: 5, appliques: 5, rejets: {},
        avant: { reprises: 14, part: 1 }, apres: { reprises: 0, part: 0 },
      },
    });
    expect(steps).toMatch(/Réécriture ciblée : 5 paragraphe\(s\) réécrit\(s\) sur 5 soumis — phrases calquées 100 % → 0 %/);
  });

  test('RÈGLES 8 ET 9 — le lien du paragraphe réécrit sort intact, une seule fois', async () => {
    const { article } = await lancer(TROIS_CALQUES, refontePropositions(), { contentHtml: REFONTE_CALQUE, content: REFONTE_CALQUE });
    expect(article.html.match(/href="https:\/\/isolation-phonique\.com\/sabots\/"/g)).toHaveLength(1);
    expect(article.html).toMatch(/des <a href="https:\/\/isolation-phonique\.com\/sabots\/"[^>]*>sabots métalliques<\/a> tiennent chaque pièce/);
  });

  test('refonte réécrite du premier coup : la passe n\'est JAMAIS appelée', async () => {
    const { article } = await lancer([gen(REFONTE_REECRITE)], refontePropositions());
    expect(appelsGeneration()).toBe(1);
    expect(appelsReecriture()).toBe(0);
    expect(article.constatConsigne.reecriture).toBeUndefined();
  });

  test('MAJ ciblée : le texte est censé rester — la passe n\'est JAMAIS appelée', async () => {
    await lancer([gen(REFONTE_CALQUE)], refontePropositions(), { depth: 'ciblee' });
    expect(appelsReecriture()).toBe(0);
  });

  test('NON BLOQUANTE — la passe échoue : l\'article généré est rendu, le constat garde « peu réécrite »', async () => {
    const { article, steps } = await lancer(TROIS_CALQUES, new Error('529 overloaded'));
    expect(article.html).toContain('reste la pièce de base des charpentes couvertes');
    expect(article.constatConsigne.apres.insuffisantes).toEqual(['corps']);
    expect(article.constatConsigne.reecriture).toMatchObject({ appliques: 0, echec: 'appel en échec (529 overloaded)' });
    expect(steps).toMatch(/Réécriture ciblée : appel en échec/);
  });

  test('la passe ne pose rien (tout refusé) : la mesure des reprises reste celle du constat', async () => {
    const tropCourt = { paragraphes: [1, 2, 3, 4, 5].map((id) => ({ id, texte: 'Le tarif dépend de trois critères.' })) };
    const { article } = await lancer(TROIS_CALQUES, tropCourt);
    expect(article.constatConsigne.apres.mesures.corps).toEqual({ phrases: 14, reprises: 14, part: 1 });
    expect(article.constatConsigne.reecriture.appliques).toBe(0);
  });
});

// ── PLAFOND DE COÛT DE L'ARTICLE (21/12/2026, budgetArticle.js) ──────────────
// Décision d'Andrianina : le total d'un article de lot ne dépasse pas 0,60 $, pour
// les lignes MAJ ciblée ou Refonte avec consigne. Le pipeline remet à la rédaction
// un BUDGET ; une reprise complète ou un tour de réécriture ciblée ne part que
// s'il le couvre. Sans budget (écran interactif, toute autre ligne), rien ne change.
describe('runQatRewrite — plafond de coût de l\'article', () => {
  // Tarifs enregistrés dans Tonton pour Sonnet 5 : 2 $ / 10 $ le million de tokens.
  const PRIX = { 'claude-sonnet-5': { input: 2, output: 10 } };
  const usage = (i, o) => ({ model: 'claude-sonnet-5', input_tokens: i, output_tokens: o });
  const gen = (html) => ({ h1: 'T', article_html: html, mot_cle_retenu: 'x' });
  const repond = (obj, u) => ({ text: JSON.stringify(obj), usage: u });
  /** Une rédaction : 0,15 $. Une passe de réécriture : 0,014 $. Le gras : 0,007 $. */
  const lancer = async (generations, extra = {}) => {
    const file = [...generations];
    callClaudeWithProgress.mockImplementation(async (...args) => {
      const libelle = String(args[4] || '');
      if (/Mise en gras/i.test(libelle)) return repond({ passages: [] }, usage(1000, 500));
      if (/Réécriture ciblée/i.test(libelle)) return repond(refontePropositions(), usage(2000, 1000));
      return repond(file.shift(), usage(20000, 11000));
    });
    const steps = [];
    const r = await runQatRewrite({
      ...baseArgs(REFONTE_ORIGINE), depth: 'refonte', modelPricing: PRIX, onStep: (m) => steps.push(m), ...extra,
    });
    return { ...r, steps: steps.join('\n') };
  };
  const TROIS_CALQUES = [gen(REFONTE_CALQUE), gen(REFONTE_CALQUE), gen(REFONTE_CALQUE)];
  // 0,60 $ de plafond, 0,16 $ déjà dépensés par l'audit, 0,18 $ réservés aux passes
  // qui suivent : 0,26 $ pour la rédaction, 0,11 $ une fois la première payée.
  const BUDGET = { plafondUsd: 0.6, depenseUsd: 0.16, reserveUsd: 0.18 };

  describe('refonte dont seul le CORPS est calqué', () => {
    test('le budget ne couvre pas une reprise ET la passe : UNE rédaction, puis la passe — pas trois rédactions', async () => {
      const { article, steps, tokenUsage } = await lancer(TROIS_CALQUES, { budget: BUDGET });
      expect(appelsGeneration()).toBe(1);
      expect(appelsReecriture()).toBe(1);
      // La passe a fait le travail des deux reprises, pour dix fois moins.
      expect(article.html).toContain('Pour une toiture couverte');
      expect(article.constatConsigne).toMatchObject({
        relances: 0,
        apres: { insuffisantes: [] },
        reecriture: { tours: 1, soumis: 5, appliques: 5 },
      });
      expect(tokenUsage.costUsd).toBeCloseTo(0.15 + 0.014 + 0.007, 6);
      expect(article.constatBudget).toEqual({
        plafondUsd: 0.6, depenseAvantUsd: 0.16, reserveUsd: 0.18,
        depensePhaseUsd: 0.171,
        arrets: [{
          quoi: 'reprise', motif: 'passe_dabord', cibles: ['corps'],
          resteUsd: 0.11, besoinUsd: expect.any(Number),
        }],
      });
      // Une reprise (0,15 $ + 10 %) plus le premier tour de la passe.
      expect(article.constatBudget.arrets[0].besoinUsd).toBeGreaterThan(0.165);
      expect(article.constatBudget.arrets[0].besoinUsd).toBeLessThan(0.2);
      expect(steps).toMatch(/💰 Plafond de coût \(0,60 \$\) : pas de nouvelle rédaction complète — la réécriture ciblée, moins chère, reprend les paragraphes calqués\./);
      expect(steps).not.toMatch(/nouvelle rédaction \(1\/2\)/);
    });

    test('le budget couvre tout : les reprises partent comme avant, le plafond n\'a rien empêché', async () => {
      const { article, steps } = await lancer(TROIS_CALQUES, { budget: { plafondUsd: 5, depenseUsd: 0, reserveUsd: 0 } });
      expect(appelsGeneration()).toBe(3);
      expect(appelsReecriture()).toBe(1);
      expect(article.constatConsigne.relances).toBe(2);
      expect(article.constatBudget).toMatchObject({ plafondUsd: 5, arrets: [] });
      expect(steps).not.toMatch(/💰/);
    });

    test('budget déjà entamé par un audit cher : ni reprise ni passe — le gras, lui, tourne toujours', async () => {
      const { article, steps } = await lancer(TROIS_CALQUES, { budget: { plafondUsd: 0.6, depenseUsd: 0.30, reserveUsd: 0.18 } });
      expect(appelsGeneration()).toBe(1);
      expect(appelsReecriture()).toBe(0);
      expect(appelsGras()).toBe(1);
      // Le texte reste calqué, et tout le dit : le constat, le rapport de la passe, le journal.
      expect(article.html).toContain('reste la pièce de base des charpentes couvertes');
      expect(article.constatConsigne.apres.insuffisantes).toEqual(['corps']);
      expect(article.constatConsigne.reecriture).toMatchObject({ tours: 0, appliques: 0, budget: { arret: true, nonSoumis: 5 } });
      expect(article.constatBudget.arrets).toEqual([
        { quoi: 'reprise', motif: 'passe_dabord', cibles: ['corps'], resteUsd: 0, besoinUsd: expect.any(Number) },
        { quoi: 'reecriture', motif: 'plafond', arret: true, nonSoumis: 5 },
      ]);
      expect(steps).toMatch(/💰 Réécriture ciblée \(1\/2\) non lancée : le plafond de coût de l'article est atteint/);
    });

    test('la PREMIÈRE rédaction n\'est jamais sous garde-fou : budget nul, l\'article sort quand même', async () => {
      const { article } = await lancer([gen(REFONTE_REECRITE)], { budget: { plafondUsd: 0.6, depenseUsd: 0.6, reserveUsd: 0.18 } });
      expect(appelsGeneration()).toBe(1);
      expect(article.html).toContain('Pour une toiture couverte');
      expect(article.constatBudget.arrets).toEqual([]);
    });
  });

  describe('MAJ ciblée : la consigne demande une section, elle manque', () => {
    const CONSIGNE = 'Enlèves les infos obsolètes et ajoutes un nouveau H2';
    const SOURCE = '<p>Fondée en 1976 aux États-Unis, la plateforme distribue des millions de places chaque année.</p>'
      + '<p>Acheter une place de concert en ligne semble simple, mais le parcours reste complexe pour beaucoup.</p>'
      + '<h2>Ticketnet, entité française</h2><p>a</p><h2>Compte et inscription</h2><p>b</p>'
      + '<h2>Transférer un billet</h2><p>c</p><h2>FAQ</h2><p>e</p>';
    const AVEC_AJOUT = SOURCE.replace('<h2>FAQ</h2>', '<h2>Les recours en cas d\'annulation</h2><p>z</p><h2>FAQ</h2>');
    const cible = (generations, budget) => lancer(generations, {
      ...baseArgs(SOURCE), depth: 'ciblee', consigneFilConducteur: true, instruction: CONSIGNE, modelPricing: PRIX, budget,
    });

    test('le budget couvre une rédaction : la reprise part, la section est ajoutée', async () => {
      const { article } = await cible([gen(SOURCE), gen(AVEC_AJOUT)], { plafondUsd: 0.6, depenseUsd: 0.05, reserveUsd: 0.18 });
      expect(appelsGeneration()).toBe(2);
      expect(article.html).toContain('Les recours en cas d\'annulation');
      expect(article.constatConsigne.apres.insuffisantes).toEqual([]);
      expect(article.constatBudget.arrets).toEqual([]);
    });

    test('le budget ne la couvre pas : pas de reprise, le manque est dit avec les montants', async () => {
      const { article, steps } = await cible([gen(SOURCE), gen(AVEC_AJOUT)], BUDGET);
      expect(appelsGeneration()).toBe(1);
      expect(article.html).not.toContain('Les recours en cas d\'annulation');
      expect(article.constatConsigne.apres.insuffisantes).toEqual(['ajout']);
      expect(article.constatBudget.arrets).toEqual([
        { quoi: 'reprise', motif: 'plafond', cibles: ['ajout'], resteUsd: 0.11, besoinUsd: 0.165 },
      ]);
      expect(steps).toMatch(/💰 Plafond de coût \(0,60 \$\) : la reprise de la consigne n'est pas lancée \(il reste 0,11 \$, une rédaction en coûte environ 0,1[67] \$\) — à reprendre en relecture\./);
    });
  });

  test('SANS budget : aucun garde-fou, aucun constat de budget — les trois rédactions d\'avant', async () => {
    const { article, steps } = await lancer(TROIS_CALQUES);
    expect(appelsGeneration()).toBe(3);
    expect(article.constatBudget).toBeNull();
    expect(steps).not.toMatch(/💰|Plafond de coût/);
  });
});

// ── RÈGLE 14 — AUCUNE PERSONNE INVENTÉE ─────────────────────────────────────
// Relevé en production le 15/12/2026 : le modèle écrivait une signature d'auteur
// expert (nom, titre, certification) pour répondre à l'action « Ajouter un auteur
// expert identifiable » de l'audit. Personne de réel : Tonton n'a aucune donnée
// d'auteur. La consigne l'interdit, et le code retire ce qui passe quand même.
describe('runQatRewrite — aucune signature d\'auteur inventée', () => {
  const CORPS = '<h2>Les fermes de charpente</h2><p>La ferme reprend les charges de la toiture et les transmet aux murs porteurs du bâtiment.</p>';
  const SIGNATURE = '<p>Article rédigé avec la relecture technique de Julien Marchetti, <strong>expert certifié</strong> en charpente bois, membre d\'un bureau d\'études structure. Dernière mise à jour : 15 décembre 2026.</p>';
  const rendre = (article_html) => callClaudeWithProgress.mockResolvedValue(reply({ h1: 'T', article_html, mot_cle_retenu: 'x' }));
  const promptEnvoye = () => callClaudeWithProgress.mock.calls[0][1].messages[0].content;

  test.each(['refonte', 'ciblee'])('la règle est dite à la FIN du message, quelle que soit l\'ampleur (%s)', async (depth) => {
    rendre(CORPS);
    await runQatRewrite({ ...baseArgs('<p>Ancien texte.</p>'), depth });
    const p = promptEnvoye();
    expect(p).toMatch(/AUCUNE PERSONNE INVENTÉE — prime sur l'audit/);
    expect(p).toMatch(/Le code retire toute signature/);
    // Après les contraintes rédactionnelles, juste avant la demande de JSON : là
    // où une règle est lue (règle 13).
    expect(p.indexOf('AUCUNE PERSONNE INVENTÉE')).toBeGreaterThan(p.indexOf('AUCUNE phrase de plus de 20 mots'));
    expect(p.indexOf('AUCUNE PERSONNE INVENTÉE')).toBeLessThan(p.indexOf('Produis maintenant le JSON'));
  });

  test('le socle système mis en cache ne porte PAS la règle (il doit rester identique à l\'audit)', async () => {
    rendre(CORPS);
    await runQatRewrite(baseArgs('<p>Ancien texte.</p>'));
    const systeme = JSON.stringify(callClaudeWithProgress.mock.calls[0][1].system);
    expect(systeme).not.toMatch(/AUCUNE PERSONNE INVENT/);
  });

  test('la signature inventée est RETIRÉE du texte rendu, sans relancer la génération ; la date reste', async () => {
    rendre(`${SIGNATURE}${CORPS}`);
    const etapes = [];
    const { article } = await runQatRewrite({ ...baseArgs(`<p>Ancien texte.</p>${CORPS}`), depth: 'ciblee', onStep: (m) => etapes.push(m) });
    expect(article.html).not.toMatch(/Julien Marchetti/);
    expect(article.html).not.toMatch(/relecture technique/);
    expect(article.html).toMatch(/Dernière mise à jour : 15 décembre 2026\./);
    expect(article.html).toMatch(/La ferme reprend les charges/);
    expect(appelsGeneration()).toBe(1);
    expect(article.constatSignature).toEqual({
      retirees: [{ nom: 'Julien Marchetti', phrase: expect.stringContaining('Julien Marchetti') }],
      signalees: [],
    });
    expect(etapes.join('\n')).toMatch(/1 signature\(s\) d'auteur inventée\(s\) retirée\(s\) par le code \(« Julien Marchetti »\)/);
  });

  test('un auteur DÉJÀ dans l\'article d\'origine est gardé : aucun constat', async () => {
    const origine = `<p>Rédigé par Paul Martin, artisan charpentier depuis 2004.</p>${CORPS}`;
    rendre(`<p>Article rédigé par Paul Martin, artisan charpentier.</p>${CORPS}`);
    const { article } = await runQatRewrite({ ...baseArgs(origine), depth: 'ciblee' });
    expect(article.html).toMatch(/Article rédigé par Paul Martin, artisan charpentier\./);
    expect(article.constatSignature).toBeNull();
  });

  test('un auteur donné dans la CONSIGNE est gardé', async () => {
    rendre(`<p>Article rédigé par Paul Martin, artisan charpentier.</p>${CORPS}`);
    const { article } = await runQatRewrite({
      ...baseArgs(`<p>Ancien texte.</p>${CORPS}`), depth: 'ciblee',
      instruction: 'Signe l\'article : Paul Martin, artisan charpentier.',
    });
    expect(article.html).toMatch(/Article rédigé par Paul Martin/);
    expect(article.constatSignature).toBeNull();
  });

  test('RÈGLES 8 ET 9 — dans un paragraphe qui porte un lien, la signature est SIGNALÉE et le lien reste', async () => {
    const lien = '<a href="https://isolation-phonique.com/guide/">notre guide</a>';
    const origine = `<p>Voir ${lien} avant de commencer les travaux.</p>${CORPS}`;
    rendre(`<p>Article rédigé par Julien Meyrand, expert certifié RGE. Voir ${lien} avant de commencer les travaux.</p>${CORPS}`);
    const { article } = await runQatRewrite({ ...baseArgs(origine), depth: 'ciblee' });
    expect(article.html).toMatch(/Julien Meyrand/);
    expect(article.html).toMatch(/href="https:\/\/isolation-phonique\.com\/guide\/"/);
    expect(article.constatSignature).toEqual({
      retirees: [],
      signalees: [{ nom: 'Julien Meyrand', phrase: expect.stringContaining('Julien Meyrand') }],
    });
  });

  test('sans signature : aucun constat, et rien n\'est dit', async () => {
    rendre(CORPS);
    const etapes = [];
    const { article } = await runQatRewrite({ ...baseArgs(`<p>Ancien texte.</p>${CORPS}`), depth: 'ciblee', onStep: (m) => etapes.push(m) });
    expect(article.constatSignature).toBeNull();
    expect(etapes.join('\n')).not.toMatch(/signature/i);
  });
});

describe('recherche web guidée par la consigne', () => {
  const OK = reply({ h1: 'T', article_html: '<h2>A</h2><p>B</p>', mot_cle_retenu: 'x' });
  const GAGNANT = { title: 'Les Intrépides sacrés', url: 'https://exemple.fr/gagnant', content: 'Les Intrépides ont remporté la finale du 29 mai 2026.' };
  const CONSIGNE = 'Parle de la liste des participants, du gagnant de la saison 2026 et du déroulement de cette année.';

  const lancer = async (extra = {}) => {
    callClaudeWithProgress.mockResolvedValue(OK);
    await runQatRewrite({ ...baseArgs('<p>Ancien texte sur la saison 10.</p>'), ...extra });
    const call = callClaudeWithProgress.mock.calls.find(([, , , , label]) => !/Mise en gras/i.test(String(label || '')));
    return {
      user: call[1].messages[0].content,
      system: (call[1].system || []).map((b) => b.text).join('\n'),
    };
  };

  test('une consigne qui réclame des faits déclenche une requête dédiée, et ses sources passent EN TÊTE', async () => {
    callClaude.mockResolvedValue({ text: '["La meilleure boulangerie de France saison 13 gagnant finale 2026"]', usage: {} });
    searchWeb.mockResolvedValue([GAGNANT]);
    const { user } = await lancer({
      instruction: CONSIGNE,
      sources: [{ title: 'Ancien jury', url: 'https://a.test/old', content: 'Bruno Cormerais, saison 10.' }],
    });
    expect(searchWeb).toHaveBeenCalledWith('La meilleure boulangerie de France saison 13 gagnant finale 2026');
    expect(user).toContain('[CONSIGNE] Les Intrépides sacrés');
    expect(user).toContain('ont remporté la finale du 29 mai 2026');
    expect(user.indexOf('[CONSIGNE] Les Intrépides')).toBeLessThan(user.indexOf('Ancien jury'));
    expect(user).toMatch(/cherchées pour répondre à la consigne/);
    expect(user).toMatch(/la règle « sans source, abstiens-toi » ne s'applique plus/);
  });

  test('la requête est écrite à partir de la CONSIGNE (Haiku la reçoit)', async () => {
    callClaude.mockResolvedValue({ text: '[]', usage: {} });
    await lancer({ instruction: CONSIGNE });
    const envoye = callClaude.mock.calls[0][1].messages[0].content;
    expect(envoye).toContain('gagnant de la saison 2026');
    expect(envoye).toMatch(/FAITS PRÉCIS OU RÉCENTS/);
  });

  test('consigne de style : Haiku répond [] → aucune recherche, aucun bloc [CONSIGNE]', async () => {
    callClaude.mockResolvedValue({ text: '[]', usage: {} });
    const { user } = await lancer({ instruction: 'Change les H2 et le chapô.' });
    expect(searchWeb).not.toHaveBeenCalled();
    expect(user).not.toContain('[CONSIGNE]');
    expect(user).not.toMatch(/cherchées pour répondre/);
  });

  test('sans consigne : aucun appel de requête, aucune recherche (comportement inchangé)', async () => {
    await lancer({});
    expect(callClaude).not.toHaveBeenCalled();
    expect(searchWeb).not.toHaveBeenCalled();
  });

  test("une source déjà fournie par l'audit n'est pas dupliquée", async () => {
    callClaude.mockResolvedValue({ text: '["gagnant saison 13 2026"]', usage: {} });
    searchWeb.mockResolvedValue([GAGNANT, { title: 'Déjà là', url: 'https://a.test/old', content: 'x' }]);
    const { user } = await lancer({
      instruction: CONSIGNE,
      sources: [{ title: 'Déjà là', url: 'https://a.test/old', content: 'x' }],
    });
    expect(user.match(/Déjà là/g)).toHaveLength(1);
    expect(user).toContain('[CONSIGNE] Les Intrépides sacrés');
  });

  test('une recherche qui échoue ne bloque pas la génération', async () => {
    callClaude.mockResolvedValue({ text: '["gagnant saison 13 2026"]', usage: {} });
    searchWeb.mockRejectedValue(new Error('429'));
    const { user } = await lancer({ instruction: CONSIGNE });
    expect(user).not.toContain('[CONSIGNE]');
    expect(appelsGeneration()).toBe(1);
  });

  test("l'extraction des requêtes qui échoue ne bloque pas la génération", async () => {
    callClaude.mockRejectedValue(new Error('overloaded'));
    await lancer({ instruction: CONSIGNE });
    expect(searchWeb).not.toHaveBeenCalled();
    expect(appelsGeneration()).toBe(1);
  });

  test('jamais plus de 2 requêtes ni de 4 sources ajoutées', async () => {
    callClaude.mockResolvedValue({ text: '["a","b","c"]', usage: {} });
    searchWeb.mockImplementation(async (q) => [1, 2, 3].map((n) => ({ title: `R-${q}-${n}`, url: `https://x.test/${q}/${n}`, content: 'c' })));
    const { user } = await lancer({ instruction: CONSIGNE });
    expect(searchWeb).toHaveBeenCalledTimes(2);
    expect(user.match(/### SOURCE \d+ — \[CONSIGNE\]/g)).toHaveLength(4);
  });

  test("une exclusion (« ne parle pas des autres saisons ») prime sur « conservé à l'identique » — consigne de lot", async () => {
    const { system } = await lancer({
      instruction: 'Ne parle pas des autres saisons, seulement de cette année.', consigneFilConducteur: true, depth: 'ciblee',
    });
    expect(system).toMatch(/Quand la consigne EXCLUT un sujet/);
    expect(system).toMatch(/ce retrait prime sur « conservé à l'identique »/);
  });

  test("la même règle est portée par la consigne de l'écran interactif", async () => {
    const { system } = await lancer({ instruction: 'Ne parle pas des autres saisons.' });
    expect(system).toMatch(/INSTRUCTION SPÉCIFIQUE DE L'ÉQUIPE/);
    expect(system).toMatch(/Quand la consigne EXCLUT un sujet/);
  });

  test("sans consigne : la règle d'exclusion n'est pas ajoutée", async () => {
    const { system } = await lancer({});
    expect(system).not.toMatch(/EXCLUT un sujet/);
  });
});

// ── LA CONSIGNE EXCLUT D'AUTRES SAISONS (25/11/2026) ───────────────────────────
// Article réel, refonte, consigne « ne parle pas des autres saisons » : la section
// « La saison 10 » (titre, paragraphes, tableau) est restée malgré la règle du prompt.
// Un juge (petit modèle) liste les passages restants ; chaque citation est vérifiée
// dans le texte ; une seule relance, avec repli sur la génération d'avant.
describe('runQatRewrite — la consigne exclut les autres saisons : vérifiée, puis relancée une fois', () => {
  const P_VIEUX_1 = "La dixième saison s'est achevée en mai 2023 sur un duel inédit à Bordeaux.";
  const P_VIEUX_2 = 'Le gagnant de la saison 10 a construit sa notoriété sur la durée.';
  const COURANT = '<h2>La finale de la saison 2026</h2><p>Les Intrépides ont remporté la finale du 29 mai 2026 sur M6.</p>';
  const VIEUX = `<h2>La saison 10, un repère</h2><p>${P_VIEUX_1}</p><p>${P_VIEUX_2}</p>`;
  const SOURCE = `${COURANT}${VIEUX}`;
  const PROPRE = `${COURANT}<h2>Les participants de cette année</h2><p>Dix boulangeries ont défendu leur région pendant toute la saison.</p>`;
  const CONSIGNE = 'Parle du gagnant de la saison 2026. Ne parle pas des autres saisons mais seulement de cette année.';

  const juges = [];
  const gen = (html) => ({ h1: 'T', article_html: html, mot_cle_retenu: 'x' });
  const appelsJuge = () => callClaude.mock.calls.filter(([, p]) => /passages hors périmètre/.test(String((p && p.system) || ''))).length;

  beforeEach(() => {
    juges.length = 0;
    callClaude.mockImplementation(async (_k, params) => {
      if (/passages hors périmètre/.test(String((params && params.system) || ''))) {
        const next = juges.shift();
        if (next instanceof Error) throw next;
        return { text: JSON.stringify({ passages: (next || []).map((citation) => ({ citation })) }), usage: {} };
      }
      return { text: '[]', usage: {} };
    });
  });

  const lancer = async (generations, extra = {}) => {
    const file = [...generations];
    callClaudeWithProgress.mockImplementation(async (...args) => {
      if (/Mise en gras/i.test(String(args[4] || ''))) return reply({ passages: [] });
      const next = file.shift();
      if (next instanceof Error) throw next;
      return reply(next);
    });
    const steps = [];
    const r = await runQatRewrite({
      ...baseArgs(SOURCE), depth: 'refonte', instruction: CONSIGNE,
      onStep: (m) => steps.push(m), ...extra,
    });
    return { ...r, steps };
  };
  const promptDe = (n) => callClaudeWithProgress.mock.calls
    .filter(([, , , , label]) => !/Mise en gras/i.test(String(label || '')))[n][1].messages[0].content;

  test('passages restants → UNE relance dont le prompt les cite ; la génération propre est retenue', async () => {
    juges.push([P_VIEUX_1, P_VIEUX_2], []);
    const { article, steps } = await lancer([gen(SOURCE), gen(PROPRE)]);
    expect(appelsGeneration()).toBe(2);
    expect(promptDe(1)).toMatch(/LA CONSIGNE EXCLUT LES AUTRES SAISONS/);
    expect(promptDe(1)).toContain(P_VIEUX_1);
    expect(promptDe(1)).toContain(P_VIEUX_2);
    expect(article.html).toContain('Les participants de cette année');
    expect(article.html).not.toContain('saison 10');
    expect(article.constatExclusion).toMatchObject({ actif: true, relance: true, avant: 2, apres: 0 });
    expect(steps.join('\n')).toMatch(/Après reprise, plus aucun passage/);
  });

  test("refonte ET MAJ ciblée : le contrôle ne dépend pas de l'ampleur", async () => {
    juges.push([P_VIEUX_1], []);
    await lancer([gen(SOURCE), gen(PROPRE)], { depth: 'ciblee', consigneFilConducteur: true });
    expect(appelsGeneration()).toBe(2);
  });

  test('génération conforme : un juge, AUCUNE relance', async () => {
    juges.push([]);
    const { article } = await lancer([gen(PROPRE)]);
    expect(appelsGeneration()).toBe(1);
    expect(appelsJuge()).toBe(1);
    expect(article.constatExclusion).toMatchObject({ actif: true, relance: false, avant: 0 });
  });

  test('une citation INVENTÉE par le juge ne déclenche rien', async () => {
    juges.push(["Une phrase que le modèle a imaginée et qui ne figure nulle part dans l'article"]);
    const { article } = await lancer([gen(PROPRE)]);
    expect(appelsGeneration()).toBe(1);
    expect(article.constatExclusion.avant).toBe(0);
  });

  test('PLAFOND DE COÛT : le budget ne couvre pas une rédaction de plus — pas de relance, les passages sont signalés', async () => {
    juges.push([P_VIEUX_1, P_VIEUX_2]);
    const { article, steps } = await lancer([gen(SOURCE), gen(PROPRE)], { budget: { plafondUsd: 0.6, depenseUsd: 0.42, reserveUsd: 0.18 } });
    expect(appelsGeneration()).toBe(1);
    expect(article.constatExclusion).toMatchObject({ actif: true, relance: false, avant: 2 });
    expect(article.constatBudget.arrets).toEqual([
      { quoi: 'reprise_exclusion', motif: 'plafond', resteUsd: 0, besoinUsd: expect.any(Number) },
    ]);
    expect(steps.join('\n')).toMatch(/💰 Plafond de coût \(0,60 \$\) : pas de nouvelle rédaction pour les autres saisons/);
    expect(steps.join('\n')).toMatch(/2 passage\(s\) parlant d'une autre saison restent — à retirer en relecture/);
  });

  test("JAMAIS plus d'une relance, même si les passages restent", async () => {
    juges.push([P_VIEUX_1], [P_VIEUX_1]);
    const { article, steps } = await lancer([gen(SOURCE), gen(SOURCE)]);
    expect(appelsGeneration()).toBe(2);
    expect(article.constatExclusion).toMatchObject({ relance: true, avant: 1, apres: 1 });
    expect(article.constatExclusion.passages).toEqual([P_VIEUX_1]);
    expect(steps.join('\n')).toMatch(/restent — à retirer en relecture/);
  });

  test("une reprise PIRE que la première n'est pas retenue", async () => {
    const pire = `${COURANT}${VIEUX}<h2>La saison 9</h2><p>Un autre duel a eu lieu pendant la saison 9 à Lyon.</p>`;
    juges.push([P_VIEUX_1], [P_VIEUX_1, P_VIEUX_2]);
    const { article, steps } = await lancer([gen(SOURCE), gen(pire)]);
    expect(article.html).not.toContain('saison 9');
    expect(article.constatExclusion).toMatchObject({ avant: 1, apres: 1 });
    expect(article.constatExclusion.passages).toEqual([P_VIEUX_1]);
    expect(steps.join('\n')).toMatch(/génération précédente conservée/);
  });

  test("une reprise illisible : la première génération est CONSERVÉE, pas d'erreur", async () => {
    juges.push([P_VIEUX_1]);
    const { article, steps } = await lancer([gen(SOURCE), { h1: 'vide' }]);
    expect(article.html).toContain('saison 10');
    expect(steps.join('\n')).toMatch(/génération précédente conservée/);
  });

  test("une reprise qui perd un lien externe : le lien reste dans l'article final (règle 8)", async () => {
    const avecLien = SOURCE.replace('sur M6.', 'sur <a href="https://exemple.org/m6">M6</a>.');
    juges.push([P_VIEUX_1]);
    const { article } = await lancer([gen(avecLien), gen(PROPRE)], { contentHtml: avecLien, content: avecLien });
    expect(article.html).toContain('https://exemple.org/m6');
    expect(article.html).not.toContain('saison 10');
  });

  test('juge en erreur : aucune relance, aucune exception (non bloquant)', async () => {
    juges.push(new Error('overloaded'));
    const { article } = await lancer([gen(SOURCE)]);
    expect(appelsGeneration()).toBe(1);
    expect(article.html).toContain('saison 10');
    expect(article.constatExclusion.avant).toBe(0);
  });

  test("consigne qui n'exclut rien : le juge n'est JAMAIS appelé, aucun constat", async () => {
    const { article } = await lancer([gen(SOURCE)], { instruction: 'Parle aussi des autres saisons.' });
    expect(appelsJuge()).toBe(0);
    expect(appelsGeneration()).toBe(1);
    expect(article.constatExclusion).toBeNull();
  });

  test("sans consigne : le juge n'est JAMAIS appelé", async () => {
    const { article } = await lancer([gen(SOURCE)], { instruction: '' });
    expect(appelsJuge()).toBe(0);
    expect(article.constatExclusion).toBeNull();
  });
});
