import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { open, seal } from '../src/box.mjs';
import { relayAddress } from '../src/desktop-config.mjs';
import { connectPC } from '../src/pc-connection.mjs';
import { connectRelay } from '../src/relay-connection.mjs';

test('the relay must be a bare HTTPS origin and keeps its port for WSS', () => {
  const address = relayAddress('https://[::1]:9443/');
  assert.equal(address.relayUrl, 'https://[::1]:9443');
  assert.equal(address.socketUrl.href, 'wss://[::1]:9443/v2/socket');
  for (const url of ['http://example.com', 'https://user@host', 'https://host/a/..', 'https://host?x', 'https://host#x']) {
    assert.throws(() => relayAddress(url));
  }
});

function fixture() {
  const sent = [];
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.send = data => sent.push(JSON.parse(data));
  socket.terminate = () => socket.emit('close', 1006);
  const receive = frame => socket.emit('message', Buffer.from(JSON.stringify(frame)), false);
  const key = randomBytes(32);
  const configuration = { ...relayAddress('https://relay.example'), contentKey: key, token: 'pc-token' };
  function Socket() { return socket; }
  return { Socket, socket, receive, sent, key, configuration };
}

test('PC waits for presence, routes simultaneous encrypted replies, and rejects unexpected operations', async t => {
  const { Socket, socket, receive, sent, key, configuration } = fixture();
  const pc = connectPC(configuration, () => {}, () => {}, Socket);
  t.after(pc.close);
  socket.emit('open');
  await assert.rejects(pc.call('sessions.list'), { code: 'desktop_offline' });
  receive({ type: 'presence', online: true });
  await assert.rejects(pc.call('unavailable'), { code: 'invalid_input' });
  await assert.rejects(pc.call('sessions.reply', { prompt: 'x'.repeat(66_000) }), { code: 'invalid_input' });
  const a = pc.call('sessions.get', { sessionId: 'session' });
  const b = pc.call('sessions.list');
  assert.equal(sent.length, 2);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['box', 'id', 'type']);
  assert.deepEqual(open(key, 'request', sent[0].id, sent[0].box), { op: 'sessions.get', args: { sessionId: 'session' } });
  for (const { id } of sent.toReversed()) {
    receive({ type: 'response', id, box: seal(key, 'response', id, { ok: true, data: id }) });
  }
  assert.deepEqual(await Promise.all([a, b]), sent.map(s => s.id));
  const c = pc.call('sessions.list');
  receive({ type: 'response', id: sent.at(-1).id, box: seal(key, 'response', sent[0].id, { ok: true, data: [] }) });
  await assert.rejects(c, { code: 'invalid_response' });
});

test('PC requests renewal on access expiry or a refused handshake without discarding its grant', t => {
  for (const reason of ['expired', 'refused']) {
    const { Socket, socket, configuration } = fixture();
    const states = [];
    const pc = connectPC(configuration, state => states.push(state), () => {}, Socket);
    t.after(pc.close);
    if (reason === 'expired') {
      socket.emit('open');
      socket.emit('close', 4403);
      assert.deepEqual(states, ['connecting', 'online', 'expired']);
    } else {
      socket.emit('unexpected-response', {}, { statusCode: 401 });
      assert.deepEqual(states, ['connecting', 'expired']);
    }
  }
});

test('revocation closes in-flight writes as uncertain without replaying them', async t => {
  const { Socket, socket, receive, sent, configuration } = fixture();
  const states = [];
  const pc = connectPC(configuration, state => states.push(state), () => {}, Socket);
  t.after(pc.close);
  socket.emit('open');
  receive({ type: 'presence', online: true });
  const write = pc.call('sessions.reply', { sessionId: 's', prompt: 'first' });
  socket.emit('close', 4401);
  await assert.rejects(write, { code: 'unknown_mutation' });
  await assert.rejects(pc.call('sessions.list'), { code: 'desktop_offline' });
  assert.deepEqual(states, ['connecting', 'online', 'rejected']);
  assert.equal(sent.length, 1);
});

test('a phone and PC using the same request ID cannot share a pending result', async t => {
  const { Socket, socket, receive, sent, key, configuration } = fixture();
  const operations = { call: async ({ op }) => op };
  t.after(connectRelay(configuration, operations, () => {}, () => {}, Socket));
  socket.emit('open');
  const id = 'same';
  for (const [phoneId, op] of [['phone', 'workspaces.list'], ['pc', 'sessions.list']]) {
    receive({ type: 'request', id, phoneId, box: seal(key, 'request', id, { op }) });
  }
  await tick();
  assert.equal(sent[0].type, 'desktop.status');
  assert.deepEqual(sent.slice(1).map(frame => [frame.phoneId, open(key, 'response', id, frame.box).data]),
    [['phone', 'workspaces.list'], ['pc', 'sessions.list']]);
});
