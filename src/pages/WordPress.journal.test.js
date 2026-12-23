/**
 * La page WordPress ouvre l'historique des sites — et ne perd rien de ce
 * qu'elle faisait (règle 7) : la liste, « Ajouter un site », le panneau d'un site.
 */
import React from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import WordPress from './WordPress';
import wordpressReducer from '../store/slices/wordpressSlice';
import { getWordPressSitesJournal, saveWordPressSite, deleteWordPressSite } from '../services/firebase';

jest.mock('../services/firebase', () => ({
  getWordPressSitesJournal: jest.fn(),
  saveWordPressSite: jest.fn(),
  deleteWordPressSite: jest.fn(),
}));
jest.mock('../services/wordpress', () => ({ testWordPressConnection: jest.fn() }));

const SITES = [
  { id: 'a', name: 'Charpente Bois', url: 'https://charpentebois.com/', username: 'redac', password: 'jeton', createdAt: 1 },
  { id: 'b', name: 'Fosse Septique', url: 'https://www.fosseseptique.fr/', username: 'redac', password: 'jeton', createdAt: 2 },
];
const monter = () => {
  const store = configureStore({
    reducer: { wordpress: wordpressReducer, settings: (s = { firebaseReady: true }) => s },
    preloadedState: { wordpress: { sites: SITES, loading: false } },
  });
  return render(<Provider store={store}><WordPress /></Provider>);
};

beforeEach(() => {
  getWordPressSitesJournal.mockReset().mockResolvedValue([
    { id: 'ajout-a', siteId: 'a', action: 'ajout', siteName: 'Charpente Bois', siteUrl: 'https://charpentebois.com/', userName: 'alice', at: new Date(2026, 6, 1, 15, 8).getTime(), source: 'tonton' },
  ]);
  saveWordPressSite.mockReset();
  deleteWordPressSite.mockReset();
});

describe('page WordPress — bouton « Historique »', () => {
  it('le journal n\'est lu QU\'À l\'ouverture du panneau', async () => {
    monter();
    expect(getWordPressSitesJournal).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Historique des sites' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Historique/ }));
    expect(await screen.findByRole('dialog', { name: 'Historique des sites' })).toBeInTheDocument();
    expect(await screen.findByText(/le 01\/07\/2026 à 15:08 · par alice/)).toBeInTheDocument();
    expect(getWordPressSitesJournal).toHaveBeenCalledTimes(1);
  });

  it('ouvrir l\'historique n\'écrit rien : ni enregistrement ni suppression de site', async () => {
    monter();
    fireEvent.click(screen.getByRole('button', { name: /Historique/ }));
    await screen.findByRole('dialog', { name: 'Historique des sites' });
    expect(saveWordPressSite).not.toHaveBeenCalled();
    expect(deleteWordPressSite).not.toHaveBeenCalled();
  });

  it('RIEN D\'AUTRE NE CHANGE : la liste des sites et « Ajouter un site » sont là comme avant', () => {
    monter();
    expect(screen.getByText('Charpente Bois')).toBeInTheDocument();
    expect(screen.getByText('https://www.fosseseptique.fr/')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Ajouter un site/ }));
    expect(screen.getByText('Nouveau site WordPress')).toBeInTheDocument();
    expect(getWordPressSitesJournal).not.toHaveBeenCalled();
  });
});
