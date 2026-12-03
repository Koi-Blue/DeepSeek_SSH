import WebSocket from '../vendor/ws/index.js';
import { open, seal } from './box.mjs';
import { OperationError } from './operation-error.mjs';

const FRAME_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_ACTIVE_REQUESTS = 16;
const HEARTBEAT_MS = 8_000;
const MAX_INACTIVITY_MS = 32_000;

export function connectRelay(configuration, operations, onState, onPresence, Socket = WebSocket) {
  let socket;
  let heartbeat;
  let reconnectTimer;
  let stopped = false;
  let retryDelay = 1_000;
  let lastActivity = 0;
  const pending = new Map();

  function send(ws, frame) {
    if (stopped || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 1024 * 1024) {
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify(frame), error => {
      if (error && ws.readyState === WebSocket.OPEN) ws.terminate();
    });
  }

  function sendStatus(ws) {
    onState('online');
    // Keep the scoped request channel available during a Host capability
    // failure so the phone can receive the reason and any supported reads.
    send(ws, { type: 'desktop.status', ready: configuration.isReady?.() ?? true });
  }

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

  async function onMessage(ws, data, isBinary) {
    if (isBinary || stopped || ws !== socket) return;
    lastActivity = Date.now();
    let request;
    try {
      request = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (request?.type === 'phone.presence' && typeof request.linked === 'boolean'
        && typeof request.online === 'boolean') {
      onPresence({ linked: request.linked, online: request.linked && request.online });
      return;
    }
    if (request?.type !== 'request' || typeof request.id !== 'string' || typeof request.phoneId !== 'string'
        || !FRAME_ID.test(request.id) || !FRAME_ID.test(request.phoneId)) return;

    const key = request.id;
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
    send(ws, { type: 'response', phoneId: request.phoneId, id: request.id, box });
  }

  function reconnect() {
    if (stopped) return;
    onState('connecting');
    const ws = new Socket(configuration.socketUrl, {
      headers: { authorization: `Bearer ${configuration.desktopToken}` },
      ca: configuration.ca,
      perMessageDeflate: false,
      maxPayload: 512 * 1024,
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
      retryDelay = 1_000;
      lastActivity = Date.now();
      sendStatus(ws);
      heartbeat = setInterval(() => {
        if (Date.now() - lastActivity > MAX_INACTIVITY_MS) {
          ws.terminate();
          return;
        }
        ws.ping();
        sendStatus(ws);
      }, HEARTBEAT_MS);
      heartbeat.unref();
    });
    ws.on('pong', () => { lastActivity = Date.now(); });
    ws.on('message', (data, isBinary) => {
      void onMessage(ws, data, isBinary).catch(() => {});
    });
    ws.on('error', () => {
      // The close handler owns reconnection. Never log bearer headers or frames.
    });
    ws.on('close', code => {
      clearInterval(heartbeat);
      if (stopped) return;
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
  return () => {
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(reconnectTimer);
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  };
}
