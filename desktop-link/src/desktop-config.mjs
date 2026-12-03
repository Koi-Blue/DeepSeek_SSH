import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

export function defaultConfigPath() {
  return join(process.platform === 'win32' ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local') : homedir(),
    process.platform === 'win32' ? 'DeepSeek_SSH' : '.deepseek-ssh', 'desktop.json');
}

export async function readConfiguration(config) {
  const path = config.configPath || process.env.DSH_REMOTE_CONFIG_PATH || defaultConfigPath();
  if (!isAbsolute(path)) throw new TypeError('桌面配置路径必须为绝对路径。');
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('无法读取桌面连接配置。');
  }
  try {
    const values = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const base = new URL(values.relayUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.hash || base.search || base.pathname !== '/') {
      throw new TypeError('Invalid relay URL');
    }
    if (typeof values.desktopToken !== 'string' || !/^[a-zA-Z0-9._~-]{16,512}$/.test(values.desktopToken)) {
      throw new TypeError('Invalid desktop token');
    }
    const socketUrl = new URL('/v2/socket', base);
    socketUrl.protocol = 'wss:';
    if (values.caPath !== undefined && (typeof values.caPath !== 'string' || !isAbsolute(values.caPath))) {
      throw new TypeError('Invalid CA path');
    }
    const ca = values.caPath ? await readFile(values.caPath) : undefined;
    const bindingPath = join(dirname(path), `${basename(path)}.binding-v2`);
    return { socketUrl, relayUrl: base.origin, ownerToken: values.desktopToken, bindingPath, ca };
  } catch {
    throw new TypeError('桌面连接配置无效，请检查中继地址和设备部署令牌。');
  }
}
