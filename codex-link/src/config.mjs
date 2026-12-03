import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { readConfiguration } from './shared.mjs';

export function defaultConfigPath() {
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(local, 'DeepSeek_SSH', 'codex', 'bridge.json');
}

export function bridgePaths(path = process.env.CDX_BRIDGE_CONFIG || defaultConfigPath()) {
  if (!isAbsolute(path)) throw new Error('CDX 配置路径必须为绝对路径。');
  return {
    config: path,
    relay: join(dirname(path), 'desktop.json'),
    state: path + '.status.json',
    lock: path + '.lock',
  };
}

async function readObject(path) {
  const data = await readFile(path, 'utf8');
  const value = JSON.parse(data.replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('配置应为 JSON 对象。');
  }
  return value;
}

export async function readBridgeConfig(paths = bridgePaths()) {
  const values = await readObject(paths.config);
  const { appServer, workspaces } = values;
  if (!appServer || typeof appServer !== 'object') throw new Error('请配置 Codex App Server。');
  const { endpoint, tokenFile, socketPath, codexCommand } = appServer;
  if (endpoint !== undefined) {
    const url = new URL(endpoint);
    if (!['ws:', 'wss:'].includes(url.protocol) ||
        !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash) {
      throw new Error('Codex App Server 的 WebSocket 必须绑定本机回环地址。');
    }
    if (typeof tokenFile !== 'string' || !isAbsolute(tokenFile) || socketPath !== undefined) {
      throw new Error('WebSocket 连接需使用本机令牌文件的绝对路径。');
    }
  } else if (typeof socketPath !== 'string' || !isAbsolute(socketPath)) {
    throw new Error('请填写桌面 App Server 控制 socket 的绝对路径，或填写本机 WebSocket。');
  }
  if (codexCommand !== undefined && (typeof codexCommand !== 'string' || !isAbsolute(codexCommand))) {
    throw new Error('自定义 Codex 可执行文件必须为绝对路径。');
  }
  const token = endpoint ? (await readFile(tokenFile, 'utf8')).trim() : undefined;
  if (endpoint && !/^[a-zA-Z0-9._~-]{16,512}$/.test(token ?? '')) {
    throw new Error('Codex App Server 令牌格式无效。');
  }
  if (!Array.isArray(workspaces) || workspaces.length === 0 || workspaces.length > 50) {
    throw new Error('请在 workspaces 中配置 1 到 50 个可接力的本地工作区。');
  }
  const allowedWorkspaces = await Promise.all(workspaces.map(async item => {
    const entry = typeof item === 'string' ? { path: item } : item;
    if (!entry || typeof entry.path !== 'string' || !isAbsolute(entry.path) ||
        (entry.name !== undefined && (typeof entry.name !== 'string' || entry.name.length > 200))) {
      throw new Error('工作区路径必须为绝对路径。');
    }
    const path = await realpath(entry.path);
    if (!(await stat(path)).isDirectory()) throw new Error('工作区路径必须指向目录。');
    return { path, name: entry.name };
  }));
  const relay = await readConfiguration({ configPath: paths.relay });
  if (!relay) throw new Error('请将 CDX 专用的中继配置 desktop.json 放在 bridge.json 同级目录。');
  return { appServer: { endpoint, token, socketPath, codexCommand }, workspaces: allowedWorkspaces, relay };
}
