import { parseArgs } from 'node:util';
import { stdin, stdout } from 'node:process';
import { bridgePaths, readBridgeConfig } from './config.mjs';
import { lockBridge, readBridgeStatus, recoverBridgeLock, writeBridgeStatus } from './runtime-state.mjs';
import { createAppServerClient } from './app-server.mjs';
import { createSessionOperations } from './sessions.mjs';
import {
  OperationError, clearBinding, connectRelay, forgetRelay, loginRelay, readBinding, saveBinding,
} from './shared.mjs';

const requestErrors = new Set([
  'approval_not_pending', 'desktop_input_required', 'desktop_session_unavailable', 'desktop_write_paused',
  'invalid_request', 'not_found', 'question_already_answered', 'question_closed', 'question_not_pending',
  'session/agent-busy', 'unknown_mutation', 'unknown_operation',
]);

async function passwordFromStdin() {
  if (stdin.isTTY) throw new Error('请使用 CDX.ps1 安全输入连接密码。');
  stdin.setEncoding('utf8');
  let password = '';
  for await (const part of stdin) {
    password += part;
    if (password.length > 700) throw new Error('连接密码无效。');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(password.trim())) throw new Error('连接密码无效。');
  const decoded = Buffer.from(password.trim(), 'base64');
  try {
    return new TextDecoder('utf8', { fatal: true }).decode(decoded);
  } finally {
    decoded.fill(0);
  }
}

async function bridge(paths, config, binding) {
  const client = createAppServerClient(config.appServer);
  const operations = createSessionOperations(client, { workspaces: config.workspaces });
  const state = { pid: process.pid, appServer: 'connecting', relay: 'connecting', phone: 'offline' };
  let halted = false;
  let lastStatus = '';
  let writes = Promise.resolve();
  let stopping;
  const stopped = new Promise(resolve => { stopping = resolve; });
  const status = () => {
    const key = JSON.stringify(state);
    if (key === lastStatus) return;
    lastStatus = key;
    const value = { ...state };
    writes = writes.then(() => writeBridgeStatus(paths, value)).catch(() => {
      process.stderr.write('CDX：无法更新本机桥接状态。\n');
    });
  };
  const stop = () => {
    halted = true;
    stopping();
  };
  const changeHost = value => {
    if (halted) return;
    state.appServer = value;
    status();
  };
  const checkHost = () => {
    if (halted || client.connected) return;
    void client.connect().then(
      () => changeHost('online'),
      () => changeHost('offline'),
    );
  };
  client.on('disconnect', () => changeHost('offline'));
  const closeRelay = connectRelay({
    socketUrl: config.relay.socketUrl,
    desktopToken: binding.token,
    contentKey: binding.contentKey,
    ca: config.relay.ca,
    isReady: () => client.connected,
  }, {
    async call({ id, op, args }) {
      if (!client.connected) throw new OperationError('desktop_session_unavailable', 'Codex 桌面会话服务已断开。');
      const signal = AbortSignal.timeout(12_000);
      try {
        return await operations.dispatch(op, args ?? {}, { signal, requestId: id });
      } catch (error) {
        const code = requestErrors.has(error?.code) ? error.code : 'desktop_session_unavailable';
        const message = requestErrors.has(error?.code) && typeof error.message === 'string'
          ? error.message.slice(0, 500)
          : '无法完成请求，请检查 Codex 桌面会话服务。';
        throw new OperationError(code, message);
      }
    },
  }, next => {
    state.relay = next;
    if (next !== 'online') state.phone = 'offline';
    status();
    if (next === 'rejected') stop();
  }, presence => {
    state.phone = presence.online ? 'online' : presence.linked ? 'offline' : 'unlinked';
    status();
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const reconnect = setInterval(checkHost, 2_000);
  checkHost();
  status();
  try {
    await stopped;
  } finally {
    clearInterval(reconnect);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    closeRelay();
    operations.close();
    client.close();
    await writes;
  }
  if (state.relay === 'rejected') {
    await clearBinding(config.relay);
    throw new Error('CDX 中继授权已撤销，请重新配对。');
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { config: { type: 'string' }, id: { type: 'string' } },
  });
  const [action] = positionals;
  const paths = bridgePaths(values.config);
  if (action === 'status') {
    stdout.write(JSON.stringify(await readBridgeStatus(paths)) + '\n');
    return;
  }
  if (action === 'recover') {
    await recoverBridgeLock(paths);
    return;
  }
  if (!['pair', 'run', 'forget'].includes(action)) {
    throw new Error('用法：CDX.ps1 -Action pair|run|status|forget|recover');
  }
  const config = await readBridgeConfig(paths);
  const release = await lockBridge(paths);
  let binding;
  try {
    if (action === 'pair') {
      binding = await loginRelay(config.relay, { id: values.id, password: await passwordFromStdin() });
      await saveBinding(config.relay, binding);
      stdout.write('CDX 配对已保存。\n');
      return;
    }
    binding = await readBinding(config.relay);
    if (!binding) throw new Error('请先配对 CDX。');
    if (action === 'forget') {
      await forgetRelay(config.relay, binding);
      await clearBinding(config.relay);
      stdout.write('CDX 配对已撤销。\n');
      return;
    }
    await bridge(paths, config, binding);
  } finally {
    binding?.contentKey.fill(0);
    await release();
  }
}

await main().catch(error => {
  const messages = {
    invalid_id: '连接 ID 需为 3 到 64 位英文字母、数字或 . _ -，以字母或数字开头。',
    invalid_password: '连接密码需为 12 到 128 个字符。',
    invalid_credentials: '连接 ID 或密码无效。',
    desktop_already_linked: '此桌面部署令牌已用于另一组连接 ID。',
    rate_limited: '登录过于频繁，请稍后重试。',
    relay_unavailable: '中继当前不可用。',
    local_storage_failed: '无法访问本机受保护的授权存储。',
  };
  const filesystemFailure = typeof error?.code === 'string' && /^[A-Z]/.test(error.code);
  const message = messages[error?.code] ?? (filesystemFailure ? '无法读取或更新 CDX 本机配置。' : error?.message);
  process.stderr.write('CDX：' + (message || '操作失败。') + '\n');
  process.exitCode = 1;
});
