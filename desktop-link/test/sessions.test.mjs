import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { open, seal } from '../src/box.mjs';
import { createSessionOperations } from '../src/sessions.mjs';

test('encryption authenticates the request ID and direction', () => {
  const key = randomBytes(32);
  const payload = { op: 'sessions.list' };
  const box = seal(key, 'request', 'first', payload);
  assert.deepEqual(open(key, 'request', 'first', box), payload);
  assert.throws(() => open(key, 'request', 'second', box));
  assert.throws(() => open(key, 'response', 'first', box));
});

test('history only exposes user and assistant text and merges the pending queue without duplication', async () => {
  const text = value => [{ type: 'text', text: value }];
  const event = (seq, type, data) => ({ type: 'event', event: { type, seq, time: 10 + seq, data } });
  const items = [{ sessionId: 'session-one', updatedAt: 15, projections: { values: { title: 'Title' } } }];
  const registry = { archivedSessionIds: [], list: () => [{ id: 'workspace-one', title: 'Workspace', sessionIds: ['session-one'] }] };
  const controller = {
    list: async () => ({ items }),
    events: async () => ({
      cursor: 4,
      hasMore: false,
      records: [
        event(0, 'metadata/unknown', null),
        event(1, 'user/message', { source: { kind: 'runtime-context' }, content: text('never exposed') }),
        event(2, 'user/message', { source: { kind: 'user', rpcId: 'first' }, content: text('hello') }),
        event(3, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'hidden' }, ...text('hi')] } }),
        event(4, 'tool/result', { message: { content: text('tool output') } }),
      ],
    }),
    state: async () => ({
      running: true,
      pendingInput: ['approval'],
      queue: [
        { id: 'm1', placement: 'queued', rpcId: 'first', content: text('hello') },
        { id: 'm2', placement: 'queued', rpcId: 'second', content: text('follow up') },
        { id: 'm3', placement: 'context', content: text('internal injection') },
      ],
    }),
  };
  const result = await createSessionOperations({ sessionController: controller, workspaceRegistry: registry })
    .call({ id: 'request-one', op: 'sessions.get', args: { sessionId: 'session-one' } });
  assert.equal(result.workspaceId, 'workspace-one');
  assert.equal(result.status, 'waiting_for_approval');
  assert.deepEqual(result.messages.map(({ id, text, queued }) => [id, text, queued]), [
    ['first', 'hello', undefined],
    ['3', 'hi', undefined],
    ['second', 'follow up', true],
  ]);
});

test('exclusive history cursor retrieves every committed message through transport-size truncation', async () => {
  const all = Array.from({ length: 61 }, (_, index) => ({
    type: 'event',
    event: {
      seq: index, time: index, type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: index % 2 ? '字'.repeat(23_000) : 'short' }] },
    },
  }));
  const ctx = {
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'test-session' }] }),
      events: async ({ beforeSeq = all.length, maxMessages }) => ({
        cursor: all.length - 1, hasMore: beforeSeq > maxMessages,
        records: all.slice(Math.max(0, beforeSeq - maxMessages), beforeSeq),
      }),
      state: async () => ({ pendingInput: [], running: false, queue: [
        { id: 'waiting', placement: 'queued', content: [{ type: 'text', text: 'queued' }] },
      ] }),
    },
    workspaceRegistry: { archivedSessionIds: [], list: () => [] },
  };
  const operations = createSessionOperations(ctx);
  const get = beforeSeq => operations.call({ id: 'test', op: 'sessions.get', args: { sessionId: 'test-session', beforeSeq } });
  const latest = await get();
  assert.equal(latest.messages.at(-1).id, 'waiting');
  assert(latest.beforeSeq < latest.cursor);
  const history = latest.messages.filter(message => !message.queued);
  let page = latest;
  while (page.hasMore) {
    const bound = page.beforeSeq;
    page = await get(bound);
    assert(page.beforeSeq === undefined || page.beforeSeq < bound);
    assert(page.messages.every(message => !message.queued));
    history.unshift(...page.messages);
  }
  assert.deepEqual(history.map(message => Number(message.id)), all.map(({ event }) => event.seq));
});

function capableHost() {
  const session = { sessionId: 'session-one' };
  const workspace = { id: 'workspace-one', title: 'Workspace', sessionIds: ['session-one'] };
  const state = { pendingInput: [], running: false, queue: null };
  const writes = [];
  const controller = {
    list: async () => ({ items: [session] }),
    events: async () => ({ records: [], hasMore: false, cursor: 1 }),
    state: async () => state,
    create: async request => { writes.push(request); return { sessionId: request.sessionId }; },
    prompt: async request => { writes.push(request); return { accepted: true }; },
  };
  const registry = { archivedSessionIds: [], list: () => [workspace], get: id => id === workspace.id ? workspace : undefined };
  return { ctx: { sessionController: controller, workspaceRegistry: registry }, controller, registry, writes, state };
}

const request = (op, args) => ({ id: 'request-one', op, args });
const getSession = request('sessions.get', { sessionId: 'session-one' });
const replySession = request('sessions.reply', { sessionId: 'session-one', prompt: 'Hello' });
const createSession = request('sessions.create', { workspaceId: 'workspace-one' });
const hasCode = code => error => error?.code === code;

test('a DSH turn claimed before step start is read again without resending or exposing the inbox log', async () => {
  const { ctx, controller, state, writes } = capableHost();
  state.running = true;
  state.queue = [{ id: 'second', placement: 'queued', content: 'second message' }];
  const records = [
    { event: { type: 'turn/start', seq: 1 } },
    { event: { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', removedCount: 1, inserted: [] } } },
    { event: { type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', inserted: [{ content: 'internal' }] } } },
  ];
  let reads = 0;
  controller.events = async () => {
    if (++reads === 1) return { records };
    return { records: [...records,
      { event: { type: 'step/start', seq: 4 } },
      { event: { type: 'user/message', seq: 5, data: { source: { kind: 'user' }, content: 'first message' } } },
    ] };
  };
  const result = await createSessionOperations(ctx).call(getSession);
  assert.deepEqual(result.messages.map(m => m.text), ['first message', 'second message']);
  assert.equal(reads, 2);
  assert.deepEqual(writes, []);
});

test('canceled inbox edits and older pages are never retried as incoming messages', async () => {
  const { ctx, controller, state } = capableHost();
  state.running = true;
  let reads = 0;
  controller.events = async ({ beforeSeq }) => {
    reads++;
    const data = { target: 'next-turn', removedCount: 1, inserted: [] };
    if (beforeSeq === undefined) data.outcome = 'canceled';
    return { records: [{ event: { type: 'agent/inbox/spliced', seq: 2, data } }] };
  };
  const operations = createSessionOperations(ctx);
  assert.deepEqual((await operations.call(getSession)).messages, []);
  assert.deepEqual((await operations.call(request('sessions.get', { sessionId: 'session-one', beforeSeq: 3 }))).messages, []);
  assert.equal(reads, 2);
});

test('a slow DSH turn stops refreshing after three extra reads and leaves writes available', async () => {
  const { ctx, controller, state, writes } = capableHost();
  state.running = true;
  let reads = 0;
  controller.events = async () => {
    reads++;
    const data = { target: 'next-turn', removedCount: 1, inserted: [] };
    return { records: [{ event: { type: 'agent/inbox/spliced', seq: 2, data } }] };
  };
  const operations = createSessionOperations(ctx);
  assert.equal((await operations.call(getSession)).status, 'running');
  assert.equal(reads, 4);
  assert.equal(operations.capabilities().write, true);
  assert.deepEqual(writes, []);
});

test('side chats, subagents and archived sessions cannot be listed or targeted by ID', async () => {
  const { ctx, controller, registry, writes } = capableHost();
  registry.archivedSessionIds = ['archived'];
  controller.list = async () => ({ items: [
    { sessionId: 'regular' }, { sessionId: 'rewound', origin: 'rewind' },
    { sessionId: 'side', origin: 'side' }, { sessionId: 'child', origin: 'subagent' },
    { sessionId: 'archived' },
  ] });
  const operations = createSessionOperations(ctx);
  const list = await operations.call(request('sessions.list'));
  assert.deepEqual(list.map(item => item.id), ['regular', 'rewound']);
  for (const sessionId of ['side', 'child', 'archived']) {
    for (const op of ['sessions.get', 'sessions.reply', 'sessions.answer', 'sessions.resolveApproval']) {
      await assert.rejects(operations.call(request(op, { sessionId, prompt: 'test' })), hasCode('not_found'));
    }
  }
  assert.deepEqual(writes, []);
});

test('missing core writer keeps the list and history readable but blocks all remote writing', async () => {
  const { ctx, controller, writes } = capableHost();
  delete controller.prompt;
  let answered = false;
  const operations = createSessionOperations(ctx, {
    capability: () => ({ available: true, reason: null }),
    answer: async () => { answered = true; },
    list: () => ({ pendingQuestions: [] }),
  });
  const { sessions, questions } = await operations.call(request('system.capabilities'));
  assert(sessions.read && !sessions.write && questions.available);
  assert.match(sessions.reason, /发送消息.*暂停远程写入/);
  assert.equal((await operations.call(request('sessions.list')))[0].id, 'session-one');
  assert.equal((await operations.call(getSession)).id, 'session-one');
  await assert.rejects(operations.call(replySession), hasCode('desktop_write_paused'));
  await assert.rejects(operations.call(createSession), hasCode('desktop_write_paused'));
  await assert.rejects(operations.call(request('sessions.answer', { sessionId: 'session-one' })), hasCode('desktop_write_paused'));
  assert.deepEqual(writes, []);
  assert.equal(answered, false);
});

test('a failed question projection preserves history and gives a desktop reply fallback', async () => {
  const { ctx, controller, state } = capableHost();
  state.pendingInput.push('question');
  controller.projections = async () => { throw new Error('private diagnostics'); };
  const operations = createSessionOperations(ctx, {
    list(_id, _state, _projected, known) {
      assert.equal(known, false);
      return { status: 'waiting_for_desktop', pendingQuestions: [], reason: '请在电脑端回答。' };
    },
  });
  const result = await operations.call(getSession);
  assert.equal(result.status, 'waiting_for_desktop');
  assert.equal(result.waitingReason, '请在电脑端回答。');
  assert.deepEqual(result.pendingQuestions, []);
  assert.equal(operations.capabilities().write, true);
});

test('the approval protocol advertises support, exposes the latest snapshot and checks session ownership', async () => {
  const { ctx, controller } = capableHost();
  controller.projections = async () => ({ values: {} });
  const calls = [];
  const result = { id: 'approval-one', status: 'resolved' };
  const operations = createSessionOperations(ctx, {
    approvalCapability: () => ({ available: true }),
    list: () => ({ pendingQuestions: [], pendingApprovals: [{ id: 'approval-one' }] }),
    resolveApproval: (sessionId, approvalId, decision, records) => {
      calls.push({ sessionId, approvalId, decision, records });
      return result;
    },
  });
  assert.deepEqual((await operations.call(request('system.capabilities'))).approvals, { available: true });
  assert.deepEqual((await operations.call(getSession)).pendingApprovals, [{ id: 'approval-one' }]);
  assert.equal((await operations.call(request('sessions.get', { sessionId: 'session-one', beforeSeq: 1 }))).pendingApprovals, undefined);
  const args = { sessionId: 'session-one', approvalId: 'approval-one', decision: 'reject' };
  await assert.rejects(operations.call(request('sessions.resolveApproval', { ...args, sessionId: 'another-session' })), hasCode('not_found'));
  assert.equal(await operations.call(request('sessions.resolveApproval', args)), result);
  assert.deepEqual(calls, [{ ...args, records: [] }]);
});

test('runtime read failures or workspace shape mismatch pause writes until the same read recovers', async () => {
  const { ctx, controller, registry, writes } = capableHost();
  const previousList = controller.list;
  controller.list = async () => ({ unexpected: [] });
  const operations = createSessionOperations(ctx);
  await assert.rejects(operations.call(createSession), hasCode('desktop_write_paused'));
  assert.equal(operations.capabilities().read, false);
  await assert.rejects(operations.call(replySession), hasCode('desktop_write_paused'));
  controller.list = previousList;
  assert.equal((await operations.call(request('sessions.list')))[0].id, 'session-one');
  const previousGet = registry.get;
  registry.get = () => null;
  assert.equal(operations.capabilities().read, true);
  assert.equal(operations.capabilities().write, false);
  await assert.rejects(operations.call(replySession), hasCode('desktop_write_paused'));
  assert.deepEqual(writes, []);
  registry.get = previousGet;
  assert.equal(operations.capabilities().write, true);
  assert.deepEqual(await operations.call(replySession), { id: 'session-one' });
});

test('ambiguous mutations pause subsequent writes until service replacement', async () => {
  const { ctx, controller, writes } = capableHost();
  const operations = createSessionOperations(ctx);
  const accepted = controller.prompt;
  let attempts = 0;
  controller.prompt = async () => { attempts++; return { unknown: true }; };
  await assert.rejects(operations.call(replySession), hasCode('unknown_mutation'));
  assert.equal(operations.capabilities().write, false);
  controller.prompt = accepted;
  await assert.rejects(operations.call(replySession), hasCode('desktop_write_paused'));
  assert.equal(attempts, 1);
  assert.equal((await operations.call(getSession)).id, 'session-one');
  ctx.sessionController = { ...controller };
  assert.equal(operations.capabilities().write, true);
  await operations.call(replySession);
  assert.equal(writes.length, 1);
});

test('a rejected DSH agent preset does not block replies in existing sessions', async () => {
  const { ctx, controller, writes } = capableHost();
  const operations = createSessionOperations(ctx);
  const create = request('sessions.create', { workspaceId: 'workspace-one', prompt: 'first' });
  for (const code of ['agent-preset/no-default', 'agent-preset/not-found', 'agent-preset/invalid', 'agent-preset/conflict']) {
    controller.create = async () => { throw Object.assign(new Error('private diagnostics'), { code }); };
    await assert.rejects(operations.call(create), hasCode('desktop_preset_unavailable'));
    assert.equal(operations.capabilities().write, true);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(await operations.call(replySession), { id: 'session-one' });
  assert.equal(writes.length, 1);
});

test('an unrecognized create failure still pauses writing and never sends the first prompt', async () => {
  const { ctx, controller, writes } = capableHost();
  controller.create = async () => { throw Object.assign(new Error(), { code: 'agent-preset/unknown' }); };
  const operations = createSessionOperations(ctx);
  await assert.rejects(operations.call(request('sessions.create', {
    workspaceId: 'workspace-one', prompt: 'first',
  })), hasCode('unknown_mutation'));
  await assert.rejects(operations.call(replySession), hasCode('desktop_write_paused'));
  assert.deepEqual(writes, []);
});

test('known busy and migration errors do not globally disable session writes', async () => {
  const { ctx, controller } = capableHost();
  controller.prompt = async () => { throw Object.assign(new Error('busy'), { code: 'session/agent-busy' }); };
  const operations = createSessionOperations(ctx);
  await assert.rejects(operations.call(replySession), hasCode('session/agent-busy'));
  assert.equal(operations.capabilities().write, true);
});
