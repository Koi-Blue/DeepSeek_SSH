import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';

const loopback = '127.0.0.1';
const upgradeHeaders = [
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions',
];

function rejection(socket, status) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

export async function startDesktopAuthAdapter({ endpoint, tokenFile }) {
  const upstream = new URL(endpoint);
  if (upstream.protocol !== 'ws:' || upstream.hostname !== loopback || !upstream.port
      || upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error('The isolated App Server must be an explicit IPv4 loopback WebSocket.');
  }
  const token = (await readFile(tokenFile, 'utf8')).trim();
  if (!/^[A-Za-z0-9._~-]{16,512}$/.test(token)) throw new Error('Invalid App Server token.');
  const route = '/cdx/' + randomBytes(32).toString('base64url');
  const sockets = new Set();
  const counters = { accepted: 0, refused: 0, upstreamFailures: 0, active: 0 };

  const server = createServer({ headersTimeout: 5_000, requestTimeout: 8_000 }, (_request, response) => {
    response.writeHead(404, { connection: 'close' }).end();
  });
  server.maxConnections = 16;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });

  server.on('upgrade', (incoming, socket, clientHead) => {
    const accepted = incoming.url === route && incoming.method === 'GET'
      && incoming.headers.host === `${loopback}:${server.address().port}`
      && incoming.headers.origin === undefined && incoming.headers.upgrade?.toLowerCase() === 'websocket';
    if (!accepted) {
      counters.refused++;
      return rejection(socket, '404 Not Found');
    }

    const headers = {
      authorization: 'Bearer ' + token,
      connection: 'Upgrade',
      upgrade: 'websocket',
    };
    for (const name of upgradeHeaders) {
      const value = incoming.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    const outbound = request({
      hostname: loopback,
      port: Number(upstream.port),
      path: upstream.pathname,
      method: 'GET',
      headers,
      agent: false,
    });
    socket.once('close', () => outbound.destroy());
    outbound.setTimeout(5_000, () => outbound.destroy(new Error('App Server handshake timed out.')));
    const fail = () => {
      counters.upstreamFailures++;
      rejection(socket, '502 Bad Gateway');
    };
    outbound.once('error', fail);
    outbound.once('response', response => {
      response.resume();
      fail();
    });
    outbound.once('upgrade', (response, connected, serverHead) => {
      if (socket.destroyed) {
        connected.destroy();
        return;
      }
      counters.accepted++;
      counters.active++;
      connected.setTimeout(0);
      sockets.add(connected);
      connected.on('error', () => connected.destroy());
      connected.once('close', () => {
        sockets.delete(connected);
        counters.active--;
        socket.destroy();
      });
      socket.once('close', () => connected.destroy());
      const result = ['HTTP/1.1 101 Switching Protocols'];
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        result.push(response.rawHeaders[index] + ': ' + response.rawHeaders[index + 1]);
      }
      socket.write(result.join('\r\n') + '\r\n\r\n');
      if (serverHead.length) socket.write(serverHead);
      if (clientHead.length) connected.write(clientHead);
      socket.pipe(connected).pipe(socket);
    });
    outbound.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    desktopUrl: `ws://${loopback}:${server.address().port}${route}`,
    snapshot: () => ({ ...counters }),
    close: () => new Promise((resolve, reject) => {
      for (const socket of sockets) socket.destroy();
      server.close(error => error?.code === 'ERR_SERVER_NOT_RUNNING' || !error ? resolve() : reject(error));
    }),
  };
}
