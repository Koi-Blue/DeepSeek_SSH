// Started by go test -tags integration -run TestPCPlugin in relay/.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from '../src/plugin.mjs';

const directory = process.argv[2];
if (process.platform === 'linux') {
  process.env.DSH_REMOTE_KEY_FILE = join(directory, 'test.key');
  await writeFile(process.env.DSH_REMOTE_KEY_FILE, randomBytes(32), { mode: 0o600, flag: 'wx' });
}
const hostPath = join(directory, 'desktop.json');
const clientPath = join(directory, 'client.json');
const { relayUrl, caPath } = JSON.parse(await readFile(hostPath, 'utf8'));
const login = { id: 'Test-PC', password: randomUUID(), relayUrl };
const workspace = { id: 'ws', title: 'Project', sessionIds: [] };
const records = [];
const services = {
  workspaceRegistry: {
    list: () => [workspace], get: id => id === workspace.id ? workspace : undefined, archivedSessionIds: [],
  },
  sessionController: {
    list: () => ({ items: workspace.sessionIds.map(sessionId => ({ sessionId })) }),
    state: () => ({ pendingInput: [] }),
    events: () => ({ records, hasMore: false }),
    create({ sessionId }) {
      workspace.sessionIds.push(sessionId);
      return { sessionId };
    },
    prompt({ content, requestId }) {
      records.push({ event: { type: 'user/message', seq: records.length + 1,
        data: { content, source: { kind: 'user', rpcId: requestId } } } });
      return { accepted: true };
    },
  },
};

async function mount(configPath) {
  if (configPath === clientPath && process.env.DSH_TEST_DESKTOP) {
    const { mountDesktop } = await import('./pc-dsh-host.mjs');
    return mountDesktop(process.env.DSH_TEST_DESKTOP, join(directory, 'controller'), configPath, caPath);
  }
  const routes = new Map();
  const dispose = [];
  await apply({
    connection: { fetch: { register: route => routes.set(route.path, route.fetch) } },
    get: name => configPath === hostPath ? services[name] : undefined,
    effect: fn => dispose.push(fn()),
  }, { configPath, pcCaPath: caPath });
  const endpoint = name => async (action, body, status = 200) => {
    const path = '/api/dsh-remote-relay/' + name;
    const response = await routes.get(path)(new Request('http://dsh.local' + path, action ? {
      method: 'POST', headers: { 'x-dsh-remote-action': action, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    } : {}));
    const result = await response.json();
    assert.equal(response.status, status, action + ' ' + result.error);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return result;
  };
  return { status: endpoint('status'), pc: endpoint('pc'), close: () => dispose.splice(0).forEach(fn => fn()) };
}

async function wait(read, check) {
  for (let i = 0; i < 200; i++) {
    const snapshot = await read();
    if (check(snapshot)) return snapshot;
    await delay(25);
  }
  assert.fail('Presence did not reach the expected state');
}

let host = await mount(hostPath);
let client = await mount(clientPath);
async function applyForAccess(decision) {
  const snapshot = await client.pc('login', login);
  assert.equal(snapshot.state, 'pending');
  assert.equal(snapshot.binding, null);
  assert.deepEqual(Object.keys(snapshot.approval).sort(), ['code', 'expiresAt']);
  assert.match(snapshot.approval.code, /^\d{6}$/);
  const { approval } = await wait(host.status, s => s.approval);
  assert.equal(approval.code, snapshot.approval.code);
  assert.equal(approval.expiresAt, snapshot.approval.expiresAt);
  assert.equal((await client.pc('call', { op: 'sessions.list' }, 409)).error, 'connection_changed');
  if (decision === 'cancel') {
    assert.equal((await client.pc('cancel')).state, 'sign_in');
    await wait(host.status, s => !s.approval);
  } else {
    await host.status('pc-decision', { requestId: approval.requestId, decision });
    if (decision === 'reject') await wait(client.pc, s => s.state === 'approval_expired');
  }
}
try {
  assert.equal((await client.status()).state, 'not_configured');
  assert.equal((await client.pc()).state, 'sign_in');
  assert.equal((await client.pc('login', { ...login, relayUrl: 'http://localhost' }, 400)).error, 'invalid_relay_url');
  assert.equal((await client.pc('login', login, 404)).error, 'desktop_not_registered');
  await host.status('login', login);
  await wait(host.status, s => s.state === 'online' && s.binding?.linked === false);
  assert((await host.status('phone-allow')).binding.allowUntil);
  await host.status('phone-cancel');
  await wait(host.status, s => !s.binding?.allowUntil);
  assert.equal((await client.pc('login', { ...login, password: randomUUID() }, 401)).error, 'invalid_credentials');
  await applyForAccess('cancel');
  await applyForAccess('reject');
  await assert.rejects(stat(clientPath + '.pc.binding-v2'), { code: 'ENOENT' });
  await applyForAccess('approve');
  const connected = s => s.binding?.online;
  const { binding } = await wait(client.pc, connected);
  assert.deepEqual(Object.keys(binding).sort(), ['connectionId', 'id', 'online']);
  assert.equal(binding.id, 'test-pc');
  const status = await wait(host.status, s => s.binding?.pc?.online);
  assert.equal(status.binding.linked, false);
  if (process.platform !== 'win32') {
    assert.equal((await stat(clientPath + '.pc.binding-v2')).mode & 0o777, 0o600);
  }

  let bindingId = binding.connectionId;
  const call = async (op, args) => (await client.pc('call', { bindingId, op, args })).data;
  assert.deepEqual(await call('workspaces.list'), [{ id: 'ws', name: 'Project' }]);
  const { id: sessionId } = await call('sessions.create', { workspaceId: 'ws', prompt: 'hello' });
  const prompt = '远'.repeat(15000);
  for (let i = 0; i < 2; i++) await call('sessions.reply', { sessionId, prompt });
  assert.deepEqual((await call('sessions.get', { sessionId })).messages.map(m => m.text), ['hello', prompt, prompt]);

  host.close();
  await wait(client.pc, s => !s.binding?.online);
  const write = { bindingId, op: 'sessions.reply', args: { sessionId, prompt: 'offline' } };
  assert.equal((await client.pc('call', write, 409)).error, 'desktop_offline');
  host = await mount(hostPath);
  await wait(client.pc, connected);
  await client.close();
  client = await mount(clientPath);
  bindingId = (await wait(client.pc, connected)).binding.connectionId;
  assert.equal((await host.status()).approval, null);
  assert.equal((await client.pc('call', write, 409)).error, 'connection_changed');
  assert.equal((await call('sessions.list'))[0].id, sessionId);
  assert.equal(records.length, 3);
  if (process.env.DSH_TEST_DESKTOP) {
    // Run both sides in separate DSH processes, with an isolated workspace and no user profile.
    host.close();
    await wait(client.pc, s => !s.binding?.online);
    const { mountDesktop } = await import('./pc-dsh-host.mjs');
    host = await mountDesktop(process.env.DSH_TEST_DESKTOP, join(directory, 'host'), hostPath, caPath,
      { createWorkspace: true });
    await wait(client.pc, connected);
    assert.deepEqual((await call('system.capabilities')).sessions, { read: true, write: true, reason: null });
    const [workspace] = await call('workspaces.list');
    assert(workspace, 'Missing isolated DSH test workspace');
    const { id } = await call('sessions.create', { workspaceId: workspace.id, prompt: '隔离测试首条消息' });
    assert((await call('sessions.list')).some(row => row.id === id && row.workspaceId === workspace.id));
    await call('sessions.reply', { sessionId: id, prompt: '隔离测试续发消息' });
    const { messages } = await call('sessions.get', { sessionId: id });
    assert.deepEqual(messages.filter(m => m.role === 'user').map(m => m.text), ['隔离测试首条消息', '隔离测试续发消息']);
  }
  const { pcId } = (await wait(host.status, s => s.binding?.pc?.online)).binding.pc;
  assert(pcId);
  await host.status('pc-revoke', { pcId });
  await wait(client.pc, s => s.state === 'rejected' && !s.binding);
  await applyForAccess('approve');
  await wait(client.pc, connected);
  assert.equal((await client.pc('logout')).binding, null);
  await wait(host.status, s => s.binding?.pc?.linked === false);
  await applyForAccess('approve');
  await wait(client.pc, connected);
  await host.status('forget');
  await wait(client.pc, s => s.state === 'rejected' && !s.binding);
  assert.equal((await client.pc('reconnect')).binding, null);
} finally {
  await Promise.all([client.close(), host.close()]);
}
