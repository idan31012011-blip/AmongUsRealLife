const crypto = require('crypto');

// Every device keeps a secret random token (see client/src/session.js) and sends
// it on each connection. The public player id is a hash of that token, so it stays
// the same across reconnects while other players can't work out the token from it.
function identify(socket, next) {
  const sent = socket.handshake.auth?.token;
  const token = typeof sent === 'string' && /^[a-f0-9]{32}$/.test(sent)
    ? sent
    : crypto.randomBytes(16).toString('hex');
  socket.data.playerId = 'p_' + crypto.createHash('sha256').update(token).digest('hex').slice(0, 20);
  next();
}

module.exports = { identify };
