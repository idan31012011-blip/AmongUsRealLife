import { useState, useEffect } from 'react';
import { useGame } from '../context/GameContext';
import { useLanguage } from '../context/LanguageContext';
import socket from '../socket';
import { getInviteCode, getSavedGame } from '../session';

export default function HomeScreen() {
  const { state, dispatch } = useGame();
  const { lang, setLang, t } = useLanguage();
  const [joinCode, setJoinCode] = useState('');
  const [joinName, setJoinName] = useState('');
  const [view, setView] = useState('main'); // 'main' | 'join'

  useEffect(() => {
    // Auto-fill code from an invite link (?join=XXXXXX)
    const code = getInviteCode();
    if (code) {
      setJoinCode(code);
      setView('join');
    }
  }, []);

  // GameContext goes back into the saved game as soon as we're connected
  const returningTo = getSavedGame();

  function handleJoin(e) {
    e.preventDefault();
    if (!joinCode.trim() || !joinName.trim()) return;
    const name = joinName.trim();
    socket.emit('join_game', { code: joinCode.trim().toUpperCase(), name });
  }

  if (view === 'join') {
    return (
      <div className="screen center-screen">
        <div className="logo">
          <span className="logo-icon">👾</span>
          <h1 className="logo-title">Among Us IRL</h1>
        </div>
        <form className="card form-card" onSubmit={handleJoin}>
          <h2 className="form-title">{t('joinGame')}</h2>
          <input
            className="input"
            placeholder={t('gameCodePlaceholder')}
            value={joinCode}
            onChange={e => setJoinCode(e.target.value.toUpperCase())}
            maxLength={6}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
          />
          <input
            className="input"
            placeholder={t('yourNamePlaceholder')}
            value={joinName}
            onChange={e => setJoinName(e.target.value)}
            maxLength={20}
            autoComplete="off"
          />
          {state.takeoverPending && (
            <p className="confirm-msg">{t('takeoverPendingMsg', state.takeoverPending)}</p>
          )}
          <button className="btn btn-blue" type="submit" disabled={!!state.takeoverPending}>
            {t('joinBtn')}
          </button>
          <button className="btn btn-ghost" type="button" onClick={() => setView('main')}>
            {t('back')}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="screen center-screen">
      <div className="logo">
        <span className="logo-icon">👾</span>
        <h1 className="logo-title">Among Us IRL</h1>
        <p className="logo-sub">{t('appSubtitle')}</p>
      </div>

      {returningTo && (
        <div className="rejoin-card card">
          <p className="rejoin-label">{t('returningToGame', returningTo)}</p>
          <div className="spinner" />
        </div>
      )}

      <div className="home-buttons">
        <button className="btn btn-red btn-large" onClick={() => dispatch({ type: 'GO_TO_SETUP' })}>
          {t('createGame')}
        </button>
        <button className="btn btn-blue btn-large" onClick={() => setView('join')}>
          {t('joinGame')}
        </button>
        <button className="lang-toggle" onClick={() => setLang(l => l === 'en' ? 'he' : 'en')}>
          {t('switchLang')}
        </button>
      </div>
    </div>
  );
}
