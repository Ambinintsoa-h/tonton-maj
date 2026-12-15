/**
 * Jeu d'essai commun aux tests de la passe de réécriture ciblée : un article
 * d'origine, la « refonte » qui le recalque, et des paragraphes réellement
 * réécrits (mêmes chiffres, mêmes sigles, même lien).
 */
export const PHRASES = [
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

export const LIEN = '<a href="https://isolation-phonique.com/sabots/" rel="noopener" data-id="7">sabots métalliques</a>';

/** Cinq paragraphes sous trois titres ; `lien` pose un lien dans le quatrième. */
export const corps = (ph, { lien = false } = {}) => `<p>${ph.slice(0, 2).join(' ')}</p>`
  + `<h2>Essences</h2><p>${ph.slice(2, 6).join(' ')}</p>`
  + `<h2>Pose</h2><p>${ph.slice(6, 10).join(' ')}</p>`
  + `<p>${(lien ? [ph[10].replace('sabots métalliques', LIEN), ph[11]] : ph.slice(10, 12)).join(' ')}</p>`
  + `<h2>Budget</h2><p>${ph.slice(12).join(' ')}</p>`;

export const ORIGINE = corps(PHRASES);
/** La refonte qui n'a rien réécrit : 14 phrases sur 14, et un lien dans le 4ᵉ paragraphe. */
export const CALQUE = corps(PHRASES, { lien: true });

/** Les cinq paragraphes, réécrits pour de bon. Le n° 4 porte le jeton du lien. */
export const REECRITS = [
  'Pour une toiture couverte, l’épicéa de classe 2 s’impose comme le choix le plus courant. On le trouve surtout en barres de 4 mètres, au format 75 x 63.',
  'Passé en autoclave, il résiste aux moisissures comme aux larves qui creusent le bois. Sa pose obéit au NF DTU 31.1, le texte de référence du bois massif en charpente. Sous des tuiles mécaniques, 60 centimètres d’écart entre deux pièces suffisent. Dehors, mieux vaut du douglas que du sapin du Nord : il vieillit bien sans traitement lourd.',
  'En grande surface, l’offre se limite aux formats de 3 ou 4 mètres que tout le monde achète. Avant le chantier, rangez les pièces bien à plat, au sec, pour qu’elles restent droites. Cherchez l’étiquette CE : elle prouve qu’un tri a eu lieu à la scierie. Trop fine, une pièce plie dès que la neige s’ajoute aux tuiles.',
  'Sur la sablière, des [[1|sabots métalliques]] tiennent chaque pièce bien mieux qu’un simple clou. Le logo PEFC signale un bois issu d’une forêt exploitée avec mesure.',
  'Essence, section, traitement : trois critères qui font bouger le tarif au mètre. Demandez un chiffrage ligne par ligne avant de charger le chariot.',
];

export const propositions = (textes = REECRITS) => ({
  paragraphes: textes.map((texte, i) => ({ id: i + 1, texte })).filter((p) => p.texte),
});

/** Les mêmes cinq paragraphes, posés dans l'article : la refonte telle qu'elle devrait sortir. */
export const REECRIT_HTML = (() => {
  const p = REECRITS.map((t) => `<p>${t.replace(/\[\[1\|[^\]]*\]\]/, LIEN)}</p>`);
  return `${p[0]}<h2>Essences</h2>${p[1]}<h2>Pose</h2>${p[2]}${p[3]}<h2>Budget</h2>${p[4]}`;
})();
