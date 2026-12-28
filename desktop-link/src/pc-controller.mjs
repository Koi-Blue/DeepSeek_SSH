import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { BindingError, clearBinding, loginRelay, logoutPC, pcAccess, pcAction, readBinding, saveBinding } from './desktop-binding.mjs';
import { configurationPath, relayAddress } from './desktop-config.mjs';
import { connectPC } from './pc-connection.mjs';

// A PC can share its own sessions and control a different host at the same time.
// Only the host binding ever needs a deployment token.
export function createPCController(config, getHostSettings, serialize) {
  let disposed = false;
  let state = 'sign_in';
  let storage;
  let settings;
  let binding;
  let connection;
  let connectionId;
  let online = false;
  let pending;
  let timer;

  function snapshot() {
    return {
      state,
      relayUrl: settings?.relayUrl ?? getHostSettings()?.relayUrl ?? '',
      approval: pending ? { code: pending.code, expiresAt: pending.expiresAt } : null,
      binding: binding ? { id: binding.id, connectionId, online } : null,
    };
  }

  function disconnect() {
    clearTimeout(timer);
    pending?.contentKey.fill(0);
    pending = undefined;
    connection?.close();
    connection = undefined;
    binding?.contentKey.fill(0);
    binding = undefined;
    online = false;
  }

  async function remove(next) {
    disconnect();
    state = next;
    try {
      await clearBinding(storage);
    } catch {
      state = 'local_storage_failed';
    }
  }

  // Pairing, renewal, logout and revocation share the binding's serialization queue.
  // Check ownership again after waiting so an old timer cannot touch a new login.
  function schedule(owner, delay, work) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void serialize(async () => {
        if (disposed || (binding !== owner && pending !== owner)) return;
        await work(owner);
      });
    }, delay);
    timer.unref();
  }

  function useAccess(active, access) {
    if (binding !== active) return;
    if (connection?.busy()) {
      schedule(active, 500, () => useAccess(active, access));
      return;
    }
    connection?.close();
    // Only the refresh credential persists. Replace sockets between operations.
    connection = connectPC({ ...settings, token: access.token, contentKey: active.contentKey }, next => {
      if (active !== binding) return;
      if (next === 'expired') {
        state = 'connecting';
        schedule(active, 1000, renew);
      } else {
        state = next;
        if (next === 'rejected') schedule(active, 0, () => remove('rejected'));
      }
    }, value => {
      if (active === binding) online = value;
    });
    const remaining = Date.parse(access.expiresAt) - Date.now();
    schedule(active, Math.max(30_000, Math.min(remaining - 60_000, 14 * 60_000)), renew);
  }

  async function renew(active) {
    try {
      const access = await pcAccess(settings, active);
      useAccess(active, access);
    } catch (error) {
      if (binding !== active) return;
      if (error.code === 'revoked') return remove('rejected');
      if (!online) state = 'offline';
      schedule(active, 10_000, renew);
    }
  }

  function start(active, access) {
    if (disposed) {
      active.contentKey.fill(0);
      return;
    }
    binding = active;
    connectionId = randomUUID();
    state = 'connecting';
    if (access) useAccess(active, access);
    else schedule(active, 0, renew);
  }

  async function claim(application) {
    let access;
    try {
      access = await pcAccess(settings, application);
    } catch (error) {
      if (pending !== application) return;
      if (error.code === 'approval_expired' || Date.now() >= application.deadline) {
        disconnect();
        state = 'approval_expired';
        return;
      }
    }
    if (pending !== application) {
      if (access) await logoutPC(settings, access).catch(() => {});
      return;
    }
    if (!access) {
      if (Date.now() >= application.deadline) {
        disconnect();
        state = 'approval_expired';
      } else schedule(application, 2000, claim);
      return;
    }
    pending = undefined;
    state = 'saving';
    const { id, contentKey, desktopId } = application;
    const active = { id, contentKey, desktopId, refreshToken: access.refreshToken };
    try {
      await saveBinding(settings, active);
    } catch {
      contentKey.fill(0);
      state = 'local_storage_failed';
      await logoutPC(settings, active).catch(() => {});
      return;
    }
    start(active, access);
  }

  async function configure(url) {
    let address;
    try {
      address = relayAddress(url);
    } catch {
      throw new BindingError('invalid_relay_url');
    }
    const local = getHostSettings();
    const caPath = config.pcCaPath || process.env.DSH_REMOTE_PC_CA_PATH;
    let ca = local?.relayUrl === address.relayUrl ? local.ca : undefined;
    if (caPath) {
      try {
        if (!isAbsolute(caPath)) throw new Error();
        ca = await readFile(caPath);
      } catch {
        throw new BindingError('invalid_config');
      }
    }
    return { ...storage, ...address, ca };
  }

  async function load() {
    disconnect();
    if (process.platform !== 'win32' && process.platform !== 'linux') {
      state = 'unsupported_platform';
      return;
    }
    let saved;
    try {
      storage = { role: 'pc', bindingPath: configurationPath(config) + '.pc.binding-v2' };
      saved = await readBinding(storage);
    } catch (error) {
      state = error.code === 'revoked' ? 'rejected' : storage ? 'local_storage_failed' : 'invalid_config';
      return;
    }
    if (!saved) {
      state = 'sign_in';
      return;
    }
    try {
      settings = await configure(saved.relayUrl);
      start(saved);
    } catch {
      saved.contentKey.fill(0);
      state = 'invalid_config';
    }
  }

  async function change(action, input) {
    if (action === 'cancel') {
      if (!pending) throw new BindingError('approval_expired', 409);
      const current = pending;
      disconnect();
      state = 'sign_in';
      await pcAction(settings, current, 'cancel').catch(() => {});
      return snapshot();
    }
    if (pending) throw new BindingError('pc_pending', 409);
    if (action === 'reconnect') {
      await load();
    } else if (action === 'login') {
      if (binding) throw new BindingError('already_connected', 409);
      if (!storage || state === 'local_storage_failed') throw new BindingError(state, 409);
      settings = await configure(input.relayUrl);
      const application = await loginRelay(settings, input);
      if (disposed) {
        application.contentKey.fill(0);
        await pcAction(settings, application, 'cancel').catch(() => {});
      } else {
        pending = { ...application, deadline: Date.now() + 180_000 };
        state = 'pending';
        schedule(pending, 1000, claim);
      }
    } else if (action === 'logout') {
      if (binding) {
        try {
          await logoutPC(settings, binding);
        } catch {
          throw new BindingError('logout_unavailable', 502);
        }
        await remove('sign_in');
      }
    } else throw new BindingError('forbidden', 403);
    return snapshot();
  }

  function call({ op, args, bindingId }) {
    if (!connection || connectionId !== bindingId) throw new BindingError('connection_changed', 409);
    return connection.call(op, args);
  }

  return { snapshot, load, change, call, dispose() { disposed = true; disconnect(); } };
}
