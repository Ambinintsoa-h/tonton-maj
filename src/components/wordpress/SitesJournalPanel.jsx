/**
 * SitesJournalPanel — l'HISTORIQUE DES SITES de la page WordPress.
 *
 * Décision d'Andrianina, 23/12/2026 : « il faut veiller à ce que chaque ajout soit
 * dans l'historique ». Le journal est écrit par le serveur à chaque ajout et à
 * chaque suppression d'un site (src/server/sitesJournal.js) ; ce panneau le lit.
 *
 * Lecture seule. Trois états qui ne doivent jamais se confondre : en cours de
 * chargement, journal vide, journal ILLISIBLE. Le troisième dit pourquoi et quoi
 * faire — un panneau vide après une erreur se lirait « aucun site n'a jamais été
 * ajouté ».
 */
import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { History, X, Plus, Trash2, Loader, AlertTriangle } from 'lucide-react';
import { getWordPressSitesJournal } from '../../services/firebase';
import { lireLigne, resumeJournal } from '../../utils/journalSites';

export default function SitesJournalPanel({ onClose }) {
  // null : en cours ; tableau : lu ; `erreur` : la lecture a échoué.
  const [lignes, setLignes] = useState(null);
  const [erreur, setErreur] = useState(false);

  useEffect(() => {
    let vivant = true;
    getWordPressSitesJournal()
      .then((l) => { if (vivant) setLignes(Array.isArray(l) ? l : []); })
      .catch(() => { if (vivant) setErreur(true); });
    return () => { vivant = false; };
  }, []);

  return (
    <>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 bg-black/30 backdrop-blur-[2px]"
        style={{ zIndex: 200 }}
        onClick={onClose}
      />
      <motion.div
        initial={{ x: '100%' }}
        animate={{ x: 0 }}
        exit={{ x: '100%' }}
        transition={{ type: 'spring', stiffness: 320, damping: 32 }}
        className="fixed top-0 right-0 h-full w-full max-w-md bg-white shadow-2xl flex flex-col"
        style={{ zIndex: 201 }}
        role="dialog"
        aria-label="Historique des sites"
      >
        <div className="flex items-center gap-3 px-6 py-5 border-b border-gray-100">
          <div className="w-9 h-9 bg-black rounded-xl flex items-center justify-center flex-shrink-0">
            <History size={17} className="text-white" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold text-gray-900 truncate">Historique des sites</h2>
            {lignes && lignes.length > 0 && (
              <p className="text-xs text-gray-400 truncate">{resumeJournal(lignes)}</p>
            )}
          </div>
          <button onClick={onClose} aria-label="Fermer" className="btn-ghost !p-1.5 text-gray-400 hover:text-gray-700 flex-shrink-0">
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {erreur && (
            <div className="flex items-start gap-2 px-3 py-3 rounded-xl text-xs bg-red-50 text-red-700 border border-red-100">
              <AlertTriangle size={14} className="flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-medium">Historique indisponible pour le moment.</p>
                <p className="mt-1">
                  Les sites, eux, ne sont pas touchés. Si l&apos;erreur persiste, la table du journal
                  n&apos;a peut-être pas été créée : voir <code>migration/alter-add-wordpress-sites-log.sql</code>.
                </p>
              </div>
            </div>
          )}

          {!erreur && lignes === null && (
            <div className="flex items-center gap-2 text-sm text-gray-400 py-8 justify-center">
              <Loader size={15} className="animate-spin" />
              Lecture de l&apos;historique…
            </div>
          )}

          {!erreur && lignes && lignes.length === 0 && (
            <p className="text-sm text-gray-400 text-center py-8">Aucun ajout ni suppression enregistré.</p>
          )}

          {!erreur && lignes && lignes.length > 0 && (
            <ul className="space-y-2">
              {lignes.map((ligne) => {
                const l = lireLigne(ligne);
                const Icone = l.estAjout ? Plus : Trash2;
                return (
                  <li key={ligne.id} className="flex items-start gap-3 px-3 py-2.5 rounded-xl border border-gray-100">
                    <span className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 ${l.estAjout ? 'bg-emerald-50 text-emerald-600' : 'bg-red-50 text-red-500'}`}>
                      <Icone size={14} />
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-gray-900 truncate">
                        <span className="font-semibold">{l.titre}</span>
                        {' — '}
                        {l.site}
                      </p>
                      {l.url && <p className="text-xs text-gray-400 truncate">{l.url}</p>}
                      <p className={`text-xs mt-0.5 ${l.incertain ? 'text-gray-400' : 'text-gray-600'}`}>
                        {l.quand}
                        {' · '}
                        {l.qui}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="px-6 py-3 border-t border-gray-100 text-[11px] text-gray-400 leading-relaxed">
          Chaque ajout et chaque suppression d&apos;un site est noté par le serveur, avec la date et la
          personne connectée. Les sites ajoutés avant ce journal y figurent avec la date de leur fiche.
        </div>
      </motion.div>
    </>
  );
}
