'use strict';
/**
 * Local stand-ins for the failure modes of real services: a TCP proxy that can
 * refuse, reset, stall or cut connections in front of MinIO, and a scriptable
 * SMTP server. They exercise OUR timeouts, retries and error mapping; they do
 * not reproduce the semantics of a real S3 or mail provider.
 */
const net = require('node:net');

/** mode: 'pass' | 'refuse' (RST on connect) | 'stall' (accept, never answer) | 'cut' (forward N bytes upstream then reset) */
async function startFaultProxy(target) {
  const state = { mode: 'pass', cutAfter: 256, connections: 0 };
  const sockets = new Set();
  const server = net.createServer((client) => {
    state.connections += 1;
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    if (state.mode === 'refuse') return client.resetAndDestroy();
    if (state.mode === 'stall') return client.pause();
    const upstream = net.connect(target.port, target.host);
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    upstream.on('error', () => client.destroy());
    let sent = 0;
    client.on('data', (chunk) => {
      sent += chunk.length;
      if (state.mode === 'cut' && sent > state.cutAfter) {
        client.resetAndDestroy();
        upstream.destroy();
        return;
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk) => client.write(chunk));
    client.on('end', () => upstream.end());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    set(mode, extra = {}) {
      state.mode = mode;
      Object.assign(state, extra);
      // Pooled keep-alive sockets would otherwise bypass the new mode.
      for (const s of sockets) s.destroy();
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

/**
 * Minimal SMTP server. mode: 'ok' | 'stall' (accepts the TCP connection, never
 * greets) | 'greet-stall' (greets, then silence) | 'temp' (451 on RCPT) |
 * 'perm' (550 on RCPT) | 'drop' (closes during DATA).
 */
async function startFakeSmtp() {
  const state = { mode: 'ok', mails: [] };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    if (state.mode === 'stall') return;
    const say = (line) => socket.write(`${line}\r\n`);
    say('220 fake.smtp ESMTP');
    if (state.mode === 'greet-stall') return;
    let data = false;
    let body = '';
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      let i;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (data) {
          if (line === '.') {
            data = false;
            state.mails.push(body);
            body = '';
            say('250 queued');
          } else body += `${line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') say('250 fake.smtp');
        else if (cmd === 'HELO') say('250 fake.smtp');
        else if (cmd === 'MAIL') say('250 ok');
        else if (cmd === 'RCPT') {
          if (state.mode === 'temp') say('451 4.3.0 try again later');
          else if (state.mode === 'perm') say('550 5.1.1 no such user');
          else say('250 ok');
        } else if (cmd === 'DATA') {
          if (state.mode === 'drop') return socket.resetAndDestroy();
          data = true;
          say('354 go ahead');
        } else if (cmd === 'QUIT') {
          say('221 bye');
          socket.end();
        } else if (cmd === 'RSET' || cmd === 'NOOP') say('250 ok');
        else say('502 not implemented');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    state,
    set(mode) {
      state.mode = mode;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

module.exports = { startFaultProxy, startFakeSmtp };
