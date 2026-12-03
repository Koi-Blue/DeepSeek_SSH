import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

async function read(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

export async function readBridgeStatus(paths) {
  const state = await read(paths.state);
  if (!state || !running(state.pid)) return { running: false };
  const { appServer, relay, phone } = state;
  return { running: true, appServer, relay, phone };
}

export async function writeBridgeStatus(paths, value) {
  const temporary = paths.state + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporary, paths.state);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function lockBridge(paths) {
  await mkdir(dirname(paths.lock), { recursive: true, mode: 0o700 });
  const lock = { pid: process.pid, owner: randomUUID() };
  const temporary = paths.lock + '.' + lock.owner;
  try {
    await writeFile(temporary, JSON.stringify(lock), { flag: 'wx', mode: 0o600 });
    try {
      await link(temporary, paths.lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const current = await read(paths.lock);
      if (current && running(current.pid)) {
        throw new Error('已有 CDX 操作正在运行。请先关闭 CDX 桥接，再修改绑定。');
      }
      // Leave stale lock removal to the caller so concurrent starters cannot
      // remove the lock a different process has just acquired.
      if (current) throw new Error('CDX 上次意外退出，请使用 recover 清理过期锁后重试。');
      await link(temporary, paths.lock);
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return async () => {
    if ((await read(paths.lock))?.owner === lock.owner) await rm(paths.lock, { force: true });
  };
}

export async function recoverBridgeLock(paths) {
  if (!(await read(paths.lock))) return;
  const recovery = paths.lock + '.recover';
  await mkdir(recovery);
  try {
    const lock = await read(paths.lock);
    if (!lock) return;
    if (running(lock.pid)) throw new Error('CDX 操作仍在运行。');
    await rm(paths.lock, { force: true });
  } finally {
    await rmdir(recovery);
  }
}
