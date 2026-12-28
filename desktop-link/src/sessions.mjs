import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { OperationError } from './operation-error.mjs';

export { OperationError } from './operation-error.mjs';

const MAX_SESSIONS = 200;
const MIN_COMMITTED_HISTORY_BYTES = 96 * 1024;
const MAX_QUEUED_HISTORY_BYTES = 64 * 1024;
const SESSION_ID = /^[a-zA-Z0-9][-._:a-zA-Z0-9]{0,127}$/;

function requireIdentity(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) {
    throw new OperationError('invalid_request', '标识无效。');
  }
  return value;
}

function requireText(value) {
  if (typeof value !== 'string' || value.length > 16_000 || !value.trim()) {
    throw new OperationError('invalid_request', '请输入 1 到 16000 个字符。');
  }
  return value.trim();
}

function summarize(session, workspaces) {
  const title = session.projections?.values?.title;
  return {
    id: session.sessionId,
    workspaceId: workspaces.find(workspace => workspace.sessionIds.includes(session.sessionId))?.id ?? null,
    title: typeof title === 'string' && title ? title.slice(0, 256) : '新会话',
    updatedAt: session.updatedAt,
    status: session.running ? 'running' : 'idle',
  };
}

function plainText(content) {
  return Array.isArray(content)
    ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
    : typeof content === 'string' ? content : '';
}

function boundedText(text) {
  return text.length > 24_000 ? text.slice(0, 24_000).toWellFormed() + '\n…' : text;
}

function displayMessage(event) {
  let role;
  let content;
  if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
    role = 'user';
    content = event.data.content;
  } else if (event.type === 'assistant/message') {
    role = 'assistant';
    content = event.data?.message?.content;
  } else {
    return null;
  }
  const text = plainText(content);
  if (!text) return null;
  return {
    id: event.data?.source?.rpcId || String(event.seq),
    role,
    text: boundedText(text),
    createdAt: event.time,
    seq: event.seq,
  };
}

function limitTail(messages, maxBytes) {
  let bytes = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const size = Buffer.byteLength(JSON.stringify(messages[index])) + 1;
    if (bytes + size > maxBytes) return { messages: messages.slice(index + 1), bytes };
    bytes += size;
  }
  return { messages, bytes };
}

function displayHistory(page, queue) {
  const { records } = page;
  const committed = new Set(records.map(({ event }) => event.data?.source?.rpcId).filter(Boolean));
  const allCommitted = records.map(({ event }) => displayMessage(event)).filter(Boolean);
  const queued = limitTail(queue.filter(item => item.placement !== 'context' && !committed.has(item.rpcId))
    .map(item => ({ id: item.rpcId || item.id, role: 'user', text: boundedText(plainText(item.content)), queued: true }))
    .filter(item => item.text), MAX_QUEUED_HISTORY_BYTES);
  const { messages } = limitTail(allCommitted, MIN_COMMITTED_HISTORY_BYTES + MAX_QUEUED_HISTORY_BYTES - queued.bytes);
  // Transport truncation starts a fresh older page at the first kept
  // committed message, even if it skipped part of the native DSH page.
  const beforeSeq = messages.length < allCommitted.length ? messages[0]?.seq
    : page.hasMore ? records[0]?.event.seq : undefined;
  return {
    messages: [...messages.map(({ seq, ...message }) => message), ...queued.messages],
    beforeSeq: beforeSeq > 0 ? beforeSeq : undefined,
  };
}

// DSH can claim a queued turn before it appends the user message. Never
// render the raw inbox log: it can also contain canceled or internal input.
function awaitingTurnInput(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    const { type, data } = records[i].event;
    if (type === 'step/start' || type === 'turn/end' || type === 'user/message') return false;
    if (type === 'agent/inbox/spliced' && data?.target === 'next-turn'
        && data.removedCount > 0 && data.outcome === undefined) return true;
  }
  return false;
}

function visibleQueue(queue, values) {
  const inbox = [...(values?.inbox?.['next-turn'] ?? []), ...(values?.inbox?.['next-step'] ?? [])];
  const replies = new Set(inbox.filter(item => item?.source?.kind === 'user-question-reply').map(item => item.id));
  return (queue ?? []).filter(item => !replies.has(item.id));
}

function stableRequest(requestId, kind) {
  // The authenticated request ID is minted by the client. Relay routing fields
  // are unnecessary, so rewriting the routing envelope cannot replay a write.
  return createHash('sha256').update(JSON.stringify([requestId, kind])).digest('hex');
}

const SESSION_METHODS = {
  list: '会话列表',
  events: '会话历史',
  state: '会话状态',
  create: '新建会话',
  prompt: '发送消息',
};
const SESSION_ERRORS = new Set([
  'session/not-found', 'session/agent-busy', 'session/migration-required', 'session/writer-held',
  'session/model-unavailable', 'session/provider-credentials-unavailable', 'session/provider-models-unavailable',
  'session/conflict', 'session/disposed', 'session/steer-unavailable', 'workspace/not-found',
]);
// DSH 0.4 resolves the agent preset before admitting a new session.
const PRESET_REJECTIONS = new Set([
  'agent-preset/no-default', 'agent-preset/not-found', 'agent-preset/invalid', 'agent-preset/conflict',
]);
const QUESTION_UNAVAILABLE = {
  available: false,
  reason: '当前 DSH 无法远程回答提问，请在主机上回答。',
};
const APPROVAL_UNAVAILABLE = {
  available: false,
  reason: '当前 DSH 无法远程审批，请在主机上处理。',
};

function methodMissing(service, method) {
  return typeof service?.[method] !== 'function';
}

function workspaceShape(value) {
  return typeof value?.id === 'string' && typeof value.title === 'string' && Array.isArray(value.sessionIds);
}

function pause(reason) {
  return new OperationError('desktop_write_paused', reason + ' 已暂停远程写入。');
}

export function createSessionOperations(ctx, questions) {
  let current;

  function services() {
    const controller = ctx.sessionController;
    const registry = ctx.workspaceRegistry;
    if (!current || current.controller !== controller || current.registry !== registry) {
      current = { controller, registry, readFaults: new Map(), workspaceCheck: null, writeFault: null };
    }
    return current;
  }

  function workspaces(host) {
    const registry = host.registry;
    try {
      if (methodMissing(registry, 'list')) throw new Error();
      const rows = registry.list();
      if (!Array.isArray(rows) || !rows.every(workspaceShape)) throw new Error();
      host.readFaults.delete('workspaces');
      return rows;
    } catch {
      host.readFaults.set('workspaces', 'DSH 工作区列表暂不可用或返回了不兼容的数据。');
      throw new OperationError('desktop_session_unavailable', host.readFaults.get('workspaces'));
    }
  }

  function archivedSessions(host) {
    try {
      const ids = host.registry?.archivedSessionIds;
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error();
      host.readFaults.delete('archive');
      return new Set(ids);
    } catch {
      host.readFaults.set('archive', '无法确认 DSH 会话的归档状态。');
      throw new OperationError('desktop_session_unavailable', host.readFaults.get('archive'));
    }
  }

  function workspaceById(host, id) {
    try {
      if (methodMissing(host.registry, 'get')) throw new Error();
      const workspace = host.registry.get(id);
      if (workspace !== undefined && (!workspaceShape(workspace) || workspace.id !== id)) throw new Error();
      host.workspaceCheck = null;
      host.readFaults.delete('workspace');
      return workspace;
    } catch {
      const reason = 'DSH 工作区读取接口暂不可用或返回了不兼容的数据。';
      host.workspaceCheck = id;
      host.readFaults.set('workspace', reason);
      throw new OperationError('desktop_session_unavailable', reason);
    }
  }

  function capabilities(host = services()) {
    let rows;
    try {
      rows = workspaces(host);
    } catch {}
    try {
      archivedSessions(host);
    } catch {}
    if (host.workspaceCheck !== null || rows && !methodMissing(host.registry, 'get')) {
      try {
        const id = host.workspaceCheck ?? rows[0]?.id;
        if (id !== undefined && !workspaceById(host, id)) {
          // On later probes a removed workspace is legitimate. A listed
          // workspace must nevertheless resolve by the same identity.
          if (rows?.some(workspace => workspace.id === id)) {
            host.workspaceCheck = id;
            host.readFaults.set('workspace', 'DSH 工作区列表与读取接口返回的数据不一致。');
          }
        }
      } catch {}
    }
    const missing = Object.keys(SESSION_METHODS).filter(method => methodMissing(host.controller, method));
    const reason = host.writeFault ?? host.readFaults.values().next().value
      ?? (missing.length ? '当前 DSH 缺少' + missing.map(method => SESSION_METHODS[method]).join('、') + '接口。' : null)
      ?? (methodMissing(host.registry, 'get') ? '当前 DSH 缺少工作区读取接口。' : null);
    const read = Boolean(rows) && !missing.includes('list') && !host.readFaults.has('archive')
      && !host.readFaults.has('list');
    return { read, write: reason === null, reason: reason === null ? null : reason + ' 已暂停远程写入。' };
  }

  function ensureWrite(host) {
    if (host !== services()) throw pause('DSH 会话服务已变更，请刷新后重试。');
    const { write, reason } = capabilities(host);
    if (!write) throw new OperationError('desktop_write_paused', reason);
  }

  async function read(host, method, request, signal, validate) {
    if (methodMissing(host.controller, method)) {
      throw new OperationError('desktop_session_unavailable', '当前 DSH 缺少' + SESSION_METHODS[method] + '接口。');
    }
    try {
      const result = await host.controller[method](request, signal);
      if (!validate(result)) throw new Error();
      host.readFaults.delete(method);
      return result;
    } catch (error) {
      if (SESSION_ERRORS.has(error?.code)) throw error;
      const reason = 'DSH ' + SESSION_METHODS[method] + '接口暂不可用或返回了不兼容的数据。';
      host.readFaults.set(method, reason);
      throw new OperationError('desktop_session_unavailable', reason);
    }
  }

  async function availableSessions(host, signal) {
    const archived = archivedSessions(host);
    const { items } = await read(host, 'list', {}, signal, result => Array.isArray(result?.items)
      && result.items.every(item => typeof item?.sessionId === 'string'));
    return items.filter(item => item.origin !== 'subagent' && item.origin !== 'side' && !archived.has(item.sessionId));
  }

  async function requireSession(host, id, signal) {
    requireIdentity(id);
    const known = (await availableSessions(host, signal)).find(item => item.sessionId === id);
    if (!known) throw new OperationError('not_found', '此会话已归档或无法访问。');
    return known;
  }

  async function writeSession(host, method, request, signal, validate) {
    ensureWrite(host);
    signal.throwIfAborted();
    try {
      const result = await host.controller[method](request, signal);
      if (!validate(result)) throw new Error();
      return result;
    } catch (error) {
      if (SESSION_ERRORS.has(error?.code)) throw error;
      if (method === 'create' && PRESET_REJECTIONS.has(error?.code)) {
        throw new OperationError('desktop_preset_unavailable', '无法新建会话，请在主机 DSH 中检查默认智能体预设。');
      }
      host.writeFault = 'DSH 未确认' + SESSION_METHODS[method] + '的结果。请在电脑核对会话，再重新加载 DSH。';
      throw new OperationError('unknown_mutation', host.writeFault + ' 已暂停远程写入。');
    }
  }

  async function prompt(host, sessionId, text, requestId, signal) {
    await writeSession(host, 'prompt',
      { sessionId, mode: 'queue', requestId, content: [{ type: 'text', text }] }, signal,
      receipt => receipt?.accepted === true);
    return { id: sessionId };
  }

  async function optionalProjection(host, sessionId, signal) {
    try {
      if (methodMissing(host.controller, 'projections')) return null;
      const result = await host.controller.projections({ sessionId }, signal);
      return result && typeof result.values === 'object' && result.values !== null ? result : null;
    } catch {
      // Question synchronization can be unavailable while core reads still work.
      return null;
    }
  }

  function sessionState(host, sessionId, signal) {
    return read(host, 'state', { sessionId }, signal, result => Array.isArray(result?.pendingInput)
      && (result.queue == null || Array.isArray(result.queue) && result.queue.every(item => item && typeof item.id === 'string')));
  }

  function sessionEvents(host, request, signal) {
    return read(host, 'events', request, signal, result => Array.isArray(result?.records)
      && result.records.every(row => typeof row?.event?.type === 'string' && Number.isSafeInteger(row.event.seq)));
  }

  async function beforeWrite(action) {
    try {
      return await action();
    } catch (error) {
      if (error?.code === 'desktop_session_unavailable') throw pause(error.message);
      throw error;
    }
  }

  async function call({ id, op, args = {} }) {
    const signal = AbortSignal.timeout(12_000);
    const host = services();
    switch (op) {
      case 'system.capabilities':
        return {
          sessions: capabilities(host),
          questions: questions?.capability?.() ?? QUESTION_UNAVAILABLE,
          approvals: questions?.approvalCapability?.() ?? APPROVAL_UNAVAILABLE,
        };
      case 'workspaces.list':
        return workspaces(host).map(({ id, title }) => ({ id, name: title.slice(0, 255) }));
      case 'sessions.list': {
        const rows = workspaces(host);
        const sessions = await availableSessions(host, signal);
        return sessions.slice(0, MAX_SESSIONS).map(item => {
          const summary = summarize(item, rows);
          const status = questions?.list(item.sessionId, undefined, item.projections?.values).status;
          return status ? { ...summary, status } : summary;
        });
      }
      case 'sessions.get': {
        const sessionId = args.sessionId;
        const known = await requireSession(host, sessionId, signal);
        const pageRequest = { address: { kind: 'session', sessionId }, maxMessages: 48 };
        if (Number.isSafeInteger(args.beforeSeq) && args.beforeSeq >= 0) pageRequest.beforeSeq = args.beforeSeq;
        const snapshot = () => Promise.all([
          sessionEvents(host, pageRequest, signal),
          sessionState(host, sessionId, signal),
          questions && pageRequest.beforeSeq === undefined ? optionalProjection(host, sessionId, signal) : null,
        ]);
        let [page, state, projection] = await snapshot();
        // Only retry reads at the live edge, within the original request deadline.
        for (const ms of [60, 140, 300]) {
          if (pageRequest.beforeSeq !== undefined || !state.running || !awaitingTurnInput(page.records)) break;
          await delay(ms, undefined, { signal });
          await requireSession(host, sessionId, signal);
          [page, state, projection] = await snapshot();
        }
        const { messages, beforeSeq } = displayHistory(page, pageRequest.beforeSeq === undefined
          ? visibleQueue(state.queue, projection?.values)
          : []);
        const lastEnd = page.records.findLast(({ event }) => event.type === 'turn/end')?.event.data?.reason?.kind;
        const waiting = pageRequest.beforeSeq === undefined
          ? questions?.list(sessionId, state, projection?.values, projection !== null, page.records) : undefined;
        const status = waiting?.status ?? (state.pendingInput.includes('approval') ? 'waiting_for_approval'
          : state.pendingInput.length > 0 ? 'waiting_for_desktop'
            : state.running ? 'running'
              : lastEnd === 'error' || lastEnd === 'blocked' ? 'failed' : 'idle');
        return {
          ...summarize(known, workspaces(host)),
          status,
          messages,
          cursor: page.cursor,
          beforeSeq,
          hasMore: beforeSeq !== undefined,
          pendingQuestions: pageRequest.beforeSeq === undefined ? waiting?.pendingQuestions ?? [] : [],
          ...(waiting?.pendingApprovals !== undefined && { pendingApprovals: waiting.pendingApprovals }),
          waitingReason: waiting?.reason ?? (status === 'waiting_for_desktop' ? QUESTION_UNAVAILABLE.reason : undefined),
        };
      }
      case 'sessions.answer':
        ensureWrite(host);
        await beforeWrite(() => requireSession(host, args.sessionId, signal));
        await beforeWrite(() => sessionState(host, args.sessionId, signal));
        ensureWrite(host);
        if (!questions) throw new OperationError('desktop_input_required', QUESTION_UNAVAILABLE.reason);
        return questions.answer(args.sessionId, args.callId, args.answers, signal);
      case 'sessions.resolveApproval': {
        ensureWrite(host);
        const { sessionId, approvalId, decision } = args;
        await beforeWrite(() => requireSession(host, sessionId, signal));
        if (!questions?.resolveApproval) throw new OperationError('desktop_input_required', APPROVAL_UNAVAILABLE.reason);
        const history = await beforeWrite(() => sessionEvents(host, { address: { kind: 'session', sessionId }, maxMessages: 48 }, signal));
        ensureWrite(host);
        return questions.resolveApproval(sessionId, approvalId, decision, history.records, signal);
      }
      case 'sessions.reply': {
        ensureWrite(host);
        const sessionId = args.sessionId;
        const text = requireText(args.prompt);
        await beforeWrite(() => requireSession(host, sessionId, signal));
        await beforeWrite(() => sessionState(host, sessionId, signal));
        return prompt(host, sessionId, text, stableRequest(id, 'reply'), signal);
      }
      case 'sessions.create': {
        ensureWrite(host);
        const workspaceId = requireIdentity(args.workspaceId);
        const text = args.prompt === undefined || args.prompt === '' ? undefined : requireText(args.prompt);
        const workspace = await beforeWrite(() => workspaceById(host, workspaceId));
        if (!workspace) throw new OperationError('not_found', '请在电脑端添加工作区后刷新。');
        const sessionId = stableRequest(id, 'create').slice(0, 36);
        if ((await beforeWrite(() => archivedSessions(host))).has(sessionId)) {
          throw new OperationError('not_found', '此会话已归档。');
        }
        // A deterministic session ID avoids creating a second session after an
        // accepted request loses its acknowledgment or the plugin restarts.
        const items = await beforeWrite(() => availableSessions(host, signal));
        const existing = items.find(item => item.sessionId === sessionId);
        if (existing) {
          if (!(await beforeWrite(() => workspaceById(host, workspaceId)))?.sessionIds.includes(sessionId)) {
            throw new OperationError('already_exists', '请求编号已用于另一个工作区。');
          }
        } else {
          const created = await writeSession(host, 'create', { workspaceId, sessionId }, signal,
            result => typeof result?.sessionId === 'string');
          try {
            if (created.sessionId !== sessionId || !workspaceById(host, workspaceId)?.sessionIds.includes(sessionId)) {
              throw new Error();
            }
          } catch {
            host.writeFault = 'DSH 未确认会话已添加到指定工作区。请在电脑核对会话，再重新加载 DSH。';
            throw new OperationError('unknown_mutation', host.writeFault + ' 已暂停远程写入。');
          }
        }
        if (text) {
          try {
            await prompt(host, sessionId, text, stableRequest(id, 'first-prompt'), signal);
          } catch {
            throw new OperationError('unknown_mutation', host.writeFault
              ? host.writeFault + ' 已暂停远程写入。' : '会话已创建，请在桌面核对首条消息是否已收到。');
          }
        }
        return { id: sessionId };
      }
      default:
        throw new OperationError('unknown_operation', '不支持此操作。');
    }
  }

  return {
    call,
    capabilities,
    available: () => capabilities().read,
  };
}
