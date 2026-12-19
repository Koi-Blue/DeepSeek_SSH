import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { createQuestionBridge, validateAnswers } from '../src/questions.mjs';

const questions = [
  { id: 'pick', question: 'Pick a shape', options: [{ label: 'Square' }, { label: 'Circle' }] },
  { id: 'other', question: 'Other preferences', multiSelect: true, options: [{ label: 'Green' }] },
  { id: 'skip', question: 'Any extra comments?' },
];
const answers = [
  { id: 'pick', selected: ['Circle'] },
  { id: 'other', selected: ['Green'], custom: ' other answer ' },
  { id: 'skip', selected: [] },
];

test('answers use exact native labels and include each question once, including skips', () => {
  assert.equal(validateAnswers(questions, answers).answers[1].custom, 'other answer');
  for (const invalid of [
    [answers[0]],
    [answers[0], answers[1], answers[0]],
    [{ ...answers[0], selected: ['circle'] }, ...answers.slice(1)],
    [{ ...answers[0], custom: 'also choose other' }, ...answers.slice(1)],
    [answers[0], { ...answers[1], selected: ['Green', 'Green'] }, answers[2]],
    [answers[0], answers[1], { ...answers[2], custom: 'x'.repeat(4001) }],
  ]) assert.throws(() => validateAnswers(questions, invalid), { code: 'invalid_answer' });
});

async function fixture(t, { result = () => Response.json({ result: { ok: true } }), startMissing = false } = {}) {
  const peer = {};
  let listener = Promise.withResolvers();
  let dispose;
  let values = {};
  let nativeState = { pendingInput: [] };
  const posted = [];
  const accepted = [];
  const context = {
    connection: {
      browserPeer: peer,
      createSharedFetchHandler: () => ({
        async fetch(request, actualPeer) {
          assert.equal(actualPeer, peer);
          assert.equal(new URL(request.url).pathname, '/api/$events/result');
          posted.push((await request.json()).payload.args);
          return result(posted.at(-1));
        },
      }),
    },
    typertGateway: { wireStream: {
      async *open(endpoint, payload, _uplink, actualPeer, signal) {
        assert.equal(endpoint, '$events');
        assert.deepEqual(payload, { args: {} });
        assert.equal(actualPeer, peer);
        yield { type: 'ready', clientId: 'client' };
        signal.addEventListener('abort', () => listener.resolve(null), { once: true });
        while (!signal.aborted) {
          const item = await listener.promise;
          listener = Promise.withResolvers();
          if (!item) break;
          yield item;
        }
      },
    } },
    sessionController: {
      state: async () => nativeState,
      projections: async () => ({ values }),
      resolveAgent: async () => ({ agent: 'fixture' }),
    },
    userQuestions: { answer(agent, callId, payload) {
      assert.equal(agent, 'fixture');
      accepted.push({ callId, payload });
      return true;
    } },
    effect: hook => { dispose = hook(); },
  };
  const gateway = context.typertGateway;
  if (startMissing) context.typertGateway = undefined;
  const bridge = createQuestionBridge(context);
  t.after(dispose);
  await tick();
  return {
    bridge, posted, accepted,
    setGateway(available) { context.typertGateway = available ? gateway : undefined; },
    async send(frame) { listener.resolve(frame); await tick(); },
    setState(next) { nativeState = next; },
    setValues(next) { values = next; },
    list(sessionId = 'session-one', records = []) { return bridge.list(sessionId, nativeState, values, true, records); },
    answer(id, input = answers, sessionId = 'session-one') { return bridge.answer(sessionId, id, input, new AbortController().signal); },
    resolve(id, decision, sessionId = 'session-one', records = []) {
      return bridge.resolveApproval(sessionId, id, decision, records, new AbortController().signal);
    },
  };
}

test('ordinary native events use their original call correlation and reject stale or cross-session replies', async t => {
  const f = await fixture(t);
  const open = (eventId, request = { questions }) => ({ type: 'waterfall', event: 'user-questions/request', eventId, agentId: 'session-one', request });
  await f.send(open('real-event', { wait: { callId: 'stable-call' }, questions }));
  assert.equal(f.list().pendingQuestions[0].callId, 'stable-call');
  assert.equal(f.list().pendingQuestions[0].eventId, undefined);
  await assert.rejects(f.answer('stable-call', answers, 'another-session'), { code: 'question_closed' });
  assert.deepEqual(await f.answer('stable-call'), { id: 'session-one', callId: 'stable-call' });
  assert.deepEqual(f.posted.map(({ clientId, eventId }) => [clientId, eventId]), [['client', 'real-event']]);
  await assert.rejects(f.answer('stable-call'), { code: 'question_already_answered' });
  await f.send(open('stale-call'));
  await f.send({ type: 'cancel', eventId: 'stale-call' });
  await assert.rejects(f.answer('stale-call'), { code: 'question_closed' });
  assert.equal(f.posted.length, 1);
});

test('permission decisions and plan reviews keep their content and reply authority on desktop', async t => {
  const f = await fixture(t);
  await f.send({ type: 'waterfall', event: 'user-questions/request', eventId: 'plain', agentId: 'session-one', request: { questions } });
  await f.send({ type: 'waterfall', event: 'approval/request', eventId: 'native-approval', agentId: 'session-one', request: { details: 'not synchronized' } });
  assert.deepEqual(f.list(), { status: 'waiting_for_approval', pendingQuestions: [] });
  await assert.rejects(f.answer('plain'), { code: 'desktop_input_required' });
  await f.send({ type: 'cancel', eventId: 'native-approval' });
  for (const [kind, expected] of [['approval', 'waiting_for_approval'], ['plan-review', 'waiting_for_desktop']]) {
    await f.send({
      type: 'waterfall', event: 'user-questions/request', eventId: 'sensitive', agentId: 'session-one',
      request: { questions: [{ id: 'secret-contents', question: 'not synchronized', intent: { kind } }] },
    });
    assert.deepEqual(f.list(), { status: expected, pendingQuestions: [] });
    await assert.rejects(f.answer('plain'), { code: 'desktop_input_required' });
    await f.send({ type: 'cancel', eventId: 'sensitive' });
  }
  assert.deepEqual(f.posted, []);
});

test('tool approvals use only the live owner event and native single-use decisions', async t => {
  const f = await fixture(t);
  f.setState({ pendingInput: ['approval'] });
  await f.send({ type: 'waterfall', event: 'approval/request', eventId: 'wire-approval', agentId: 'session-one', request: {
    toolName: 'shell_command', callId: 'tool-one', reason: 'Requires permission',
  } });
  const records = [
    { event: { type: 'tool/call', data: { callId: 'elsewhere', name: 'shell_command', arguments: '{"command":"other"}' } } },
    { event: { type: 'tool/call', data: { callId: 'tool-one', name: 'shell_command', arguments: '{"command":"Get-Location"}' } } },
  ];
  const [approval] = f.list('session-one', records).pendingApprovals;
  assert.deepEqual(f.bridge.approvalCapability(), { available: true });
  assert.equal(approval.kind, 'tool');
  assert.equal(approval.detail, 'Requires permission\n\nGet-Location');
  assert.notEqual(approval.id, 'wire-approval');
  assert.equal(f.list('another-session').pendingApprovals, undefined);
  await assert.rejects(f.resolve(approval.id, 'allow-once', 'another-session'), { code: 'approval_not_pending' });
  await assert.rejects(f.resolve(approval.id, 'allowed-always'), { code: 'invalid_request' });
  assert.equal(f.posted.length, 0);
  assert.deepEqual(await f.resolve(approval.id, 'allow-once', 'session-one', records), { id: approval.id, status: 'pending' });
  assert.deepEqual(f.posted, [{
    clientId: 'client', eventId: 'wire-approval', outcome: { kind: 'result', value: 'allowed-once' },
  }]);
  assert.equal(f.list().pendingApprovals, undefined);
  f.setState({ pendingInput: [] });
  assert.deepEqual(f.list().pendingApprovals, []);
  await assert.rejects(f.resolve(approval.id, 'allow-once'), { code: 'approval_not_pending' });
});

test('plan review and application permission decisions return the caller-provided labels', async t => {
  const f = await fixture(t);
  const send = (eventId, item) => f.send({ type: 'waterfall', event: 'user-questions/request', eventId, agentId: 'session-one', request: { questions: [item] } });
  const plan = { id: 'plan-question', question: 'Review the plan', detail: '# Read project notes',
    options: [{ label: 'Changes requested' }, { label: 'Approve plan' }], intent: { kind: 'plan-review', approve: 'Approve plan' } };
  await send('native-plan', plan);
  const [planApproval] = f.list().pendingApprovals;
  assert.equal(planApproval.kind, 'plan');
  assert.equal(planApproval.detail, plan.detail);
  const accept = planApproval.choices.find(row => row.label === plan.intent.approve);
  assert.deepEqual(await f.resolve(planApproval.id, accept.id), { id: planApproval.id, status: 'resolved' });
  assert.deepEqual(f.posted[0].outcome.value, { answers: [{ id: 'plan-question', selected: ['Approve plan'] }] });

  const permission = { id: 'cua-app-access', question: 'Allow control of this app?', detail: 'Application access scope',
    options: [{ label: 'Allow for this session' }, { label: 'Deny' }, { label: 'Always allow' }],
    intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny', always: 'Always allow' } };
  await send('native-permission', permission);
  const [permissionApproval] = f.list().pendingApprovals;
  assert.equal(permissionApproval.kind, 'permission');
  assert.deepEqual(permissionApproval.choices.map(({ label }) => label), permission.options.map(({ label }) => label));
  const deny = permissionApproval.choices.find(row => row.label === permission.intent.reject);
  await f.send({ type: 'cancel', eventId: 'native-permission' });
  await assert.rejects(f.resolve(permissionApproval.id, deny.id), { code: 'approval_not_pending' });
  assert.equal(f.posted.length, 1);
});

test('application approvals preserve the exact offered actions across DSH versions', async t => {
  const f = await fixture(t);
  const approve = 'Allow for this session';
  const reject = 'Deny';
  const remember = { approve: 'Always allow', reject: 'Always deny' };
  for (const [extra, labels] of [
    [{}, [approve, reject]],
    [{ always: remember.approve }, [approve, reject, remember.approve]],
    [{ remember }, [approve, reject, remember.approve, remember.reject]],
  ]) {
    const item = {
      id: 'cua-app-access', question: 'Allow control of this app?', detail: 'Application access scope',
      options: labels.map(label => ({ label })), intent: { kind: 'approval', approve, reject, ...extra },
    };
    for (const label of labels) {
      const eventId = 'permission-' + f.posted.length;
      await f.send({ type: 'waterfall', event: 'user-questions/request', eventId, agentId: 'session-one', request: { questions: [item] } });
      const [approval] = f.list().pendingApprovals;
      assert.equal(approval.kind, 'permission');
      assert.deepEqual(approval.choices.map(choice => choice.label), labels);
      const choice = approval.choices.find(choice => choice.label === label);
      await f.resolve(approval.id, choice.id);
      assert.deepEqual(f.posted.at(-1), {
        clientId: 'client', eventId,
        outcome: { kind: 'result', value: { answers: [{ id: item.id, selected: [label] }] } },
      });
    }
  }
});

test('ambiguous or incomplete persistent permissions stay on desktop', async t => {
  const f = await fixture(t);
  const remember = { approve: 'Always allow', reject: 'Always deny' };
  for (const [extra, persistent] of [
    [{ remember: null }, []],
    [{ remember: { approve: remember.approve } }, [remember.approve]],
    [{ remember }, [remember.approve]],
    [{ remember }, [remember.approve, 'Unknown option']],
    [{ remember: { ...remember, reject: 'Deny' } }, [remember.approve, remember.reject]],
    [{ remember, always: remember.approve }, [remember.approve, remember.reject]],
  ]) {
    const item = {
      id: 'cua-app-access', question: 'Allow control of this app?', detail: 'Application access scope',
      options: ['Allow', 'Deny', ...persistent].map(label => ({ label })),
      intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', ...extra },
    };
    await f.send({ type: 'waterfall', event: 'user-questions/request', eventId: 'permission', agentId: 'session-one', request: { questions: [item] } });
    assert.deepEqual(f.list(), { status: 'waiting_for_approval', pendingQuestions: [] });
    await f.send({ type: 'cancel', eventId: 'permission' });
  }
  assert.deepEqual(f.posted, []);
});

test('continued plan approvals use the native resumable question path and keep their identity', async t => {
  const f = await fixture(t);
  const plan = { id: 'plan-question', question: 'Review the plan', detail: '# Existing plan',
    options: [{ label: 'Approve plan' }], intent: { kind: 'plan-review', approve: 'Approve plan' } };
  await f.send({ type: 'waterfall', event: 'user-questions/request', eventId: 'timed-plan', agentId: 'session-one',
    request: { questions: [plan], wait: { callId: 'native-call', timed: true } } });
  const [initial] = f.list().pendingApprovals;
  await f.send({ type: 'cancel', eventId: 'timed-plan' });
  f.setValues({ userQuestions: { active: [{ callId: 'native-call', state: 'continued', questions: [plan] }] } });
  const [continued] = f.list().pendingApprovals;
  assert.equal(continued.id, initial.id);
  assert.deepEqual(await f.resolve(continued.id, continued.choices[0].id), { id: continued.id, status: 'pending' });
  assert.deepEqual(f.accepted, [{ callId: 'native-call', payload: { answers: [{ id: 'plan-question', selected: ['Approve plan'] }] } }]);
  assert.equal(f.posted.length, 0);
});

test('a competing desktop decision closes a mobile approval without submitting it twice', async t => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, { result: () => gate.promise });
  f.setState({ pendingInput: ['approval'] });
  await f.send({ type: 'waterfall', event: 'approval/request', eventId: 'native-race', agentId: 'session-one',
    request: { toolName: 'fixture' } });
  const [approval] = f.list().pendingApprovals;
  const first = f.resolve(approval.id, 'allow-once');
  await tick();
  assert.deepEqual(await f.resolve(approval.id, 'reject'), { id: approval.id, status: 'pending' });
  await f.send({ type: 'cancel', eventId: 'native-race' });
  f.setState({ pendingInput: [] });
  gate.resolve(Response.json({ result: { ok: true } }));
  assert.deepEqual(await first, { id: approval.id, status: 'resolved' });
  assert.equal(f.posted.length, 1);
});

test('continued questions use the native resumable reply path and hide accepted durable inbox replies', async t => {
  const f = await fixture(t);
  const active = [{ callId: 'continued-call', state: 'continued', questions }];
  f.setValues({ userQuestions: { active } });
  assert.equal(f.list().pendingQuestions[0].state, 'continued');
  const first = f.answer('continued-call');
  await assert.rejects(f.answer('continued-call'), { code: 'question_already_answered' });
  assert.deepEqual(await first, { id: 'session-one', callId: 'continued-call' });
  assert.equal(f.accepted.length, 1);
  assert.deepEqual(f.posted, []);
  f.setValues({ userQuestions: { active }, inbox: { 'next-step': [{ source: { kind: 'user-question-reply', callId: 'continued-call' } }] } });
  assert.deepEqual(f.list().pendingQuestions, []);
  await assert.rejects(f.answer('continued-call'), { code: 'question_closed' });
});

test('missing question interface requires a desktop reply and recovers when DSH provides it', async t => {
  const f = await fixture(t, { startMissing: true });
  assert.equal(f.bridge.capability().available, false);
  f.setState({ pendingInput: ['question'] });
  const blocked = f.list();
  assert.equal(blocked.status, 'waiting_for_desktop');
  assert.deepEqual(blocked.pendingQuestions, []);
  assert.match(blocked.reason, /请在电脑上回答/);
  await assert.rejects(f.answer('call'), { code: 'desktop_input_required', message: blocked.reason });
  assert.equal(f.list('another-session').status, 'waiting_for_desktop');
  f.setState({ pendingInput: ['question', 'approval'] });
  assert.equal(f.list().status, 'waiting_for_approval');
  f.setGateway(true);
  for (let attempt = 0; attempt < 50 && !f.bridge.capability().available; attempt++) await delay(50);
  assert.deepEqual(f.bridge.capability(), { available: true, reason: null });
  f.setState({ pendingInput: ['question'] });
  await f.send({ type: 'waterfall', event: 'user-questions/request', eventId: 'call', agentId: 'session-one', request: { questions } });
  assert.equal(f.list().status, 'waiting');
  assert.deepEqual(await f.answer('call'), { id: 'session-one', callId: 'call' });
});

test('failed projections or an incompatible reply route hide questions without disabling session reads', async t => {
  const f = await fixture(t, { result: () => new Response(null, { status: 404 }) });
  const state = { pendingInput: ['question'] };
  f.setState(state);
  await f.send({ type: 'waterfall', event: 'user-questions/request', eventId: 'call', agentId: 'session-one', request: { questions } });
  assert.equal(f.list().status, 'waiting');
  const noProjection = f.bridge.list('session-one', state, undefined, false);
  assert.equal(noProjection.status, 'waiting_for_desktop');
  assert.match(noProjection.reason, /无法读取 DSH 的问题状态/);
  await assert.rejects(f.answer('call'), { code: 'desktop_input_required', message: /提问接口不可用/ });
  assert.equal(f.bridge.capability().available, false);
  assert.equal(f.list().status, 'waiting_for_desktop');
  await assert.rejects(f.answer('call'), { code: 'desktop_input_required' });
  assert.equal(f.posted.length, 1);
});
