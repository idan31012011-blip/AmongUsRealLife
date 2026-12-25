// Plays real games against a real server and drops devices at awkward moments.
// Run with `npm test` (needs the client packages installed). The waiting times
// are shortened through the environment variables in server/timing.js.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('../client/node_modules/socket.io-client');

const PORT = 20000 + Math.floor(Math.random() * 20000);
const SHORT = 300, STATION = 700, PLAYER = 1500, EMPTY = 2500;
let server;

before(async () => {
  server = spawn(process.execPath, [path.join(__dirname, '../server/index.js')], {
    env: { ...process.env, PORT, SHORT_DROP_MS: SHORT, STATION_GRACE_MS: STATION, PLAYER_GRACE_MS: PLAYER, EMPTY_GAME_MS: EMPTY },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', d => String(d).includes('running') && resolve());
    server.on('exit', code => reject(new Error(`server exited: ${code}`)));
  });
});
after(() => server.kill());

const sleep = ms => new Promise(r => setTimeout(r, ms));

class Device {
  constructor(name, token = crypto.randomBytes(16).toString('hex')) {
    Object.assign(this, { name, token, log: [], code: null });
    this.connect();
  }
  connect() {
    this.socket = io(`http://localhost:${PORT}`, {
      auth: { token: this.token }, transports: ['websocket'], forceNew: true, reconnection: false,
    });
    this.socket.onAny((event, data = {}) => {
      this.log.push({ event, data });
      if (event === 'state_sync') { this.state = data; this.code = data.code; this.id = data.myId; }
    });
  }
  emit(event, data = {}) { this.socket.emit(event, { code: this.code, ...data }); }
  got(event) { return this.log.filter(e => e.event === event).map(e => e.data); }
  // Wait for an event that arrives after this call, or is already logged since clear()
  async wait(event, check = () => true, timeout = 4000) {
    const end = Date.now() + timeout;
    for (;;) {
      const hit = this.got(event).find(check);
      if (hit !== undefined) return hit;
      if (Date.now() > end) throw new Error(`${this.name}: no "${event}". Got: ${this.log.map(e => e.event + (e.event === 'error' ? `(${e.data.message})` : ''))}`);
      await sleep(10);
    }
  }
  clear() { this.log = []; }
  drop() { this.socket.disconnect(); }
  async resume() {
    this.clear();
    this.connect();
    return this.socket.timeout(3000).emitWithAck('resume_game', { code: this.code });
  }
}

const everyone = [];
after(() => everyone.forEach(d => d.drop()));
function device(name, token) { const d = new Device(name, token); everyone.push(d); return d; }

async function lobby(names, settings = {}, rooms = ['Kitchen', 'Garage']) {
  const ds = names.map(n => device(n));
  ds[0].socket.emit('create_game', { rooms, settings });
  const { code } = await ds[0].wait('game_created');
  for (const d of ds) {
    d.code = code;
    d.emit('join_game', { name: d.name });
    await d.wait('state_sync');
  }
  return ds;
}

async function start(host, players, stations = []) {
  for (const [d, roomName, hasMeeting] of stations) {
    host.emit('assign_station', { playerId: d.id, roomName });
    if (hasMeeting) host.emit('set_station_meeting', { playerId: d.id, hasMeeting: true });
  }
  host.emit('start_game');
  for (const p of players) Object.assign(p, await p.wait('role_assigned'));
  players.forEach(p => p.emit('role_reveal_done'));
  await host.wait('all_revealed');
  [...players, ...stations.map(s => s[0])].forEach(d => d.clear());
}

const taskOf = (p, room) => p.state.myTasks.find(t => t.room === room);

async function stationGame(settings = {}) {
  const all = await lobby(['Host', 'B', 'C', 'D', 'Station', 'Station2'], { stationsEnabled: true, ...settings });
  const players = all.slice(0, 4);
  const [station, station2] = all.slice(4);
  await start(all[0], players, [[station, 'Kitchen', true], [station2, 'Garage']]);
  return {
    players, station, station2, host: all[0],
    imposter: players.find(p => p.role === 'imposter'),
    // Host last, so tests that take the first crewmates get ordinary players
    crew: players.filter(p => p.role !== 'imposter').sort((a, b) => (a === all[0]) - (b === all[0])),
  };
}

describe('dropped connections', { concurrency: true }, () => {

test('a player gets everything back, again and again', async () => {
  const { crew: [p], players } = await stationGame({ doctorEnabled: true });
  const other = players.find(x => x !== p);
  const id = p.id;
  for (let i = 0; i < 3; i++) {
    p.drop();
    await other.wait('player_disconnected', e => e.playerId === id);
    assert.deepEqual(await p.resume(), { ok: true });
    await other.wait('player_reconnected', e => e.playerId === id);
    other.clear();
    assert.equal(p.id, id, 'id never changes');
    assert.equal(p.state.phase, 'gameplay');
    assert.equal(p.state.role, 'crewmate');
    assert.equal(p.state.myCode, p.myCode);
    assert.equal(p.state.myTasks.length, 2);
  }
});

test('returning before the server noticed the drop works, and the old connection is closed', async () => {
  const { crew: [p], host } = await stationGame();
  const oldSocket = p.socket;
  host.clear();
  assert.deepEqual(await p.resume(), { ok: true });
  await sleep(100);
  assert.equal(oldSocket.connected, false);
  assert.equal(host.got('player_disconnected').length, 0, 'nobody else notices');
});

test('a station keeps its room, settings and mini-games after a short drop', async () => {
  const { crew: [p], station, host } = await stationGame();
  station.drop();
  await sleep(100);
  assert.deepEqual(await station.resume(), { ok: true });
  assert.equal(station.state.station.roomName, 'Kitchen');
  assert.equal(station.state.station.hasMeeting, true);
  assert.equal(host.got('station_disconnected').length, 0, 'tasks untouched');

  station.emit('station_validate_code', { enteredCode: p.myCode });
  const res = await station.wait('station_code_result');
  assert.equal(res.valid, true);
  station.emit('station_task_complete', { playerId: res.playerId });
  await p.wait('task_completed', e => e.playerId === p.id);
  // Repeating a completion after a drop must not break anything
  station.clear();
  station.emit('station_task_complete', { playerId: res.playerId });
  await station.wait('station_success');
  assert.equal(p.got('task_completed').length, 1, 'counted once');
});

test('a long station drop turns tasks regular, and coming back turns them into station tasks', async () => {
  const { crew: [p], station } = await stationGame();
  station.drop();
  const lost = await p.wait('station_disconnected');
  assert.equal(lost.roomName, 'Kitchen');
  await p.resume();
  assert.equal(taskOf(p, 'Kitchen').type, 'regular');

  p.clear();
  assert.deepEqual(await station.resume(), { ok: true });
  const back = await p.wait('station_reconnected');
  assert.equal(back.restoredTasks.length, 4);
  await p.resume();
  assert.equal(taskOf(p, 'Kitchen').type, 'station');
  station.emit('station_validate_code', { enteredCode: p.myCode });
  assert.equal((await station.wait('station_code_result')).valid, true);
});

test('a station can still call a meeting after reconnecting, and a dropped voter returns to the vote', async () => {
  const { crew: [p, q], station, host } = await stationGame();
  station.drop();
  await station.resume();
  p.drop();
  await host.wait('player_disconnected', e => e.playerId === p.id);
  station.emit('station_call_meeting');
  await q.wait('meeting_called');
  await p.resume();
  assert.equal(p.state.phase, 'voting');
  assert.equal(p.state.lastMeeting.reason, 'emergency');
  p.emit('cast_vote', { targetId: 'skip' });
  await q.wait('vote_cast');
  await p.resume();
  assert.equal(p.state.myVote, 'skip');
});

test('refreshing a station in the lobby keeps its assignment', async () => {
  const [host, , , , station] = await lobby(['H', 'B', 'C', 'D', 'S'], { stationsEnabled: true });
  host.emit('assign_station', { playerId: station.id, roomName: 'Kitchen' });
  await host.wait('stations_updated');
  await station.resume();
  assert.deepEqual(station.state.stationAssignments.map(a => [a.playerId, a.playerName, a.roomName]), [[station.id, 'S', 'Kitchen']]);
});

test('a replacement device needs the host, then becomes the station', async () => {
  const { station, host, crew: [p] } = await stationGame();
  station.drop();
  await host.wait('player_disconnected', e => e.playerId === station.id);

  const spare = device('Station');
  spare.code = host.code;
  spare.emit('join_game', { name: 'station' });
  await spare.wait('takeover_pending');
  let { requests: [req] } = await host.wait('takeover_requests', e => e.requests.length > 0);
  assert.equal(req.roomName, 'Kitchen');
  p.emit('takeover_response', { requestId: req.requestId, approve: true });
  await sleep(100);
  assert.equal(spare.got('state_sync').length, 0, 'only the host can approve');

  host.emit('takeover_response', { requestId: req.requestId, approve: true });
  await spare.wait('state_sync');
  assert.equal(spare.state.station.roomName, 'Kitchen');
  assert.equal(spare.state.station.hasMeeting, true);
  spare.emit('station_validate_code', { enteredCode: p.myCode });
  assert.equal((await spare.wait('station_code_result')).valid, true);
  assert.deepEqual(await station.resume(), { ok: false }, 'the old device is out');
});

test('knowing a name is not enough to take over a player', async () => {
  const { crew: [victim], host } = await stationGame();
  victim.drop();
  await host.wait('player_disconnected', e => e.playerId === victim.id);
  const thief = device('thief');
  thief.code = host.code;
  thief.emit('join_game', { name: victim.name });
  const { requests: [req] } = await host.wait('takeover_requests', e => e.requests.length > 0);
  host.emit('takeover_response', { requestId: req.requestId, approve: false });
  await thief.wait('takeover_declined');
  assert.equal(thief.got('state_sync').length, 0);
  assert.deepEqual(await thief.resume(), { ok: false });
  assert.deepEqual(await victim.resume(), { ok: true });
});

test('a taken-over player can be killed and voted by the new id', async () => {
  const { crew, imposter, host } = await stationGame({ killCooldown: 1 });
  const p = crew.find(x => x !== host);
  p.drop();
  await host.wait('player_disconnected', e => e.playerId === p.id);
  const phone = device(p.name);
  phone.code = host.code;
  phone.emit('join_game', { name: p.name });
  const { requests: [req] } = await host.wait('takeover_requests', e => e.requests.length > 0);
  host.emit('takeover_response', { requestId: req.requestId, approve: true });
  await phone.wait('state_sync');
  assert.equal(phone.state.myCode, p.myCode);
  assert.ok(imposter.state.players.some(x => x.id === phone.id));
  imposter.emit('kill_player', { targetId: phone.id });
  await phone.wait('kill_initiated');
});

test('an active countdown moves to another station when its station drops', async () => {
  const { imposter, station, station2 } = await stationGame({
    sabotageEnabled: true, criticalCountdownEnabled: true, criticalCountdownStation: 'Kitchen',
  });
  imposter.emit('trigger_critical_countdown');
  const { criticalCode } = await station.wait('critical_countdown_code');
  // A quick refresh shows the code again
  await station.resume();
  assert.equal(station.state.station.criticalCode, criticalCode);

  station.drop();
  assert.equal((await station2.wait('critical_countdown_code')).criticalCode, criticalCode);
  await station.resume();
  assert.equal(station.state.station.criticalCode, null);
  assert.equal(station.state.sabotage.criticalCountdown.stationRoom, 'Garage');
  station2.emit('critical_countdown_submit', { enteredCode: criticalCode });
  await imposter.wait('critical_countdown_success');
});

test('Task Lockdown is called off when no station is left to fix it', async () => {
  const { imposter, station, station2 } = await stationGame({
    sabotageEnabled: true, taskLockdownEnabled: true, engineerEnabled: true,
  });
  imposter.emit('trigger_task_lockdown');
  await imposter.wait('task_lockdown_started');
  station.drop();
  station2.drop();
  await imposter.wait('task_lockdown_fixed');
});

test('hosting survives a blip, and moves on after a real drop', async () => {
  const [host, b] = await lobby(['H', 'B', 'C']);
  host.drop();
  await b.wait('player_disconnected');
  await host.resume();
  await sleep(SHORT + 100);
  assert.equal(b.got('manager_changed').length, 0);
  host.drop();
  const { newManagerId } = await b.wait('manager_changed');
  assert.notEqual(newManagerId, host.id);
});

test('a crewmate who stays away is out, but can return as a ghost', async () => {
  const { crew, host, players } = await stationGame();
  const p = crew.find(x => x !== host);
  const watcher = players.find(x => x !== p);
  p.drop();
  await sleep(PLAYER / 2);
  assert.equal(watcher.got('player_removed').length, 0, 'not too early');
  await watcher.wait('player_removed', e => e.playerId === p.id);
  await p.resume();
  assert.equal(p.state.isAlive, false);
});

test('an imposter who stays away ends the game, and late returners see the result', async () => {
  const { imposter, crew: [p] } = await stationGame();
  imposter.drop();
  assert.equal((await p.wait('game_over')).reason, 'imposter_disconnected');
  await imposter.resume();
  assert.equal(imposter.state.phase, 'game_end');
  assert.equal(imposter.state.result.winner, 'crewmates');
});

test('dropping during role reveal does not hold everyone up', async () => {
  const [host, b, c] = await lobby(['H', 'B', 'C']);
  host.emit('start_game');
  await c.wait('role_assigned');
  c.drop();
  host.emit('role_reveal_done');
  b.emit('role_reveal_done');
  await host.wait('all_revealed');
  await c.resume();
  assert.equal(c.state.phase, 'gameplay');
  assert.ok(c.state.role);
});

test('play again keeps players and stations', async () => {
  const { host, station, players } = await stationGame();
  host.emit('end_game');
  await station.wait('game_over');
  station.drop();
  host.emit('play_again');
  await host.wait('game_reset');
  await station.resume();
  assert.equal(station.state.phase, 'lobby');
  assert.equal(station.state.stationAssignments.length, 2);
  host.clear();
  host.emit('start_game');
  await station.wait('station_device_ready');
  assert.equal(players.length, 4);
});

test('leaving the lobby frees the place; an abandoned game is deleted', async () => {
  const [host, b, c] = await lobby(['H', 'B', 'C']);
  c.emit('leave_game');
  await host.wait('player_left', e => e.playerId === c.id);
  assert.deepEqual(await c.resume(), { ok: false });
  host.drop();
  b.drop();
  await sleep(EMPTY + 300);
  assert.deepEqual(await host.resume(), { ok: false });
});

test('secrets stay secret in the full state', async () => {
  const { crew: [p], imposter, station, players } = await stationGame();
  for (const d of [p, station]) {
    await d.resume();
    const text = JSON.stringify(d.state);
    for (const x of players) assert.ok(!text.includes(x.token));
    assert.ok(d.state.players.every(x => !('role' in x)));
    assert.ok(!text.includes(`"${imposter.myCode}"`));
  }
});

});
