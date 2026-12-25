const { createGame, getGame, deleteGame } = require('./gameManager');
const timing = require('./timing');
const { generatePlayerCode, getTaskDescription } = require('./utils');
const {
  assignRoles,
  calculateTaskProgress,
  tallyVotes,
  checkWinConditions,
  buildPublicPlayerList,
  buildRevealPlayerList,
  buildPlayerTasks,
} = require('./gameLogic');

// Map<playerId, gameCode> — the game each player currently belongs to
const playerGames = new Map();
// Map<playerId, socketId> — the one live connection of each player
const activeSockets = new Map();

function registerHandlers(io, socket) {
  // Permanent id of this device (see identity.js). Everything in game state is
  // keyed by it — never by socket.id, which changes on every reconnect.
  const me = socket.data.playerId;

  // io.to(playerId) reaches this player on whatever connection they have now.
  // If the same device still has an older connection (a half-dead one, or
  // another tab), the newest one wins.
  activeSockets.set(me, socket.id);
  socket.to(me).emit('session_replaced');
  io.in(me).disconnectSockets(true);
  socket.join(me);

  // Lets the client check that a connection which looks open really works
  socket.on('ping_check', ack => {
    if (typeof ack === 'function') ack();
  });

  // ─── LOBBY ────────────────────────────────────────────────────────────────

  socket.on('create_game', ({ rooms, settings } = {}) => {
    if (!rooms || rooms.length < 1) {
      return socket.emit('error', { message: 'At least one room required.' });
    }
    const game = createGame({ managerId: me, rooms, settings });
    scheduleEmptyCleanup(game);
    socket.emit('game_created', { code: game.code });
  });

  socket.on('join_game', ({ code, name } = {}) => {
    const game = getGame(code);
    if (!game) return socket.emit('error', { message: 'Game not found.' });
    if (typeof name !== 'string' || name.trim().length === 0) return socket.emit('error', { message: 'Name required.' });

    const trimmedName = name.trim().slice(0, 20);
    const mine = game.players.get(me);
    const sameName = [...game.players.values()].find(
      p => p.id !== me && p.name.toLowerCase() === trimmedName.toLowerCase()
    );

    // This device is already in the game — just put it back where it was
    if (mine && (game.phase !== 'lobby' || !sameName)) {
      if (game.phase === 'lobby') mine.name = trimmedName;
      attachPlayer(io, socket, game, mine);
      if (game.phase === 'lobby') {
        socket.to(code).emit('player_joined', { player: buildPublicPlayer(mine) });
      }
      return;
    }

    if (sameName) {
      if (mine || !sameName.disconnected) return socket.emit('error', { message: 'Name already taken.' });
      leaveCurrentGame(io, me, code);
      // Nothing is secret in the lobby, so a new device can take the empty slot.
      // Once roles are dealt, only the host can hand a slot to another device.
      if (game.phase === 'lobby') return transferSlot(io, socket, game, sameName);
      game.takeoverRequests.set(me, sameName.id);
      playerGames.set(me, code);
      socket.emit('takeover_pending', { name: sameName.name });
      sendTakeoverRequests(io, game);
      return;
    }

    if (game.phase !== 'lobby') return socket.emit('error', { message: 'Game already started.' });

    leaveCurrentGame(io, me, code);

    const player = {
      id: me,
      name: trimmedName,
      role: null,
      isAlive: true,
      bodyFound: false,
      votedOut: false,
      disconnected: false,
      disconnectedAt: 0,
      awayTimers: [],
      shortDropPassed: false,
      tasksAssigned: [],
      tasksCompleted: new Set(),
      hasCalledEmergency: false,
      selfReported: false,
      selfKillTime: null,
      savedKillCooldownUntil: null,
    };

    game.players.set(me, player);
    attachPlayer(io, socket, game, player);
    socket.to(code).emit('player_joined', { player: buildPublicPlayer(player) });
  });

  // Sent by the client on every (re)connect while it has a saved game. This is
  // the only way back into a game, for players and stations alike.
  socket.on('resume_game', ({ code } = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const game = getGame(code);
    const player = game?.players.get(me);
    if (!player) return reply({ ok: false });
    attachPlayer(io, socket, game, player);
    reply({ ok: true });
  });

  socket.on('leave_game', (_, ack) => {
    leaveCurrentGame(io, me, null);
    if (typeof ack === 'function') ack();
  });

  // The host decides whether a new device may replace a disconnected one
  socket.on('takeover_response', ({ code, requestId, approve } = {}) => {
    const game = getGame(code);
    if (!game || me !== game.managerId) return;
    const target = game.players.get(game.takeoverRequests.get(requestId));
    if (!game.takeoverRequests.delete(requestId)) return;

    const newSocket = io.sockets.sockets.get(activeSockets.get(requestId));
    if (newSocket) {
      if (approve && target?.disconnected) {
        transferSlot(io, newSocket, game, target);
      } else {
        playerGames.delete(requestId);
        newSocket.emit('takeover_declined');
      }
    }
    sendTakeoverRequests(io, game);
  });

  socket.on('kick_player', ({ code, targetId } = {}) => {
    const game = getGame(code);
    if (!game) return socket.emit('error', { message: 'Game not found.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only manager can kick.' });
    if (targetId === me) return socket.emit('error', { message: 'Cannot kick yourself.' });

    const target = game.players.get(targetId);
    if (!target) return socket.emit('error', { message: 'Player not found.' });

    io.to(targetId).emit('player_kicked', { playerId: targetId });
    io.in(targetId).socketsLeave(code);
    const wasImposter = target.role === 'imposter';
    const wasStationRoom = game.stationRooms.get(targetId);
    removeFromGame(game, targetId);
    io.to(code).emit('player_kicked', { playerId: targetId });

    if (game.phase === 'lobby' || game.phase === 'game_end') {
      io.to(code).emit('easy_mode_updated', { easyModePlayers: [...game.easyModePlayers] });
      io.to(code).emit('stations_updated', { stations: buildStationList(game) });
      return;
    }

    if (wasStationRoom) {
      revertStationTasks(io, game, wasStationRoom);
      reassignStationSabotage(io, game);
    }
    if (wasImposter) return endGame(io, game, { winner: 'crewmates', reason: 'imposter_kicked' });

    const result = checkWinConditions(game);
    if (result) return endGame(io, game, result);
    finishRevealIfReady(io, game);
    resolveVotingIfComplete(io, game);
  });

  socket.on('set_easy_mode', ({ code, playerId, enabled } = {}) => {
    const game = getGame(code);
    if (!game) return;
    if (game.phase !== 'lobby') return socket.emit('error', { message: 'Can only change easy mode in lobby.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the manager can set easy mode.' });
    if (!game.players.has(playerId)) return;

    if (enabled) {
      game.easyModePlayers.add(playerId);
    } else {
      game.easyModePlayers.delete(playerId);
    }
    io.to(code).emit('easy_mode_updated', { easyModePlayers: [...game.easyModePlayers] });
  });

  socket.on('update_settings', ({ code, settings } = {}) => {
    const game = getGame(code);
    if (!game) return socket.emit('error', { message: 'Game not found.' });
    if (game.phase !== 'lobby') return socket.emit('error', { message: 'Settings can only be changed in the lobby.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the manager can change settings.' });
    if (!settings || typeof settings !== 'object') return socket.emit('error', { message: 'Invalid settings.' });

    const validated = {};

    const clampInt = (val, min, max) => {
      const n = parseInt(val, 10);
      return !isNaN(n) ? Math.min(max, Math.max(min, n)) : null;
    };

    // Timing (stored in ms; client sends seconds * 1000)
    const kc = clampInt(settings.killCooldown, 5000, 120000);
    if (kc !== null) validated.killCooldown = kc;

    const thd = clampInt(settings.taskHoldDuration, 5000, 60000);
    if (thd !== null) validated.taskHoldDuration = thd;

    const dthd = clampInt(settings.deadTaskHoldDuration, 5000, 60000);
    if (dthd !== null) validated.deadTaskHoldDuration = dthd;

    // Stations
    if (typeof settings.stationsEnabled === 'boolean') validated.stationsEnabled = settings.stationsEnabled;

    // Doctor
    if (typeof settings.doctorEnabled === 'boolean') validated.doctorEnabled = settings.doctorEnabled;

    // Engineer
    if (typeof settings.engineerEnabled === 'boolean') validated.engineerEnabled = settings.engineerEnabled;

    // Analyst
    if (typeof settings.analystEnabled === 'boolean') validated.analystEnabled = settings.analystEnabled;

    // Cameras
    if (typeof settings.camerasEnabled === 'boolean') validated.camerasEnabled = settings.camerasEnabled;

    if (typeof settings.cameraMonitorStation === 'string' || settings.cameraMonitorStation === null) {
      validated.cameraMonitorStation = settings.cameraMonitorStation || null;
    }

    const cvd = clampInt(settings.cameraViewDuration, 10000, 120000);
    if (cvd !== null) validated.cameraViewDuration = cvd;

    const cvc = clampInt(settings.cameraViewCooldown, 5000, 300000);
    if (cvc !== null) validated.cameraViewCooldown = cvc;

    // Sabotage booleans
    if (typeof settings.sabotageEnabled === 'boolean') validated.sabotageEnabled = settings.sabotageEnabled;
    if (typeof settings.roomLockingEnabled === 'boolean') validated.roomLockingEnabled = settings.roomLockingEnabled;
    if (typeof settings.globalLockdownEnabled === 'boolean') validated.globalLockdownEnabled = settings.globalLockdownEnabled;

    // Sabotage numerics
    const mlr = clampInt(settings.maxLockedRooms, 1, 5);
    if (mlr !== null) validated.maxLockedRooms = mlr;

    const rld = clampInt(settings.roomLockDuration, 5000, 120000);
    if (rld !== null) validated.roomLockDuration = rld;

    const rlc = clampInt(settings.roomLockCooldown, 10000, 300000);
    if (rlc !== null) validated.roomLockCooldown = rlc;

    const gld = clampInt(settings.globalLockdownDuration, 10000, 120000);
    if (gld !== null) validated.globalLockdownDuration = gld;

    const glc = clampInt(settings.globalLockdownCooldown, 30000, 600000);
    if (glc !== null) validated.globalLockdownCooldown = glc;

    const mgl = clampInt(settings.maxGlobalLockdowns, 1, 5);
    if (mgl !== null) validated.maxGlobalLockdowns = mgl;

    // Critical countdown
    if (typeof settings.criticalCountdownEnabled === 'boolean') validated.criticalCountdownEnabled = settings.criticalCountdownEnabled;

    const ccd = clampInt(settings.criticalCountdownDuration, 10000, 120000);
    if (ccd !== null) validated.criticalCountdownDuration = ccd;

    const ccc = clampInt(settings.criticalCountdownCooldown, 10000, 300000);
    if (ccc !== null) validated.criticalCountdownCooldown = ccc;

    const mcc = clampInt(settings.maxCriticalCountdowns, 1, 5);
    if (mcc !== null) validated.maxCriticalCountdowns = mcc;

    if (typeof settings.criticalCountdownStation === 'string' || settings.criticalCountdownStation === null) {
      validated.criticalCountdownStation = settings.criticalCountdownStation || null;
    }

    // Task Lockdown
    if (typeof settings.taskLockdownEnabled === 'boolean') validated.taskLockdownEnabled = settings.taskLockdownEnabled;

    const tlc = clampInt(settings.taskLockdownCooldown, 5000, 300000);
    if (tlc !== null) validated.taskLockdownCooldown = tlc;

    const mtl = clampInt(settings.maxTaskLockdowns, 1, 5);
    if (mtl !== null) validated.maxTaskLockdowns = mtl;

    if (typeof settings.taskLockdownStation === 'string' || settings.taskLockdownStation === null) {
      validated.taskLockdownStation = settings.taskLockdownStation || null;
    }

    if (Array.isArray(settings.stationMiniGames)) {
      const valid = settings.stationMiniGames.filter(g => ['simon', 'stopbar', 'wireconnect'].includes(g));
      if (valid.length > 0) validated.stationMiniGames = valid;
    }

    // File reading task
    if (typeof settings.fileReadingEnabled === 'boolean') validated.fileReadingEnabled = settings.fileReadingEnabled;

    const frtd = clampInt(settings.fileReadingTimerDuration, 15000, 300000);
    if (frtd !== null) validated.fileReadingTimerDuration = frtd;

    const frpc = clampInt(settings.fileReadingPenaltyCooldown, 5000, 120000);
    if (frpc !== null) validated.fileReadingPenaltyCooldown = frpc;

    Object.assign(game.settings, validated);

    // Keep globalLockdownUsesLeft in sync with maxGlobalLockdowns
    if (validated.maxGlobalLockdowns !== undefined) {
      game.sabotage.globalLockdownUsesLeft = validated.maxGlobalLockdowns;
    }

    // Keep criticalCountdownUsesLeft in sync with maxCriticalCountdowns
    if (validated.maxCriticalCountdowns !== undefined) {
      game.sabotage.criticalCountdownUsesLeft = validated.maxCriticalCountdowns;
    }

    // Keep taskLockdownUsesLeft in sync with maxTaskLockdowns
    if (validated.maxTaskLockdowns !== undefined) {
      game.sabotage.taskLockdownUsesLeft = validated.maxTaskLockdowns;
    }

    io.to(code).emit('settings_updated', { settings: game.settings });
  });

  socket.on('update_rooms', ({ code, rooms } = {}) => {
    const game = getGame(code);
    if (!game) return socket.emit('error', { message: 'Game not found.' });
    if (game.phase !== 'lobby') return socket.emit('error', { message: 'Rooms can only be changed in the lobby.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the manager can change rooms.' });
    if (!Array.isArray(rooms)) return socket.emit('error', { message: 'Invalid rooms.' });

    const trimmed = rooms.map(r => (typeof r === 'string' ? r.trim() : '')).filter(r => r.length > 0 && r.length <= 30);
    if (trimmed.length < 2 || trimmed.length > 10) {
      return socket.emit('error', { message: 'Need between 2 and 10 rooms.' });
    }

    // Check for duplicates (case-insensitive)
    const lower = trimmed.map(r => r.toLowerCase());
    if (new Set(lower).size !== lower.length) {
      return socket.emit('error', { message: 'Room names must be unique.' });
    }

    game.rooms = trimmed;
    io.to(code).emit('rooms_updated', { rooms: game.rooms });
  });

  socket.on('assign_station', ({ code, playerId, roomName } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'lobby') return socket.emit('error', { message: 'Can only assign stations in lobby.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the manager can assign stations.' });
    if (!game.settings.stationsEnabled) return socket.emit('error', { message: 'Stations not enabled.' });
    if (!game.players.has(playerId)) return socket.emit('error', { message: 'Player not found.' });
    if (game.stations.has(playerId)) return socket.emit('error', { message: 'Player already a station.' });
    if (!game.rooms.includes(roomName)) return socket.emit('error', { message: 'Invalid room.' });

    // Check room not already taken
    for (const [, r] of game.stationRooms) {
      if (r === roomName) return socket.emit('error', { message: 'Room already has a station.' });
    }

    const activePlayers = [...game.players.values()].filter(p => !p.disconnected);
    const maxStations = activePlayers.length - 3;
    if (game.stations.size >= maxStations) {
      return socket.emit('error', { message: 'Maximum stations reached.' });
    }

    game.stations.add(playerId);
    game.stationRooms.set(playerId, roomName);
    io.to(code).emit('stations_updated', { stations: buildStationList(game) });
  });

  socket.on('unassign_station', ({ code, playerId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'lobby') return socket.emit('error', { message: 'Can only unassign stations in lobby.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the manager can unassign stations.' });

    game.stations.delete(playerId);
    game.stationRooms.delete(playerId);
    game.stationMeetingEnabled.delete(playerId);
    io.to(code).emit('stations_updated', { stations: buildStationList(game) });
  });

  socket.on('set_station_meeting', ({ code, playerId, hasMeeting } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'lobby') return socket.emit('error', { message: 'Can only change station settings in lobby.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the manager can change station settings.' });
    if (!game.stations.has(playerId)) return socket.emit('error', { message: 'Player is not a station.' });
    if (typeof hasMeeting !== 'boolean') return;
    game.stationMeetingEnabled.set(playerId, hasMeeting);
    io.to(code).emit('stations_updated', { stations: buildStationList(game) });
  });

  socket.on('transfer_manager', ({ code, targetId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'lobby') return socket.emit('error', { message: 'Can only transfer host in the lobby.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the host can transfer.' });
    if (!game.players.has(targetId)) return socket.emit('error', { message: 'Player not found.' });
    if (targetId === me) return;

    game.managerId = targetId;
    io.to(code).emit('manager_changed', { newManagerId: targetId });
  });

  socket.on('start_game', ({ code } = {}) => {
    const game = getGame(code);
    if (!game) return socket.emit('error', { message: 'Game not found.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only the manager can start.' });
    if (game.phase !== 'lobby') return socket.emit('error', { message: 'Game already started.' });

    const activePlayers = [...game.players.values()].filter(p => !p.disconnected);
    if (activePlayers.length < 3) {
      return socket.emit('error', { message: 'Need at least 3 players.' });
    }

    // Don't deal roles to people who left the lobby; someone who only just
    // dropped is kept, and gets the normal time to come back.
    for (const p of [...game.players.values()]) {
      if (p.disconnected && !game.stations.has(p.id) && Date.now() - p.disconnectedAt > timing.SHORT_DROP_MS) {
        removeFromGame(game, p.id);
      }
    }

    game.phase = 'role_reveal';
    game.voteResults = null;
    game.result = null;
    game.revealedPlayers.clear();
    game.tasks = assignRoles(game);
    game.gameStartTime = Date.now();
    game.imposterKillCooldownUntil = game.gameStartTime + game.settings.killCooldown;

    // Pre-add station players to revealedPlayers so they don't block the transition
    for (const stationId of game.stations) {
      game.revealedPlayers.add(stationId);
    }

    // Generate private 3-digit codes for non-station players
    game.playerCodes = new Map();
    const usedCodes = new Set();
    for (const [id, player] of game.players) {
      if (!game.stations.has(id)) {
        const playerCode = generatePlayerCode(usedCodes);
        usedCodes.add(playerCode);
        game.playerCodes.set(id, playerCode);
      }
    }

    // Assign doctor sub-role
    game.doctorId = null;
    if (game.settings.doctorEnabled) {
      const eligible = [...game.players.values()].filter(p => p.role !== 'station');
      if (eligible.length > 0) {
        game.doctorId = eligible[Math.floor(Math.random() * eligible.length)].id;
      }
    }

    // Assign engineer sub-role — mutually exclusive with doctor
    game.engineerId = null;
    if (game.settings.engineerEnabled) {
      const eligible = [...game.players.values()].filter(p => p.role !== 'station' && p.id !== game.doctorId);
      if (eligible.length > 0) {
        game.engineerId = eligible[Math.floor(Math.random() * eligible.length)].id;
      }
    }

    // Assign analyst sub-role — mutually exclusive with doctor and engineer
    game.analystId = null;
    if (game.settings.analystEnabled) {
      const eligible = [...game.players.values()].filter(
        p => p.role !== 'station' && p.id !== game.doctorId && p.id !== game.engineerId
      );
      if (eligible.length > 0) {
        game.analystId = eligible[Math.floor(Math.random() * eligible.length)].id;
      }
    }

    io.to(code).emit('game_started', { players: buildPublicPlayerList(game.players) });

    // Send each player their role and tasks privately
    for (const [id, player] of game.players) {
      if (player.role === 'station') {
        const isCameraMonitor = game.settings.camerasEnabled &&
          game.settings.cameraMonitorStation === game.stationRooms.get(id);
        io.to(id).emit('station_device_ready', {
          roomName: game.stationRooms.get(id),
          hasMeeting: game.stationMeetingEnabled.get(id) ?? false,
          cameras: isCameraMonitor ? buildCameraList(game, id) : undefined,
        });
      } else {
        io.to(id).emit('role_assigned', {
          role: player.role,
          tasks: buildPlayerTasks(player, game.tasks),
          killCooldownUntil: player.role === 'imposter' ? game.imposterKillCooldownUntil : 0,
          myCode: game.playerCodes.get(id),
          isEasyMode: game.easyModePlayers.has(id),
        });
      }
    }

    // Notify doctor privately
    if (game.doctorId) {
      io.to(game.doctorId).emit('doctor_assigned');
    }

    // Notify engineer privately
    if (game.engineerId) {
      io.to(game.engineerId).emit('engineer_assigned');
    }

    // Notify analyst privately, with the starting (all-zero) progress snapshot
    if (game.analystId) {
      io.to(game.analystId).emit('analyst_assigned', { progress: buildAnalystProgress(game) });
    }

    // Give the imposter their initial sabotage state so use counts reflect actual settings
    const imposterPlayer = [...game.players.values()].find(p => p.role === 'imposter');
    if (imposterPlayer) {
      io.to(imposterPlayer.id).emit('sabotage_status', buildSabotageStatus(game));
    }

    for (const p of game.players.values()) {
      if (p.disconnected) startAwayTimers(io, game, p);
    }
  });

  // ─── ROLE REVEAL ──────────────────────────────────────────────────────────

  socket.on('role_reveal_done', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'role_reveal') return;

    game.revealedPlayers.add(me);

    finishRevealIfReady(io, game);
  });

  socket.on('manager_skip_role_reveal', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'role_reveal') return;
    if (me !== game.managerId) return socket.emit('error', { message: 'Only manager can skip.' });
    game.phase = 'gameplay';
    io.to(code).emit('all_revealed', {
      taskProgressPercent: calculateTaskProgress(game.tasks),
    });
  });

  // ─── GAMEPLAY ─────────────────────────────────────────────────────────────

  socket.on('task_hold_start', ({ code, taskId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;

    const player = game.players.get(me);
    if (!player) return;

    // Validate player can do this task
    if (!canDoTask(player, game)) return;

    const task = game.tasks.get(taskId);
    if (!task || task.assignedTo !== me || task.completed) return;
    if (task.type === 'station') return; // station tasks completed at the station device

    game.taskHoldStartTimes.set(taskId, Date.now());
  });

  socket.on('task_hold_cancel', ({ code, taskId } = {}) => {
    const game = getGame(code);
    if (!game) return;
    game.taskHoldStartTimes.delete(taskId);
  });

  socket.on('complete_task', ({ code, taskId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;

    const player = game.players.get(me);
    if (!player) return;

    if (!canDoTask(player, game)) return;

    const task = game.tasks.get(taskId);
    if (!task || task.assignedTo !== me || task.completed) return;
    if (task.type === 'station') return; // station tasks completed at the station device

    // File reading tasks are completed by answering correctly — no hold timing needed
    if (task.type !== 'file_reading') {
      const holdStart = game.taskHoldStartTimes.get(taskId);
      if (!holdStart) return;

      const expected = player.isAlive
        ? game.settings.taskHoldDuration
        : game.settings.deadTaskHoldDuration;
      const elapsed = Date.now() - holdStart;
      if (elapsed < expected - 2000) {
        game.taskHoldStartTimes.delete(taskId);
        return socket.emit('task_rejected', { taskId, reason: 'Too fast.' });
      }
      game.taskHoldStartTimes.delete(taskId);
    }

    finishTask(io, game, task, player);

    // Check crewmate win by tasks
    const result = checkWinConditions(game);
    if (result) endGame(io, game, result);
  });

  // ─── STATIONS ─────────────────────────────────────────────────────────────

  socket.on('station_validate_code', ({ code, enteredCode } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;
    if (!game.stations.has(me)) return;

    const stationRoom = game.stationRooms.get(me);

    // Block new task starts when the room is locked or global lockdown is active
    if (game.sabotage.lockedRooms.has(stationRoom) || game.sabotage.globalLockdownActive) {
      return socket.emit('station_code_result', { valid: false, reason: 'room_locked' });
    }
    // Task Lockdown blocks all normal station task attempts — the pinned station's
    // own fix flow uses a separate dedicated event, not this one
    if (game.sabotage.taskLockdownActive) {
      return socket.emit('station_code_result', { valid: false, reason: 'task_lockdown' });
    }

    // Find which player owns this code
    let foundPlayerId = null;
    for (const [playerId, pCode] of game.playerCodes) {
      if (pCode === enteredCode) { foundPlayerId = playerId; break; }
    }

    if (!foundPlayerId) {
      return socket.emit('station_code_result', { valid: false, reason: 'invalid' });
    }

    const player = game.players.get(foundPlayerId);
    if (!player) {
      return socket.emit('station_code_result', { valid: false, reason: 'invalid' });
    }

    // Find the station task for this player in this station's room
    const stationTask = [...game.tasks.values()].find(
      t => t.assignedTo === foundPlayerId && t.room === stationRoom && t.type === 'station'
    );

    if (!stationTask) {
      return socket.emit('station_code_result', { valid: false, reason: 'no_task' });
    }

    if (stationTask.completed) {
      return socket.emit('station_code_result', { valid: false, reason: 'already_completed', playerName: player.name });
    }

    // Pick mini-game, avoiding repeats for this player
    const enabledGames = game.settings.stationMiniGames ?? ['simon'];
    const history = game.playerMiniGameHistory.get(foundPlayerId) ?? new Set();
    let available = enabledGames.filter(g => !history.has(g));
    if (available.length === 0) {
      game.playerMiniGameHistory.set(foundPlayerId, new Set());
      available = [...enabledGames];
    }
    const miniGame = available[Math.floor(Math.random() * available.length)];
    game.pendingMiniGames.set(foundPlayerId, miniGame);

    socket.emit('station_code_result', {
      valid: true,
      playerName: player.name,
      playerId: foundPlayerId,
      taskId: stationTask.id,
      miniGame,
    });
  });

  socket.on('station_task_complete', ({ code, playerId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;
    if (!game.stations.has(me)) return;

    const stationRoom = game.stationRooms.get(me);
    const player = game.players.get(playerId);
    if (!player) return;

    // Apply the same dead-task rules as regular tasks
    if (!canDoTask(player, game)) return;

    const stationTask = [...game.tasks.values()].find(
      t => t.assignedTo === playerId && t.room === stationRoom && (t.type === 'station' || t.stationOffline)
    );

    if (!stationTask) return;
    // Already counted: the station is repeating this after a dropped connection
    if (stationTask.completed) return socket.emit('station_success', { playerName: player.name });

    // Track which mini-game this player completed
    const completedMiniGame = game.pendingMiniGames.get(playerId);
    game.pendingMiniGames.delete(playerId);
    if (completedMiniGame) {
      const history = game.playerMiniGameHistory.get(playerId) ?? new Set();
      history.add(completedMiniGame);
      game.playerMiniGameHistory.set(playerId, history);
    }

    finishTask(io, game, stationTask, player);
    socket.emit('station_success', { playerName: player.name });

    const result = checkWinConditions(game);
    if (result) endGame(io, game, result);
  });

  // ─── STATION CAMERAS ────────────────────────────────────────────────────

  socket.on('camera_view_request', ({ code, targetStationId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;
    if (!game.settings.camerasEnabled) return socket.emit('error', { message: 'Cameras are disabled.' });
    if (!game.stations.has(me)) return;

    const monitorStationId = getCameraMonitorStationId(game);
    if (!monitorStationId || me !== monitorStationId) {
      return socket.emit('error', { message: 'Not the camera monitor station.' });
    }
    if (game.activeCameraView) return socket.emit('error', { message: 'Already viewing a camera.' });
    if (targetStationId === me || !game.stations.has(targetStationId) || game.players.get(targetStationId)?.disconnected) {
      return socket.emit('error', { message: 'Invalid camera.' });
    }

    const cooldownUntil = game.cameraViewCooldowns.get(targetStationId) ?? 0;
    if (Date.now() < cooldownUntil) return socket.emit('error', { message: 'Camera on cooldown.' });

    const expiresAt = Date.now() + game.settings.cameraViewDuration;
    const timeoutId = setTimeout(() => {
      const g = getGame(code);
      if (g) endCameraView(io, g);
    }, game.settings.cameraViewDuration);

    game.activeCameraView = { targetStationId, expiresAt, timeoutId };

    socket.emit('camera_view_started', { targetStationId, expiresAt });
    io.to(targetStationId).emit('camera_being_watched', { viewerId: me, expiresAt });
  });

  // Opaque relay for WebRTC offer/answer/ICE candidates — the server never
  // inspects the signal payload, it just forwards it to the other half of
  // the currently active monitor↔camera pair.
  socket.on('camera_signal', ({ code, targetId, signal } = {}) => {
    const game = getGame(code);
    if (!game || !game.activeCameraView) return;

    const monitorStationId = getCameraMonitorStationId(game);
    const { targetStationId } = game.activeCameraView;
    const validPair =
      (me === monitorStationId && targetId === targetStationId) ||
      (me === targetStationId && targetId === monitorStationId);
    if (!validPair) return;

    io.to(targetId).emit('camera_signal', { fromId: me, signal });
  });

  // ─── MOTION ───────────────────────────────────────────────────────────────

  socket.on('motion_update', ({ code, magnitude } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay' || !game.doctorId) return;
    io.to(game.doctorId).emit('player_motion', { playerId: me, magnitude });
  });

  // ─── KILL ─────────────────────────────────────────────────────────────────

  socket.on('kill_player', ({ code, targetId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot kill now.' });

    const imposter = game.players.get(me);
    if (!imposter || imposter.role !== 'imposter' || !imposter.isAlive) {
      return socket.emit('error', { message: 'Not allowed.' });
    }

    const target = game.players.get(targetId);
    if (!target) return socket.emit('error', { message: 'Invalid target.' });
    if (!target.isAlive) {
      // If the target already self-reported, finalize their death (removes undo) but don't reset cooldown
      if (target.selfReported) {
        target.selfReported = false;
        target.savedKillCooldownUntil = null;
        io.to(targetId).emit('self_kill_finalized');
      }
      return;
    }
    if (game.stations.has(targetId)) return socket.emit('error', { message: 'Cannot kill a station device.' });

    const now = Date.now();
    if (now < game.imposterKillCooldownUntil) {
      return socket.emit('error', { message: 'Kill on cooldown.' });
    }

    game.imposterKillCooldownUntil = now + game.settings.killCooldown;
    socket.emit('kill_cooldown_started', { cooldownUntil: game.imposterKillCooldownUntil });

    // Kill is immediate — mark target dead right away
    target.isAlive = false;

    // Show kill screen to victim first, then broadcast death to everyone
    io.to(targetId).emit('kill_initiated', { victimId: targetId });
    io.to(code).emit('kill_confirmed', {
      victimId: targetId,
      cooldownUntil: game.imposterKillCooldownUntil,
    });

    // Open 10-second report window for impostor only (stations mode with a meeting station)
    if (game.settings.stationsEnabled && hasAnyStationWithMeeting(game)) {
      if (game.bodyReportWindow?.timeoutId) clearTimeout(game.bodyReportWindow.timeoutId);
      const windowExpiry = Date.now() + 10000;
      const windowTimeout = setTimeout(() => {
        const g = getGame(code);
        if (g && g.bodyReportWindow?.imposterOnly) {
          g.bodyReportWindow = null;
          io.to(me).emit('body_report_window_closed');
        }
      }, 10000);
      game.bodyReportWindow = { bodyId: targetId, expiresAt: windowExpiry, imposterOnly: true, timeoutId: windowTimeout };
      io.to(me).emit('body_report_window_opened', { bodyId: targetId, expiresAt: windowExpiry });
    }

    const result = checkWinConditions(game);
    if (result) endGame(io, game, result);
  });

  socket.on('confirm_death', () => {
    // Death is now immediate on kill — this event is no longer used server-side
  });

  // ─── SELF-REPORT KILL ─────────────────────────────────────────────────────

  socket.on('self_report_kill', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;

    const player = game.players.get(me);
    if (!player || !player.isAlive || player.role === 'imposter' || player.role === 'station') return;

    const now = Date.now();
    player.isAlive = false;
    player.selfReported = true;
    player.selfKillTime = now;
    player.savedKillCooldownUntil = game.imposterKillCooldownUntil;

    game.imposterKillCooldownUntil = now + game.settings.killCooldown;

    const imposter = [...game.players.values()].find(p => p.role === 'imposter');
    if (imposter) {
      io.to(imposter.id).emit('kill_cooldown_started', { cooldownUntil: game.imposterKillCooldownUntil });
    }

    // Private event to the victim — lets them show the undo button
    socket.emit('self_kill_initiated');

    // Broadcast death identically to a real kill — doctor sees dying heartbeat, everyone sees them dead
    io.to(code).emit('kill_confirmed', {
      victimId: me,
      cooldownUntil: game.imposterKillCooldownUntil,
    });

    const result = checkWinConditions(game);
    if (result) endGame(io, game, result);
  });

  socket.on('undo_self_kill', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;

    const player = game.players.get(me);
    if (!player || player.isAlive || !player.selfReported) return;

    player.isAlive = true;
    player.selfReported = false;

    // Restore imposter cooldown to what it was before the self-report
    game.imposterKillCooldownUntil = player.savedKillCooldownUntil;
    player.savedKillCooldownUntil = null;
    player.selfKillTime = null;

    const imposter = [...game.players.values()].find(p => p.role === 'imposter');
    if (imposter) {
      io.to(imposter.id).emit('kill_cooldown_started', { cooldownUntil: game.imposterKillCooldownUntil });
    }

    io.to(code).emit('self_kill_undone', {
      victimId: me,
      cooldownUntil: game.imposterKillCooldownUntil,
    });
  });

  // ─── SABOTAGE ─────────────────────────────────────────────────────────────

  socket.on('lock_room', ({ code, roomName } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot sabotage now.' });

    const imposter = game.players.get(me);
    if (!imposter || imposter.role !== 'imposter' || !imposter.isAlive) {
      return socket.emit('error', { message: 'Not allowed.' });
    }
    if (!game.settings.sabotageEnabled) return socket.emit('error', { message: 'Sabotage is disabled.' });
    if (!game.settings.roomLockingEnabled) return socket.emit('error', { message: 'Room locking is disabled.' });
    if (!game.rooms.includes(roomName)) return socket.emit('error', { message: 'Invalid room.' });
    if (game.sabotage.lockedRooms.has(roomName)) return socket.emit('error', { message: 'Room already locked.' });
    if (game.sabotage.lockedRooms.size >= game.settings.maxLockedRooms) {
      return socket.emit('error', { message: 'Maximum rooms locked.' });
    }
    const cooldownUntil = game.sabotage.roomLockCooldowns.get(roomName) ?? 0;
    if (Date.now() < cooldownUntil) return socket.emit('error', { message: 'Room on cooldown.' });

    const now = Date.now();
    const expiresAt = now + game.settings.roomLockDuration;
    const timeoutId = setTimeout(() => {
      const g = getGame(code);
      if (g) unlockRoom(io, g, roomName);
    }, game.settings.roomLockDuration);

    game.sabotage.lockedRooms.set(roomName, { expiresAt, timeoutId });

    io.to(code).emit('room_locked', {
      roomName,
      expiresAt,
      lockedRooms: buildLockedRoomsList(game),
    });

    // Send full sabotage status back to imposter
    socket.emit('sabotage_status', buildSabotageStatus(game));
  });

  socket.on('trigger_global_lockdown', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot sabotage now.' });

    const imposter = game.players.get(me);
    if (!imposter || imposter.role !== 'imposter' || !imposter.isAlive) {
      return socket.emit('error', { message: 'Not allowed.' });
    }
    if (!game.settings.sabotageEnabled) return socket.emit('error', { message: 'Sabotage is disabled.' });
    if (!game.settings.globalLockdownEnabled) return socket.emit('error', { message: 'Global lockdown is disabled.' });
    if (game.sabotage.globalLockdownActive) return socket.emit('error', { message: 'Lockdown already active.' });
    if (Date.now() < game.sabotage.globalLockdownCooldownUntil) {
      return socket.emit('error', { message: 'Global lockdown on cooldown.' });
    }
    if (game.sabotage.globalLockdownUsesLeft <= 0) {
      return socket.emit('error', { message: 'No global lockdown uses remaining.' });
    }

    const now = Date.now();
    const expiresAt = now + game.settings.globalLockdownDuration;

    game.sabotage.globalLockdownActive = true;
    game.sabotage.globalLockdownExpiresAt = expiresAt;
    game.sabotage.globalLockdownUsesLeft -= 1;
    game.sabotage.globalLockdownTimeoutId = setTimeout(() => {
      const g = getGame(code);
      if (g) endGlobalLockdown(io, g);
    }, game.settings.globalLockdownDuration);

    // Notify all non-imposter players
    for (const [id, p] of game.players) {
      if (p.role !== 'imposter') {
        io.to(id).emit('global_lockdown_started', { expiresAt });
      }
    }

    // Send full sabotage status back to imposter
    socket.emit('sabotage_status', buildSabotageStatus(game));
  });

  socket.on('trigger_critical_countdown', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot sabotage now.' });

    const imposter = game.players.get(me);
    if (!imposter || imposter.role !== 'imposter' || !imposter.isAlive) {
      return socket.emit('error', { message: 'Not allowed.' });
    }
    if (!game.settings.sabotageEnabled) return socket.emit('error', { message: 'Sabotage is disabled.' });
    if (!game.settings.criticalCountdownEnabled) return socket.emit('error', { message: 'Critical Countdown is disabled.' });
    if (game.sabotage.criticalCountdownActive) return socket.emit('error', { message: 'Critical Countdown already active.' });
    if (Date.now() < game.sabotage.criticalCountdownCooldownUntil) {
      return socket.emit('error', { message: 'Critical Countdown on cooldown.' });
    }
    if (game.sabotage.criticalCountdownUsesLeft <= 0) {
      return socket.emit('error', { message: 'No Critical Countdown uses remaining.' });
    }

    const stationId = getCriticalCountdownStationId(game);
    if (!stationId) return socket.emit('error', { message: 'No station available for Critical Countdown.' });
    const stationRoom = game.stationRooms.get(stationId);

    const now = Date.now();
    const expiresAt = now + game.settings.criticalCountdownDuration;
    const criticalCode = generateCriticalCode();

    game.sabotage.criticalCountdownActive = true;
    game.sabotage.criticalCountdownExpiresAt = expiresAt;
    game.sabotage.criticalCountdownUsesLeft -= 1;
    game.sabotage.criticalCountdownCode = criticalCode;
    game.sabotage.criticalCountdownStationId = stationId;
    game.sabotage.criticalCountdownTimeoutId = setTimeout(() => {
      const g = getGame(code);
      if (g && g.sabotage.criticalCountdownActive) {
        g.sabotage.criticalCountdownActive = false;
        g.sabotage.criticalCountdownExpiresAt = null;
        g.sabotage.criticalCountdownCode = null;
        g.sabotage.criticalCountdownTimeoutId = null;
        endGame(io, g, { winner: 'imposter', reason: 'critical_countdown_expired' });
      }
    }, game.settings.criticalCountdownDuration);

    // Broadcast alert to everyone (no code)
    io.to(code).emit('critical_countdown_started', { expiresAt, stationRoom });

    // Send the code only to the designated station device
    io.to(stationId).emit('critical_countdown_code', { criticalCode, expiresAt });

    // Update imposter's sabotage status
    socket.emit('sabotage_status', buildSabotageStatus(game));
  });

  socket.on('critical_countdown_submit', ({ code, enteredCode } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;
    if (!game.stations.has(me)) return;
    if (!game.sabotage.criticalCountdownActive) return;

    if (String(enteredCode) !== String(game.sabotage.criticalCountdownCode)) {
      return socket.emit('critical_countdown_wrong_code');
    }

    endCriticalCountdown(io, game);
  });

  socket.on('trigger_task_lockdown', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot sabotage now.' });

    const imposter = game.players.get(me);
    if (!imposter || imposter.role !== 'imposter' || !imposter.isAlive) {
      return socket.emit('error', { message: 'Not allowed.' });
    }
    if (!game.settings.sabotageEnabled) return socket.emit('error', { message: 'Sabotage is disabled.' });
    if (!game.settings.taskLockdownEnabled) return socket.emit('error', { message: 'Task Lockdown is disabled.' });
    if (!game.engineerId) return socket.emit('error', { message: 'No Engineer assigned.' });
    if (game.sabotage.taskLockdownActive) return socket.emit('error', { message: 'Task Lockdown already active.' });
    if (Date.now() < game.sabotage.taskLockdownCooldownUntil) {
      return socket.emit('error', { message: 'Task Lockdown on cooldown.' });
    }
    if (game.sabotage.taskLockdownUsesLeft <= 0) {
      return socket.emit('error', { message: 'No Task Lockdown uses remaining.' });
    }

    const stationId = getTaskLockdownStationId(game);
    if (!stationId) return socket.emit('error', { message: 'No station available for Task Lockdown.' });
    const stationRoom = game.stationRooms.get(stationId);

    game.sabotage.taskLockdownActive = true;
    game.sabotage.taskLockdownStationRoom = stationRoom;
    game.sabotage.taskLockdownStationId = stationId;
    game.sabotage.taskLockdownUsesLeft -= 1;

    // Broadcast to everyone that tasks are disabled — no Engineer name lobby-wide
    io.to(code).emit('task_lockdown_started', { stationRoom });

    // Tell only the pinned station device who needs to fix it
    const engineer = game.players.get(game.engineerId);
    io.to(stationId).emit('task_lockdown_station_info', { engineerName: engineer?.name ?? '?' });

    socket.emit('sabotage_status', buildSabotageStatus(game));
  });

  socket.on('task_lockdown_validate_code', ({ code, enteredCode } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;
    if (!game.stations.has(me)) return;
    if (!game.sabotage.taskLockdownActive) return;

    if (game.sabotage.taskLockdownStationId !== me) return;

    const engineerCode = game.playerCodes.get(game.engineerId);
    if (!engineerCode || String(enteredCode) !== String(engineerCode)) {
      return socket.emit('task_lockdown_code_result', { valid: false });
    }

    socket.emit('task_lockdown_code_result', { valid: true });
  });

  socket.on('task_lockdown_fix_complete', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;
    if (!game.stations.has(me)) return;
    if (!game.sabotage.taskLockdownActive) return;

    if (game.sabotage.taskLockdownStationId !== me) return;

    endTaskLockdown(io, game);
  });

  // ─── MEETINGS ─────────────────────────────────────────────────────────────

  socket.on('report_body', ({ code, bodyId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot report now.' });

    const reporter = game.players.get(me);
    if (!reporter || !reporter.isAlive) return socket.emit('error', { message: 'Not allowed.' });

    if (game.sabotage.criticalCountdownActive) {
      return socket.emit('error', { message: 'Cannot report a body during Critical Countdown.' });
    }

    const body = game.players.get(bodyId);
    if (!body || body.isAlive) return socket.emit('error', { message: 'Invalid body.' });

    body.bodyFound = true;
    startMeeting(io, game, { reason: 'body', reporterId: me, bodyId });
  });

  socket.on('call_emergency', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot call meeting now.' });

    const caller = game.players.get(me);
    if (!caller || !caller.isAlive) return socket.emit('error', { message: 'Not allowed.' });

    // When stations are enabled and at least one station has meeting, block direct emergency
    if (game.settings.stationsEnabled && hasAnyStationWithMeeting(game)) {
      return socket.emit('error', { message: 'Meetings must be called from a station.' });
    }

    // Block during active sabotages
    if (game.sabotage.criticalCountdownActive) {
      return socket.emit('error', { message: 'Cannot call a meeting during Critical Countdown.' });
    }
    if (game.sabotage.globalLockdownActive) {
      return socket.emit('error', { message: 'Cannot call a meeting during a lockdown.' });
    }

    game.meetingHasOccurred = true;

    // Unlock all dead players whose bodies haven't been found
    for (const p of game.players.values()) {
      if (!p.isAlive) p.bodyFound = true;
    }

    startMeeting(io, game, { reason: 'emergency', reporterId: me, bodyId: null });
  });

  socket.on('i_was_found', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return;

    const player = game.players.get(me);
    if (!player || player.isAlive) return;
    if (game.stations.has(me)) return;

    if (game.sabotage.criticalCountdownActive) return;

    if (game.bodyReportWindow?.timeoutId) clearTimeout(game.bodyReportWindow.timeoutId);
    const expiresAt = Date.now() + 5000;
    const timeoutId = setTimeout(() => {
      const g = getGame(code);
      if (g) {
        g.bodyReportWindow = null;
        io.to(g.code).emit('body_report_window_closed');
      }
    }, 5000);
    game.bodyReportWindow = { bodyId: me, expiresAt, imposterOnly: false, timeoutId };

    for (const [id, p] of game.players) {
      if (p.isAlive && !game.stations.has(id)) {
        io.to(id).emit('body_report_window_opened', { bodyId: me, expiresAt });
      }
    }
  });

  socket.on('report_body_in_window', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot report now.' });

    const reporter = game.players.get(me);
    if (!reporter || !reporter.isAlive) return socket.emit('error', { message: 'Not allowed.' });
    if (game.stations.has(me)) return socket.emit('error', { message: 'Not allowed.' });

    if (game.sabotage.criticalCountdownActive) {
      return socket.emit('error', { message: 'Cannot report a body during Critical Countdown.' });
    }

    const win = game.bodyReportWindow;
    if (!win || Date.now() > win.expiresAt) {
      return socket.emit('error', { message: 'No active report window.' });
    }
    if (win.imposterOnly && reporter.role !== 'imposter') {
      return socket.emit('error', { message: 'No active report window.' });
    }

    clearTimeout(win.timeoutId);
    game.bodyReportWindow = null;
    io.to(code).emit('body_report_window_closed');

    const body = game.players.get(win.bodyId);
    if (body) body.bodyFound = true;

    startMeeting(io, game, { reason: 'body', reporterId: me, bodyId: win.bodyId });
  });

  socket.on('station_call_meeting', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'gameplay') return socket.emit('error', { message: 'Cannot call meeting now.' });

    if (!game.stations.has(me)) return socket.emit('error', { message: 'Not allowed.' });
    if (!(game.stationMeetingEnabled.get(me) ?? false)) return socket.emit('error', { message: 'This station does not have meeting privileges.' });
    if (game.sabotage.criticalCountdownActive) return socket.emit('error', { message: 'Cannot call a meeting during Critical Countdown.' });
    if (game.sabotage.globalLockdownActive) return socket.emit('error', { message: 'Cannot call a meeting during a lockdown.' });

    game.meetingHasOccurred = true;
    for (const p of game.players.values()) {
      if (!p.isAlive) p.bodyFound = true;
    }

    startMeeting(io, game, { reason: 'emergency', reporterId: me, bodyId: null });
  });

  // ─── VOTING ───────────────────────────────────────────────────────────────

  socket.on('cast_vote', ({ code, targetId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'voting') return socket.emit('error', { message: 'Not in voting phase.' });

    const voter = game.players.get(me);
    if (!voter || !voter.isAlive) return socket.emit('error', { message: 'Dead players cannot vote.' });
    if (game.stations.has(me)) return socket.emit('error', { message: 'Station devices cannot vote.' });
    if (game.voteResults) return; // vote already resolved, results are showing
    if (game.votes.has(me)) return socket.emit('error', { message: 'Already voted.' });

    // Validate target: must be a living player or 'skip'
    if (targetId !== 'skip') {
      const target = game.players.get(targetId);
      if (!target || !target.isAlive) return socket.emit('error', { message: 'Invalid vote target.' });
    }

    game.votes.set(me, targetId);

    // Notify all that someone voted (but not who they voted for)
    io.to(code).emit('vote_cast', { voterId: me, totalVotes: game.votes.size });

    // Check if everyone living (non-station) has voted
    resolveVotingIfComplete(io, game);
  });

  socket.on('force_end_voting', ({ code } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'voting') return;
    if (me !== game.managerId) return socket.emit('error', { message: 'Only manager can force end voting.' });
    resolveVoting(io, game);
  });

  socket.on('manager_kill_during_voting', ({ code, targetId } = {}) => {
    const game = getGame(code);
    if (!game || game.phase !== 'voting') return socket.emit('error', { message: 'Not in voting phase.' });
    if (me !== game.managerId) return socket.emit('error', { message: 'Only manager can do this.' });

    const target = game.players.get(targetId);
    if (!target || !target.isAlive) return socket.emit('error', { message: 'Invalid target.' });
    if (game.stations.has(targetId)) return socket.emit('error', { message: 'Cannot eliminate a station.' });

    target.isAlive = false;
    target.bodyFound = true; // can do tasks immediately after the meeting ends
    game.votes.delete(targetId); // remove their vote if they had cast one

    io.to(code).emit('player_killed_by_manager', {
      playerId: targetId,
      players: buildPublicPlayerList(game.players),
      totalVotes: game.votes.size,
    });

    const result = checkWinConditions(game);
    if (result) {
      setTimeout(() => endGame(io, game, result), 2000);
      return;
    }

    // Resolve voting if all remaining living players have already voted
    resolveVotingIfComplete(io, game);
  });

  // ─── MANAGER CONTROLS ─────────────────────────────────────────────────────

  socket.on('end_game', ({ code } = {}) => {
    const game = getGame(code);
    if (!game) return;
    if (me !== game.managerId) return socket.emit('error', { message: 'Only manager can end.' });
    endGame(io, game, { winner: 'none', reason: 'manager_ended' });
  });

  socket.on('play_again', ({ code } = {}) => {
    const game = getGame(code);
    if (!game) return;
    if (me !== game.managerId) return socket.emit('error', { message: 'Only manager can reset.' });

    // Reset game back to lobby, keeping same players and rooms
    if (game.votingTimeout) clearTimeout(game.votingTimeout);

    for (const timeoutId of game.progressSyncTimeouts) clearTimeout(timeoutId);
    game.progressSyncTimeouts = [];

    if (game.activeCameraView?.timeoutId) clearTimeout(game.activeCameraView.timeoutId);
    game.activeCameraView = null;
    game.cameraViewCooldowns = new Map();

    // Clear any active sabotage timeouts
    for (const { timeoutId } of game.sabotage.lockedRooms.values()) {
      if (timeoutId) clearTimeout(timeoutId);
    }
    if (game.sabotage.globalLockdownTimeoutId) {
      clearTimeout(game.sabotage.globalLockdownTimeoutId);
    }
    if (game.sabotage.criticalCountdownTimeoutId) {
      clearTimeout(game.sabotage.criticalCountdownTimeoutId);
    }

    if (game.bodyReportWindow?.timeoutId) clearTimeout(game.bodyReportWindow.timeoutId);

    game.phase = 'lobby';
    game.voteResults = null;
    game.lastMeeting = null;
    game.result = null;
    game.tasks = new Map();
    game.taskHoldStartTimes = new Map();
    game.votes = new Map();
    game.votingTimeout = null;
    game.reportedBodyId = null;
    game.revealedPlayers = new Set();
    game.imposterKillCooldownUntil = 0;
    game.gameStartTime = 0;
    game.meetingHasOccurred = false;
    // Stations are intentionally preserved across games
    game.playerCodes = new Map();
    game.doctorId = null;
    game.engineerId = null;
    game.analystId = null;
    game.bodyReportWindow = null;
    game.sabotage = {
      lockedRooms: new Map(),
      roomLockCooldowns: new Map(),
      globalLockdownActive: false,
      globalLockdownExpiresAt: null,
      globalLockdownCooldownUntil: 0,
      globalLockdownUsesLeft: game.settings.maxGlobalLockdowns,
      globalLockdownTimeoutId: null,
      criticalCountdownActive: false,
      criticalCountdownExpiresAt: null,
      criticalCountdownCooldownUntil: 0,
      criticalCountdownUsesLeft: game.settings.maxCriticalCountdowns,
      criticalCountdownCode: null,
      criticalCountdownStationId: null,
      criticalCountdownTimeoutId: null,
      taskLockdownActive: false,
      taskLockdownStationRoom: null,
      taskLockdownStationId: null,
      taskLockdownCooldownUntil: 0,
      taskLockdownUsesLeft: game.settings.maxTaskLockdowns,
    };

    for (const player of game.players.values()) {
      player.role = null;
      player.isAlive = true;
      player.bodyFound = false;
      player.votedOut = false;
      player.tasksAssigned = [];
      player.tasksCompleted = new Set();
      player.hasCalledEmergency = false;
      player.selfReported = false;
      player.savedKillCooldownUntil = null;
      clearAwayTimers(player);
    }
    game.takeoverRequests.clear();
    ensureManager(io, game);

    io.to(code).emit('game_reset', {
      players: buildPublicPlayerList(game.players),
      rooms: game.rooms,
      settings: game.settings,
      stationAssignments: buildStationList(game),
      easyModePlayers: [...game.easyModePlayers],
      managerId: game.managerId,
    });
  });

  // ─── DISCONNECT ───────────────────────────────────────────────────────────

  socket.on('disconnect', reason => {
    // reason tells network-death (transport close/error, ping timeout) apart from
    // a server-initiated drop — useful when debugging "random" disconnects.
    console.log(`[disconnect] player=${me} reason=${reason}`);

    // A newer connection from the same device already took over
    if (activeSockets.get(me) !== socket.id) return;
    activeSockets.delete(me);

    const game = getGame(playerGames.get(me));
    if (!game) return playerGames.delete(me);

    if (game.takeoverRequests.delete(me)) {
      playerGames.delete(me);
      return sendTakeoverRequests(io, game);
    }

    const player = game.players.get(me);
    if (player) markDisconnected(io, game, player);
  });
}

// ─── STATION HELPERS ────────────────────────────────────────────────────────

function hasAnyStationWithMeeting(game) {
  return [...game.stationMeetingEnabled.values()].some(v => v);
}

function buildStationList(game) {
  const list = [];
  for (const [playerId, roomName] of game.stationRooms) {
    const player = game.players.get(playerId);
    list.push({
      playerId,
      roomName,
      playerName: player?.name ?? '?',
      hasMeeting: game.stationMeetingEnabled.get(playerId) ?? false,
    });
  }
  return list;
}

// Station is offline: let players do its unfinished tasks as regular ones
function revertStationTasks(io, game, roomName) {
  const revertedTasks = [];
  for (const task of game.tasks.values()) {
    if (task.room === roomName && task.type === 'station' && !task.completed) {
      task.type = 'regular';
      task.stationOffline = true;
      task.description = getTaskDescription(roomName, 0);
      revertedTasks.push({ taskId: task.id, assignedTo: task.assignedTo, description: task.description });
    }
  }
  if (revertedTasks.length > 0) {
    io.to(game.code).emit('station_disconnected', { roomName, revertedTasks });
  }
}

// Station is back: its unfinished tasks need the station again. A task someone
// is holding down right now stays regular, so they don't lose their progress.
function restoreStationTasks(io, game, roomName) {
  const restoredTasks = [];
  const holdWindow = Math.max(game.settings.taskHoldDuration, game.settings.deadTaskHoldDuration) + 5000;
  for (const task of game.tasks.values()) {
    if (task.room !== roomName || !task.stationOffline || task.completed) continue;
    if (Date.now() - (game.taskHoldStartTimes.get(task.id) ?? 0) < holdWindow) continue;
    task.type = 'station';
    task.stationOffline = false;
    task.description = `Visit the ${roomName} station`;
    restoredTasks.push({ taskId: task.id, description: task.description });
  }
  io.to(game.code).emit('station_reconnected', { roomName, restoredTasks });
}

// ─── CAMERA HELPERS ─────────────────────────────────────────────────────────

function getCameraMonitorStationId(game) {
  if (!game.settings.cameraMonitorStation) return null;
  for (const [id, room] of game.stationRooms) {
    if (room === game.settings.cameraMonitorStation) return id;
  }
  return null;
}

function buildCameraList(game, excludeId) {
  const list = [];
  for (const [playerId, roomName] of game.stationRooms) {
    if (playerId === excludeId || game.players.get(playerId)?.disconnected) continue;
    list.push({ stationId: playerId, roomName });
  }
  return list;
}

function endCameraView(io, game) {
  if (!game.activeCameraView) return;
  const { targetStationId, timeoutId } = game.activeCameraView;
  clearTimeout(timeoutId);
  game.cameraViewCooldowns.set(targetStationId, Date.now() + game.settings.cameraViewCooldown);
  game.activeCameraView = null;

  const monitorStationId = getCameraMonitorStationId(game);
  if (monitorStationId) io.to(monitorStationId).emit('camera_view_ended', { targetStationId });
  io.to(targetStationId).emit('camera_view_ended', { targetStationId });
}

// Tell the monitor station which cameras are available now
function sendCameraList(io, game) {
  if (!game.settings.camerasEnabled) return;
  const monitorStationId = getCameraMonitorStationId(game);
  if (monitorStationId) {
    io.to(monitorStationId).emit('camera_list_updated', { cameras: buildCameraList(game, monitorStationId) });
  }
}

// ─── SABOTAGE HELPERS ───────────────────────────────────────────────────────

function buildLockedRoomsList(game) {
  return [...game.sabotage.lockedRooms.entries()].map(([roomName, { expiresAt }]) => ({
    roomName,
    expiresAt,
  }));
}

function buildSabotageStatus(game) {
  const roomLockCooldowns = Object.fromEntries(game.sabotage.roomLockCooldowns);
  return {
    lockedRooms: buildLockedRoomsList(game),
    roomLockCooldowns,
    globalLockdown: {
      active: game.sabotage.globalLockdownActive,
      expiresAt: game.sabotage.globalLockdownExpiresAt,
      cooldownUntil: game.sabotage.globalLockdownCooldownUntil,
      usesLeft: game.sabotage.globalLockdownUsesLeft,
    },
    criticalCountdown: {
      active: game.sabotage.criticalCountdownActive,
      expiresAt: game.sabotage.criticalCountdownExpiresAt,
      cooldownUntil: game.sabotage.criticalCountdownCooldownUntil,
      usesLeft: game.sabotage.criticalCountdownUsesLeft,
    },
    taskLockdown: {
      active: game.sabotage.taskLockdownActive,
      stationRoom: game.sabotage.taskLockdownStationRoom,
      cooldownUntil: game.sabotage.taskLockdownCooldownUntil,
      usesLeft: game.sabotage.taskLockdownUsesLeft,
    },
  };
}

function generateCriticalCode() {
  return String(Math.floor(10000 + Math.random() * 90000));
}

// The station chosen in settings if it's online, otherwise any online station
function pickStation(game, preferredRoom) {
  const online = [...game.stationRooms].filter(([id]) => !game.players.get(id)?.disconnected);
  const preferred = online.find(([, room]) => room === preferredRoom);
  return (preferred ?? online[0])?.[0] ?? null;
}

function getCriticalCountdownStationId(game) {
  return pickStation(game, game.settings.criticalCountdownStation);
}

function getTaskLockdownStationId(game) {
  return pickStation(game, game.settings.taskLockdownStation);
}

// If the station needed to fix an active sabotage is gone, move the fix to
// another station — or call the sabotage off if there is none left, since
// nobody would be able to stop it.
function reassignStationSabotage(io, game) {
  const sab = game.sabotage;
  const isGone = id => !game.stations.has(id) || game.players.get(id)?.disconnected;

  if (sab.criticalCountdownActive && isGone(sab.criticalCountdownStationId)) {
    const stationId = getCriticalCountdownStationId(game);
    if (!stationId) {
      endCriticalCountdown(io, game);
    } else {
      const expiresAt = sab.criticalCountdownExpiresAt;
      sab.criticalCountdownStationId = stationId;
      io.to(game.code).emit('critical_countdown_started', { expiresAt, stationRoom: game.stationRooms.get(stationId) });
      io.to(stationId).emit('critical_countdown_code', { criticalCode: sab.criticalCountdownCode, expiresAt });
    }
  }

  if (sab.taskLockdownActive && isGone(sab.taskLockdownStationId)) {
    const stationId = getTaskLockdownStationId(game);
    if (!stationId) {
      endTaskLockdown(io, game);
    } else {
      sab.taskLockdownStationId = stationId;
      sab.taskLockdownStationRoom = game.stationRooms.get(stationId);
      io.to(game.code).emit('task_lockdown_started', { stationRoom: sab.taskLockdownStationRoom });
      io.to(stationId).emit('task_lockdown_station_info', { engineerName: game.players.get(game.engineerId)?.name ?? '?' });
    }
  }
}

function endTaskLockdown(io, game) {
  if (!game.sabotage.taskLockdownActive) return;
  game.sabotage.taskLockdownActive = false;
  game.sabotage.taskLockdownStationRoom = null;
  game.sabotage.taskLockdownStationId = null;
  game.sabotage.taskLockdownCooldownUntil = Date.now() + game.settings.taskLockdownCooldown;

  const imposter = [...game.players.values()].find(p => p.role === 'imposter');
  if (imposter) io.to(imposter.id).emit('sabotage_status', buildSabotageStatus(game));

  io.to(game.code).emit('task_lockdown_fixed');
}

function endCriticalCountdown(io, game) {
  if (!game.sabotage.criticalCountdownActive) return;
  if (game.sabotage.criticalCountdownTimeoutId) {
    clearTimeout(game.sabotage.criticalCountdownTimeoutId);
    game.sabotage.criticalCountdownTimeoutId = null;
  }
  game.sabotage.criticalCountdownActive = false;
  game.sabotage.criticalCountdownExpiresAt = null;
  game.sabotage.criticalCountdownCode = null;
  game.sabotage.criticalCountdownStationId = null;
  game.sabotage.criticalCountdownCooldownUntil = Date.now() + game.settings.criticalCountdownCooldown;

  const imposter = [...game.players.values()].find(p => p.role === 'imposter');
  if (imposter) io.to(imposter.id).emit('sabotage_status', buildSabotageStatus(game));

  io.to(game.code).emit('critical_countdown_success');
}

function unlockRoom(io, game, roomName) {
  const entry = game.sabotage.lockedRooms.get(roomName);
  if (!entry) return;
  clearTimeout(entry.timeoutId);
  game.sabotage.lockedRooms.delete(roomName);

  // Cooldown starts from when the room unlocks (not when it was locked)
  game.sabotage.roomLockCooldowns.set(roomName, Date.now() + game.settings.roomLockCooldown);

  io.to(game.code).emit('room_unlocked', {
    roomName,
    lockedRooms: buildLockedRoomsList(game),
  });

  // Tell the imposter the cooldown has started
  const imposter = [...game.players.values()].find(p => p.role === 'imposter');
  if (imposter) io.to(imposter.id).emit('sabotage_status', buildSabotageStatus(game));
}

function endGlobalLockdown(io, game) {
  if (!game.sabotage.globalLockdownActive) return;
  if (game.sabotage.globalLockdownTimeoutId) {
    clearTimeout(game.sabotage.globalLockdownTimeoutId);
    game.sabotage.globalLockdownTimeoutId = null;
  }
  game.sabotage.globalLockdownActive = false;
  game.sabotage.globalLockdownExpiresAt = null;

  // Cooldown starts from when the lockdown ends (not when it was triggered)
  game.sabotage.globalLockdownCooldownUntil = Date.now() + game.settings.globalLockdownCooldown;

  // Tell the imposter the cooldown has started BEFORE broadcasting lockdown_ended
  // so their state is correct as soon as the overlay clears
  const imposter = [...game.players.values()].find(p => p.role === 'imposter');
  if (imposter) io.to(imposter.id).emit('sabotage_status', buildSabotageStatus(game));

  io.to(game.code).emit('global_lockdown_ended', {});
}

// ─── HELPERS ────────────────────────────────────────────────────────────────

function buildPublicPlayer(player) {
  return buildPublicPlayerList(new Map([[player.id, player]]))[0];
}

// Put a device's current connection into a game and send it everything it needs
// to draw the right screen. First joins, reconnects and page refreshes all end
// up here, for players and stations.
function attachPlayer(io, socket, game, player) {
  const wasDisconnected = player.disconnected;
  clearAwayTimers(player);
  player.disconnected = false;
  player.shortDropPassed = false;

  playerGames.set(player.id, game.code);
  socket.join(game.code);
  if (game.emptyCleanupTimeout) {
    clearTimeout(game.emptyCleanupTimeout);
    game.emptyCleanupTimeout = null;
  }
  ensureManager(io, game);

  if (wasDisconnected) {
    io.to(game.code).emit('player_reconnected', { playerId: player.id });
    if (player.role === 'station' && game.phase !== 'game_end') {
      restoreStationTasks(io, game, game.stationRooms.get(player.id));
      sendCameraList(io, game);
    }
  }

  socket.emit('state_sync', buildSnapshot(game, player));
  if (player.id === game.managerId) sendTakeoverRequests(io, game);
}

// The complete state of the game as one device is allowed to see it. When you
// add something players see during a game, add it here too, or it will be
// missing after a reconnect.
function buildSnapshot(game, player) {
  const sab = game.sabotage;
  const snapshot = {
    code: game.code,
    phase: game.phase,
    myId: player.id,
    myName: player.name,
    managerId: game.managerId,
    players: buildPublicPlayerList(game.players),
    rooms: game.rooms,
    settings: game.settings,
    stationAssignments: buildStationList(game),
    easyModePlayers: [...game.easyModePlayers],
  };

  if (game.phase === 'lobby') return snapshot;
  if (game.phase === 'game_end') return { ...snapshot, role: player.role, result: game.result };

  const fullSabotage = buildSabotageStatus(game);
  snapshot.role = player.role;
  snapshot.taskProgressPercent = calculateTaskProgress(game.tasks);
  // Cooldowns and remaining uses are the imposter's business only
  snapshot.sabotage = player.role === 'imposter' ? fullSabotage : {
    lockedRooms: fullSabotage.lockedRooms,
    globalLockdown: { active: sab.globalLockdownActive, expiresAt: sab.globalLockdownExpiresAt },
    criticalCountdown: { active: sab.criticalCountdownActive, expiresAt: sab.criticalCountdownExpiresAt },
    taskLockdown: { active: sab.taskLockdownActive, stationRoom: sab.taskLockdownStationRoom },
  };
  snapshot.sabotage.criticalCountdown.stationRoom = game.stationRooms.get(sab.criticalCountdownStationId) ?? null;

  if (player.role === 'station') {
    const isMonitor = game.settings.camerasEnabled && getCameraMonitorStationId(game) === player.id;
    snapshot.station = {
      roomName: game.stationRooms.get(player.id),
      hasMeeting: game.stationMeetingEnabled.get(player.id) ?? false,
      cameras: isMonitor ? buildCameraList(game, player.id) : null,
      criticalCode: sab.criticalCountdownActive && sab.criticalCountdownStationId === player.id
        ? sab.criticalCountdownCode : null,
      engineerName: sab.taskLockdownActive && sab.taskLockdownStationId === player.id
        ? game.players.get(game.engineerId)?.name ?? '?' : null,
    };
    return snapshot;
  }

  const win = game.bodyReportWindow;
  const seesWindow = win && player.isAlive && (!win.imposterOnly || player.role === 'imposter');

  return {
    ...snapshot,
    myTasks: buildPlayerTasks(player, game.tasks),
    isAlive: player.isAlive,
    killCooldownUntil: player.role === 'imposter' ? game.imposterKillCooldownUntil : 0,
    hasCalledEmergency: player.hasCalledEmergency,
    myCode: game.playerCodes.get(player.id) ?? null,
    isEasyMode: game.easyModePlayers.has(player.id),
    isDoctor: game.doctorId === player.id,
    isEngineer: game.engineerId === player.id,
    isAnalyst: game.analystId === player.id,
    analystProgress: game.analystId === player.id ? buildAnalystProgress(game) : [],
    canUndoSelfKill: !player.isAlive && !!player.selfReported,
    reportBodyWindowEnd: seesWindow ? win.expiresAt : null,
    lastMeeting: game.lastMeeting,
    myVote: game.phase === 'voting' ? game.votes.get(player.id) ?? null : null,
    totalVotesIn: game.phase === 'voting' ? game.votes.size : 0,
    voteResults: game.phase === 'voting' ? game.voteResults : null,
  };
}

// ─── DROPPED DEVICES ────────────────────────────────────────────────────────

function markDisconnected(io, game, player) {
  player.disconnected = true;
  player.disconnectedAt = Date.now();
  io.to(game.code).emit('player_disconnected', { playerId: player.id });

  if (player.role === 'station') {
    // A live camera feed can't survive the drop
    const monitorStationId = getCameraMonitorStationId(game);
    if (game.activeCameraView && [game.activeCameraView.targetStationId, monitorStationId].includes(player.id)) {
      endCameraView(io, game);
    }
    sendCameraList(io, game);
  }

  startAwayTimers(io, game, player);
  scheduleEmptyCleanup(game);
}

function clearAwayTimers(player) {
  for (const timeoutId of player.awayTimers) clearTimeout(timeoutId);
  player.awayTimers = [];
}

function startAwayTimers(io, game, player) {
  clearAwayTimers(player);
  // The timers follow the player object, and are cancelled when they return
  const later = (delay, fn) => {
    const elapsed = Date.now() - player.disconnectedAt;
    player.awayTimers.push(setTimeout(() => {
      if (getGame(game.code) === game && game.players.get(player.id) === player && player.disconnected) fn();
    }, Math.max(0, delay - elapsed)));
  };

  later(timing.SHORT_DROP_MS, () => {
    player.shortDropPassed = true;
    ensureManager(io, game);
    finishRevealIfReady(io, game);
    if (player.role === 'station' && game.phase !== 'game_end') reassignStationSabotage(io, game);
  });

  if (game.phase === 'lobby') return;

  if (player.role === 'station') {
    // The station keeps its slot for the whole game; only its tasks move on
    later(timing.STATION_GRACE_MS, () => {
      if (game.phase !== 'game_end') revertStationTasks(io, game, game.stationRooms.get(player.id));
    });
  } else {
    later(timing.PLAYER_GRACE_MS, () => dropFromRound(io, game, player));
  }
}

// Out of the round for good: counts as dead. They can still come back as a ghost.
function dropFromRound(io, game, player) {
  if (game.phase === 'game_end' || !player.isAlive) return;
  player.isAlive = false;
  io.to(game.code).emit('player_removed', { playerId: player.id });

  if (player.role === 'imposter') {
    return endGame(io, game, { winner: 'crewmates', reason: 'imposter_disconnected' });
  }
  const result = checkWinConditions(game);
  if (result) return endGame(io, game, result);
  resolveVotingIfComplete(io, game);
}

function finishRevealIfReady(io, game) {
  if (game.phase !== 'role_reveal') return;
  const waitingFor = [...game.players.values()].some(
    p => !game.revealedPlayers.has(p.id) && !(p.disconnected && p.shortDropPassed)
  );
  if (waitingFor) return;
  game.phase = 'gameplay';
  io.to(game.code).emit('all_revealed', { taskProgressPercent: calculateTaskProgress(game.tasks) });
}

// Keep the host role with someone who is actually there
function ensureManager(io, game) {
  const current = game.players.get(game.managerId);
  if (current && !(current.disconnected && current.shortDropPassed)) return;
  const next = [...game.players.values()].find(p => !p.disconnected && !game.stations.has(p.id));
  if (!next || next === current) return;
  game.managerId = next.id;
  io.to(game.code).emit('manager_changed', { newManagerId: next.id });
  sendTakeoverRequests(io, game);
}

function scheduleEmptyCleanup(game) {
  const hasConnected = [...game.players.values()].some(p => !p.disconnected);
  if (hasConnected || game.emptyCleanupTimeout) return;
  // Cancelled in attachPlayer as soon as anyone comes back
  game.emptyCleanupTimeout = setTimeout(() => {
    for (const id of game.players.keys()) {
      if (playerGames.get(id) === game.code) playerGames.delete(id);
    }
    if (getGame(game.code) === game) deleteGame(game.code);
  }, timing.EMPTY_GAME_MS);
}

// Forget a player or station completely
function removeFromGame(game, playerId) {
  const player = game.players.get(playerId);
  if (player) clearAwayTimers(player);
  if (playerGames.get(playerId) === game.code) playerGames.delete(playerId);
  game.players.delete(playerId);
  game.stations.delete(playerId);
  game.stationRooms.delete(playerId);
  game.stationMeetingEnabled.delete(playerId);
  game.easyModePlayers.delete(playerId);
  game.votes.delete(playerId);
}

// The player chose to leave, or is joining a different game (keepCode)
function leaveCurrentGame(io, playerId, keepCode) {
  const code = playerGames.get(playerId);
  if (!code || code === keepCode) return;
  playerGames.delete(playerId);
  io.in(playerId).socketsLeave(code);

  const game = getGame(code);
  if (!game) return;
  if (game.takeoverRequests.delete(playerId)) return sendTakeoverRequests(io, game);
  const player = game.players.get(playerId);
  if (!player) return;

  if (game.phase === 'lobby' || game.phase === 'game_end') {
    removeFromGame(game, playerId);
    io.to(code).emit('player_left', { playerId });
    io.to(code).emit('stations_updated', { stations: buildStationList(game) });
    ensureManager(io, game);
    scheduleEmptyCleanup(game);
  } else if (!player.disconnected) {
    markDisconnected(io, game, player);
  }
}

// ─── REPLACEMENT DEVICES ────────────────────────────────────────────────────

function sendTakeoverRequests(io, game) {
  const requests = [];
  for (const [requestId, targetId] of game.takeoverRequests) {
    const target = game.players.get(targetId);
    if (target) requests.push({ requestId, name: target.name, roomName: game.stationRooms.get(targetId) ?? null });
  }
  io.to(game.managerId).emit('takeover_requests', { requests });
}

// Give a disconnected player's or station's place to another device
function transferSlot(io, socket, game, player) {
  const oldId = player.id;
  const newId = socket.data.playerId;
  playerGames.delete(oldId);
  migratePlayerId(game, oldId, newId);
  attachPlayer(io, socket, game, player);

  // The id changed, so every other device needs fresh lists
  for (const p of game.players.values()) {
    if (p !== player && !p.disconnected) io.to(p.id).emit('state_sync', buildSnapshot(game, p));
  }
}

// Re-point every place in game state that refers to a player by id. When you add
// new per-player state to the game object, add it here too.
function migratePlayerId(game, oldId, newId) {
  const player = game.players.get(oldId);
  player.id = newId;

  const moveKey = map => {
    if (!map.has(oldId)) return;
    map.set(newId, map.get(oldId));
    map.delete(oldId);
  };
  const moveMember = set => {
    if (set.delete(oldId)) set.add(newId);
  };

  [
    game.players, game.stationRooms, game.stationMeetingEnabled, game.playerCodes,
    game.playerMiniGameHistory, game.pendingMiniGames, game.cameraViewCooldowns, game.votes,
  ].forEach(moveKey);
  [game.stations, game.easyModePlayers, game.revealedPlayers].forEach(moveMember);

  for (const [voterId, targetId] of game.votes) {
    if (targetId === oldId) game.votes.set(voterId, newId);
  }
  for (const [requestId, targetId] of game.takeoverRequests) {
    if (targetId === oldId) game.takeoverRequests.set(requestId, newId);
  }
  for (const task of game.tasks.values()) {
    if (task.assignedTo === oldId) task.assignedTo = newId;
  }
  for (const key of ['managerId', 'doctorId', 'engineerId', 'analystId']) {
    if (game[key] === oldId) game[key] = newId;
  }
  for (const key of ['criticalCountdownStationId', 'taskLockdownStationId']) {
    if (game.sabotage[key] === oldId) game.sabotage[key] = newId;
  }
  if (game.bodyReportWindow?.bodyId === oldId) game.bodyReportWindow.bodyId = newId;
}

// Marks a task done, notifies the completer's own client immediately (so their
// UI never lags behind their own hold-to-complete gesture), and separately
// queues the shared task-progress bar to catch up after a random delay — this
// keeps "who just finished a task" from ever being visibly correlated with
// "the top bar just moved," which would otherwise let anyone watching both
// signals (e.g. the Analyst) work out whether that task counted as real.
function finishTask(io, game, task, player) {
  task.completed = true;
  player.tasksCompleted.add(task.id);

  io.to(game.code).emit('task_completed', { taskId: task.id, playerId: player.id });

  if (!task.isFake) scheduleProgressSync(io, game);

  if (game.analystId) {
    io.to(game.analystId).emit('analyst_progress', { progress: buildAnalystProgress(game) });
  }
}

function scheduleProgressSync(io, game) {
  const delay = Math.floor(Math.random() * 30000); // 0–30s
  const timeoutId = setTimeout(() => {
    const g = getGame(game.code);
    if (!g) return;
    g.progressSyncTimeouts = g.progressSyncTimeouts.filter(id => id !== timeoutId);
    io.to(g.code).emit('progress_sync', { progressPercent: calculateTaskProgress(g.tasks) });
  }, delay);
  game.progressSyncTimeouts.push(timeoutId);
}

// Per-player completed/total counts across ALL of that player's assigned tasks
// (real and fake alike) — deliberately never split out real vs. fake, so the
// Analyst's view can't be summed against the (real-tasks-only) progress bar
// to back out who's the imposter.
function buildAnalystProgress(game) {
  return [...game.players.values()]
    .filter(p => p.role !== 'station')
    .map(p => ({
      playerId: p.id,
      name: p.name,
      completed: p.tasksCompleted.size,
      total: p.tasksAssigned.length,
    }));
}

function canDoTask(player, game) {
  // Task Lockdown sabotage blocks all tasks until the Engineer fixes it
  if (game.sabotage.taskLockdownActive) return false;
  if (player.isAlive) return true;
  // Dead crewmate can do tasks only if body found or meeting has occurred
  return player.bodyFound || game.meetingHasOccurred;
}

function startMeeting(io, game, { reason, reporterId, bodyId }) {
  if (game.bodyReportWindow?.timeoutId) clearTimeout(game.bodyReportWindow.timeoutId);
  game.bodyReportWindow = null;

  game.phase = 'voting';
  game.votes = new Map();
  game.voteResults = null;
  game.meetingHasOccurred = true;

  // Mark all dead players' bodies as found (they can now do tasks after meeting)
  // Also lock in any self-reported deaths — undo is no longer possible once a meeting starts
  for (const p of game.players.values()) {
    if (!p.isAlive) {
      p.bodyFound = true;
      p.selfReported = false;
      p.savedKillCooldownUntil = null;
    }
  }

  const reporterName = game.players.get(reporterId)?.name || 'Unknown';
  const bodyName = bodyId ? game.players.get(bodyId)?.name : null;

  game.lastMeeting = { reason, reporterName, bodyName };
  io.to(game.code).emit('meeting_called', {
    ...game.lastMeeting,
    reporterId,
    bodyId,
    players: buildPublicPlayerList(game.players),
  });

  // 2-minute voting timeout
  game.votingTimeout = setTimeout(() => {
    const g = game;
    if (g.phase === 'voting') resolveVoting(io, g);
  }, 120000);
}

function resolveVotingIfComplete(io, game) {
  if (game.phase !== 'voting') return;
  const livingVoters = [...game.players.values()].filter(p => p.isAlive && !game.stations.has(p.id));
  if (livingVoters.length > 0 && game.votes.size >= livingVoters.length) resolveVoting(io, game);
}

function resolveVoting(io, game) {
  if (game.voteResults) return; // already resolved
  if (game.votingTimeout) {
    clearTimeout(game.votingTimeout);
    game.votingTimeout = null;
  }

  const { ejected, counts } = tallyVotes(game.votes, game.players);

  // Build vote counts map using names for display
  const voteCounts = {};
  for (const [targetId, count] of counts) {
    voteCounts[targetId] = count;
  }

  let ejectedInfo = null;
  if (ejected) {
    ejected.isAlive = false;
    ejected.votedOut = true;
    ejected.bodyFound = true; // Voted-out players can do tasks immediately after the meeting
    ejectedInfo = { id: ejected.id, name: ejected.name, wasImposter: ejected.role === 'imposter' };
  }

  game.voteResults = { votes: Object.fromEntries(game.votes), voteCounts, ejected: ejectedInfo };
  io.to(game.code).emit('vote_results', {
    ...game.voteResults,
    players: buildPublicPlayerList(game.players),
  });

  // Check win conditions after ejection
  const result = checkWinConditions(game);
  if (result) {
    setTimeout(() => endGame(io, game, result), 4000);
    return;
  }

  // Resume gameplay after a delay
  setTimeout(() => {
    if (game.phase !== 'voting') return; // the host ended the game meanwhile
    game.phase = 'gameplay';
    game.votes = new Map();
    game.voteResults = null;
    io.to(game.code).emit('voting_ended', {
      taskProgressPercent: calculateTaskProgress(game.tasks),
      players: buildPublicPlayerList(game.players),
    });
  }, 4000);
}

function endGame(io, game, { winner, reason }) {
  if (game.phase === 'game_end' || game.phase === 'lobby') return; // already over
  game.phase = 'game_end';

  // No point letting a delayed task-bar reveal fire after the game's over
  for (const timeoutId of game.progressSyncTimeouts) clearTimeout(timeoutId);
  game.progressSyncTimeouts = [];

  if (game.activeCameraView?.timeoutId) clearTimeout(game.activeCameraView.timeoutId);
  game.activeCameraView = null;

  const imposter = [...game.players.values()].find(p => p.role === 'imposter');

  game.result = {
    winner,
    reason,
    imposterName: imposter?.name || 'Unknown',
    imposterId: imposter?.id || null,
    players: buildRevealPlayerList(game.players), // roles exposed at game end
  };
  io.to(game.code).emit('game_over', game.result);
}

module.exports = { registerHandlers };
