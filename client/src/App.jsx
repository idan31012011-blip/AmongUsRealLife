import { useGame } from './context/GameContext';
import { useLanguage } from './context/LanguageContext';
import HomeScreen from './screens/HomeScreen';
import ManagerSetupScreen from './screens/ManagerSetupScreen';
import LobbyScreen from './screens/LobbyScreen';
import RoleRevealScreen from './screens/RoleRevealScreen';
import GameScreen from './screens/GameScreen';
import KilledScreen from './screens/KilledScreen';
import MeetingAnimationScreen from './screens/MeetingAnimationScreen';
import VotingScreen from './screens/VotingScreen';
import GameEndScreen from './screens/GameEndScreen';
import StationScreen from './screens/StationScreen';
import TakeoverPrompt from './components/TakeoverPrompt';
import ReconnectOverlay from './components/ReconnectOverlay';

export default function App() {
  const { state } = useGame();
  const { t } = useLanguage();

  const screens = {
    home: <HomeScreen />,
    setup: <ManagerSetupScreen />,
    lobby: <LobbyScreen />,
    role_reveal: <RoleRevealScreen />,
    gameplay: <GameScreen />,
    killed: <KilledScreen />,
    meeting_animation: <MeetingAnimationScreen />,
    voting: <VotingScreen />,
    game_end: <GameEndScreen />,
    station: <StationScreen />,
  };

  // Show reconnect overlay when socket drops while player is in an active game
  const inGame = state.gameCode && !['home', 'setup'].includes(state.phase);

  return (
    <div className="app">
      {state.error && (
        <div className="error-toast">{t(state.error)}</div>
      )}
      {screens[state.phase] ?? <HomeScreen />}
      {state.isManager && state.takeoverRequests.length > 0 && <TakeoverPrompt />}
      {!state.isOnline && inGame && (
        <ReconnectOverlay gameCode={state.gameCode} playerName={state.myName} replaced={state.sessionReplaced} />
      )}
    </div>
  );
}
