import { useLanguage } from '../context/LanguageContext';
import { reconnectNow } from '../socket';

export default function ReconnectOverlay({ gameCode, playerName, replaced }) {
  const { t } = useLanguage();

  return (
    <div className="reconnect-overlay">
      <div className="reconnect-card">
        <div className="reconnect-icon">📶</div>
        <h2 className="reconnect-title">{replaced ? t('sessionReplaced') : t('connectionLost')}</h2>
        <p className="reconnect-sub">{replaced ? t('sessionReplacedMsg') : t('reconnectingMsg')}</p>
        {!replaced && <div className="spinner reconnect-spinner" />}
        {(gameCode || playerName) && (
          <div className="reconnect-info">
            {playerName && <span className="reconnect-name">{playerName}</span>}
            {gameCode && <span className="reconnect-code">{t('reconnectGameCode', gameCode)}</span>}
          </div>
        )}
        <button className="btn btn-blue" onClick={reconnectNow}>
          {replaced ? t('sessionUseHere') : t('reconnectBtn')}
        </button>
      </div>
    </div>
  );
}
