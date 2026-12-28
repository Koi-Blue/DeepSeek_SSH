import WebSocket from '../vendor/ws/index.js';
import { open, seal } from './box.mjs';
import { OperationError } from './operation-error.mjs';
import { validDeviceId } from './desktop-binding.mjs';

const FRAME_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_ACTIVE_REQUESTS = 16;
const HEARTBEAT_MS = 8_000;
const MAX_INACTIVITY_MS = 32_000;

export function connectRelay(configuration, operations, onState, onPresence, Socket = WebSocket) {
  const pending = new Map();

  async function handleRequest(request) {
    try {
      const command = open(configuration.contentKey, 'request', request.id, request.box);
      if (!command || typeof command !== 'object' || Array.isArray(command) || typeof command.op !== 'string'
          || (command.args !== undefined && (!command.args || typeof command.args !== 'object' || Array.isArray(command.args)))) {
        throw new OperationError('invalid_request', '请求格式无效。');
      }
      const data = await operations.call({
        id: request.id, op: command.op, args: command.args,
      });
      return { ok: true, data };
    } catch (error) {
      if (error instanceof OperationError) return { ok: false, code: error.code, error: error.message };
      const messages = {
        'session/not-found': '会话不存在。',
        'session/agent-busy': 'DSH 当前无法接受消息，请检查桌面会话。',
        'session/migration-required': '请先在桌面端打开此会话以完成迁移。',
        'session/writer-held': '会话正在另一个 DSH 实例中打开。',
      };
      return { ok: false, error: messages[error?.code] || '无法完成请求，请检查桌面 DSH 或两端加密密钥。' };
    }
  }

  async function onMessage(request, respond) {
    if (request?.type === 'pc.approval') {
      const { requestId, deviceName, code, expiresAt } = request;
      if (requestId === '') onPresence(null, request.type);
      else if (validDeviceId(requestId) && typeof deviceName === 'string' && deviceName.length <= 120
          && typeof code === 'string' && /^\d{6}$/.test(code) && Number.isFinite(Date.parse(expiresAt))) {
        onPresence({ requestId, deviceName, code, expiresAt }, request.type);
      }
      return;
    }
    if (['phone.presence', 'pc.presence'].includes(request?.type) && typeof request.linked === 'boolean'
        && typeof request.online === 'boolean') {
      const peer = { linked: request.linked, online: request.linked && request.online };
      if (request.type === 'pc.presence' && peer.linked && validDeviceId(request.pcId)) {
        peer.pcId = request.pcId;
        if (typeof request.deviceName === 'string') peer.deviceName = request.deviceName.slice(0, 120);
      } else if (request.type === 'phone.presence' && Number.isFinite(Date.parse(request.allowUntil))) {
        peer.allowUntil = request.allowUntil;
      }
      onPresence(peer, request.type);
      return;
    }
    if (request?.type !== 'request' || typeof request.id !== 'string' || typeof request.phoneId !== 'string'
        || !FRAME_ID.test(request.id) || !FRAME_ID.test(request.phoneId)) return;

    const key = JSON.stringify([request.phoneId, request.id]);
    let result = pending.get(key);
    if (result && result.box !== request.box) {
      // A legitimate retry may have a fresh IV. Authenticate it before sharing
      // a pending result, without repeating the DSH side effect.
      try {
        open(configuration.contentKey, 'request', request.id, request.box);
      } catch {
        return;
      }
    }
    if (!result && pending.size < MAX_ACTIVE_REQUESTS) {
      result = { box: request.box, response: handleRequest(request) };
      pending.set(key, result);
      const thisResult = result;
      void result.response.finally(() => {
        if (pending.get(key) === thisResult) pending.delete(key);
      });
    }
    const payload = result ? await result.response : { ok: false, error: '桌面端正忙，请稍后重试。' };
    const box = seal(configuration.contentKey, 'response', request.id, payload);
    respond({ type: 'response', phoneId: request.phoneId, id: request.id, box });
  }

  return connectSocket(configuration, {
    onState, onMessage, token: configuration.desktopToken, maxPayload: 512 * 1024,
    // Keep the channel available for supported reads even if DSH pauses writes.
    status: { type: 'desktop.status', ready: true, pcApproval: true },
  }, Socket).close;
}

export function connectSocket(configuration, { onState, onMessage, token, maxPayload, status }, Socket = WebSocket) {
  let socket;
  let heartbeat;
  let reconnectTimer;
  let stopped = false;
  let retryDelay = 1_000;
  let lastActivity = 0;

  function send(frame, ws = socket) {
    if (stopped || ws !== socket || ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 1024 * 1024) {
      ws.terminate();
      return false;
    }
    ws.send(JSON.stringify(frame), error => {
      if (error && ws.readyState === WebSocket.OPEN) ws.terminate();
    });
    return true;
  }

  function reconnect() {
    if (stopped) return;
    onState('connecting');
    const ws = new Socket(configuration.socketUrl, {
      headers: { authorization: `Bearer ${token}` },
      ca: configuration.ca,
      perMessageDeflate: false,
      maxPayload,
      followRedirects: false,
      handshakeTimeout: 12_000,
    });
    socket = ws;
    let rejected = false;
    ws.on('unexpected-response', (_request, response) => {
      rejected = [401, 403].includes(response.statusCode);
      ws.terminate();
    });
    ws.on('open', () => {
      if (stopped || ws !== socket) return;
      retryDelay = 1_000;
      lastActivity = Date.now();
      onState('online');
      if (status) send(status);
      heartbeat = setInterval(() => {
        if (Date.now() - lastActivity > MAX_INACTIVITY_MS) {
          ws.terminate();
          return;
        }
        ws.ping();
        if (status) send(status);
      }, HEARTBEAT_MS);
      heartbeat.unref();
    });
    ws.on('pong', () => { lastActivity = Date.now(); });
    ws.on('message', async (data, isBinary) => {
      if (isBinary || stopped || ws !== socket) return;
      lastActivity = Date.now();
      try {
        await onMessage(JSON.parse(data.toString('utf8')), frame => send(frame, ws));
      } catch {
        // Ignore malformed frames. An async response belongs only to this socket.
      }
    });
    ws.on('error', () => {
      // The close handler owns reconnection. Never log bearer headers or frames.
    });
    ws.on('close', code => {
      clearInterval(heartbeat);
      if (stopped) return;
      if (!status && (rejected || code === 4403)) {
        onState('expired');
        return;
      }
      if (rejected || code === 4401) {
        onState('rejected');
        return;
      }
      onState('offline');
      reconnectTimer = setTimeout(reconnect, retryDelay + Math.floor(Math.random() * 300));
      reconnectTimer.unref();
      retryDelay = Math.min(retryDelay * 2, 15_000);
    });
  }

  reconnect();
  function close() {
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(reconnectTimer);
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }
  return { send, close };
}
