// Registre des langues de rédaction des MAJ.
//
// Chaque langue porte TOUT ce qui est propre à elle : titres reconnus (FAQ,
// TL;DR), amorce des renvois « À lire aussi », listes de style, consigne envoyée
// à l'IA. Ajouter une langue (ES, DE, IT…) = ajouter une entrée ici, sans toucher
// au reste du code.
//
// Le français reprend À L'IDENTIQUE les valeurs codées en dur aujourd'hui :
// aucune MAJ française ne change de comportement tant que les consommateurs ne
// lisent pas ce registre. Les listes anglaises sont des PREMIERS JETS, à relire.

export const LANGUE_DEFAUT = 'fr';

const ENGLISH_PARTAGE = {
    faqTitreRx: 'faq|frequently asked questions|common questions|questions? and answers?|q&a',
    faqTitreLargeRx: 'faq|frequently asked questions|common questions|questions? and answers?|your questions|readers?\\W+questions|got questions',
    tldrTitreRx: 'tl\\s*;?\\s*dr|key takeaways|summary of (?:this|the) article',
    zoneTitreRx: 'faq|frequently asked questions|tl\\s*;?\\s*dr|key takeaways|summary of (?:this|the) article|table of contents|contents',
    amorceRenvoi: 'Read also: ',
    renvoiRx: '(?:^|[.!?…]\\s+|\\s—\\s|\\s–\\s)((?:Read|See)\\s+(?:also|more)|Also\\s+read)\\b',

    // PREMIERS JETS à faire relire : ce sont les tics les plus repérés chez les
    // modèles en anglais. Formes conjuguées courantes, comme pour le français.
    verbesInterdits: ['serves as', 'serve as', 'stands as', 'stand as', 'boasts', 'boast',
      'showcases', 'showcase', 'underscores', 'underscore', 'fosters', 'foster',
      'leverages', 'leverage', 'delves', 'delve', 'embodies', 'embody'],
    participes: ['showcasing', 'underscoring', 'fostering', 'leveraging', 'highlighting',
      'ensuring', 'facilitating', 'contributing', 'reflecting', 'enhancing', 'streamlining',
      'navigating', 'unlocking'],
    cliches: ["in today's digital landscape", "in today's fast-paced world", 'it is crucial',
      'it is important to note', 'delve into', 'in the realm of', 'game-changer', 'in conclusion',
      'when it comes to', 'a testament to', 'ever-evolving', 'pivotal', 'tapestry', 'the landscape of'],
    meta: ['in this article', 'this article', "let's dive in", "let's explore", 'as we have seen',
      'it should be noted', 'it is important to note'],
    motsSuspendus: ['to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'about', 'into',
      'over', 'under', 'between', 'during', 'without', 'through', 'the', 'a', 'an', 'this', 'that',
      'these', 'those', 'its', 'their', 'his', 'her', 'our', 'your', 'my', 'and', 'or', 'but',
      'because', 'which', 'who', 'whose', 'when', 'while', 'is', 'are', 'was', 'were', 'has', 'have', 'had', 'will', 'be'],
    abreviations: ['e.g', 'i.e', 'etc', 'vs', 'Dr', 'Mr', 'Mrs', 'Ms', 'St', 'No', 'approx'],
    elisions: false,
};

export const LANGUES = {
  fr: {
    code: 'fr',
    libelle: 'Français',
    htmlLang: 'fr',

    // Titres reconnus — valeurs exactes de diff.js (FAQ_TITLE_RX, TLDR_TITLE_RX)
    // et de faq.js (liste longue). Gardées séparées pour ne rien déplacer.
    faqTitreRx: 'faq|questions?\\s+fr[ée]quentes|foire aux questions',
    faqTitreLargeRx: 'faq|foire aux questions|questions? fr[eé]quentes?|questions? courantes?|questions? (?:les )?plus (?:fr[eé]quentes?|courantes?|pos[eé]es?)|questions? (?:et|/) r[eé]ponses?|vos questions|questions? des lecteurs|on (?:vous )?r[eé]pond',
    tldrTitreRx: "r[ée]sum[ée] de l'article|tl\\s*;?\\s*dr",
    zoneTitreRx: "faq|questions?\\s+fr[ée]quentes|foire aux questions|r[ée]sum[ée] de l'article|tl\\s*;?\\s*dr|sommaire|table des mati[èe]res",

    // Renvoi « À lire aussi » — valeurs exactes de internalWeave.js.
    amorceRenvoi: 'À lire aussi : ',
    renvoiRx: '(?:^|[.!?…]\\s+|\\s—\\s|\\s–\\s)((?:À|A)\\s+(?:lire|découvrir|voir)\\s+(?:aussi|également)|(?:Lire|Voir)\\s+(?:aussi|également))\\b',

    // Listes de style — valeurs exactes de stylePatterns.js.
    verbesInterdits: ['offrir', 'offre', 'offres', 'offrent', 'offrait', 'offraient', 'offert', 'offerte',
      'devenir', 'devient', 'deviennent', 'devenu', 'devenue', 'devenait',
      'résider', 'réside', 'résident', 'résidait',
      "s'imposer", "s'impose", "s'imposent", "s'imposait",
      'reposer', 'repose', 'reposent', 'reposait', 'reposaient',
      'rester', 'reste', 'restent', 'restait', 'restaient',
      'demeurer', 'demeure', 'demeurent', 'demeurait',
      'constituer', 'constitue', 'constituent', 'constituait'],
    participes: ['offrant', 'évitant', 'constituant', 'permettant', 'garantissant', 'proposant',
      'apportant', 'utilisant', 'disposant', 'assurant', 'facilitant', 'optimisant',
      'générant', 'améliorant', 'nécessitant', 'représentant', 'bénéficiant',
      'comportant', 'affichant', 'entraînant'],
    cliches: ["à l'ère du numérique", 'il est crucial', 'plongeons dans', 'dans un monde où',
      'plus que jamais', 'force est de constater', 'il convient de', 'en conclusion',
      'à noter que', 'de nos jours', 'incontournable'],
    meta: ["il est important de noter", 'cet article', 'dans cet article', 'nous allons voir',
      "comme nous l'avons vu", 'il faut savoir que', 'notons que'],
    motsSuspendus: ['à', 'de', 'du', 'des', 'en', 'dans', 'sur', 'sous', 'par', 'pour', 'vers', 'chez',
      'avec', 'sans', 'entre', 'depuis', 'pendant', 'selon', 'malgré', 'dès', 'jusqu',
      'le', 'la', 'les', 'un', 'une', 'ce', 'cet', 'cette', 'ces', 'son', 'sa', 'ses',
      'leur', 'leurs', 'mon', 'ma', 'mes', 'notre', 'nos', 'votre', 'vos', 'au', 'aux',
      'et', 'ou', 'mais', 'car', 'donc', 'ni', 'que', 'qui', 'dont', 'quand', 'comme',
      'est', 'sont', 'était', 'étaient', 'a', 'ont', 'avait', 'avaient', 'sera', 'seront'],
    abreviations: ['etc', 'cf', 'ex', 'env', 'av', 'ap', 'M', 'Mme', 'Dr', 'no', 'nº', 'vs', 'p'],
    // Élisions « l' » / « d' » : propres au français.
    elisions: true,

    // Consigne de langue envoyée à l'IA. Vide = aucune consigne (français par défaut).
    consigneRedaction: '',
  },

  // Anglais : une seule liste de tics et de titres, partagée entre américain et
  // britannique. Seule l'orthographe imposée à l'IA diffère (consigne).
  // ...ENGLISH_PARTAGE est défini juste au-dessus de LANGUES.
  'en-US': {
    code: 'en-US',
    libelle: 'English (US)',
    htmlLang: 'en-US',
    ...ENGLISH_PARTAGE,
    consigneRedaction: "Write the whole article in American English (US spelling: color, optimize, center, neighborhood). Keep the same structure, the same links and the same facts as the source. Use plain, direct English and avoid literal translations from French.",
  },

  'en-GB': {
    code: 'en-GB',
    libelle: 'English (UK)',
    htmlLang: 'en-GB',
    ...ENGLISH_PARTAGE,
    consigneRedaction: "Write the whole article in British English (UK spelling: colour, optimise, centre, neighbourhood). Keep the same structure, the same links and the same facts as the source. Use plain, direct English and avoid literal translations from French.",
  },
};

/** Langue reconnue, ou la langue par défaut. */
export const langueOuDefaut = (code) => LANGUES[code] || LANGUES[LANGUE_DEFAUT];

/**
 * Langue d'un LOT, lue dans `batches.data` (JSON, `string` ou objet selon le
 * pilote MySQL). Absente ou inconnue : français. Un lot historique n'a jamais
 * porté de langue et doit continuer à se comporter exactement comme avant.
 */
export const langueDuLot = (data) => {
  try {
    const o = typeof data === 'string' ? JSON.parse(data) : data;
    return o && LANGUES[o.language] ? o.language : LANGUE_DEFAUT;
  } catch {
    return LANGUE_DEFAUT;
  }
};
