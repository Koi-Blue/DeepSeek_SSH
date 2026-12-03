import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createAppServerClient } from '../src/app-server.mjs';
import { WebSocket } from '../src/shared.mjs';

function fixture() {
  const connections = [];
  function openTransport(endpoint, token, _, receive, disconnected) {
    const frames = [];
    connections.push({ endpoint, token, frames, receive, disconnected });
    return {
      ready: Promise.resolve(), close() {},
      async send(line) {
        const message = JSON.parse(line);
        frames.push(message);
        if (message.method === 'initialize') receive(JSON.stringify({ id: message.id, result: {} }));
        if (message.method === 'thread/list') receive(JSON.stringify({ id: message.id, result: { data: [] } }));
      },
    };
  }
  return { connections, openTransport };
}

test('authenticates to a loopback endpoint and routes app-server notifications and requests', async () => {
  const { connections, openTransport } = fixture();
  const client = createAppServerClient({ endpoint: 'ws://127.0.0.1:3700', token: 'local-token', openTransport });
  assert.equal(client.connected, false);
  await Promise.all([client.connect(), client.connect()]);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].token, 'local-token');
  const { frames, receive, disconnected } = connections[0];
  assert.deepEqual(frames.map(frame => frame.method), ['initialize', 'initialized']);
  assert.deepEqual(await client.request('thread/list'), { data: [] });

  const notifications = [];
  const requests = [];
  client.on('notification', message => notifications.push(message));
  client.on('serverRequest', message => requests.push(message));
  receive(JSON.stringify({ method: 'serverRequest/resolved', params: { requestId: 42 } }));
  receive(JSON.stringify({ id: 43, method: 'item/fileChange/requestApproval', params: {} }));
  assert.equal(notifications[0].params.requestId, 42);
  assert.equal(requests[0].id, 43);
  await client.respond(43, { decision: 'decline' });
  assert.deepEqual(frames.at(-1), { id: 43, result: { decision: 'decline' } });

  const outstanding = client.request('waiting-for-reply');
  disconnected();
  await assert.rejects(outstanding, { code: 'desktop_session_unavailable' });
  await assert.rejects(client.request('thread/list'), { code: 'desktop_session_unavailable' });
  await client.connect();
  assert.equal(connections.length, 2);
  client.close();
});

test('rejects external endpoints and missing or malformed credentials', () => {
  assert.throws(() => createAppServerClient({ endpoint: 'ws://192.0.2.44:3700', token: 'secret' }), { code: 'invalid_configuration' });
  assert.throws(() => createAppServerClient({ endpoint: 'ws://127.0.0.1:3700' }), { code: 'invalid_configuration' });
  assert.throws(() => createAppServerClient({ endpoint: 'ws://127.0.0.1:3700', token: 'invalid\nheader' }), { code: 'invalid_configuration' });
});

test('socket mode attaches to the explicitly selected existing proxy', async () => {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const control = Duplex.from({ readable: stdin, writable: stdout });
  const http = createServer();
  const websocket = new WebSocket.Server({ noServer: true });
  http.on('upgrade', (request, socket, head) => {
    assert.equal(request.url, '/rpc');
    websocket.handleUpgrade(request, socket, head, peer => {
      peer.on('message', bytes => {
        const frame = JSON.parse(bytes.toString());
        if (frame.id) peer.send(JSON.stringify({ id: frame.id, result: { method: frame.method } }));
      });
    });
  });
  http.emit('connection', control);

  const client = createAppServerClient({ codexCommand: 'codex.exe', socketPath: '/private/codex.sock', timeout: 1000,
    spawnProxy(command, args) {
      assert.equal(command, 'codex.exe');
      assert.deepEqual(args, ['app-server', 'proxy', '--sock', '/private/codex.sock']);
      return Object.assign(new EventEmitter(), { stdout, stdin, kill: () => control.destroy() });
    } });
  try {
    assert.deepEqual(await client.connect(), { method: 'initialize' });
    assert.deepEqual(await client.request('thread/list'), { method: 'thread/list' });
  } finally {
    client.close();
    websocket.close();
    http.close();
  }
});
