import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import { WebSocket } from './shared.mjs';

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export class AppServerError extends Error {
  constructor(code, message, rpcCode) {
    super(message);
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

function unavailable() {
  return new AppServerError('desktop_session_unavailable', '无法连接 Codex 桌面正在使用的 App Server。');
}

function webSocketTransport(endpoint, options, receive, disconnected) {
  const socket = new WebSocket(endpoint, {
    maxPayload: MAX_MESSAGE_BYTES,
    followRedirects: false,
    perMessageDeflate: false,
    ...options,
  });
  const ready = new Promise(resolve => socket.once('open', resolve));
  socket.on('message', (data, binary) => {
    if (!binary) receive(data.toString());
  });
  socket.on('error', disconnected);
  socket.once('close', disconnected);
  return {
    ready,
    send: message => new Promise((resolve, reject) => socket.send(message, error => error ? reject(error) : resolve())),
    close: () => socket.terminate(),
  };
}

function openWebSocket(endpoint, token, timeout, receive, disconnected) {
  return webSocketTransport(endpoint, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: timeout },
    receive, disconnected);
}

function openProxy(command, socketPath, receive, disconnected, spawnProxy) {
  const args = ['app-server', 'proxy'];
  if (socketPath) args.push('--sock', socketPath);
  const child = spawnProxy(command, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  // The proxy only relays bytes. The App Server socket expects a WebSocket upgrade on those pipes.
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.on('error', disconnected);
  child.once('exit', disconnected);
  const transport = webSocketTransport('ws://localhost/rpc', { createConnection: () => stream }, receive, disconnected);
  return {
    ...transport,
    close() {
      transport.close();
      child.kill();
    },
  };
}

export function createAppServerClient({ endpoint, token, codexCommand = 'codex', socketPath, timeout = 5_000,
  openTransport = endpoint ? openWebSocket : openProxy, spawnProxy = spawn } = {}) {
  if (endpoint) {
    const address = new URL(endpoint);
    if (!['ws:', 'wss:'].includes(address.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(address.hostname)
      || address.username || address.password || address.hash || address.search) {
      throw new AppServerError('invalid_configuration', 'Codex App Server 必须使用本机 WebSocket 地址。');
    }
    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) {
      throw new AppServerError('invalid_configuration', '连接 Codex App Server 需要有效的 Bearer 令牌。');
    }
    if (address.hostname === 'localhost') address.hostname = '127.0.0.1';
    endpoint = address.href;
  }

  const events = new EventEmitter();
  let connection;
  let requestId = 0;

  function disconnect(current) {
    if (connection !== current) return;
    connection = undefined;
    current.rejectReady(unavailable());
    for (const request of current.pending.values()) request.reject(unavailable());
    current.pending.clear();
    current.transport?.close();
    events.emit('disconnect');
  }

  function receive(current, text) {
    if (connection !== current) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      disconnect(current);
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) events.emit('serverRequest', message);
      else events.emit('notification', message);
      return;
    }
    const request = current.pending.get(message.id);
    if (!request) return;
    if (message.error) {
      request.reject(new AppServerError('app_server_rejected', 'Codex App Server 拒绝了请求。', message.error.code));
    } else if (Object.hasOwn(message, 'result')) {
      request.resolve(message.result);
    } else {
      request.reject(unavailable());
    }
  }

  function requestOn(current, method, params, signal) {
    signal?.throwIfAborted();
    const id = `cdx:${++requestId}`;
    return new Promise((resolve, reject) => {
      function finish(callback, value) {
        if (!current.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        callback(value);
      }

      const aborted = () => finish(reject, signal.reason);
      const timer = setTimeout(() => finish(reject,
        new AppServerError('app_server_timeout', 'Codex App Server 响应超时。')), timeout);
      current.pending.set(id, { resolve: value => finish(resolve, value), reject: error => finish(reject, error) });
      signal?.addEventListener('abort', aborted, { once: true });
      current.transport.send(JSON.stringify({ id, method, params })).catch(() => disconnect(current));
    });
  }

  function connect() {
    if (connection) return connection.ready;
    const current = { ready: undefined, pending: new Map(), initialized: false };
    connection = current;
    const lost = new Promise((_, reject) => { current.rejectReady = reject; });
    current.ready = (async () => {
      const timer = setTimeout(() => disconnect(current), timeout);
      try {
        const frame = text => receive(current, text);
        const dropped = () => disconnect(current);
        current.transport = endpoint ? openTransport(endpoint, token, timeout, frame, dropped)
          : openTransport(codexCommand, socketPath, frame, dropped, spawnProxy);
        await Promise.race([current.transport.ready, lost]);
        const info = await requestOn(current, 'initialize', {
          clientInfo: { name: 'cdx_remote', title: 'CDX Remote', version: '0.1.0' },
          capabilities: { experimentalApi: true, requiredHumanApproval: true },
        });
        await Promise.race([current.transport.send(JSON.stringify({ method: 'initialized' })), lost]);
        current.initialized = true;
        return info;
      } catch (error) {
        disconnect(current);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    })();
    // Also attach a handler before any synchronous transport failure can reject it.
    lost.catch(() => {});
    return current.ready;
  }

  return {
    connect,
    close() { if (connection) disconnect(connection); },
    get connected() { return connection?.initialized === true; },
    on: events.on.bind(events),
    off: events.off.bind(events),
    async request(method, params = {}, { signal } = {}) {
      const current = connection;
      if (!current?.initialized) throw unavailable();
      return requestOn(current, method, params, signal);
    },
    async respond(id, result) {
      const current = connection;
      if (!current?.initialized) throw unavailable();
      try {
        await current.transport.send(JSON.stringify({ id, result }));
      } catch {
        disconnect(current);
        throw unavailable();
      }
    },
  };
}
