/**
 * Verrou du signal d'expiration de session.
 *
 * Le défaut corrigé : DEUX couches réseau, deux comportements sur la même panne.
 * `axios` redirigeait sans prévenir (au milieu d'une génération, appel payé perdu),
 * la couche `fetch` de `/api/data` ne faisait RIEN — magasin vide, message FAUX
 * « Aucun skill cerveau actif », sondages en boucle. Mesuré en production le
 * 19 août 2026.
 */
import {
  isSessionExpired, signalSessionExpired, onSessionExpired,
  resetSessionExpiry, isAuthenticatedApiUrl, isRelayedWordPressRefusal,
} from './sessionExpiry';

beforeEach(() => {
  resetSessionExpiry();
  sessionStorage.setItem('tonton_auth_token', 'jeton-de-test');
});

describe('ce qui compte comme une expiration', () => {
  it('les appels AUTHENTIFIÉS de /api comptent', () => {
    expect(isAuthenticatedApiUrl('/api/data/skills')).toBe(true);
    expect(isAuthenticatedApiUrl('https://maj.stomos.net/api/settings')).toBe(true);
  });

  it('/api/auth/* est EXCLU — un mot de passe erroné n\'est pas une session perdue', () => {
    // Annoncer « session expirée » sur un échec de connexion serait un message faux
    // de plus, exactement le travers qu'on corrige ici.
    expect(isAuthenticatedApiUrl('/api/auth/mysql-login')).toBe(false);
    expect(isAuthenticatedApiUrl('/api/auth/2fa')).toBe(false);
  });

  it('ce qui n\'est pas une URL d\'API ne compte pas', () => {
    expect(isAuthenticatedApiUrl('/login')).toBe(false);
    expect(isAuthenticatedApiUrl('')).toBe(false);
    expect(isAuthenticatedApiUrl(undefined)).toBe(false);
  });
});

describe('sans jeton, il ne se passe RIEN', () => {
  it('un 401 sans jeton n\'est pas une expiration — c\'est une absence de connexion', () => {
    // Constaté en production le 20 août 2026 : onglet neuf, aucun jeton, huit
    // requêtes /api/data partent quand même et répondent 401 → le bandeau
    // « Votre session a expiré » s'affichait sur l'ÉCRAN DE CONNEXION, à
    // quelqu'un qui n'avait jamais eu de session.
    sessionStorage.removeItem('tonton_auth_token');
    const vu = jest.fn();
    onSessionExpired(vu);
    signalSessionExpired();
    signalSessionExpired();
    expect(vu).not.toHaveBeenCalled();
    expect(isSessionExpired()).toBe(false);
  });

  it('et le signal reste possible ENSUITE, une fois connecté', () => {
    // La garde ne doit pas condamner la session suivante.
    sessionStorage.removeItem('tonton_auth_token');
    signalSessionExpired();
    expect(isSessionExpired()).toBe(false);
    sessionStorage.setItem('tonton_auth_token', 'jeton-frais');
    signalSessionExpired();
    expect(isSessionExpired()).toBe(true);
  });
});

describe('le signal', () => {
  it('retire le JETON — sinon les sondages repartent avec un jeton mort', () => {
    signalSessionExpired();
    expect(sessionStorage.getItem('tonton_auth_token')).toBeNull();
    expect(isSessionExpired()).toBe(true);
  });

  it('est IDEMPOTENT : huit sondages simultanés → un seul avertissement', () => {
    // C'est le cas NORMAL : huit requêtes /api/data partent ensemble au chargement.
    const vu = jest.fn();
    onSessionExpired(vu);
    signalSessionExpired();
    signalSessionExpired();
    signalSessionExpired();
    expect(vu).toHaveBeenCalledTimes(1);
  });

  it('prévient un abonné arrivé APRÈS le 401', () => {
    // Un composant monté après la panne doit quand même l'apprendre, sinon le
    // bandeau ne s'affiche jamais.
    signalSessionExpired();
    const tardif = jest.fn();
    onSessionExpired(tardif);
    expect(tardif).toHaveBeenCalledTimes(1);
  });

  it('un abonné qui lève n\'empêche pas les autres d\'être prévenus', () => {
    const casse = () => { throw new Error('boum'); };
    const sain = jest.fn();
    onSessionExpired(casse);
    onSessionExpired(sain);
    expect(() => signalSessionExpired()).not.toThrow();
    expect(sain).toHaveBeenCalledTimes(1);
  });

  it('le désabonnement fonctionne', () => {
    const vu = jest.fn();
    const off = onSessionExpired(vu);
    off();
    signalSessionExpired();
    expect(vu).not.toHaveBeenCalled();
  });

  it('la remise à zéro permet de repartir après reconnexion', () => {
    // Sans elle, le bandeau resterait affiché après une reconnexion réussie.
    signalSessionExpired();
    expect(isSessionExpired()).toBe(true);
    resetSessionExpiry();
    expect(isSessionExpired()).toBe(false);
  });
});

describe('un 401 de WordPress relayé n\'est pas une session Tonton expirée', () => {
  // Les deux corps, tels que le serveur les écrit :
  const REFUS_WORDPRESS = { success: false, error: "Désolé, vous n'avez pas la permission d'émettre une requête pour l'API REST." };
  const REFUS_TONTON = { error: 'Token JWT invalide ou expiré' };

  it('reconnaît le refus de WordPress relayé par /api/wordpress', () => {
    expect(isRelayedWordPressRefusal('/api/wordpress', REFUS_WORDPRESS)).toBe(true);
    expect(isRelayedWordPressRefusal('https://tonton.test/api/wordpress', REFUS_WORDPRESS)).toBe(true);
    expect(isRelayedWordPressRefusal('/api/wordpress?x=1', REFUS_WORDPRESS)).toBe(true);
  });

  it('un VRAI 401 de Tonton sur la même route reste une expiration', () => {
    expect(isRelayedWordPressRefusal('/api/wordpress', REFUS_TONTON)).toBe(false);
    expect(isRelayedWordPressRefusal('/api/wordpress', { error: 'Session révoquée — reconnectez-vous' })).toBe(false);
    expect(isRelayedWordPressRefusal('/api/wordpress', null)).toBe(false);
    expect(isRelayedWordPressRefusal('/api/wordpress', undefined)).toBe(false);
    expect(isRelayedWordPressRefusal('/api/wordpress', '')).toBe(false);
  });

  it('ÉTROIT : aucune autre route n\'est concernée, même avec ce corps', () => {
    expect(isRelayedWordPressRefusal('/api/data/wordpress-sites', REFUS_WORDPRESS)).toBe(false);
    expect(isRelayedWordPressRefusal('/api/data/wordpress-sites-journal', REFUS_WORDPRESS)).toBe(false);
    expect(isRelayedWordPressRefusal('/api/wordpress-autre', REFUS_WORDPRESS)).toBe(false);
    expect(isRelayedWordPressRefusal('/api/wp-tool', REFUS_WORDPRESS)).toBe(false);
    expect(isRelayedWordPressRefusal('/api/settings', REFUS_WORDPRESS)).toBe(false);
    expect(isRelayedWordPressRefusal('', REFUS_WORDPRESS)).toBe(false);
    expect(isRelayedWordPressRefusal(undefined, REFUS_WORDPRESS)).toBe(false);
  });

  // La décision de l'intercepteur d'App.js, rejouée telle qu'elle y est écrite.
  const decide = (error) => {
    if (error.response?.status === 401
        && isAuthenticatedApiUrl(error.config?.url)
        && !isRelayedWordPressRefusal(error.config?.url, error.response?.data)) {
      signalSessionExpired();
    }
  };

  it('WordPress refuse la connexion : le jeton Tonton est GARDÉ, aucun bandeau', () => {
    decide({ config: { url: '/api/wordpress' }, response: { status: 401, data: REFUS_WORDPRESS } });
    expect(isSessionExpired()).toBe(false);
    expect(sessionStorage.getItem('tonton_auth_token')).toBe('jeton-de-test');
  });

  it('la session Tonton expire pendant un appel à /api/wordpress : signalée comme avant', () => {
    decide({ config: { url: '/api/wordpress' }, response: { status: 401, data: REFUS_TONTON } });
    expect(isSessionExpired()).toBe(true);
    expect(sessionStorage.getItem('tonton_auth_token')).toBeNull();
  });

  it('un 401 sur toute autre route authentifiée : signalé comme avant', () => {
    decide({ config: { url: '/api/data/skills' }, response: { status: 401, data: { error: 'Non authentifié — connectez-vous sur /login' } } });
    expect(isSessionExpired()).toBe(true);
  });

  const fs = require('fs');
  const path = require('path');

  it('App.js applique bien cette décision', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'App.js'), 'utf8');
    expect(src).toMatch(/error\.response\?\.status === 401\s*&& isAuthenticatedApiUrl\(error\.config\?\.url\)\s*&& !isRelayedWordPressRefusal\(error\.config\?\.url, error\.response\?\.data\)/);
  });

  it('le serveur écrit bien ces deux corps — sinon la distinction ne tient plus', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'proxy.js'), 'utf8');
    // La garde de session ne signe JAMAIS `success: false`.
    const garde = src.slice(src.indexOf('const requireAuth = '), src.indexOf('const requireRole = '));
    expect(garde).toMatch(/res\.status\(401\)\.json\(\{ error: /);
    expect(garde).not.toMatch(/success/);
    // La route WordPress relaie le statut distant, signé `success: false`.
    const debut = src.indexOf("app.post('/api/wordpress', requireAuth");
    expect(debut).toBeGreaterThan(-1);
    expect(src.slice(debut, debut + 2600)).toMatch(/return res\.status\(status \|\| 500\)\.json\(\{ success: false, error: message \}\);/);
  });
});
