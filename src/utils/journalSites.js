/**
 * journalSites.js — CE QUE LE RÉDACTEUR LIT d'une ligne du journal des sites.
 *
 * Le journal est tenu par le serveur (src/server/sitesJournal.js). Ce module ne
 * fait que le DIRE, et surtout dire ce qu'on ne sait pas : une ligne reprise ou
 * rattrapée n'a pas de personne, et une suppression constatée après coup n'a pas
 * de vraie date. Écrire « par — » ou afficher la date du constat comme celle de
 * la suppression ferait passer un trou pour un fait.
 *
 * Module PUR : aucune dépendance, testable sans navigateur.
 */

export const ACTION_AJOUT = 'ajout';
export const ACTION_SUPPRESSION = 'suppression';
/** Noté par le serveur au moment de l'action, avec la personne connectée. */
export const SOURCE_TONTON = 'tonton';
/** Site d'avant le journal, repris avec la date de sa fiche. */
export const SOURCE_REPRISE = 'reprise';

const deuxChiffres = (n) => String(n).padStart(2, '0');

/** « 23/12/2026 » — l'heure locale du lecteur. Chaîne vide pour une date illisible. */
export const jourFr = (ms) => {
  const d = new Date(Number(ms));
  if (!Number(ms) || Number.isNaN(d.getTime())) return '';
  return `${deuxChiffres(d.getDate())}/${deuxChiffres(d.getMonth() + 1)}/${d.getFullYear()}`;
};

/** « 09:22 » */
export const heureFr = (ms) => {
  const d = new Date(Number(ms));
  if (!Number(ms) || Number.isNaN(d.getTime())) return '';
  return `${deuxChiffres(d.getHours())}:${deuxChiffres(d.getMinutes())}`;
};

/** Le site sans protocole ni « www. », pour un titre lisible quand le nom manque. */
export const domaineDe = (url) => String(url || '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');

/**
 * Une ligne du journal → ce qui s'affiche.
 * @returns {{action:string, estAjout:boolean, titre:string, site:string, url:string,
 *            quand:string, qui:string, incertain:boolean}}
 *   `incertain` : la personne ou la date n'a pas été enregistrée au moment de l'action.
 */
export const lireLigne = (ligne) => {
  const l = ligne || {};
  const estAjout = l.action !== ACTION_SUPPRESSION;
  const notee = l.source === SOURCE_TONTON;
  const jour = jourFr(l.at);
  const heure = heureFr(l.at);
  let quand;
  if (!jour) quand = 'date inconnue';
  // Suppression constatée après coup : `at` est la date du CONSTAT, pas celle du geste.
  else if (!estAjout && !notee) quand = `constatée le ${jour} — date exacte inconnue`;
  else quand = `le ${jour} à ${heure}`;
  let qui;
  if (notee && l.userName) qui = `par ${l.userName}`;
  else if (l.source === SOURCE_REPRISE) qui = 'avant le journal, personne non notée';
  else qui = 'personne non notée';
  return {
    action: estAjout ? ACTION_AJOUT : ACTION_SUPPRESSION,
    estAjout,
    titre: estAjout ? 'Ajout' : 'Suppression',
    site: l.siteName || domaineDe(l.siteUrl) || 'Site sans nom',
    url: l.siteUrl || '',
    quand,
    qui,
    incertain: !notee,
  };
};

/** « 53 ajouts · 2 suppressions » */
export const resumeJournal = (lignes) => {
  const liste = Array.isArray(lignes) ? lignes : [];
  const suppressions = liste.filter((l) => l && l.action === ACTION_SUPPRESSION).length;
  const ajouts = liste.length - suppressions;
  const pluriel = (n, mot) => `${n} ${mot}${n > 1 ? 's' : ''}`;
  return `${pluriel(ajouts, 'ajout')} · ${pluriel(suppressions, 'suppression')}`;
};
