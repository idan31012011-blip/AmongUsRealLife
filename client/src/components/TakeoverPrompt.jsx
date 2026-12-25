import { useGame } from '../context/GameContext';
import { useLanguage } from '../context/LanguageContext';
import socket from '../socket';
import Modal from './Modal';

// Host only: another device asks to replace a disconnected player or station
export default function TakeoverPrompt() {
  const { state } = useGame();
  const { t } = useLanguage();
  const { requestId, name, roomName } = state.takeoverRequests[0];

  function respond(approve) {
    socket.emit('takeover_response', { code: state.gameCode, requestId, approve });
  }

  return (
    <Modal title={t('takeoverTitle')} onClose={() => respond(false)}>
      <p className="confirm-msg">
        {roomName ? t('takeoverStationMsg', name, roomName) : t('takeoverPlayerMsg', name)}
      </p>
      <button className="btn btn-blue modal-player-btn" onClick={() => respond(true)}>{t('takeoverApprove')}</button>
      <button className="btn btn-ghost modal-player-btn" onClick={() => respond(false)}>{t('takeoverDecline')}</button>
    </Modal>
  );
}
