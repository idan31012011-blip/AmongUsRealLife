// How long the game waits for a dropped device, in ms. Each value can be
// overridden by an environment variable so the tests don't have to wait minutes.
const ms = (name, fallback) => Number(process.env[name]) || fallback;

module.exports = {
  // Very short drops change nothing. After this, hosting and any sabotage fix
  // pinned to the dropped device move on to someone who is connected.
  SHORT_DROP_MS: ms('SHORT_DROP_MS', 10000),
  // After this, an offline station's unfinished tasks become regular tasks
  // (they switch back when the station returns).
  STATION_GRACE_MS: ms('STATION_GRACE_MS', 30000),
  // After this, an offline player is out of the round.
  PLAYER_GRACE_MS: ms('PLAYER_GRACE_MS', 180000),
  // A game with nobody connected is deleted after this.
  EMPTY_GAME_MS: ms('EMPTY_GAME_MS', 600000),
};
