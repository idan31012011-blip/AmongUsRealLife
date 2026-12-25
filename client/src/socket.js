import { io } from 'socket.io-client';
import { getDeviceToken } from './session';

// Singleton socket instance
const socket = io({
  auth: cb => cb({ token: getDeviceToken() }),
  // Retry quickly and forever: phones walk through dead zones and pockets
  reconnectionDelay: 500,
  reconnectionDelayMax: 3000,
  reconnectionAttempts: Infinity,
  timeout: 8000,
  // Websocket first (faster and steadier on cellular), polling if it's blocked
  transports: ['websocket', 'polling'],
  tryAllTransports: true,
});

// Connect right now instead of waiting for the next automatic retry
export function reconnectNow() {
  if (socket.connected) return;
  socket.disconnect(); // cancels a pending retry, otherwise connect() does nothing
  socket.connect();
}

// After a phone wakes up, its connection can look open but be dead. Ask the
// server for a quick answer, and start over if none comes.
let checking = false;
function checkConnection() {
  if (!socket.connected) return reconnectNow();
  if (checking) return;
  checking = true;
  const engine = socket.io.engine;
  socket.timeout(3000).emit('ping_check', err => {
    checking = false;
    if (err && socket.io.engine === engine) engine.close();
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkConnection();
});
window.addEventListener('online', checkConnection);
window.addEventListener('pageshow', e => {
  if (e.persisted) checkConnection();
});

export default socket;
