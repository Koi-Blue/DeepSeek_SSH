import { randomUUID } from 'node:crypto';
import { MAX_REQUEST_CHARS, MAX_RESPONSE_CHARS, open, seal } from './box.mjs';
import { BindingError } from './desktop-binding.mjs';
import { OperationError } from './operation-error.mjs';
import { connectSocket } from './relay-connection.mjs';

const READS = new Set(['system.capabilities', 'workspaces.list', 'sessions.list', 'sessions.get']);
const WRITES = new Set(['sessions.create', 'sessions.reply', 'sessions.answer', 'sessions.resolveApproval']);

export function connectPC(configuration, onState, onPresence, Socket) {
  const pending = new Map();
  let online = false;

  function disconnect() {
    online = false;
    onPresence(false);
    for (const request of pending.values()) request.fail('desktop_offline');
  }

  function onMessage(frame) {
    if (frame?.type === 'presence' && typeof frame.online === 'boolean') {
      if (!frame.online) disconnect();
      else {
        online = true;
        onPresence(true);
      }
      return;
    }
    const request = pending.get(frame?.id);
    if (!request) return;
    if (frame.type === 'error') {
      if (frame.error === 'desktop_offline') request.reject(new BindingError('desktop_offline', 409));
      else if (frame.error === 'too_many_pending_requests') request.reject(new BindingError('rate_limited', 429));
      else request.fail('relay_unavailable');
      return;
    }
    if (frame.type !== 'response') return;
    try {
      const response = open(configuration.contentKey, 'response', frame.id, frame.box);
      if (response?.ok === true && Object.hasOwn(response, 'data')) request.resolve(response.data);
      else if (response?.ok === false && typeof response.error === 'string') {
        const code = typeof response.code === 'string' ? response.code : 'operation_failed';
        request.reject(new OperationError(code, response.error));
      } else request.fail('invalid_response');
    } catch {
      request.fail('invalid_response');
    }
  }

  const socket = connectSocket(configuration, {
    token: configuration.token, maxPayload: MAX_RESPONSE_CHARS, onMessage,
    onState(state) {
      if (state !== 'online') disconnect();
      onState(state);
    },
  }, Socket);

  async function call(op, args = {}) {
    if ((!READS.has(op) && !WRITES.has(op)) || !args || typeof args !== 'object' || Array.isArray(args)) {
      throw new BindingError('invalid_input');
    }
    if (!online) throw new BindingError('desktop_offline', 409);
    if (pending.size >= 6) throw new BindingError('rate_limited', 429);
    const id = randomUUID();
    const box = seal(configuration.contentKey, 'request', id, { op, args });
    if (box.length > MAX_REQUEST_CHARS) throw new BindingError('invalid_input', 413);
    const { promise, resolve, reject } = Promise.withResolvers();
    // Never resubmit an unconfirmed write after a disconnect or timeout.
    function fail(code) {
      if (WRITES.has(op)) reject(new OperationError('unknown_mutation', '未收到主机确认，请先刷新会话核对结果。'));
      else reject(new BindingError(code, code === 'request_timeout' ? 504 : 502));
    }
    const timer = setTimeout(() => fail('request_timeout'), 30_000);
    pending.set(id, { resolve, reject, fail });
    try {
      if (!socket.send({ type: 'request', id, box })) throw new BindingError('desktop_offline', 409);
      return await promise;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  return { call, busy: () => pending.size > 0, close() { socket.close(); disconnect(); } };
}
