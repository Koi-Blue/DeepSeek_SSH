import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const ID = /^[a-zA-Z0-9][-._:a-zA-Z0-9]{0,127}$/;
const SOURCES = ['vscode', 'appServer', 'cli'];
const DECISIONS = { accept: '本次允许', acceptForSession: '本会话允许', decline: '拒绝', cancel: '拒绝并停止' };
const REQUEST_TYPES = new Map([
  ['item/commandExecution/requestApproval', 'command'],
  ['item/fileChange/requestApproval', 'fileChange'],
  ['item/tool/requestUserInput', 'question'],
  ['item/permissions/requestApproval', 'permissions'],
  ['mcpServer/elicitation/request', 'desktop'],
]);
const MAX_LIST = 200;
const PAGE_SIZE = 16;
const MAX_CURSORS = 1000;
const MAX_WRITES = 500;
const OFFLINE_REASON = '未连接 Codex 桌面正在使用的 App Server。';

export class OperationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function identity(value) {
  if (typeof value !== 'string' || !ID.test(value)) throw new OperationError('invalid_request', '标识无效。');
  return value;
}

function promptText(value) {
  if (typeof value !== 'string' || value.length > 16_000 || !value.trim()) {
    throw new OperationError('invalid_request', '请输入 1 到 16000 个字符。');
  }
  return value.trim();
}

function pathKey(value) {
  if (typeof value !== 'string') return null;
  if (path.win32.isAbsolute(value) && !value.startsWith('/')) {
    const normalized = path.win32.normalize(value);
    const root = path.win32.parse(normalized).root;
    return (normalized === root ? root : normalized.replace(/\\+$/, '')).toLowerCase();
  }
  if (path.posix.isAbsolute(value)) return path.posix.normalize(value).replace(/\/+$/, '') || '/';
  return null;
}

function short(value, size = 256) {
  return typeof value === 'string' ? value.slice(0, size).toWellFormed() : '';
}

function textParts(parts) {
  return Array.isArray(parts) ? parts.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n') : '';
}

function boundedMessageText(text) {
  const bounded = short(text, 24_000);
  if (bounded === text && Buffer.byteLength(JSON.stringify(text)) <= 16_000) return text;
  let low = 0;
  let high = bounded.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(short(bounded, middle))) <= 15_990) low = middle;
    else high = middle - 1;
  }
  return `${short(bounded, low)}\n…`;
}

function displayItem(item, createdAt) {
  if (!['userMessage', 'agentMessage', 'plan'].includes(item?.type)) return null;
  const text = item.type === 'userMessage' ? textParts(item.content) : item.text;
  if (typeof text !== 'string' || !text || typeof item.id !== 'string') return null;
  return { id: item.clientId || item.id, role: item.type === 'userMessage' ? 'user' : 'assistant',
    text: boundedMessageText(text), createdAt };
}

function writeUncertain() {
  return new OperationError('unknown_mutation', 'Codex 未确认结果。请同步会话并核对后再重试。');
}

function summarize(thread, workspace, status) {
  return { id: thread.id, workspaceId: workspace.id,
    title: short(thread.name || thread.preview) || '新会话',
    updatedAt: Number.isFinite(thread.updatedAt) ? thread.updatedAt * 1000 : undefined, status };
}

function questionCard(params) {
  if (!Array.isArray(params.questions) || !params.questions.length || params.questions.length > 12) return null;
  const ids = new Set();
  const questions = [];
  for (const question of params.questions) {
    if (!question || typeof question.id !== 'string' || !question.id || ids.has(question.id) || question.isSecret
      || !short(question.question).trim() || question.question.length > 4000) return null;
    ids.add(question.id);
    const options = question.options ?? [];
    if (!Array.isArray(options) || options.length > 12
      || options.some(option => typeof option?.label !== 'string' || !option.label.trim() || option.label.length > 300)
      || new Set(options.map(option => option.label)).size !== options.length) return null;
    questions.push({ id: question.id, question: question.question, header: short(question.header), multiSelect: false,
      options: options.map(option => ({ label: option.label, description: short(option.description, 3000) })),
      allowCustom: options.length === 0 || question.isOther === true });
  }
  return Buffer.byteLength(JSON.stringify(questions)) <= 24_000 ? questions : null;
}

function questionResult(questions, input) {
  const invalid = () => new OperationError('invalid_request', '回答与 Codex 当前提问不匹配。');
  if (!Array.isArray(input) || input.length !== questions.length) throw invalid();
  return { answers: Object.fromEntries(questions.map((question, index) => {
    const answer = input[index];
    if (answer?.id !== question.id || !Array.isArray(answer.selected) || answer.selected.length > 1) throw invalid();
    const custom = answer.custom;
    if (custom != null && (!question.allowCustom || answer.selected.length || typeof custom !== 'string'
      || !custom.trim() || custom.length > 4000)) throw invalid();
    if (answer.selected.some(label => !question.options.some(option => option.label === label))) throw invalid();
    return [question.id, { answers: custom == null ? answer.selected : [custom.trim()] }];
  })) };
}

function permissionScope(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)
    || Object.keys(profile).some(key => !['network', 'fileSystem'].includes(key))) return null;
  const lines = [];
  const permissions = {};
  const { network, fileSystem } = profile;
  if (network != null) {
    if (typeof network.enabled !== 'boolean' || Object.keys(network).some(key => key !== 'enabled')) return null;
    lines.push(network.enabled ? '网络：允许本轮访问网络（请求未限定目标主机）' : '网络：本轮禁用网络访问');
    permissions.network = { enabled: network.enabled };
  }
  if (fileSystem != null) {
    if (typeof fileSystem !== 'object' || Array.isArray(fileSystem) || fileSystem.globScanMaxDepth != null
      || Object.keys(fileSystem).some(key => !['read', 'write', 'entries', 'globScanMaxDepth'].includes(key))) return null;
    const paths = {};
    for (const [key, label] of [['read', '读取'], ['write', '写入']]) {
      const values = fileSystem[key];
      if (values == null) continue;
      if (!Array.isArray(values) || values.some(value => !pathKey(value))) return null;
      paths[key] = values;
      for (const value of values) lines.push(`${label}：${value}`);
    }
    if (fileSystem.entries != null) {
      const labels = { read: '读取', write: '写入', deny: '禁止访问' };
      if (!Array.isArray(fileSystem.entries)) return null;
      paths.entries = [];
      for (const entry of fileSystem.entries) {
        if (!entry || !Object.hasOwn(labels, entry.access) || entry.path?.type !== 'path' || !pathKey(entry.path.path)) return null;
        paths.entries.push({ access: entry.access, path: { type: 'path', path: entry.path.path } });
        lines.push(`${labels[entry.access]}：${entry.path.path}`);
      }
    }
    permissions.fileSystem = paths;
  }
  return lines.length ? { permissions, lines } : null;
}

function approvalDetails(record, item) {
  const { id, kind, params } = record;
  let title;
  let detail;
  let decisions;
  let networkContext;
  let granted;
  if (kind === 'permissions') {
    const scope = permissionScope(params.permissions);
    if (!scope) return null;
    title = '授予本轮权限';
    detail = [params.reason, params.cwd, ...scope.lines].filter(Boolean).join('\n\n');
    decisions = ['accept', 'decline'];
    granted = scope.permissions;
  } else if (kind === 'command' && params.networkApprovalContext) {
    networkContext = params.networkApprovalContext;
    const { host, protocol } = networkContext;
    if (typeof host !== 'string' || !host.trim() || /[\r\n\t]/.test(host)
      || !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(protocol)) return null;
    title = '允许网络访问';
    detail = [params.reason, `目标：${host}`, `协议：${protocol}`].filter(Boolean).join('\n\n');
    decisions = params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'];
  } else if (kind === 'command') {
    const command = params.command || item?.command;
    if (typeof command !== 'string' || !command.trim() || (params.kind && !['command', 'humanCommand'].includes(params.kind))) return null;
    const scope = params.additionalPermissions ? permissionScope(params.additionalPermissions) : null;
    if (params.additionalPermissions && !scope) return null;
    title = '运行命令';
    detail = [params.reason, params.cwd || item?.cwd, command, ...(scope?.lines ?? [])].filter(Boolean).join('\n\n');
    const choices = params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'];
    if (!Array.isArray(choices)) return null;
    decisions = scope || params.kind === 'humanCommand' ? choices.filter(choice => choice !== 'acceptForSession') : choices;
  } else if (kind === 'fileChange') {
    if (params.grantRoot || !Array.isArray(item?.changes) || !item.changes.length
      || item.changes.some(change => !change?.path || typeof change.diff !== 'string')) return null;
    title = '应用文件改动';
    const patches = item.changes.map(change => {
      const kind = { add: '新增', update: '修改', delete: '删除' }[change.kind?.type];
      const move = change.kind?.move_path || change.kind?.movePath;
      return `${kind ? `${kind} ` : ''}${change.path}${move ? ` → ${move}` : ''}\n${change.diff}`;
    }).join('\n\n');
    detail = [params.reason, patches].filter(Boolean).join('\n\n');
    decisions = ['accept', 'acceptForSession', 'decline', 'cancel'];
  } else return null;
  // An incomplete command or diff is insufficient context for a decision.
  if (Buffer.byteLength(JSON.stringify(detail)) > 32_000 || !Array.isArray(decisions)) return null;
  const choices = Array.from(new Set(decisions.filter(choice => typeof choice === 'string' && Object.hasOwn(DECISIONS, choice))))
    .map(choice => ({ id: choice, label: DECISIONS[choice] }));
  if (!choices.length) return null;
  const revision = createHash('sha256').update(JSON.stringify([detail, choices])).digest('hex').slice(0, 16);
  return {
    card: { id: `${id}-${revision}`, kind: networkContext ? 'network' : kind, title, detail, choices },
    reply: decision => granted ? { permissions: decision === 'accept' ? granted : {}, scope: 'turn' } : { decision },
  };
}

export function createSessionOperations(client, { workspaces = [] } = {}) {
  const workspaceByPath = new Map();
  for (const input of workspaces) {
    const workspace = typeof input === 'string' ? { path: input } : input;
    const key = pathKey(workspace?.path);
    if (!key || workspaceByPath.has(key)) continue;
    const id = workspace.id ?? `ws-${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
    const name = short(workspace.name || path.win32.basename(workspace.path) || workspace.path, 255);
    workspaceByPath.set(key, { ...workspace, id: identity(id), name });
  }
  const workspaceById = new Map(Array.from(workspaceByPath.values(), workspace => [workspace.id, workspace]));
  const states = new Map();
  const subscribed = new Map();
  const created = new Map();
  const approved = new Map();
  const cursors = new Map();
  const cursorIds = new Map();
  const writes = new Map();
  let epoch = randomUUID();
  let nextCursor = 0;

  function workspaceFor(thread) {
    if (!thread || thread.ephemeral || thread.parentThreadId || thread.attachedToThreadId) return null;
    return workspaceByPath.get(pathKey(thread.cwd)) ?? null;
  }

  function stateFor(id) {
    if (!states.has(id)) states.set(id, { pending: new Map(), items: new Map(), messages: new Map() });
    return states.get(id);
  }

  function requestKey(id, rpcId) {
    return `cdx-${createHash('sha256').update(JSON.stringify([epoch, id, rpcId])).digest('hex').slice(0, 28)}`;
  }

  function closePending(threadId, state, key) {
    const record = state.pending.get(key);
    if (!record) return;
    state.pending.delete(key);
    approved.set(key, threadId);
    if (record.displayId) approved.set(record.displayId, threadId);
    if (approved.size > MAX_CURSORS) approved.delete(approved.keys().next().value);
    record.finish?.(true);
  }

  function onServerRequest({ method, id, params }) {
    const kind = REQUEST_TYPES.get(method);
    const state = states.get(params?.threadId);
    if (!kind || !state || !['number', 'string'].includes(typeof id) || typeof params.turnId !== 'string') return;
    const key = requestKey(params.threadId, id);
    if (state.pending.has(key) || approved.has(key)) return;
    state.pending.set(key, { id: key, rpcId: id, kind, params, questions: kind === 'question' ? questionCard(params) : null });
  }

  function onNotification({ method, params }) {
    const threadId = params?.threadId;
    const state = states.get(threadId);
    if (!state) return;
    if (method === 'serverRequest/resolved') {
      closePending(threadId, state, requestKey(threadId, params.requestId));
    } else if (method === 'thread/archived' || method === 'thread/closed') {
      for (const key of state.pending.keys()) closePending(threadId, state, key);
      states.delete(threadId);
      subscribed.delete(threadId);
      created.delete(threadId);
    } else if (method === 'turn/started') {
      state.messages.clear();
    } else if (method === 'turn/completed') {
      for (const [key, record] of state.pending) {
        if (record.params.turnId === params.turn?.id) closePending(threadId, state, key);
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      const { item } = params;
      if (!item?.id) return;
      if (item.type === 'commandExecution' || item.type === 'fileChange') {
        if (method === 'item/started') state.items.set(item.id, item);
        else state.items.delete(item.id);
        if (state.items.size > 32) state.items.delete(state.items.keys().next().value);
      }
      const message = displayItem(item);
      if (['agentMessage', 'plan'].includes(item.type) || message) {
        state.messages.set(item.id, message || { id: item.id, role: 'assistant', text: '' });
        if (state.messages.size > 24) state.messages.delete(state.messages.keys().next().value);
      }
    } else if (method === 'item/fileChange/patchUpdated' && Array.isArray(params.changes)) {
      state.items.set(params.itemId, { changes: params.changes });
    } else if (['item/agentMessage/delta', 'item/plan/delta'].includes(method) && typeof params.delta === 'string' && typeof params.itemId === 'string') {
      const previous = state.messages.get(params.itemId);
      const text = (previous?.text ?? '') + params.delta;
      state.messages.set(params.itemId, { id: params.itemId, role: 'assistant', text: short(text, 24_000) });
      if (state.messages.size > 24) state.messages.delete(state.messages.keys().next().value);
    }
  }

  function onDisconnect() {
    for (const { pending } of states.values()) for (const record of pending.values()) record.finish?.(false);
    states.clear();
    subscribed.clear();
    created.clear();
    approved.clear();
    epoch = randomUUID();
  }

  client.on('serverRequest', onServerRequest);
  client.on('notification', onNotification);
  client.on('disconnect', onDisconnect);

  function capabilities() {
    const available = client.connected && workspaceByPath.size > 0;
    const reason = available ? null : workspaceByPath.size ? OFFLINE_REASON : '请在电脑端配置允许手机访问的工作区。';
    return { sessions: { read: available, write: available, reason }, questions: { available, reason }, approvals: { available, reason } };
  }

  async function checkAvailable() {
    if (workspaceByPath.size === 0) throw new OperationError('desktop_session_unavailable', capabilities().sessions.reason);
    await client.connect();
  }

  function requireConnection(connectionEpoch) {
    if (!client.connected || epoch !== connectionEpoch) throw new OperationError('desktop_session_unavailable', OFFLINE_REASON);
  }

  function listParams() {
    return { archived: false, currentAccountOnly: true, useStateDbOnly: true,
      cwd: Array.from(workspaceByPath.values(), workspace => workspace.path), sourceKinds: SOURCES, modelProviders: [] };
  }

  async function requireThread(value, signal) {
    const id = identity(value);
    const result = await client.request('thread/list', { ...listParams(), includedThreadIds: [id], limit: 1 }, { signal });
    let thread = result.data?.find(row => row.id === id);
    if (thread) created.delete(id);
    else if (created.has(id)) {
      // Desktop may not index a new empty thread until it has a turn.
      const current = await client.request('thread/read', { threadId: id, includeTurns: false }, { signal });
      if (current.thread?.id === id) thread = current.thread;
    }
    const workspace = workspaceFor(thread);
    if (!workspace) throw new OperationError('not_found', '此会话已归档或无法访问。');
    return { thread, workspace };
  }

  async function subscribe(thread, signal) {
    if (subscribed.has(thread.id)) return subscribed.get(thread.id);
    stateFor(thread.id);
    const subscription = client.request('thread/resume', { threadId: thread.id, excludeTurns: true }, { signal })
      .then(result => {
        if (result.thread?.id !== thread.id || !workspaceFor(result.thread)) {
          throw new OperationError('not_found', '此会话已归档或无法访问。');
        }
      }).catch(error => {
        if (subscribed.get(thread.id) === subscription) subscribed.delete(thread.id);
        throw error;
      });
    subscribed.set(thread.id, subscription);
    return subscription;
  }

  function describePending(thread) {
    const state = states.get(thread.id);
    const questions = [];
    const approvals = [];
    let desktop = false;
    for (const record of state?.pending.values() ?? []) {
      if (record.questions) questions.push({ callId: record.id, state: 'open', questions: record.questions });
      else {
        const card = approvalDetails(record, state.items.get(record.params.itemId))?.card;
        if (card) {
          record.displayId = card.id;
          approvals.push(card);
        }
        else desktop = true;
      }
    }
    if (approvals.length) return { status: 'waiting_for_approval', pendingApprovals: approvals.slice(0, 12), pendingQuestions: questions.slice(0, 12) };
    if (desktop) return { status: 'waiting_for_desktop', waitingReason: '请在 Codex 桌面处理此请求。', pendingQuestions: [] };
    if (questions.length) return { status: 'waiting_for_input', pendingApprovals: [], pendingQuestions: questions.slice(0, 12) };
    const flags = thread.status?.activeFlags ?? [];
    const status = flags.includes('waitingOnApproval') ? 'waiting_for_approval'
      : flags.includes('waitingOnUserInput') ? 'waiting_for_desktop'
        : thread.status?.type === 'active' ? 'running' : thread.status?.type === 'systemError' ? 'failed' : 'idle';
    return { status, pendingApprovals: status === 'waiting_for_approval' || status === 'waiting_for_desktop' ? undefined : [], pendingQuestions: [] };
  }

  function cursorToNumber(threadId, cursor, legacy) {
    if (typeof cursor !== 'string' || !cursor) return undefined;
    const key = JSON.stringify([threadId, cursor, legacy]);
    if (cursorIds.has(key)) return cursorIds.get(key);
    const id = ++nextCursor;
    cursors.set(id, { key, threadId, cursor, legacy });
    cursorIds.set(key, id);
    if (cursors.size > MAX_CURSORS) {
      const oldest = cursors.keys().next().value;
      cursorIds.delete(cursors.get(oldest).key);
      cursors.delete(oldest);
    }
    return id;
  }

  async function legacyHistory(thread, cursor, signal) {
    const response = await client.request('thread/read', { threadId: thread.id, includeTurns: true }, { signal });
    if (response.thread?.id !== thread.id || !workspaceFor(response.thread)) throw new OperationError('not_found', '此会话已归档或无法访问。');
    const messages = (response.thread.turns ?? []).slice().reverse().flatMap(turn => (turn.items ?? []).slice().reverse()
      .map(item => displayItem(item)).filter(Boolean));
    const anchor = cursor == null ? -1 : messages.findIndex(message => message.id === cursor);
    if (cursor != null && anchor < 0) throw new OperationError('invalid_request', '历史页已过期，请重新打开会话。');
    const page = messages.slice(anchor + 1, anchor + 1 + PAGE_SIZE);
    const beforeSeq = anchor + 1 + PAGE_SIZE < messages.length ? cursorToNumber(thread.id, page.at(-1)?.id, true) : undefined;
    return { messages: page.reverse(), beforeSeq, hasMore: beforeSeq !== undefined };
  }

  async function history(thread, beforeSeq, signal) {
    const previous = beforeSeq == null ? undefined : cursors.get(beforeSeq);
    if (beforeSeq != null && previous?.threadId !== thread.id) {
      throw new OperationError('invalid_request', '历史页已过期，请重新打开会话。');
    }
    let cursor = previous?.cursor;
    if (previous?.legacy ?? thread.historyMode === 'legacy') return legacyHistory(thread, cursor, signal);
    let messages = [];
    for (let page = 0; page < 4 && !messages.length; page++) {
      let response;
      try {
        response = await client.request('thread/items/list', { threadId: thread.id, sortDirection: 'desc', limit: PAGE_SIZE, cursor }, { signal });
      } catch (error) {
        if (!cursor && (thread.historyMode == null || created.has(thread.id)) && error.code === 'app_server_rejected') {
          return legacyHistory(thread, null, signal);
        }
        throw error;
      }
      messages = (response.data ?? []).map(row => displayItem(row.item, row.startedAtMs)).filter(Boolean).reverse();
      cursor = response.nextCursor;
      if (!cursor) break;
    }
    const older = cursorToNumber(thread.id, cursor, false);
    return { messages, beforeSeq: older, hasMore: older !== undefined };
  }

  async function queueItems(thread, signal) {
    try {
      const result = await client.request('thread/queue/list', { threadId: thread.id, limit: 10 }, { signal });
      return (result.data ?? []).map(entry => ({ id: entry.clientUserMessageId || entry.id,
        role: 'user', text: boundedMessageText(short(textParts(entry.input), 4000)), queued: true })).filter(item => item.text);
    } catch (error) {
      if (error.code !== 'app_server_rejected') throw error;
      return [];
    }
  }

  async function sendPrompt(thread, text, clientUserMessageId, signal) {
    const input = [{ type: 'text', text, text_elements: [] }];
    try {
      const response = await client.request('thread/queue/add', { threadId: thread.id, clientUserMessageId, input }, { signal });
      if (response.queuedSubmission?.clientUserMessageId !== clientUserMessageId) throw writeUncertain();
    } catch (error) {
      if (error.rpcCode !== -32601) throw error;
      if (thread.status?.type === 'active') throw new OperationError('session/agent-busy', '当前 Codex 版本不支持远程排队，请等本轮完成。');
      const response = await client.request('turn/start', { threadId: thread.id, clientUserMessageId, input }, { signal });
      if (!response.turn?.id) throw writeUncertain();
    }
  }

  function cachedWrite(operation, args, requestId, action) {
    if (requestId == null) return action(randomUUID());
    const clientUserMessageId = createHash('sha256').update(JSON.stringify([operation, requestId])).digest('hex');
    const fingerprint = JSON.stringify(args);
    const previous = writes.get(clientUserMessageId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new OperationError('invalid_request', '请求编号已用于另一项操作。');
      return previous.promise;
    }
    if (writes.size >= MAX_WRITES) {
      const oldestSettled = Array.from(writes).find(([, record]) => record.settled);
      if (oldestSettled) writes.delete(oldestSettled[0]);
    }
    const record = { fingerprint, settled: false };
    record.promise = action(clientUserMessageId).catch(error => {
      if (error.code !== 'unknown_mutation') writes.delete(clientUserMessageId);
      throw error;
    }).finally(() => { record.settled = true; });
    writes.set(clientUserMessageId, record);
    return record.promise;
  }

  async function writeRequest(action) {
    try {
      return await action();
    } catch (error) {
      if (error.code === 'app_server_rejected' || error instanceof OperationError) throw error;
      throw writeUncertain();
    }
  }

  async function resolveApproval(thread, args, signal) {
    const id = identity(args.approvalId);
    const state = states.get(thread.id);
    const record = Array.from(state?.pending.values() ?? []).find(entry => entry.displayId === id);
    if (!record) {
      if (approved.get(id) === thread.id) return { id, status: 'resolved' };
      throw new OperationError('approval_not_pending', '此审批已关闭，请同步会话。');
    }
    const approval = approvalDetails(record, state.items.get(record.params.itemId));
    if (!approval) throw new OperationError('desktop_input_required', '请在 Codex 桌面处理此审批。');
    const { card } = approval;
    if (card.id !== id) throw new OperationError('approval_not_pending', '审批内容已更新，请同步会话后重新查看。');
    if (!card.choices.some(choice => choice.id === args.decision)) throw new OperationError('invalid_request', '此审批不支持所选操作。');
    if (record.sending) return { id, status: 'pending' };
    return { id, status: await sendDecision(record, approval.reply(args.decision), signal) ? 'resolved' : 'pending' };
  }

  async function sendDecision(record, reply, signal) {
    signal?.throwIfAborted();
    let timer;
    const settled = new Promise(resolve => {
      record.finish = resolve;
      timer = setTimeout(() => resolve(false), 600);
    });
    record.sending = true;
    try {
      await writeRequest(() => client.respond(record.rpcId, reply));
      return await settled;
    } finally {
      clearTimeout(timer);
      record.finish = undefined;
    }
  }

  async function dispatch(operation, args = {}, { requestId, signal } = {}) {
    if (operation === 'system.capabilities') return capabilities();
    if (!['workspaces.list', 'sessions.list', 'sessions.get', 'sessions.reply', 'sessions.create', 'sessions.answer', 'sessions.resolveApproval'].includes(operation)) {
      throw new OperationError('unknown_operation', '不支持此操作。');
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new OperationError('invalid_request', '请求参数无效。');
    await checkAvailable();
    const connectionEpoch = epoch;
    switch (operation) {
      case 'workspaces.list':
        return Array.from(workspaceByPath.values(), ({ id, name }) => ({ id, name }));
      case 'sessions.list': {
        const all = new Map(created);
        let cursor;
        for (let page = 0; page < 2; page++) {
          const response = await client.request('thread/list', { ...listParams(), sortKey: 'updated_at', limit: 100, cursor }, { signal });
          for (const thread of response.data ?? []) {
            created.delete(thread.id);
            all.set(thread.id, thread);
          }
          cursor = response.nextCursor;
          if (!cursor) break;
        }
        requireConnection(connectionEpoch);
        return Array.from(all.values()).filter(workspaceFor).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
          .slice(0, MAX_LIST).map(thread => summarize(thread, workspaceFor(thread), describePending(thread).status));
      }
      case 'sessions.create': {
        const workspace = workspaceById.get(identity(args.workspaceId));
        if (!workspace) throw new OperationError('not_found', '此工作区未开放远程访问。');
        const text = args.prompt == null || args.prompt === '' ? null : promptText(args.prompt);
        return cachedWrite(operation, args, requestId, async clientUserMessageId => {
          const response = await writeRequest(() => client.request('thread/start', { cwd: workspace.path }, { signal }));
          if (epoch !== connectionEpoch || !client.connected) throw writeUncertain();
          const thread = response.thread;
          if (!thread?.id || workspaceFor(thread)?.id !== workspace.id) throw writeUncertain();
          created.set(thread.id, thread);
          stateFor(thread.id);
          subscribed.set(thread.id, Promise.resolve());
          if (text) {
            try {
              await sendPrompt(thread, text, clientUserMessageId, signal);
            } catch {
              throw writeUncertain();
            }
          }
          return { id: thread.id };
        });
      }
      default:
        break;
    }
    const { thread, workspace } = await requireThread(args.sessionId, signal);
    requireConnection(connectionEpoch);
    await subscribe(thread, signal);
    requireConnection(connectionEpoch);
    if (operation === 'sessions.get') {
      const page = await history(thread, args.beforeSeq, signal);
      const summary = summarize(thread, workspace, describePending(thread).status);
      if (args.beforeSeq != null) return { ...summary, ...page, pendingApprovals: [], pendingQuestions: [] };
      const queued = await queueItems(thread, signal);
      requireConnection(connectionEpoch);
      const messages = new Map(page.messages.map(message => [message.id, message]));
      for (const item of states.get(thread.id)?.messages.values() ?? []) {
        if (item.text) messages.set(item.id, { ...item, text: boundedMessageText(item.text) });
      }
      for (const item of queued) if (!messages.has(item.id)) messages.set(item.id, item);
      return { ...summary, ...page, messages: Array.from(messages.values()), ...describePending(thread) };
    }
    if (operation === 'sessions.reply') {
      const text = promptText(args.prompt);
      return cachedWrite(operation, args, requestId, async clientUserMessageId => {
        await writeRequest(() => sendPrompt(thread, text, clientUserMessageId, signal));
        return { id: thread.id };
      });
    }
    if (operation === 'sessions.resolveApproval') return resolveApproval(thread, args, signal);
    const callId = identity(args.callId);
    const record = states.get(thread.id)?.pending.get(callId);
    if (!record || record.sending) throw new OperationError('question_closed', '此提问已关闭，请同步会话。');
    if (!record.questions) throw new OperationError('desktop_input_required', '请在 Codex 桌面回答此提问。');
    const answer = questionResult(record.questions, args.answers);
    if (!await sendDecision(record, answer, signal)) throw writeUncertain();
    return { id: thread.id, callId };
  }

  return { dispatch, capabilities, available: () => capabilities().sessions.read, close() {
    client.off('serverRequest', onServerRequest);
    client.off('notification', onNotification);
    client.off('disconnect', onDisconnect);
    onDisconnect();
  } };
}
