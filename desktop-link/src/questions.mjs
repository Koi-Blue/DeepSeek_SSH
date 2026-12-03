import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { displayApproval, questionApproval, toolApproval } from './approvals.mjs';
import { OperationError } from './operation-error.mjs';

const QUESTION_EVENT = 'user-questions/request';
const APPROVAL_EVENT = 'approval/request';
const MAX_PAYLOAD = 24 * 1024;
const MAX_CUSTOM = 4_000;
const MAX_CALLS = 12;
const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const isText = (value, limit) => typeof value === 'string' && value.length <= limit && value.isWellFormed();
const itemsOf = value => Array.isArray(value) ? value : [];
const QUESTION_API_UNAVAILABLE = '当前 DSH 的提问接口不可用，请在电脑上回答。';
const QUESTION_STREAM_UNAVAILABLE = '暂未连接 DSH 的提问事件，请在电脑上回答。';
const QUESTION_PROJECTION_UNAVAILABLE = '暂时无法读取 DSH 的问题状态，请在电脑上回答。';
const APPROVAL_UNAVAILABLE = '当前 DSH 的审批接口暂不可用，请在电脑上处理。';

function closedApproval() {
  return new OperationError('approval_not_pending', '该审批已处理或已失效，请刷新会话。');
}

function invalidAnswer() {
  return new OperationError('invalid_answer', '答案与当前问题不匹配，请检查所选选项或文本。');
}

function closedQuestion() {
  return new OperationError('question_closed', '此问题已结束或已在另一台设备上处理，请刷新会话。');
}

function desktopOnly(reason) {
  return new OperationError('desktop_input_required', reason ?? '该请求须在桌面 DSH 中处理。');
}

function waitingForDesktop(reason) {
  return { status: 'waiting_for_desktop', pendingQuestions: [], ...(reason && { reason }) };
}

function boundedQuestions(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 16) return null;
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!item || item.intent != null || !isId(item.id) || seen.has(item.id)
        || !isText(item.question, 8_000) || !item.question.trim()
        || (item.header !== undefined && !isText(item.header, 300))
        || (item.detail !== undefined && !isText(item.detail, 16_000))
        || (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean')
        || (item.options !== undefined && (!Array.isArray(item.options) || item.options.length > 30))) return null;
    seen.add(item.id);
    const questions = {
      id: item.id, question: item.question, header: item.header, detail: item.detail, multiSelect: item.multiSelect,
    };
    if (item.options !== undefined) {
      const labels = new Set();
      questions.options = [];
      for (const option of item.options) {
        if (!option || !isText(option.label, 500) || !option.label.trim() || labels.has(option.label)
            || (option.description !== undefined && !isText(option.description, 4_000))) return null;
        labels.add(option.label);
        questions.options.push({ label: option.label, description: option.description });
      }
    }
    result.push(questions);
  }
  return Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_PAYLOAD ? result : null;
}

export function validateAnswers(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw invalidAnswer();
  const questionById = new Map(questions.map(question => [question.id, question]));
  const validated = [];
  for (const item of answers) {
    const question = questionById.get(item?.id);
    if (!question || !Array.isArray(item.selected)
        || (item.custom !== undefined && !isText(item.custom, MAX_CUSTOM))) throw invalidAnswer();
    const labels = new Set(question.options?.map(option => option.label));
    const custom = item.custom?.trim();
    if (item.selected.length > labels.size || new Set(item.selected).size !== item.selected.length
        || item.selected.some(value => !labels.has(value))
        || (!question.multiSelect && item.selected.length + Number(Boolean(custom)) > 1)) throw invalidAnswer();
    questionById.delete(question.id);
    validated.push({ id: question.id, selected: [...item.selected], ...(custom && { custom }) });
  }
  const data = { answers: validated };
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_PAYLOAD) throw invalidAnswer();
  return data;
}

function repliedIds(inbox) {
  const queued = [...itemsOf(inbox?.['next-step']), ...itemsOf(inbox?.['next-turn'])];
  return new Set(queued.filter(message => message?.source?.kind === 'user-question-reply')
    .map(message => message.source.callId));
}

export function createQuestionBridge(ctx) {
  const lifetime = new AbortController();
  const active = new Map();
  let clientId;
  let streamGateway;
  let streamConnection;
  let streamPeer;
  let sharedFetch;
  let faultedResultRoute;
  let faultedContinuation;
  const inFlight = new Set();
  const approvalsInFlight = new Set();
  const submittedOpen = new Set();

  function sessionMethodsAvailable(controller = ctx.sessionController) {
    return typeof controller?.state === 'function' && typeof controller.projections === 'function';
  }

  function continuationAvailable(controller = ctx.sessionController, service = ctx.userQuestions) {
    return typeof controller?.resolveAgent === 'function' && typeof service?.answer === 'function'
      && service !== faultedContinuation;
  }

  function liveReason() {
    const gateway = ctx.typertGateway;
    const connection = ctx.connection;
    if (typeof gateway?.wireStream?.open !== 'function' || !connection?.browserPeer
        || typeof connection.createSharedFetchHandler !== 'function' || connection === faultedResultRoute
        || !sessionMethodsAvailable()) return QUESTION_API_UNAVAILABLE;
    if (gateway !== streamGateway || connection !== streamConnection || connection.browserPeer !== streamPeer || !clientId) {
      return QUESTION_STREAM_UNAVAILABLE;
    }
    return sharedFetch ? null : QUESTION_API_UNAVAILABLE;
  }

  function capability() {
    const reason = liveReason() ?? (continuationAvailable() ? null : QUESTION_API_UNAVAILABLE);
    return { available: reason === null, reason };
  }

  function approvalCapability() {
    return liveReason() ? { available: false, reason: APPROVAL_UNAVAILABLE } : { available: true };
  }

  function remember(key) {
    submittedOpen.add(key);
    if (submittedOpen.size > 256) submittedOpen.delete(submittedOpen.values().next().value);
  }

  function sameAnswers(left, right) {
    return Array.isArray(left) && left.length === right.length && right.every(item => {
      const accepted = left.find(entry => entry?.id === item.id);
      return accepted?.custom === item.custom && accepted?.selected?.length === item.selected.length
        && item.selected.every(label => accepted.selected.includes(label));
    });
  }

  function refresh(frame) {
    if (frame?.type === 'ready') {
      if (!isId(frame.clientId)) throw new Error('Unsupported question stream handshake');
      clientId = frame.clientId;
    } else if (frame.type === 'cancel') {
      active.delete(frame.eventId);
    } else if (frame.type === 'waterfall' && (frame.event === QUESTION_EVENT || frame.event === APPROVAL_EVENT)) {
      if (!isId(frame.eventId) || !isId(String(frame.agentId ?? ''))) throw new Error('Unsupported question event');
      const sessionId = String(frame.agentId);
      const timedCallId = frame.request?.wait?.callId;
      const callId = isId(timedCallId) ? timedCallId : frame.eventId;
      const questions = frame.event === QUESTION_EVENT ? boundedQuestions(frame.request?.questions) : null;
      active.set(frame.eventId, {
        eventId: frame.eventId, sessionId, event: frame.event,
        hasApprovalIntent: itemsOf(frame.request?.questions).some(question => question?.intent?.kind === 'approval'),
        callId,
        timed: isId(timedCallId),
        questions,
        approval: frame.event === APPROVAL_EVENT ? toolApproval(sessionId, frame.eventId, frame.request)
          : questionApproval(sessionId, callId, frame.request?.questions),
      });
    }
  }

  async function observe() {
    while (!lifetime.signal.aborted) {
      const gateway = ctx.typertGateway;
      const connection = ctx.connection;
      const peer = connection?.browserPeer;
      const attempt = new AbortController();
      let watchdog;
      try {
        if (peer && typeof gateway?.wireStream?.open === 'function') {
          streamGateway = gateway;
          streamConnection = connection;
          streamPeer = peer;
          try {
            const handler = connection.createSharedFetchHandler?.('/api');
            if (typeof handler?.fetch === 'function') sharedFetch = handler.fetch.bind(handler);
          } catch { /* Continue to observe pending input for the desktop fallback. */ }
          const deadline = Date.now() + 5_000;
          watchdog = setInterval(() => {
            if (ctx.typertGateway !== gateway || ctx.connection?.browserPeer !== peer
                || (!clientId && Date.now() >= deadline)) attempt.abort();
          }, 1_000);
          watchdog.unref();
          const signal = AbortSignal.any([lifetime.signal, attempt.signal]);
          const stream = await gateway.wireStream.open('$events', { args: {} }, (async function* () {})(), peer, signal);
          for await (const frame of stream) {
            if (signal.aborted) break;
            refresh(frame);
          }
        }
      } catch {
        // The DSH event source can change during plugin reload.
      } finally {
        clearInterval(watchdog);
        attempt.abort();
        active.clear();
        clientId = undefined;
        streamGateway = undefined;
        streamConnection = undefined;
        streamPeer = undefined;
        sharedFetch = undefined;
      }
      if (!lifetime.signal.aborted) {
        await sleep(1_000, undefined, { signal: lifetime.signal, ref: false }).catch(() => {});
      }
    }
  }

  function waiting(sessionId, state, values, projectionAvailable = true) {
    const requests = [...active.values()].filter(row => row.sessionId === sessionId);
    const pending = itemsOf(state?.pendingInput);
    if (pending.includes('approval') || requests.some(row => row.hasApprovalIntent || row.event === APPROVAL_EVENT)) {
      return { status: 'waiting_for_approval', pendingQuestions: [] };
    }
    if (pending.includes('other') || requests.some(row => !row.questions)) {
      return waitingForDesktop();
    }
    const inbox = repliedIds(values?.inbox);
    const continued = itemsOf(values?.userQuestions?.active)
      .filter(entry => entry?.state === 'continued' && !inbox.has(entry.callId));
    const reason = liveReason() ?? (!projectionAvailable ? QUESTION_PROJECTION_UNAVAILABLE : null);
    if (reason && (requests.length || pending.includes('question') || continued.length)) {
      return waitingForDesktop(reason);
    }
    const rows = new Map();
    for (const entry of continued) {
      if (!continuationAvailable() || !isId(entry.callId)) return waitingForDesktop(QUESTION_API_UNAVAILABLE);
      const questions = boundedQuestions(entry.questions);
      if (questions) rows.set(entry.callId, { callId: entry.callId, state: 'continued', questions });
      else return waitingForDesktop();
    }
    for (const row of requests) {
      if (submittedOpen.has(sessionId + '\0' + row.callId)) continue;
      rows.set(row.callId, { callId: row.callId, state: 'open', questions: row.questions, eventId: row.eventId });
    }
    const pendingQuestions = [];
    let bytes = 0;
    for (const row of rows.values()) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > MAX_PAYLOAD * 2 || pendingQuestions.length >= MAX_CALLS) break;
      pendingQuestions.push(row);
    }
    if (pendingQuestions.length) return { status: 'waiting', pendingQuestions };
    if (pending.includes('question')) return waitingForDesktop();
    return { pendingQuestions };
  }

  function approvalRequests(sessionId, values) {
    const rows = new Map();
    const replied = repliedIds(values?.inbox);
    if (continuationAvailable()) {
      for (const entry of itemsOf(values?.userQuestions?.active)) {
        if (entry?.state !== 'continued' || !isId(entry.callId) || replied.has(entry.callId)) continue;
        const approval = questionApproval(sessionId, entry.callId, entry.questions);
        if (approval) rows.set(approval.id, { approval, callId: entry.callId, timed: true });
      }
    }
    for (const row of active.values()) {
      if (row.sessionId === sessionId && row.approval && !replied.has(row.callId) && !rows.has(row.approval.id)) {
        rows.set(row.approval.id, row);
      }
    }
    return rows;
  }

  function list(sessionId, state, values, projectionAvailable = true, records = []) {
    const { status, pendingQuestions, reason } = waiting(sessionId, state, values, projectionAvailable);
    const fallback = { status, pendingQuestions: pendingQuestions.map(({ eventId, ...row }) => row), ...(reason && { reason }) };
    if (!liveReason() && projectionAvailable) {
      const pendingApprovals = [];
      let bytes = 0;
      for (const { approval } of approvalRequests(sessionId, values).values()) {
        const display = displayApproval(approval, records);
        if (!display) return fallback;
        bytes += Buffer.byteLength(JSON.stringify(display));
        if (bytes > MAX_PAYLOAD * 4 || pendingApprovals.length >= MAX_CALLS) return fallback;
        pendingApprovals.push(display);
      }
      if (pendingApprovals.length) return { status: 'waiting_for_approval', pendingQuestions: [], pendingApprovals };
      // A partial or unavailable view cannot confirm that an earlier approval ended.
      if (status !== 'waiting_for_approval' && status !== 'waiting_for_desktop') return { ...fallback, pendingApprovals };
    }
    return fallback;
  }

  async function nativeResult(eventId, value, signal, forApproval = false) {
    const unavailable = forApproval ? APPROVAL_UNAVAILABLE : QUESTION_API_UNAVAILABLE;
    const connection = ctx.connection;
    const peer = streamPeer;
    const rpcId = randomUUID();
    let response;
    try {
      // Event identity belongs to this owner's native stream, never the phone.
      response = await sharedFetch(new Request('http://dsh.internal/api/$events/result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request', rpcId, method: '$events/result',
          payload: { args: { clientId, eventId, outcome: { kind: 'result', value } } },
        }),
        signal,
      }), peer);
    } catch {
      if (forApproval) throw new OperationError('unknown_mutation', '未能确认 DSH 是否处理了审批，请刷新会话。');
      signal.throwIfAborted();
      faultedResultRoute = connection;
      throw desktopOnly(unavailable);
    }
    if ([401, 403, 404, 405, 501].includes(response?.status) || typeof response?.json !== 'function') {
      faultedResultRoute = connection;
      throw desktopOnly(unavailable);
    }
    if (!response.ok) {
      if (forApproval) throw new OperationError('unknown_mutation', '未能确认 DSH 是否处理了审批，请刷新会话。');
      return false;
    }
    const reply = await response.json().catch(() => null);
    if (typeof reply?.result?.ok !== 'boolean') {
      faultedResultRoute = connection;
      if (forApproval) throw new OperationError('unknown_mutation', '未能确认 DSH 是否处理了审批，请刷新会话。');
      throw desktopOnly(unavailable);
    }
    return reply.result.ok;
  }

  async function approvalSnapshot(sessionId, signal) {
    if (liveReason()) throw desktopOnly(APPROVAL_UNAVAILABLE);
    const controller = ctx.sessionController;
    try {
      const [state, projection] = await Promise.all([
        controller.state({ sessionId }, signal), controller.projections({ sessionId }, signal),
      ]);
      signal.throwIfAborted();
      if (!Array.isArray(state?.pendingInput) || !projection?.values || ctx.sessionController !== controller || liveReason()) {
        throw new Error();
      }
      return { state, values: projection.values, controller };
    } catch {
      signal.throwIfAborted();
      throw desktopOnly(APPROVAL_UNAVAILABLE);
    }
  }

  async function resolveApproval(sessionId, approvalId, decision, records, signal) {
    if (!isId(approvalId) || !isId(decision)) {
      throw new OperationError('invalid_request', '审批请求或审批选项无效。');
    }
    const snapshot = await approvalSnapshot(sessionId, signal);
    const row = approvalRequests(sessionId, snapshot.values).get(approvalId);
    if (!row) throw closedApproval();
    if (!displayApproval(row.approval, records)) throw desktopOnly(APPROVAL_UNAVAILABLE);
    const choice = row.approval.choices.find(option => option.id === decision);
    if (!choice) throw new OperationError('invalid_request', '审批选项已失效，请刷新会话。');
    const receipt = { id: approvalId, status: 'pending' };
    if (approvalsInFlight.has(approvalId)) return receipt;
    approvalsInFlight.add(approvalId);
    try {
      if (row.eventId) {
        if (liveReason()) throw desktopOnly(APPROVAL_UNAVAILABLE);
        if (active.get(row.eventId) !== row || !await nativeResult(row.eventId, choice.value, signal, true)) throw closedApproval();
        // The owner-gated host RPC either settled this exact delivery or it
        // was already gone. Its acknowledgement cannot identify which won.
        if (active.get(row.eventId) === row) active.delete(row.eventId);
      } else {
        const userQuestions = ctx.userQuestions;
        if (!continuationAvailable(snapshot.controller, userQuestions)) throw desktopOnly(APPROVAL_UNAVAILABLE);
        const resolved = await snapshot.controller.resolveAgent(sessionId).catch(() => null);
        if (!resolved?.agent) throw closedApproval();
        const current = await approvalSnapshot(sessionId, signal);
        const confirmed = approvalRequests(sessionId, current.values).get(approvalId);
        if (!confirmed || confirmed.eventId) throw closedApproval();
        const confirmedChoice = confirmed.approval.choices.find(option => option.id === decision);
        if (!confirmedChoice || confirmedChoice.label !== choice.label) throw closedApproval();
        if (ctx.userQuestions !== userQuestions || current.controller !== snapshot.controller) throw desktopOnly(APPROVAL_UNAVAILABLE);
        try {
          const accepted = await userQuestions.answer(resolved.agent, row.callId, confirmedChoice.value);
          if (accepted === false) throw closedApproval();
          if (accepted !== true) throw new Error();
        } catch (error) {
          if (['approval_not_pending', 'REPLY_QUEUED', 'CALLER_NOT_LIVE', 'DELEGATED_CALLER', 'BAD_ANSWER'].includes(error?.code)) throw closedApproval();
          throw new OperationError('unknown_mutation', '未能确认 DSH 是否处理了审批，请刷新会话。');
        }
      }
      const latest = await approvalSnapshot(sessionId, signal).catch(() => null);
      if (!latest || approvalRequests(sessionId, latest.values).has(approvalId)) return receipt;
      const kind = row.approval.kind === 'tool' ? 'approval' : 'question';
      if (latest.state.pendingInput.includes(kind)) return receipt;
      return { ...receipt, status: 'resolved' };
    } finally {
      approvalsInFlight.delete(approvalId);
    }
  }

  async function answer(sessionId, callId, items, signal) {
    if (!isId(callId)) throw invalidAnswer();
    const unavailable = liveReason();
    if (unavailable) throw desktopOnly(unavailable);
    const controller = ctx.sessionController;
    if (!sessionMethodsAvailable(controller)) throw desktopOnly(QUESTION_API_UNAVAILABLE);
    const key = sessionId + '\0' + callId;
    if (inFlight.has(key)) {
      throw new OperationError('question_already_answered', '这个问题已提交，请刷新会话。');
    }
    inFlight.add(key);
    try {
      async function currentRequest() {
        try {
          const [state, projection] = await Promise.all([
            controller.state({ sessionId }, signal), controller.projections({ sessionId }, signal),
          ]);
          signal.throwIfAborted();
          if (!Array.isArray(state?.pendingInput) || !projection?.values || ctx.sessionController !== controller) {
            throw desktopOnly(QUESTION_PROJECTION_UNAVAILABLE);
          }
          return waiting(sessionId, state, projection.values);
        } catch {
          signal.throwIfAborted();
          throw desktopOnly(QUESTION_PROJECTION_UNAVAILABLE);
        }
      }
      const { status, pendingQuestions, reason } = await currentRequest();
      const row = pendingQuestions.find(item => item.callId === callId);
      if (status === 'waiting_for_approval' || status === 'waiting_for_desktop') throw desktopOnly(reason);
      if (!row && submittedOpen.has(key)) {
        throw new OperationError('question_already_answered', '这个问题已提交，请刷新会话。');
      }
      if (!row) throw closedQuestion();
      const value = validateAnswers(row.questions, items);
      if (row.state === 'continued') {
        const userQuestions = ctx.userQuestions;
        if (!continuationAvailable(controller, userQuestions)) throw desktopOnly(QUESTION_API_UNAVAILABLE);
        let resolved;
        try {
          resolved = await controller.resolveAgent(sessionId);
        } catch {
          signal.throwIfAborted();
          faultedContinuation = userQuestions;
          throw desktopOnly(QUESTION_API_UNAVAILABLE);
        }
        if (!resolved?.agent) throw closedQuestion();
        signal.throwIfAborted();
        const rechecked = await currentRequest();
        if (rechecked.status === 'waiting_for_approval' || rechecked.status === 'waiting_for_desktop') {
          throw desktopOnly(rechecked.reason);
        }
        const current = rechecked.pendingQuestions.find(item => item.callId === callId && item.state === 'continued');
        if (!current) throw closedQuestion();
        if (ctx.userQuestions !== userQuestions || !continuationAvailable(controller, userQuestions)) {
          throw desktopOnly(QUESTION_API_UNAVAILABLE);
        }
        const revalidated = validateAnswers(current.questions, items);
        let accepted;
        try {
          accepted = await userQuestions.answer(resolved.agent, callId, revalidated);
        } catch (error) {
          if (error?.code === 'REPLY_QUEUED') {
            throw new OperationError('question_already_answered', '这个问题已有待处理的答复，请刷新会话。');
          }
          if (error?.code === 'CALLER_NOT_LIVE' || error?.code === 'DELEGATED_CALLER') throw closedQuestion();
          if (error?.code === 'BAD_ANSWER') throw invalidAnswer();
          faultedContinuation = userQuestions;
          throw desktopOnly(QUESTION_API_UNAVAILABLE);
        }
        if (accepted === false) throw closedQuestion();
        if (accepted !== true) {
          faultedContinuation = userQuestions;
          throw desktopOnly(QUESTION_API_UNAVAILABLE);
        }
      } else {
        const unavailable = liveReason();
        if (unavailable) throw desktopOnly(unavailable);
        if (!active.has(row.eventId)) throw closedQuestion();
        if (!await nativeResult(row.eventId, value, signal)) throw closedQuestion();
        active.delete(row.eventId);
        remember(key);
        // Native result acceptance can race a desktop answer. A timed Tool's
        // settled projection identifies the winning batch when available.
        const baseline = await controller.projections({ sessionId }, signal).catch(() => null);
        const previous = itemsOf(baseline?.values?.userQuestions?.settled).find(item => item?.callId === callId);
        if (previous && !sameAnswers(previous.answers, value.answers)) throw closedQuestion();
        if (itemsOf(baseline?.values?.userQuestions?.active).some(item => item?.callId === callId && item.state === 'continued')) {
          throw new OperationError('question_retry', '问题已转入待回复，请刷新后重新提交。');
        }
      }
      return { id: sessionId, callId };
    } finally {
      inFlight.delete(key);
    }
  }

  ctx.effect(() => {
    void observe();
    return () => lifetime.abort();
  });
  return { list, answer, capability, approvalCapability, resolveApproval };
}
