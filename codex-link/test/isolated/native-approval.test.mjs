import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAppServerClient } from '../../src/app-server.mjs';
import { createSessionOperations } from '../../src/sessions.mjs';
import { APPROVAL_OUTPUT, APPROVAL_PROMPT, startFixtureResponses, startIsolatedBackend } from './native-backend.mjs';

function observe(client) {
  const frames = [];
  client.on('notification', message => frames.push(message));
  client.on('serverRequest', message => frames.push(message));
  return frames;
}

async function until(check, name, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${name}.`);
}

test('fixture model emits a tool call, then finishes after a native tool return', async () => {
  const key = 'synthetic-fixture-key';
  const model = await startFixtureResponses(key);
  const url = `${model.url}/v1/responses`;
  const userItem = { role: 'user', content: [{ type: 'input_text', text: APPROVAL_PROMPT }] };
  try {
    const rejected = await fetch(url, { method: 'POST', body: '{}' });
    assert.equal(rejected.status, 401);
    const request = body => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    const start = await request({ input: [userItem] });
    assert.equal(start.status, 200);
    const readEvents = async response => (await response.text()).split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice('data: '.length)));
    const [, tool] = await readEvents(start);
    assert.equal(tool.item.name, 'exec_command');
    assert.equal(JSON.parse(tool.item.arguments).sandbox_permissions, 'require_escalated');
    assert.match(JSON.parse(tool.item.arguments).cmd, new RegExp(APPROVAL_OUTPUT));
    const [, finish] = await readEvents(await request({ input: [userItem, { type: 'function_call_output', call_id: tool.item.call_id }] }));
    assert.equal(finish.item.role, 'assistant');
    assert.match(finish.item.content[0].text, /completed/);
  } finally {
    model.server.closeAllConnections();
    await new Promise(resolve => model.server.close(resolve));
  }
});

const disposableProfile = process.env.CDX_FIXTURE_PROFILE;
test('the real Codex backend resolves the same approval once across native and CDX clients',
  { skip: disposableProfile ? false : 'Requires an independent disposable OS profile.', timeout: 120_000 }, async () => {
    const backend = await startIsolatedBackend({ testProfile: disposableProfile, codexCommand: process.env.CDX_FIXTURE_CODEX });
    const token = await readFile(backend.tokenFile, 'ascii');
    const nativeClient = createAppServerClient({ endpoint: backend.endpoint, token });
    const phoneClient = createAppServerClient({ endpoint: backend.endpoint, token });
    const phone = createSessionOperations(phoneClient, { workspaces: [backend.workspace] });
    try {
      const nativeFrames = observe(nativeClient);
      const phoneFrames = observe(phoneClient);
      await Promise.all([nativeClient.connect(), phoneClient.connect()]);
      const { thread } = await nativeClient.request('thread/start', { cwd: backend.workspace });
      for (const decisionOrigin of ['native', 'phone']) {
        const { turn } = await nativeClient.request('turn/start', { threadId: thread.id,
          input: [{ type: 'text', text: `${APPROVAL_PROMPT} ${decisionOrigin}` }] });
        const forTurn = message => message.params?.threadId === thread.id && message.params?.turnId === turn.id;
        const rpc = await until(() => nativeFrames.find(frame => frame.method === 'item/commandExecution/requestApproval'
          && forTurn(frame)), 'the native command approval');
        assert.match(rpc.params.command, new RegExp(APPROVAL_OUTPUT));
        const card = await until(async () => {
          try {
            return (await phone.dispatch('sessions.get', { sessionId: thread.id })).pendingApprovals?.[0];
          } catch (error) {
            if (error.code !== 'not_found') throw error;
            return null;
          }
        }, 'the phone approval card');
        const mirrored = phoneFrames.find(frame => frame.method === rpc.method && forTurn(frame));
        assert.equal(mirrored?.id, rpc.id);

        if (decisionOrigin === 'native') {
          await nativeClient.respond(rpc.id, { decision: 'decline' });
        } else {
          const decision = await phone.dispatch('sessions.resolveApproval', { sessionId: thread.id, approvalId: card.id, decision: 'accept' });
          assert.ok(['pending', 'resolved'].includes(decision.status));
        }
        const resolved = frame => frame.method === 'serverRequest/resolved' && frame.params?.threadId === thread.id && frame.params.requestId === rpc.id;
        await until(() => nativeFrames.some(resolved) && phoneFrames.some(resolved), 'both native closure events');
        await until(() => nativeFrames.some(frame => frame.method === 'turn/completed' && frame.params?.threadId === thread.id
          && frame.params?.turn?.id === turn.id), 'completed turn');
        const execution = nativeFrames.filter(frame => frame.method === 'item/completed' && forTurn(frame)
          && frame.params.item?.type === 'commandExecution');
        assert.equal(execution.length, 1);
        assert.equal(execution[0].params.item.status, decisionOrigin === 'native' ? 'declined' : 'completed');
        if (decisionOrigin === 'phone') assert.match(execution[0].params.item.aggregatedOutput ?? '', new RegExp(APPROVAL_OUTPUT));
        assert.deepEqual((await phone.dispatch('sessions.get', { sessionId: thread.id })).pendingApprovals, []);
      }
    } finally {
      phone.close();
      phoneClient.close();
      nativeClient.close();
      await backend.close();
    }
  });
