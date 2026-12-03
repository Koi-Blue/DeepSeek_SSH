import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from '../src/shared.mjs';
import { startDesktopAuthAdapter } from './isolated/desktop-auth-adapter.mjs';

test('the local adapter accepts only its private route and authenticates to the original upstream', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cdx-adapter-'));
  const token = 'isolated-app-server-capability';
  const tokenFile = join(directory, 'fixture-token');
  const otherTokenFile = join(directory, 'wrong-token');
  t.after(async () => {
    await Promise.all([tokenFile, otherTokenFile].map(file => rm(file, { force: true })));
    await rmdir(directory);
  });
  await writeFile(tokenFile, token, { mode: 0o600 });
  await writeFile(otherTokenFile, 'not-the-app-server-capability', { mode: 0o600 });
  const downstream = new WebSocket.Server({
    host: '127.0.0.1',
    port: 0,
    verifyClient: ({ req }) => req.headers.authorization === 'Bearer ' + token,
  });
  await once(downstream, 'listening');
  t.after(() => {
    for (const client of downstream.clients) client.terminate();
    return new Promise(resolve => downstream.close(resolve));
  });
  const observed = [];
  downstream.on('connection', (socket, request) => {
    observed.push([request.url, request.headers.authorization]);
    socket.on('message', (message, binary) => socket.send(message, { binary }));
  });

  const endpoint = `ws://127.0.0.1:${downstream.address().port}/rpc`;
  await assert.rejects(startDesktopAuthAdapter({ endpoint: 'ws://0.0.0.0:8000', tokenFile }), /loopback/);
  const adapter = await startDesktopAuthAdapter({ endpoint, tokenFile });
  t.after(() => adapter.close());
  const denied = (address, options) => new Promise((resolve, reject) => {
    const client = new WebSocket(address, options);
    client.on('error', reject);
    client.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
  assert.equal(await denied(new URL('/wrong', adapter.desktopUrl)), 404);
  assert.equal(await denied(adapter.desktopUrl, { origin: 'https://example.test' }), 404);
  const wrong = await startDesktopAuthAdapter({ endpoint, tokenFile: otherTokenFile });
  t.after(() => wrong.close());
  assert.equal(await denied(wrong.desktopUrl), 502);
  assert.deepEqual(observed, []);

  const desktop = new WebSocket(adapter.desktopUrl, { headers: { authorization: 'Bearer from-desktop' } });
  t.after(() => desktop.terminate());
  await once(desktop, 'open');
  const echo = once(desktop, 'message');
  desktop.send(JSON.stringify({ id: 1, method: 'initialize' }));
  assert.deepEqual(JSON.parse((await echo)[0].toString()), { id: 1, method: 'initialize' });
  const binaryEcho = once(desktop, 'message');
  desktop.send(Buffer.from([10, 20, 30]));
  assert.deepEqual(await binaryEcho, [Buffer.from([10, 20, 30]), true]);
  assert.deepEqual(observed, [['/rpc', 'Bearer ' + token]]);
  assert.deepEqual(adapter.snapshot(), { accepted: 1, refused: 2, upstreamFailures: 0, active: 1 });
});
