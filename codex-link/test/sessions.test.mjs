import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createSessionOperations } from '../src/sessions.mjs';

const ROOT = 'C:\\Projects\\Demo';
const ORIGINAL = 'original-thread';
const FOREIGN = 'outside-workspace';

class MockAppServer extends EventEmitter {
  connected = true;
  calls = [];
  replies = [];
  thread = { id: ORIGINAL, cwd: ROOT, name: 'Existing desktop conversation', status: { type: 'active' }, updatedAt: 90 };
  foreign = { ...this.thread, cwd: ROOT + '-other', id: FOREIGN };
  async connect() { this.connected = true; }
  async request(method, params) {
    this.calls.push([method, params]);
    switch (method) {
      case 'thread/list': return { data: [this.thread, this.foreign] };
      case 'thread/resume': return { thread: this.thread };
      case 'thread/read': return { thread: this.thread };
      case 'thread/items/list': return params.cursor ? { data: [{ item: { id: 'older-message', type: 'agentMessage', text: 'Earlier response' } }] }
        : { data: [{ item: { id: 'latest-message', type: 'agentMessage', text: 'Latest response' } }], nextCursor: 'older' };
      case 'thread/queue/list': return { data: [] };
      case 'thread/queue/add': return { queuedSubmission: { clientUserMessageId: params.clientUserMessageId } };
      case 'thread/start': return { thread: { ...this.thread, id: 'new-thread', cwd: params.cwd } };
      default: throw new Error(`Unexpected method ${method}`);
    }
  }
  async respond(id, result) {
    this.replies.push([id, result]);
    if (this.deferResponse) return;
    this.resolve(id);
  }
  resolve(id) {
    this.emit('notification', { method: 'serverRequest/resolved', params: { threadId: ORIGINAL, requestId: id } });
  }
  pending(method, id, params = {}) {
    this.emit('serverRequest', { method, id, params: { threadId: ORIGINAL, turnId: 'turn-1', ...params } });
  }
  notify(method, params) {
    this.emit('notification', { method, params: { threadId: ORIGINAL, turnId: 'turn-1', ...params } });
  }
}

function fixture() {
  const app = new MockAppServer();
  const operations = createSessionOperations(app, { workspaces: [{ id: 'demo', path: ROOT, name: 'Demo' }] });
  const get = options => operations.dispatch('sessions.get', { sessionId: ORIGINAL, ...options });
  return { app, get, dispatch: operations.dispatch };
}

test('lists authorized original sessions, pages history and queues on the same thread', async () => {
  const { app, dispatch, get } = fixture();
  const list = await dispatch('sessions.list');
  assert.deepEqual(list.map(item => item.id), [ORIGINAL]);
  await assert.rejects(dispatch('sessions.get', { sessionId: FOREIGN }), { code: 'not_found' });
  const page = await get();
  assert.equal(page.messages[0].id, 'latest-message');
  assert.ok(page.beforeSeq > 0);
  assert.equal((await get({ beforeSeq: page.beforeSeq })).messages[0].id, 'older-message');
  assert.equal(app.calls.filter(([name]) => name === 'thread/resume').length, 1);

  await Promise.all([1, 2].map(() => dispatch('sessions.reply', { sessionId: ORIGINAL, prompt: 'Continue here' }, { requestId: 'repeat' })));
  const writes = app.calls.filter(([name]) => name === 'thread/queue/add');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].threadId, ORIGINAL);
  await assert.rejects(dispatch('sessions.reply', { sessionId: ORIGINAL, prompt: 'Different message' }, { requestId: 'repeat' }), { code: 'invalid_request' });
  await assert.rejects(dispatch('sessions.create', { workspaceId: 'other' }), { code: 'not_found' });
  assert.deepEqual(await dispatch('sessions.create', { workspaceId: 'demo' }), { id: 'new-thread' });
  assert.equal(app.calls.find(([name]) => name === 'thread/start')[1].cwd, ROOT);
});

test('legacy original threads use app-server history without opening local session files', async () => {
  const { app, get } = fixture();
  app.thread.historyMode = 'legacy';
  app.thread.turns = Array.from({ length: 20 }, (_, index) => ({ id: `turn-${index}`,
    items: [{ id: `message-${index}`, type: 'agentMessage', text: `Answer ${index}` }] }));
  const latest = await get();
  assert.equal(latest.messages[0].id, 'message-4');
  assert.equal(latest.messages.at(-1).id, 'message-19');
  const older = await get({ beforeSeq: latest.beforeSeq });
  assert.deepEqual(older.messages.map(item => item.id), ['message-0', 'message-1', 'message-2', 'message-3']);
  assert.equal(older.hasMore, false);
  assert.equal(app.calls.some(([method, params]) => method === 'thread/read' && params.includeTurns), true);
});

test('an ordinary native command approval is sent only once and desktop resolution closes the phone card', async () => {
  const { app, dispatch, get } = fixture();
  await get();
  app.pending('item/commandExecution/requestApproval', 12, { command: 'Write-Output "ok"', cwd: ROOT, availableDecisions: ['accept', 'decline'] });
  let [approval] = (await get()).pendingApprovals;
  assert.equal(approval.kind, 'command');
  assert.match(approval.detail, /Write-Output/);
  assert.equal(approval.choices.length, 2);
  const args = { sessionId: ORIGINAL, approvalId: approval.id, decision: 'accept' };
  await assert.rejects(dispatch('sessions.resolveApproval', { ...args, decision: 'acceptForSession' }), { code: 'invalid_request' });
  app.deferResponse = true;
  const first = dispatch('sessions.resolveApproval', args);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await dispatch('sessions.resolveApproval', args), { id: approval.id, status: 'pending' });
  app.resolve(12);
  assert.deepEqual(await first, { id: approval.id, status: 'resolved' });
  assert.deepEqual(app.replies, [[12, { decision: 'accept' }]]);
  assert.deepEqual((await get()).pendingApprovals, []);

  app.pending('item/commandExecution/requestApproval', 13, { command: 'Get-Date' });
  [approval] = (await get()).pendingApprovals;
  app.resolve(13);
  assert.deepEqual(await dispatch('sessions.resolveApproval', { ...args, approvalId: approval.id }), { id: approval.id, status: 'resolved' });
  assert.equal(app.replies.length, 1);
});

test('file approval requires the observed diff and a refreshed decision if the diff changes', async () => {
  const { app, dispatch, get } = fixture();
  await get();
  app.pending('item/fileChange/requestApproval', 'approval-id', { itemId: 'file-item' });
  assert.equal((await get()).status, 'waiting_for_desktop');
  app.notify('item/started', { item: { id: 'file-item', type: 'fileChange', changes: [{ path: 'note.txt', diff: '-old\n+new' }] } });
  const [approval] = (await get()).pendingApprovals;
  assert.match(approval.detail, /note\.txt\n-old\n\+new/);
  app.notify('item/fileChange/patchUpdated', { itemId: 'file-item', changes: [{ path: 'note.txt', diff: '-old\n+another' }] });
  await assert.rejects(dispatch('sessions.resolveApproval', { sessionId: ORIGINAL, approvalId: approval.id, decision: 'accept' }), { code: 'approval_not_pending' });
  const [changed] = (await get()).pendingApprovals;
  assert.notEqual(changed.id, approval.id);
  assert.deepEqual(await dispatch('sessions.resolveApproval', { sessionId: ORIGINAL, approvalId: changed.id, decision: 'decline' }),
    { id: changed.id, status: 'resolved' });
  assert.deepEqual(app.replies, [['approval-id', { decision: 'decline' }]]);
});

test('network approval shows the exact target and only returns an exposed decision', async () => {
  const { app, dispatch, get } = fixture();
  await get();
  app.pending('item/commandExecution/requestApproval', 21, { command: 'a contextual command',
    networkApprovalContext: { host: 'docs.example.test', protocol: 'https' }, availableDecisions: ['accept', 'decline'] });
  const [approval] = (await get()).pendingApprovals;
  assert.equal(approval.kind, 'network');
  assert.match(approval.detail, /docs\.example\.test/);
  assert.match(approval.detail, /https/);
  assert.doesNotMatch(approval.detail, /contextual command/);
  await dispatch('sessions.resolveApproval', { sessionId: ORIGINAL, approvalId: approval.id, decision: 'accept' });
  assert.deepEqual(app.replies, [[21, { decision: 'accept' }]]);
});

test('permission decisions return only the shown set for this turn, or an empty refusal', async () => {
  const { app, dispatch, get } = fixture();
  await get();
  const permissions = { network: { enabled: true }, fileSystem: { read: [`${ROOT}\\input.txt`],
    entries: [{ access: 'write', path: { type: 'path', path: `${ROOT}\\output.txt` } }] } };
  for (const [nativeId, decision] of [[22, 'accept'], [23, 'decline']]) {
    app.pending('item/permissions/requestApproval', nativeId, { permissions });
    const [approval] = (await get()).pendingApprovals;
    assert.equal(approval.kind, 'permissions');
    assert.deepEqual(approval.choices.map(choice => choice.id), ['accept', 'decline']);
    assert.match(approval.detail, /input\.txt/);
    assert.match(approval.detail, /output\.txt/);
    await dispatch('sessions.resolveApproval', { sessionId: ORIGINAL, approvalId: approval.id, decision });
  }
  assert.deepEqual(app.replies, [[22, { permissions, scope: 'turn' }], [23, { permissions: {}, scope: 'turn' }]]);
  app.pending('item/permissions/requestApproval', 24, { permissions: { fileSystem: {
    entries: [{ access: 'write', path: { type: 'special', value: { kind: 'root' } } }],
  } } });
  const incomplete = await get();
  assert.equal(incomplete.status, 'waiting_for_desktop');
  assert.equal(incomplete.pendingApprovals, undefined);
});

test('after reconnect an old approval ID cannot approve a new request with the same native ID', async () => {
  const { app, dispatch, get } = fixture();
  await get();
  app.pending('item/commandExecution/requestApproval', 1, { command: 'Get-Date' });
  const [original] = (await get()).pendingApprovals;
  app.emit('disconnect');
  await get();
  app.pending('item/commandExecution/requestApproval', 1, { command: 'Get-Date' });
  const [current] = (await get()).pendingApprovals;
  assert.notEqual(original.id, current.id);
  await assert.rejects(dispatch('sessions.resolveApproval', { sessionId: ORIGINAL, approvalId: original.id, decision: 'accept' }), { code: 'approval_not_pending' });
  assert.equal(app.replies.length, 0);
});

test('maps native interactive questions and does not display secret questions as editable', async () => {
  const { app, dispatch, get } = fixture();
  await get();
  app.pending('item/tool/requestUserInput', 15, { questions: [{ id: 'scope', header: 'Scope', question: 'Which scope?',
    options: [{ label: 'Confirmed', description: 'Use approved scope' }] }] });
  const [question] = (await get()).pendingQuestions;
  await dispatch('sessions.answer', { sessionId: ORIGINAL, callId: question.callId, answers: [{ id: 'scope', selected: ['Confirmed'] }] });
  assert.deepEqual(app.replies, [[15, { answers: { scope: { answers: ['Confirmed'] } } }]]);
  app.pending('item/tool/requestUserInput', 16, { questions: [{ id: 'secret', question: 'Secret?', isSecret: true }] });
  assert.deepEqual((await get()).pendingQuestions, []);
  assert.equal((await get()).status, 'waiting_for_desktop');
});
