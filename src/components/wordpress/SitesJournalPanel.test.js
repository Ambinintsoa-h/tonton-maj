/**
 * L'HISTORIQUE DES SITES, tel que le lit celui qui gère les sites.
 *
 * Trois états qui ne doivent jamais se confondre : lecture en cours, journal
 * vide, journal ILLISIBLE. Un panneau vide après une erreur se lirait « aucun
 * site n'a jamais été ajouté » — le troisième état dit donc quoi faire.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import SitesJournalPanel from './SitesJournalPanel';
import { getWordPressSitesJournal } from '../../services/firebase';

jest.mock('../../services/firebase', () => ({ getWordPressSitesJournal: jest.fn() }));

const LE = (j, m, h, min) => new Date(2026, m - 1, j, h, min, 0).getTime();
const JOURNAL = [
  { id: 'suppression-b', siteId: 'b', action: 'suppression', siteName: 'Site retiré', siteUrl: 'https://retire.example/', userId: 'u2', userName: 'denis', userRole: 'support', at: LE(23, 12, 9, 5), source: 'tonton' },
  { id: 'ajout-c', siteId: 'c', action: 'ajout', siteName: 'Las Motorsport', siteUrl: 'https://las-motorsport.com/', userId: 'u1', userName: 'alice', userRole: 'manager', at: LE(10, 12, 9, 24), source: 'tonton' },
  { id: 'ajout-a', siteId: 'a', action: 'ajout', siteName: 'Charpente Bois', siteUrl: 'https://charpentebois.com/', userId: null, userName: null, userRole: null, at: LE(1, 7, 15, 8), source: 'reprise' },
];

beforeEach(() => { getWordPressSitesJournal.mockReset(); });

describe('SitesJournalPanel', () => {
  it('lit le journal à l\'ouverture et affiche chaque mouvement : site, adresse, date, personne', async () => {
    getWordPressSitesJournal.mockResolvedValue(JOURNAL);
    render(<SitesJournalPanel onClose={() => {}} />);
    expect(screen.getByText(/Lecture de l'historique/)).toBeInTheDocument();
    expect(await screen.findByText('https://las-motorsport.com/')).toBeInTheDocument();
    expect(getWordPressSitesJournal).toHaveBeenCalledTimes(1);
    expect(screen.getByText('2 ajouts · 1 suppression')).toBeInTheDocument();
    expect(screen.getByText(/— Las Motorsport/)).toBeInTheDocument();
    expect(screen.getByText(/le 10\/12\/2026 à 09:24 · par alice/)).toBeInTheDocument();
    expect(screen.getByText(/le 23\/12\/2026 à 09:05 · par denis/)).toBeInTheDocument();
    expect(screen.queryByText(/Lecture de l'historique/)).not.toBeInTheDocument();
  });

  it('garde l\'ordre du serveur : le plus récent en haut', async () => {
    getWordPressSitesJournal.mockResolvedValue(JOURNAL);
    render(<SitesJournalPanel onClose={() => {}} />);
    await screen.findByText('https://las-motorsport.com/');
    const lignes = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(lignes).toHaveLength(3);
    expect(lignes[0]).toMatch(/^Suppression — Site retiré/);
    expect(lignes[1]).toMatch(/^Ajout — Las Motorsport/);
    expect(lignes[2]).toMatch(/^Ajout — Charpente Bois/);
  });

  it('un site d\'avant le journal : la date de sa fiche, et la personne dite « non notée »', async () => {
    getWordPressSitesJournal.mockResolvedValue(JOURNAL);
    render(<SitesJournalPanel onClose={() => {}} />);
    expect(await screen.findByText(/le 01\/07\/2026 à 15:08 · avant le journal, personne non notée/)).toBeInTheDocument();
  });

  it('journal VIDE : c\'est dit, sans résumé chiffré', async () => {
    getWordPressSitesJournal.mockResolvedValue([]);
    render(<SitesJournalPanel onClose={() => {}} />);
    expect(await screen.findByText('Aucun ajout ni suppression enregistré.')).toBeInTheDocument();
    expect(screen.queryByText(/ajout ·/)).not.toBeInTheDocument();
  });

  it('journal ILLISIBLE : jamais confondu avec un journal vide — l\'erreur dit que les sites ne sont pas touchés, et où regarder', async () => {
    getWordPressSitesJournal.mockRejectedValue(new Error('[mysql] GET /wordpress-sites-journal → HTTP 500'));
    render(<SitesJournalPanel onClose={() => {}} />);
    expect(await screen.findByText('Historique indisponible pour le moment.')).toBeInTheDocument();
    expect(screen.getByText(/Les sites, eux, ne sont pas touchés/)).toBeInTheDocument();
    expect(screen.getByText('migration/alter-add-wordpress-sites-log.sql')).toBeInTheDocument();
    expect(screen.queryByText('Aucun ajout ni suppression enregistré.')).not.toBeInTheDocument();
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });

  it('réponse inattendue du serveur : traitée comme un journal vide, sans planter', async () => {
    getWordPressSitesJournal.mockResolvedValue(null);
    render(<SitesJournalPanel onClose={() => {}} />);
    expect(await screen.findByText('Aucun ajout ni suppression enregistré.')).toBeInTheDocument();
  });

  it('se ferme par la croix', async () => {
    getWordPressSitesJournal.mockResolvedValue([]);
    const onClose = jest.fn();
    render(<SitesJournalPanel onClose={onClose} />);
    await waitFor(() => expect(getWordPressSitesJournal).toHaveBeenCalled());
    fireEvent.click(screen.getByLabelText('Fermer'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lecture seule : aucun bouton ne modifie ni ne supprime quoi que ce soit', async () => {
    getWordPressSitesJournal.mockResolvedValue(JOURNAL);
    render(<SitesJournalPanel onClose={() => {}} />);
    await screen.findByText('https://las-motorsport.com/');
    expect(screen.getAllByRole('button')).toHaveLength(1);   // la croix
  });
});
