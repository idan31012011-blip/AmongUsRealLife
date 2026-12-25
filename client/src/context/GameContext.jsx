import { createContext, useContext, useReducer, useEffect } from 'react';
import socket from '../socket';
import { getSavedGame, saveGame, clearSavedGame } from '../session';
import { playRoomLock, playGlobalLockdownAlarm, playCriticalCountdownAlarm } from '../sounds';

const GameContext = createContext(null);

const defaultSettings = {
  killCooldown: 20000,
  taskHoldDuration: 20000,
  deadTaskHoldDuration: 10000,
  sabotageEnabled: false,
  roomLockingEnabled: true,
  maxLockedRooms: 2,
  roomLockDuration: 20000,
  roomLockCooldown: 60000,
  globalLockdownEnabled: true,
  globalLockdownDuration: 30000,
  globalLockdownCooldown: 120000,
  maxGlobalLockdowns: 2,
  stationsEnabled: false,
  fileReadingEnabled: false,
  fileReadingTimerDuration: 90000,
  fileReadingPenaltyCooldown: 30000,
  engineerEnabled: false,
  taskLockdownEnabled: false,
  maxTaskLockdowns: 1,
  taskLockdownCooldown: 30000,
  taskLockdownStation: null,
  analystEnabled: false,
  camerasEnabled: false,
  cameraMonitorStation: null,
  cameraViewDuration: 30000,
  cameraViewCooldown: 30000,
};

const defaultSabotage = {
  lockedRooms: [],               // [{ roomName, expiresAt }]
  roomLockCooldowns: {},         // { roomName: cooldownUntil } — imposter only
  globalLockdownActive: false,
  globalLockdownExpiresAt: null,
  globalLockdownCooldownUntil: 0,
  globalLockdownUsesLeft: 2,
  criticalCountdownActive: false,
  criticalCountdownExpiresAt: null,
  criticalCountdownCooldownUntil: 0,
  criticalCountdownUsesLeft: 1,
  criticalCountdownStationRoom: null,
  taskLockdownActive: false,
  taskLockdownStationRoom: null,
  taskLockdownCooldownUntil: 0,
  taskLockdownUsesLeft: 1,
};

const initialState = {
  gameCode: null,
  phase: 'home',         // 'home' | 'setup' | 'lobby' | 'role_reveal' | 'gameplay' | 'station' | 'meeting_animation' | 'voting' | 'game_end'
  isOnline: true,
  sessionReplaced: false, // this player was opened in another tab or window
  syncCount: 0,          // goes up each time the full state arrives from the server
  takeoverPending: null, // name we asked to take over, waiting for the host
  takeoverRequests: [],  // host only: [{ requestId, name, roomName }]
  myId: null,
  myRole: null,          // 'imposter' | 'crewmate' | 'station'
  myName: null,
  isManager: false,
  managerId: null,
  isAlive: true,
  players: [],           // [{ id, name, isAlive, bodyFound, votedOut, disconnected }]
  rooms: [],
  myTasks: [],           // [{ id, room, description, completed, isFake, type }]
  taskProgressPercent: 0,
  killCooldownUntil: 0,
  hasCalledEmergency: false,
  votes: {},             // { playerId: playerId | 'skip' } revealed after all vote
  voteCounts: {},        // { playerId: count } shown during/after voting
  myVote: null,
  totalVotesIn: 0,
  winner: null,
  winReason: null,
  ejectedPlayer: null,   // { id, name, wasImposter }
  lastMeeting: null,     // { reason, reporterName, bodyName }
  error: null,
  settings: { ...defaultSettings },
  sabotage: { ...defaultSabotage },
  pendingLockNotification: null, // { type: 'room'|'global', roomName?, expiresAt }
  myCode: null,              // 3-digit string, non-station players only
  stationRoom: null,         // room this device is a station for
  stationHasMeeting: false,  // whether this station device has the meeting button
  stationCriticalCode: null, // Critical Countdown code, only on the station that shows it
  stationEngineerName: null, // Engineer's name, only on the station that fixes Task Lockdown
  stationCameras: null,      // [{ stationId, roomName }] | null — set only on the camera monitor station
  stationAssignments: [],    // [{ playerId, roomName, playerName, hasMeeting }] — lobby
  pendingStationNotice: null, // { roomName } — shown when station disconnects
  isDoctor: false,           // doctor sub-role
  isEngineer: false,         // engineer sub-role
  isAnalyst: false,          // analyst sub-role
  analystProgress: [],       // [{ playerId, name, completed, total }] — analyst only
  reportBodyWindowEnd: null, // ms timestamp when current report window expires (null = no window)
  canUndoSelfKill: false,    // crewmate self-reported dead and can still undo before next meeting
  easyModePlayers: [],       // [playerId] — players assigned easy mode (lobby only)
  isEasyMode: false,         // whether this player is in easy mode
};

// Turn the server's full snapshot (buildSnapshot in socketHandlers.js) into
// client state. Starts from initialState so nothing stale survives a reconnect.
function buildSyncedState(state, snap) {
  const sab = snap.sabotage;
  const next = {
    ...initialState,
    syncCount: state.syncCount + 1,
    gameCode: snap.code,
    phase: snap.phase,
    myId: snap.myId,
    myName: snap.myName,
    managerId: snap.managerId,
    isManager: snap.managerId === snap.myId,
    takeoverRequests: snap.managerId === snap.myId ? state.takeoverRequests : [],
    players: snap.players,
    rooms: snap.rooms,
    settings: snap.settings,
    stationAssignments: snap.stationAssignments,
    easyModePlayers: snap.easyModePlayers,
    myRole: snap.role ?? null,
  };

  if (snap.phase === 'lobby') return next;
  if (snap.phase === 'game_end') {
    return { ...next, winner: snap.result.winner, winReason: snap.result.reason, players: snap.result.players };
  }

  next.taskProgressPercent = snap.taskProgressPercent;
  next.sabotage = {
    lockedRooms: sab.lockedRooms,
    roomLockCooldowns: sab.roomLockCooldowns ?? {},
    globalLockdownActive: sab.globalLockdown.active,
    globalLockdownExpiresAt: sab.globalLockdown.expiresAt,
    globalLockdownCooldownUntil: sab.globalLockdown.cooldownUntil ?? 0,
    globalLockdownUsesLeft: sab.globalLockdown.usesLeft ?? 0,
    criticalCountdownActive: sab.criticalCountdown.active,
    criticalCountdownExpiresAt: sab.criticalCountdown.expiresAt,
    criticalCountdownCooldownUntil: sab.criticalCountdown.cooldownUntil ?? 0,
    criticalCountdownUsesLeft: sab.criticalCountdown.usesLeft ?? 0,
    criticalCountdownStationRoom: sab.criticalCountdown.stationRoom,
    taskLockdownActive: sab.taskLockdown.active,
    taskLockdownStationRoom: sab.taskLockdown.stationRoom,
    taskLockdownCooldownUntil: sab.taskLockdown.cooldownUntil ?? 0,
    taskLockdownUsesLeft: sab.taskLockdown.usesLeft ?? 0,
  };

  if (snap.station) {
    return {
      ...next,
      phase: 'station',
      stationRoom: snap.station.roomName,
      stationHasMeeting: snap.station.hasMeeting,
      stationCameras: snap.station.cameras,
      stationCriticalCode: snap.station.criticalCode,
      stationEngineerName: snap.station.engineerName,
    };
  }

  // Let a full-screen moment that is still playing on this phone finish
  if (snap.phase === 'voting' && state.phase === 'meeting_animation') next.phase = 'meeting_animation';
  if (snap.phase === 'gameplay' && state.phase === 'killed' && !snap.isAlive) next.phase = 'killed';

  return {
    ...next,
    myTasks: snap.myTasks,
    isAlive: snap.isAlive,
    killCooldownUntil: snap.killCooldownUntil,
    hasCalledEmergency: snap.hasCalledEmergency,
    myCode: snap.myCode,
    isEasyMode: snap.isEasyMode,
    isDoctor: snap.isDoctor,
    isEngineer: snap.isEngineer,
    isAnalyst: snap.isAnalyst,
    analystProgress: snap.analystProgress,
    canUndoSelfKill: snap.canUndoSelfKill,
    reportBodyWindowEnd: snap.reportBodyWindowEnd,
    lastMeeting: snap.lastMeeting,
    myVote: snap.myVote,
    totalVotesIn: snap.totalVotesIn,
    votes: snap.voteResults?.votes ?? {},
    voteCounts: snap.voteResults?.voteCounts ?? {},
    ejectedPlayer: snap.voteResults?.ejected ?? null,
    pendingLockNotification: sab.globalLockdown.active && snap.role !== 'imposter'
      ? { type: 'global', expiresAt: sab.globalLockdown.expiresAt } : null,
  };
}

function reducer(state, action) {
  // Station devices must not be knocked out of the 'station' phase by game events
  if (state.phase === 'station') {
    if (['ALL_REVEALED', 'MEETING_CALLED', 'SHOW_VOTING', 'VOTING_ENDED', 'CONFIRM_DEATH_LOCAL'].includes(action.type)) {
      if (action.taskProgressPercent !== undefined) {
        return { ...state, taskProgressPercent: action.taskProgressPercent };
      }
      return state;
    }
    // Allow sabotage state updates to pass through for stations
    if (action.type === 'CRITICAL_COUNTDOWN_STARTED') {
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          criticalCountdownActive: true,
          criticalCountdownExpiresAt: action.expiresAt,
          criticalCountdownStationRoom: action.stationRoom,
        },
        stationCriticalCode: null, // the chosen station gets its code right after this
      };
    }
    if (action.type === 'CRITICAL_COUNTDOWN_SUCCESS') {
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          criticalCountdownActive: false,
          criticalCountdownExpiresAt: null,
          criticalCountdownStationRoom: null,
        },
        stationCriticalCode: null,
      };
    }
  }

  switch (action.type) {
    case 'CONNECTION_LOST':
      return { ...state, isOnline: false, takeoverPending: null };

    case 'CONNECTION_RESTORED':
      return { ...state, isOnline: true, sessionReplaced: false };

    case 'SESSION_REPLACED':
      return { ...state, isOnline: false, sessionReplaced: true };

    case 'STATE_SYNC':
      return buildSyncedState(state, action.snapshot);

    case 'TAKEOVER_PENDING':
      return { ...state, takeoverPending: action.name };

    case 'TAKEOVER_REQUESTS':
      return { ...state, takeoverRequests: action.requests };

    case 'STATION_CRITICAL_CODE':
      return { ...state, stationCriticalCode: action.criticalCode };

    case 'STATION_ENGINEER_INFO':
      return { ...state, stationEngineerName: action.engineerName };

    case 'GO_TO_SETUP':
      return { ...state, phase: 'setup' };

    case 'GAME_CREATED':
      return { ...state, gameCode: action.code };

    case 'EASY_MODE_UPDATED':
      return { ...state, easyModePlayers: action.easyModePlayers };

    case 'SETTINGS_UPDATED':
      return { ...state, settings: action.settings };

    case 'ROOMS_UPDATED':
      return { ...state, rooms: action.rooms };

    case 'PLAYER_JOINED':
      return {
        ...state,
        players: [...state.players.filter(p => p.id !== action.player.id), action.player],
      };

    case 'PLAYER_LEFT':
      return { ...state, players: state.players.filter(p => p.id !== action.playerId) };

    case 'PLAYER_RECONNECTED':
      return {
        ...state,
        players: state.players.map(p =>
          p.id === action.playerId ? { ...p, disconnected: false } : p
        ),
      };

    case 'PLAYER_DISCONNECTED':
      return {
        ...state,
        players: state.players.map(p =>
          p.id === action.playerId ? { ...p, disconnected: true } : p
        ),
      };

    case 'GAME_STARTED':
      return { ...state, phase: 'role_reveal', players: action.players };

    case 'ROLE_ASSIGNED':
      return {
        ...state,
        myRole: action.role,
        myTasks: action.tasks,
        killCooldownUntil: action.killCooldownUntil || 0,
        myCode: action.myCode ?? null,
        isEasyMode: action.isEasyMode ?? false,
      };

    case 'STATION_DEVICE_READY':
      return {
        ...state,
        phase: 'station',
        myRole: 'station',
        stationRoom: action.roomName,
        stationHasMeeting: action.hasMeeting ?? false,
        stationCameras: action.cameras ?? null,
      };

    case 'CAMERA_LIST_UPDATED':
      return { ...state, stationCameras: action.cameras };

    case 'STATIONS_UPDATED':
      return { ...state, stationAssignments: action.stations };

    case 'STATION_DISCONNECTED':
      return {
        ...state,
        myTasks: state.myTasks.map(task => {
          const reverted = action.revertedTasks.find(r => r.taskId === task.id);
          return reverted ? { ...task, type: 'regular', description: reverted.description } : task;
        }),
        pendingStationNotice: { roomName: action.roomName },
      };

    case 'STATION_RECONNECTED':
      return {
        ...state,
        myTasks: state.myTasks.map(task => {
          const restored = action.restoredTasks.find(r => r.taskId === task.id);
          return restored ? { ...task, type: 'station', description: restored.description } : task;
        }),
        pendingStationNotice: state.pendingStationNotice?.roomName === action.roomName
          ? null : state.pendingStationNotice,
      };

    case 'DISMISS_STATION_NOTICE':
      return { ...state, pendingStationNotice: null };

    case 'DOCTOR_ASSIGNED':
      return { ...state, isDoctor: true };

    case 'ENGINEER_ASSIGNED':
      return { ...state, isEngineer: true };

    case 'ALL_REVEALED':
      return { ...state, phase: 'gameplay', taskProgressPercent: action.taskProgressPercent };

    case 'TASK_COMPLETED':
      // The shared task-bar percent arrives separately (and after a random
      // delay) via PROGRESS_SYNC — see server's finishTask() for why.
      return {
        ...state,
        myTasks: state.myTasks.map(t =>
          t.id === action.taskId ? { ...t, completed: true } : t
        ),
      };

    case 'PROGRESS_SYNC':
      return { ...state, taskProgressPercent: action.progressPercent };

    case 'ANALYST_ASSIGNED':
      return { ...state, isAnalyst: true, analystProgress: action.progress ?? [] };

    case 'ANALYST_PROGRESS':
      return { ...state, analystProgress: action.progress ?? [] };

    case 'KILL_INITIATED':
      // Only fired on the victim; show red screen
      return { ...state, phase: 'killed' };

    case 'CONFIRM_DEATH_LOCAL':
      // Victim confirmed death locally — go back to gameplay as a dead player
      return { ...state, phase: 'gameplay', isAlive: false };

    case 'SELF_KILL_INITIATED':
      // Crewmate self-reported as killed — immediately in ghost state, undo available
      return { ...state, isAlive: false, canUndoSelfKill: true };

    case 'SELF_KILL_FINALIZED':
      // Imposter killed the already-self-reported player — undo no longer possible
      return { ...state, canUndoSelfKill: false };

    case 'SELF_KILL_UNDONE':
      return {
        ...state,
        canUndoSelfKill: false,
        isAlive: state.myId === action.victimId ? true : state.isAlive,
        players: state.players.map(p =>
          p.id === action.victimId ? { ...p, isAlive: true } : p
        ),
        killCooldownUntil: state.myRole === 'imposter' ? action.cooldownUntil : state.killCooldownUntil,
      };

    case 'KILL_CONFIRMED':
      return {
        ...state,
        players: state.players.map(p =>
          p.id === action.victimId ? { ...p, isAlive: false } : p
        ),
        isAlive: state.myId === action.victimId ? false : state.isAlive,
        killCooldownUntil: state.myRole === 'imposter' ? action.cooldownUntil : state.killCooldownUntil,
      };

    case 'BODY_REPORT_WINDOW_OPENED':
      return { ...state, reportBodyWindowEnd: action.expiresAt };

    case 'BODY_REPORT_WINDOW_CLOSED':
      return { ...state, reportBodyWindowEnd: null };

    case 'MEETING_CALLED':
      return {
        ...state,
        phase: 'meeting_animation',
        players: action.players,
        votes: {},
        voteCounts: {},
        myVote: null,
        totalVotesIn: 0,
        ejectedPlayer: null,
        lastMeeting: { reason: action.reason, reporterName: action.reporterName, bodyName: action.bodyName },
        canUndoSelfKill: false,
        // Clear active sabotages and report window UI when a meeting starts
        sabotage: {
          ...state.sabotage,
          globalLockdownActive: false,
          globalLockdownExpiresAt: null,
          criticalCountdownActive: false,
          criticalCountdownExpiresAt: null,
          criticalCountdownStationRoom: null,
        },
        pendingLockNotification: null,
        reportBodyWindowEnd: null,
      };

    case 'SHOW_VOTING':
      return { ...state, phase: 'voting' };

    case 'VOTE_CAST':
      return { ...state, totalVotesIn: action.totalVotes };

    case 'MY_VOTE_CAST':
      return { ...state, myVote: action.targetId };

    case 'VOTE_RESULTS':
      return {
        ...state,
        votes: action.votes,
        voteCounts: action.voteCounts,
        ejectedPlayer: action.ejected,
        players: action.players,
      };

    case 'VOTING_ENDED':
      return {
        ...state,
        phase: 'gameplay',
        taskProgressPercent: action.taskProgressPercent,
        players: action.players,
        isAlive: action.players.find(p => p.id === state.myId)?.isAlive ?? state.isAlive,
      };

    case 'GAME_OVER':
      return {
        ...state,
        phase: 'game_end',
        winner: action.winner,
        winReason: action.reason,
        players: action.players,
        reportBodyWindowEnd: null,
      };

    case 'MANAGER_CHANGED':
      return {
        ...state,
        managerId: action.newManagerId,
        isManager: state.myId === action.newManagerId,
        takeoverRequests: state.myId === action.newManagerId ? state.takeoverRequests : [],
      };

    case 'PLAYER_KILLED_BY_MANAGER':
      return {
        ...state,
        players: action.players,
        isAlive: state.myId === action.playerId ? false : state.isAlive,
        totalVotesIn: action.totalVotes ?? state.totalVotesIn,
      };

    case 'GAME_RESET':
      return {
        ...initialState,
        myId: state.myId,
        gameCode: state.gameCode,
        phase: 'lobby',
        players: action.players,
        rooms: action.rooms,
        settings: action.settings ?? state.settings,
        isManager: action.managerId ? state.myId === action.managerId : state.isManager,
        managerId: action.managerId ?? state.managerId,
        myName: state.myName,
        stationAssignments: action.stationAssignments ?? [],
        easyModePlayers: action.easyModePlayers ?? [],
        myCode: null,
        stationRoom: null,
        stationHasMeeting: false,
        stationCameras: null,
        pendingStationNotice: null,
        isDoctor: false,
        reportBodyWindowEnd: null,
        isEasyMode: false,
      };

    case 'KILL_COOLDOWN_STARTED':
      return { ...state, killCooldownUntil: action.cooldownUntil };

    case 'PLAYER_KICKED':
      if (action.playerId === state.myId) {
        // I was kicked — go home
        clearSavedGame();
        return { ...initialState, myId: state.myId, error: 'You were removed from the game.' };
      }
      return { ...state, players: state.players.filter(p => p.id !== action.playerId) };

    case 'PLAYER_REMOVED':
      return {
        ...state,
        players: state.players.map(p =>
          p.id === action.playerId ? { ...p, isAlive: false } : p
        ),
        isAlive: action.playerId === state.myId ? false : state.isAlive,
      };

    case 'RESET_TO_HOME':
      clearSavedGame();
      return { ...initialState, myId: state.myId, isOnline: action.isOnline ?? state.isOnline };

    case 'SET_ERROR':
      return { ...state, error: action.message };

    case 'CLEAR_ERROR':
      return { ...state, error: null };

    case 'DEAD_TASK_UNLOCKED':
      return {
        ...state,
        players: state.players.map(p =>
          !p.isAlive ? { ...p, bodyFound: true } : p
        ),
      };

    // ─── SABOTAGE ───────────────────────────────────────────────────────────

    case 'ROOM_LOCKED':
      return {
        ...state,
        sabotage: { ...state.sabotage, lockedRooms: action.lockedRooms },
        // Only show notification to non-imposters (imposter triggered it)
        pendingLockNotification: state.myRole !== 'imposter'
          ? { type: 'room', roomName: action.roomName, expiresAt: action.expiresAt }
          : state.pendingLockNotification,
      };

    case 'ROOM_UNLOCKED':
      return {
        ...state,
        sabotage: { ...state.sabotage, lockedRooms: action.lockedRooms },
      };

    case 'GLOBAL_LOCKDOWN_STARTED':
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          globalLockdownActive: true,
          globalLockdownExpiresAt: action.expiresAt,
        },
        pendingLockNotification: { type: 'global', expiresAt: action.expiresAt },
      };

    case 'GLOBAL_LOCKDOWN_ENDED':
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          globalLockdownActive: false,
          globalLockdownExpiresAt: null,
        },
        pendingLockNotification: null,
      };

    case 'CRITICAL_COUNTDOWN_STARTED':
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          criticalCountdownActive: true,
          criticalCountdownExpiresAt: action.expiresAt,
          criticalCountdownStationRoom: action.stationRoom,
        },
      };

    case 'CRITICAL_COUNTDOWN_SUCCESS':
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          criticalCountdownActive: false,
          criticalCountdownExpiresAt: null,
          criticalCountdownStationRoom: null,
        },
      };

    case 'SABOTAGE_STATUS':
      return {
        ...state,
        sabotage: {
          lockedRooms: action.lockedRooms ?? [],
          roomLockCooldowns: action.roomLockCooldowns ?? {},
          globalLockdownActive: action.globalLockdown?.active ?? false,
          globalLockdownExpiresAt: action.globalLockdown?.expiresAt ?? null,
          globalLockdownCooldownUntil: action.globalLockdown?.cooldownUntil ?? 0,
          globalLockdownUsesLeft: action.globalLockdown?.usesLeft ?? 0,
          criticalCountdownActive: action.criticalCountdown?.active ?? state.sabotage.criticalCountdownActive,
          criticalCountdownExpiresAt: action.criticalCountdown?.expiresAt ?? state.sabotage.criticalCountdownExpiresAt,
          criticalCountdownCooldownUntil: action.criticalCountdown?.cooldownUntil ?? 0,
          criticalCountdownUsesLeft: action.criticalCountdown?.usesLeft ?? 0,
          criticalCountdownStationRoom: state.sabotage.criticalCountdownStationRoom,
          taskLockdownActive: action.taskLockdown?.active ?? state.sabotage.taskLockdownActive,
          taskLockdownStationRoom: action.taskLockdown?.stationRoom ?? state.sabotage.taskLockdownStationRoom,
          taskLockdownCooldownUntil: action.taskLockdown?.cooldownUntil ?? 0,
          taskLockdownUsesLeft: action.taskLockdown?.usesLeft ?? 0,
        },
      };

    case 'TASK_LOCKDOWN_STARTED':
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          taskLockdownActive: true,
          taskLockdownStationRoom: action.stationRoom,
        },
        stationEngineerName: null, // the chosen station is told right after this
      };

    case 'TASK_LOCKDOWN_FIXED':
      return {
        ...state,
        sabotage: {
          ...state.sabotage,
          taskLockdownActive: false,
          taskLockdownStationRoom: null,
        },
        stationEngineerName: null,
      };

    case 'DISMISS_LOCK_NOTIFICATION':
      return { ...state, pendingLockNotification: null };

    default:
      return state;
  }
}

export function GameProvider({ children }) {
  const [state, dispatch] = useReducer(reducer, initialState);

  useEffect(() => {
    // Every new connection starts by going back into the saved game, if any.
    // The "connection lost" overlay stays up until the full state has arrived.
    function onConnect() {
      const code = getSavedGame();
      if (!code) return dispatch({ type: 'CONNECTION_RESTORED' });
      const connectionId = socket.id;
      socket.timeout(4000).emit('resume_game', { code }, (err, res) => {
        if (socket.id !== connectionId) return; // reconnected again meanwhile
        if (err) return onConnect(); // no answer — ask again
        if (!res.ok) {
          dispatch({ type: 'RESET_TO_HOME', isOnline: true });
          showError('gameGoneError');
        }
      });
    }

    function showError(message) {
      dispatch({ type: 'SET_ERROR', message });
      setTimeout(() => dispatch({ type: 'CLEAR_ERROR' }), 4000);
    }

    socket.on('connect', onConnect);
    if (socket.connected) onConnect();

    socket.on('disconnect', () => {
      dispatch({ type: 'CONNECTION_LOST' });
    });

    socket.on('session_replaced', () => {
      dispatch({ type: 'SESSION_REPLACED' });
    });

    socket.on('state_sync', snapshot => {
      saveGame(snapshot.code);
      dispatch({ type: 'STATE_SYNC', snapshot });
    });

    socket.on('takeover_pending', ({ name }) => {
      dispatch({ type: 'TAKEOVER_PENDING', name });
    });

    socket.on('takeover_declined', () => {
      dispatch({ type: 'TAKEOVER_PENDING', name: null });
      showError('takeoverDeclined');
    });

    socket.on('takeover_requests', ({ requests }) => {
      dispatch({ type: 'TAKEOVER_REQUESTS', requests });
    });

    socket.on('critical_countdown_code', ({ criticalCode }) => {
      dispatch({ type: 'STATION_CRITICAL_CODE', criticalCode });
    });

    socket.on('task_lockdown_station_info', ({ engineerName }) => {
      dispatch({ type: 'STATION_ENGINEER_INFO', engineerName });
    });

    socket.on('station_reconnected', data => {
      dispatch({ type: 'STATION_RECONNECTED', ...data });
    });

    socket.on('game_created', ({ code }) => {
      dispatch({ type: 'GAME_CREATED', code });
    });

    socket.on('player_joined', ({ player }) => {
      dispatch({ type: 'PLAYER_JOINED', player });
    });

    socket.on('player_left', ({ playerId }) => {
      dispatch({ type: 'PLAYER_LEFT', playerId });
    });

    socket.on('player_reconnected', ({ playerId }) => {
      dispatch({ type: 'PLAYER_RECONNECTED', playerId });
    });

    socket.on('player_disconnected', ({ playerId }) => {
      dispatch({ type: 'PLAYER_DISCONNECTED', playerId });
    });

    socket.on('player_removed', ({ playerId }) => {
      dispatch({ type: 'PLAYER_REMOVED', playerId });
    });

    socket.on('game_started', ({ players }) => {
      dispatch({ type: 'GAME_STARTED', players });
    });

    socket.on('role_assigned', ({ role, tasks, killCooldownUntil, myCode, isEasyMode }) => {
      dispatch({ type: 'ROLE_ASSIGNED', role, tasks, killCooldownUntil, myCode, isEasyMode });
    });

    socket.on('station_device_ready', ({ roomName, hasMeeting, cameras }) => {
      dispatch({ type: 'STATION_DEVICE_READY', roomName, hasMeeting, cameras });
    });

    socket.on('camera_list_updated', ({ cameras }) => {
      dispatch({ type: 'CAMERA_LIST_UPDATED', cameras });
    });

    socket.on('stations_updated', ({ stations }) => {
      dispatch({ type: 'STATIONS_UPDATED', stations });
    });

    socket.on('station_disconnected', ({ roomName, revertedTasks }) => {
      dispatch({ type: 'STATION_DISCONNECTED', roomName, revertedTasks });
    });

    socket.on('doctor_assigned', () => {
      dispatch({ type: 'DOCTOR_ASSIGNED' });
    });

    socket.on('engineer_assigned', () => {
      dispatch({ type: 'ENGINEER_ASSIGNED' });
    });

    socket.on('analyst_assigned', ({ progress }) => {
      dispatch({ type: 'ANALYST_ASSIGNED', progress });
    });

    socket.on('analyst_progress', ({ progress }) => {
      dispatch({ type: 'ANALYST_PROGRESS', progress });
    });

    socket.on('progress_sync', ({ progressPercent }) => {
      dispatch({ type: 'PROGRESS_SYNC', progressPercent });
    });

    socket.on('all_revealed', ({ taskProgressPercent }) => {
      dispatch({ type: 'ALL_REVEALED', taskProgressPercent });
    });

    socket.on('task_completed', ({ taskId, progressPercent }) => {
      dispatch({ type: 'TASK_COMPLETED', taskId, progressPercent });
    });

    socket.on('kill_initiated', ({ victimId }) => {
      dispatch({ type: 'KILL_INITIATED', victimId });
    });

    socket.on('kill_confirmed', ({ victimId, cooldownUntil }) => {
      dispatch({ type: 'KILL_CONFIRMED', victimId, cooldownUntil });
    });

    socket.on('self_kill_initiated', () => {
      dispatch({ type: 'SELF_KILL_INITIATED' });
    });

    socket.on('self_kill_undone', ({ victimId, cooldownUntil }) => {
      dispatch({ type: 'SELF_KILL_UNDONE', victimId, cooldownUntil });
    });

    socket.on('self_kill_finalized', () => {
      dispatch({ type: 'SELF_KILL_FINALIZED' });
    });

    socket.on('body_report_window_opened', ({ expiresAt }) => {
      dispatch({ type: 'BODY_REPORT_WINDOW_OPENED', expiresAt });
    });

    socket.on('body_report_window_closed', () => {
      dispatch({ type: 'BODY_REPORT_WINDOW_CLOSED' });
    });

    socket.on('meeting_called', data => {
      dispatch({ type: 'MEETING_CALLED', ...data });
    });

    socket.on('vote_cast', ({ voterId, totalVotes }) => {
      dispatch({ type: 'VOTE_CAST', voterId, totalVotes });
    });

    socket.on('vote_results', data => {
      dispatch({ type: 'VOTE_RESULTS', ...data });
    });

    socket.on('voting_ended', data => {
      dispatch({ type: 'VOTING_ENDED', ...data });
    });

    socket.on('kill_cooldown_started', ({ cooldownUntil }) => {
      dispatch({ type: 'KILL_COOLDOWN_STARTED', cooldownUntil });
    });

    socket.on('manager_changed', ({ newManagerId }) => {
      dispatch({ type: 'MANAGER_CHANGED', newManagerId });
    });

    socket.on('player_killed_by_manager', ({ playerId, players, totalVotes }) => {
      dispatch({ type: 'PLAYER_KILLED_BY_MANAGER', playerId, players, totalVotes });
    });

    socket.on('player_kicked', ({ playerId }) => {
      dispatch({ type: 'PLAYER_KICKED', playerId });
    });

    socket.on('game_over', data => {
      dispatch({ type: 'GAME_OVER', ...data });
    });

    socket.on('game_reset', data => {
      dispatch({ type: 'GAME_RESET', ...data });
    });

    socket.on('settings_updated', ({ settings }) => {
      dispatch({ type: 'SETTINGS_UPDATED', settings });
    });

    socket.on('easy_mode_updated', ({ easyModePlayers }) => {
      dispatch({ type: 'EASY_MODE_UPDATED', easyModePlayers });
    });

    socket.on('rooms_updated', ({ rooms }) => {
      dispatch({ type: 'ROOMS_UPDATED', rooms });
    });

    socket.on('room_locked', data => {
      dispatch({ type: 'ROOM_LOCKED', ...data });
    });

    socket.on('room_unlocked', data => {
      dispatch({ type: 'ROOM_UNLOCKED', ...data });
    });

    socket.on('global_lockdown_started', ({ expiresAt }) => {
      dispatch({ type: 'GLOBAL_LOCKDOWN_STARTED', expiresAt });
      playGlobalLockdownAlarm();
    });

    socket.on('global_lockdown_ended', () => {
      dispatch({ type: 'GLOBAL_LOCKDOWN_ENDED' });
    });

    socket.on('critical_countdown_started', ({ expiresAt, stationRoom }) => {
      dispatch({ type: 'CRITICAL_COUNTDOWN_STARTED', expiresAt, stationRoom });
      playCriticalCountdownAlarm();
    });

    socket.on('critical_countdown_success', () => {
      dispatch({ type: 'CRITICAL_COUNTDOWN_SUCCESS' });
    });

    socket.on('sabotage_status', data => {
      dispatch({ type: 'SABOTAGE_STATUS', ...data });
    });

    socket.on('task_lockdown_started', ({ stationRoom }) => {
      dispatch({ type: 'TASK_LOCKDOWN_STARTED', stationRoom });
    });

    socket.on('task_lockdown_fixed', () => {
      dispatch({ type: 'TASK_LOCKDOWN_FIXED' });
    });

    socket.on('error', ({ message }) => {
      showError(message);
    });

    return () => {
      socket.off('connect', onConnect);
      ['session_replaced', 'state_sync', 'takeover_pending', 'takeover_declined', 'takeover_requests',
        'critical_countdown_code', 'task_lockdown_station_info', 'station_reconnected'].forEach(e => socket.off(e));
      socket.off('disconnect');
      socket.off('game_created');
      socket.off('player_joined');
      socket.off('player_left');
      socket.off('player_reconnected');
      socket.off('player_disconnected');
      socket.off('player_removed');
      socket.off('game_started');
      socket.off('role_assigned');
      socket.off('station_device_ready');
      socket.off('camera_list_updated');
      socket.off('stations_updated');
      socket.off('station_disconnected');
      socket.off('doctor_assigned');
      socket.off('engineer_assigned');
      socket.off('analyst_assigned');
      socket.off('analyst_progress');
      socket.off('progress_sync');
      socket.off('all_revealed');
      socket.off('task_completed');
      socket.off('kill_initiated');
      socket.off('kill_confirmed');
      socket.off('self_kill_initiated');
      socket.off('self_kill_undone');
      socket.off('self_kill_finalized');
      socket.off('kill_cooldown_started');
      socket.off('body_report_window_opened');
      socket.off('body_report_window_closed');
      socket.off('meeting_called');
      socket.off('vote_cast');
      socket.off('vote_results');
      socket.off('voting_ended');
      socket.off('manager_changed');
      socket.off('player_killed_by_manager');
      socket.off('player_kicked');
      socket.off('game_over');
      socket.off('game_reset');
      socket.off('settings_updated');
      socket.off('easy_mode_updated');
      socket.off('rooms_updated');
      socket.off('room_locked');
      socket.off('room_unlocked');
      socket.off('global_lockdown_started');
      socket.off('global_lockdown_ended');
      socket.off('critical_countdown_started');
      socket.off('critical_countdown_success');
      socket.off('sabotage_status');
      socket.off('task_lockdown_started');
      socket.off('task_lockdown_fixed');
      socket.off('error');
    };
  }, []);

  // Keep the screen awake during active play. A locked screen is the single
  // biggest cause of "random" disconnects — mobile browsers suspend timers and
  // can close the websocket once the screen locks, which also makes the phone
  // miss any meeting/kill/vote broadcast until it wakes back up.
  useEffect(() => {
    const activePhases = ['role_reveal', 'gameplay', 'meeting_animation', 'voting', 'killed', 'station'];
    if (!activePhases.includes(state.phase) || !('wakeLock' in navigator)) return;

    let wakeLock = null;
    let cancelled = false;

    async function requestWakeLock() {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
      } catch {
        // Refused (e.g. low battery, not user-activated yet) — non-fatal.
      }
    }

    requestWakeLock();

    // The lock is released automatically when the tab is hidden; re-acquire
    // it once the player comes back so it doesn't stay off for the rest of the game.
    function handleVisibility() {
      if (document.visibilityState === 'visible' && !cancelled) requestWakeLock();
    }
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      wakeLock?.release().catch(() => {});
    };
  }, [state.phase]);

  // Motion broadcasting — runs for all non-station players during gameplay
  useEffect(() => {
    const activePhases = ['gameplay', 'voting', 'meeting_animation'];
    if (!activePhases.includes(state.phase) || state.myRole === 'station' || !state.gameCode) return;

    let lastMagnitude = 0;

    function handleMotion(e) {
      const a = e.acceleration || e.accelerationIncludingGravity;
      if (!a) return;
      lastMagnitude = Math.sqrt((a.x || 0) ** 2 + (a.y || 0) ** 2 + (a.z || 0) ** 2);
    }

    window.addEventListener('devicemotion', handleMotion);
    const interval = setInterval(() => {
      // volatile: never queue these up while offline
      socket.volatile.emit('motion_update', { code: state.gameCode, magnitude: lastMagnitude });
    }, 100);

    return () => {
      window.removeEventListener('devicemotion', handleMotion);
      clearInterval(interval);
    };
  }, [state.phase, state.myRole, state.gameCode]);

  return (
    <GameContext.Provider value={{ state, dispatch }}>
      {children}
    </GameContext.Provider>
  );
}

export function useGame() {
  return useContext(GameContext);
}
