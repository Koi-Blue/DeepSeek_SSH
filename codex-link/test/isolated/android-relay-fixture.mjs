import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createAppServerClient } from '../../src/app-server.mjs';
import { createSessionOperations, OperationError as CodexOperationError } from '../../src/sessions.mjs';
import { connectRelay, loginRelay, OperationError } from '../../src/shared.mjs';

const loopback = '127.0.0.1';
const exec = promisify(execFile);
const args = process.argv.slice(2);
if (args.length !== 3 && (args.length !== 5 || args[3] !== '--backend')) {
  throw new Error('Usage: node android-relay-fixture.mjs RELAY_EXE WORK_DIR TLS_DIR [--backend HANDOFF_JSON]');
}
const [relayPath, workPath, tlsPath] = args.slice(0, 3).map(value => resolve(value));
const runDir = await mkdtemp(join(workPath, 'relay-fixture-'));
const fixtureLog = join(runDir, 'approvals.jsonl');
const stops = [];

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

async function waitReady(url, relay) {
  for (let attempt = 0; attempt < 40 && relay.exitCode === null; ++attempt) {
    const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(750) }).catch(() => null);
    if (response?.ok) return;
    await pause(150);
  }
  throw new Error('The isolated Go relay did not start');
}

function serveTls({ cert, key, port }) {
  const sockets = new Set();
  const server = createTlsServer({ cert, key }, (clientRequest, response) => {
    const backend = request({
      host: loopback, port, path: clientRequest.url, method: clientRequest.method, headers: clientRequest.headers,
    }, incoming => {
      response.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(response);
    });
    backend.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    clientRequest.pipe(backend);
  });
  server.on('upgrade', (incoming, client, head) => {
    const backend = connect({ host: loopback, port });
    sockets.add(client);
    client.once('close', () => { sockets.delete(client); backend.destroy(); });
    backend.once('error', () => client.destroy());
    client.once('error', () => backend.destroy());
    backend.once('connect', () => {
      backend.write(`${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}\r\n`);
      for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
        backend.write(`${incoming.rawHeaders[index]}: ${incoming.rawHeaders[index + 1]}\r\n`);
      }
      backend.write('\r\n');
      if (head.length) backend.write(head);
      backend.pipe(client).pipe(backend);
    });
  });
  stops.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return server;
}

function fixtureOperations(name, runId) {
  const slug = name.toLowerCase();
  const sessionId = `${slug}-${runId}-session`;
  const approval = {
    id: `${slug}-${runId}-approval`, kind: 'tool', title: `${name} test approval`,
    detail: `Synthetic bounded test action for ${name}. No native command is executed.`,
    choices: [{ id: 'allow-once', label: 'Allow once' }, { id: 'decline', label: 'Decline' }],
  };
  let pending = true;
  const session = () => ({
    id: sessionId, workspaceId: slug, title: `${name} isolation fixture`, status: pending ? 'waiting_for_approval' : 'idle',
    updatedAt: new Date().toISOString(),
  });
  async function call({ op, args }) {
    switch (op) {
      case 'system.capabilities': return { sessions: { write: true }, approvals: { available: true } };
      case 'workspaces.list': return [{ id: slug, name: `${name} test workspace` }];
      case 'sessions.list': return [session()];
      case 'sessions.get': {
        if (args.sessionId !== sessionId) throw new OperationError('not_found', 'Unknown fixture session');
        return { ...session(), hasMore: false,
          messages: [{ id: `${slug}-message`, role: 'assistant', text: `${name} test-only reply.` }],
          pendingApprovals: pending ? [approval] : [] };
      }
      case 'sessions.resolveApproval': {
        if (!pending || args.sessionId !== sessionId || args.approvalId !== approval.id) {
          throw new OperationError('approval_not_pending', 'Fixture approval is no longer pending');
        }
        if (!approval.choices.some(choice => choice.id === args.decision)) {
          throw new OperationError('invalid_request', 'Fixture decision was not offered');
        }
        pending = false;
        await appendFile(fixtureLog, `${JSON.stringify({ source: 'synthetic', name, sessionId, approvalId: approval.id, decision: args.decision })}\n`);
        return { id: approval.id, status: 'resolved' };
      }
      default: throw new OperationError('unknown_operation', 'Operation not used by the isolated fixture');
    }
  }
  return { call, sessionId, approvalId: approval.id };
}

async function readNativeBackend(handoff) {
  const path = await realpath(handoff);
  const native = JSON.parse(await readFile(path, 'utf8'));
  const endpoint = new URL(native.endpoint);
  if (endpoint.protocol !== 'ws:' || endpoint.hostname !== loopback || !endpoint.port || endpoint.pathname !== '/rpc'
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('The native handoff must reference the isolated loopback App Server RPC endpoint');
  }
  const tokenPath = join(dirname(path), 'websocket-token');
  const workspace = join(dirname(path), 'workspace');
  if (typeof native.tokenFile !== 'string' || resolve(native.tokenFile) !== tokenPath || await realpath(tokenPath) !== tokenPath
      || typeof native.workspace !== 'string' || resolve(native.workspace) !== workspace || await realpath(workspace) !== workspace) {
    throw new Error('The native handoff must reference the token and workspace in the isolated fixture directory');
  }
  const token = (await readFile(tokenPath, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('The native handoff has an invalid capability token');
  return { endpoint: endpoint.toString(), token, workspace };
}

async function nativeOperations({ endpoint, token, workspace }) {
  const client = createAppServerClient({ endpoint, token });
  const operations = createSessionOperations(client, { workspaces: [{ path: workspace, name: 'Isolated Codex workspace' }] });
  stops.push(() => { operations.close(); client.close(); });
  await client.connect();
  const logged = new Set();
  return {
    isReady: () => client.connected,
    async call({ id, op, args }) {
      let result;
      try {
        result = await operations.dispatch(op, args ?? {}, { signal: AbortSignal.timeout(12_000), requestId: id });
      } catch (error) {
        if (error instanceof CodexOperationError) throw new OperationError(error.code, error.message);
        throw new OperationError('desktop_session_unavailable', 'The isolated native Codex App Server is unavailable');
      }
      if (op === 'sessions.resolveApproval' && result?.id === args.approvalId) {
        if (!logged.has(id)) {
          logged.add(id);
          const { sessionId, approvalId, decision } = args;
          await appendFile(fixtureLog, `${JSON.stringify({ source: 'native', name: 'Codex', sessionId, approvalId, decision, status: result.status })}\n`);
        }
      }
      return result;
    },
  };
}

async function register(name, relayUrl, ca, env, runId, operations) {
  const id = `${name.toLowerCase()}-${runId}`;
  const ownerPath = join(runDir, `${id}-owner.json`);
  await exec(relayPath, ['provision', '--username', id, '--desktop-name', name, '--output', ownerPath], { env, windowsHide: true });
  const { desktopToken } = JSON.parse(await readFile(ownerPath, 'utf8'));
  const password = randomBytes(16).toString('hex');
  const binding = await loginRelay({ relayUrl, ownerToken: desktopToken, ca }, { id, password });
  await new Promise((resolveOnline, reject) => {
    const watchdog = setTimeout(() => reject(new Error(`${name} fixture desktop failed to connect`)), 12_000);
    stops.push(connectRelay({
      socketUrl: new URL('/v2/socket', relayUrl.replace('https:', 'wss:')),
      desktopToken: binding.token, contentKey: binding.contentKey, ca, isReady: operations.isReady,
    }, operations, state => {
      if (state === 'online') { clearTimeout(watchdog); resolveOnline(); }
    }, () => {}));
  });
  return { name, id, password, sessionId: operations.sessionId, approvalId: operations.approvalId,
    source: operations.isReady ? 'native' : 'synthetic' };
}

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const close of stops.reverse()) close();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  const native = args[4] ? await readNativeBackend(args[4]) : null;
  const portProbe = createServer();
  const backendPort = await listen(portProbe);
  await promisify(portProbe.close.bind(portProbe))();
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => ['systemroot', 'windir', 'temp', 'tmp', 'path'].includes(key.toLowerCase()))),
    DSH_RELAY_HOST: loopback, DSH_RELAY_PORT: String(backendPort), DSH_RELAY_STATE: join(runDir, 'relay-state.json'),
  };
  const relay = spawn(relayPath, ['serve'], { env, stdio: 'ignore', windowsHide: true });
  stops.push(() => relay.kill());
  await once(relay, 'spawn');
  await waitReady(`http://${loopback}:${backendPort}`, relay);
  const [ca, cert, key] = await Promise.all(['relay-ca.pem', 'relay-server.pem', 'relay-server-key.pem']
    .map(file => readFile(join(tlsPath, file))));
  const frontend = serveTls({ cert, key, port: backendPort });
  const port = await listen(frontend);
  const relayUrl = `https://${loopback}:${port}`;
  const runId = randomBytes(4).toString('hex');
  const profiles = [];
  const dsh = fixtureOperations('DSH', runId);
  const codex = native ? await nativeOperations(native) : fixtureOperations('Codex', runId);
  profiles.push(await register('DSH', relayUrl, ca, env, runId, dsh));
  profiles.push(await register('Codex', relayUrl, ca, env, runId, codex));
  const setup = { relayUrl: `https://10.0.2.2:${port}`, profiles };
  await writeFile(join(runDir, 'setup.json'), JSON.stringify(setup), { flag: 'wx' });
  console.log(`Android relay fixture ready in ${runDir}`);
} catch (error) {
  console.error(`${error.name}: ${error.message}`);
  stop();
  process.exitCode = 1;
}
