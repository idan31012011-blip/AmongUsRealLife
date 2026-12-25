// What this device remembers between page loads: who it is, and which game it's in.
//
// Add ?player=2 (3, 4, ...) to the address to act as a separate device — for
// testing with several tabs in one browser. Normally all tabs are one player.
const params = new URLSearchParams(window.location.search);
const suffix = params.get('player') ? `:${params.get('player')}` : '';
const TOKEN_KEY = 'deviceToken' + suffix;
const GAME_KEY = 'gameCode' + suffix;

// Storage can be blocked (some private modes); fall back to this page's memory
const memory = {};
function read(key) {
  try { return localStorage.getItem(key) ?? memory[key] ?? null; } catch { return memory[key] ?? null; }
}
function write(key, value) {
  memory[key] = value;
  try { localStorage.setItem(key, value); } catch { /* memory only */ }
}
function remove(key) {
  delete memory[key];
  try { localStorage.removeItem(key); } catch { /* memory only */ }
}

// Secret — sent only to the server, never shown or shared with other players
export function getDeviceToken() {
  let token = read(TOKEN_KEY);
  if (!token) {
    // Not crypto.randomUUID: that is unavailable on plain http:// LAN addresses
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    write(TOKEN_KEY, token);
  }
  return token;
}

export function getInviteCode() {
  return new URLSearchParams(window.location.search).get('join')?.toUpperCase() ?? null;
}

// The game to return to — unless an invite link to a different game was opened
export function getSavedGame() {
  const code = read(GAME_KEY);
  const invite = getInviteCode();
  return code && (!invite || invite === code) ? code : null;
}

export function saveGame(code) {
  write(GAME_KEY, code);
  // The invite has been used; a later refresh must not ask to join again
  const url = new URL(window.location.href);
  if (url.searchParams.has('join')) {
    url.searchParams.delete('join');
    window.history.replaceState(null, '', url);
  }
}

export function clearSavedGame() {
  remove(GAME_KEY);
}
