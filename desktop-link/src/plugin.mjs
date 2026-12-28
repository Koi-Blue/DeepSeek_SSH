import { BindingError, clearBinding, forgetRelay, loginRelay, pcAction, phoneAccess, readBinding, saveBinding, validDeviceId } from './desktop-binding.mjs';
import { readConfiguration } from './desktop-config.mjs';
import { connectRelay } from './relay-connection.mjs';
import { createSessionOperations } from './sessions.mjs';
import { createQuestionBridge } from './questions.mjs';
import { createPCController } from './pc-controller.mjs';
import { OperationError } from './operation-error.mjs';

export const name = 'dsh-remote-relay';
export const inject = ['connection'];

const ORIGINAL_SERVICE = Symbol.for('cordis.original');

function optionalService(ctx, cache, name) {
  try {
    const service = ctx.get(name);
    const provider = service?.[ORIGINAL_SERVICE] ?? service;
    const previous = cache.get(name);
    if (previous && previous.provider === provider) return previous.service;
    if (service == null) cache.delete(name);
    else cache.set(name, { provider, service });
    // Retain the caller-scoped proxy for calls. Its underlying provider is
    // used only to distinguish an actual reload from a fresh proxy wrapper.
    return service;
  } catch {
    cache.delete(name);
    return undefined;
  }
}

function json(payload, status = 200) {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } });
}

async function input(request, limit = 4096) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    throw new BindingError('invalid_input');
  }
  try {
    const raw = await request.text();
    if (raw.length > limit) throw new Error();
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new BindingError('invalid_input');
  }
}

function failure(error) {
  if (error instanceof BindingError) return json({ error: error.code }, error.status);
  if (error instanceof OperationError) return json({ error: error.code, message: error.message }, 409);
  return json({ error: 'relay_unavailable' }, 502);
}

export async function apply(ctx, config = {}) {
  // Resolve DSH services on use so a missing or reloaded optional service
  // does not prevent this bundle from mounting its status endpoint.
  const providers = new Map();
  const host = {
    connection: ctx.connection,
    effect: callback => ctx.effect(callback),
    get sessionController() { return optionalService(ctx, providers, 'sessionController'); },
    get workspaceRegistry() { return optionalService(ctx, providers, 'workspaceRegistry'); },
    get typertGateway() { return optionalService(ctx, providers, 'typertGateway'); },
    get userQuestions() { return optionalService(ctx, providers, 'userQuestions'); },
  };
  const questions = createQuestionBridge(host);
  const operations = createSessionOperations(host, questions);
  let disposed = false;
  let settings;
  let binding;
  let closeRelay;
  let state = 'not_configured';
  let presence;
  let pcPresence;
  let approval = null;
  let actions = Promise.resolve();
  const pc = createPCController(config, () => settings, serialize);

  // Only the connection that owns the current binding may change saved state.
  function serialize(action) {
    const result = actions.then(action);
    actions = result.catch(() => {});
    return result;
  }

  function disconnect() {
    closeRelay?.();
    closeRelay = undefined;
    binding?.contentKey.fill(0);
    binding = undefined;
    presence = undefined;
    pcPresence = undefined;
    approval = null;
  }

  function start(active) {
    disconnect();
    binding = active;
    closeRelay = connectRelay({
      socketUrl: settings.socketUrl, desktopToken: active.token, contentKey: active.contentKey, ca: settings.ca,
    }, operations, next => {
      if (binding !== active) return;
      state = next;
      if (next !== 'online') {
        presence = pcPresence = undefined;
        approval = null;
      }
      if (next === 'rejected') {
        void serialize(async () => {
          if (binding !== active) return;
          const currentSettings = settings;
          disconnect();
          try {
            await clearBinding(currentSettings);
          } catch {
            state = 'local_storage_failed';
          }
        });
      }
    }, (peer, type) => {
      if (binding !== active) return;
      if (type === 'pc.approval') approval = peer;
      else if (type === 'pc.presence') pcPresence = peer;
      else {
        presence = peer;
        // The relay omits the initial PC frame if that slot is empty.
        pcPresence ??= { linked: false, online: false };
      }
    });
  }

  async function load() {
    disconnect();
    try {
      settings = await readConfiguration(config);
    } catch {
      settings = undefined;
      state = 'invalid_config';
      return;
    }
    if (!settings) {
      state = 'not_configured';
      return;
    }
    try {
      const saved = await readBinding(settings);
      if (disposed) {
        saved?.contentKey.fill(0);
        return;
      }
      if (saved) start(saved);
      else if (state !== 'rejected') state = 'sign_in';
    } catch {
      state = 'local_storage_failed';
    }
  }

  function snapshot() {
    return json({
      state,
      approval: approval && Date.parse(approval.expiresAt) > Date.now() ? approval : null,
      relayUrl: settings?.relayUrl,
      binding: binding ? { id: binding.id, ...presence, pc: pcPresence } : null,
      capabilities: {
        sessions: operations.capabilities(),
        questions: questions.capability(),
        approvals: questions.approvalCapability(),
      },
    });
  }

  async function change(request) {
    const action = request.headers.get('x-dsh-remote-action');
    if (action === 'reconnect') {
      await load();
      return snapshot();
    }
    if (action === 'pc-decision' || action === 'pc-revoke') {
      if (!binding || state !== 'online') throw new BindingError('desktop_offline', 409);
      const { requestId, decision, pcId } = await input(request);
      if (action === 'pc-decision') {
        if (!validDeviceId(requestId) || approval?.requestId !== requestId ||
            !['approve', 'reject'].includes(decision)) throw new BindingError('approval_expired', 409);
        await pcAction(settings, binding, 'decision', { requestId, decision });
        if (approval?.requestId === requestId) approval = null;
      } else {
        if (!validDeviceId(pcId) || pcId !== pcPresence?.pcId) throw new BindingError('pc_revoke_failed', 409);
        await pcAction(settings, binding, 'revoke', { pcId });
        if (pcPresence?.pcId === pcId) pcPresence = { linked: false, online: false };
      }
      return snapshot();
    }
    if (action === 'phone-allow' || action === 'phone-cancel') {
      if (!binding || state !== 'online') throw new BindingError('desktop_offline', 409);
      const prior = presence;
      const allowUntil = await phoneAccess(settings, binding, action === 'phone-allow');
      if (presence === prior && state === 'online') presence = { ...presence, allowUntil };
      return snapshot();
    }
    if (!['login', 'forget'].includes(action)) return json({ error: 'forbidden' }, 403);
    if (!settings) return json({ error: 'not_configured' }, 409);
    if (action === 'login') {
      if (binding) return json({ error: 'desktop_already_linked' }, 409);
      const active = await loginRelay(settings, await input(request));
      try {
        await saveBinding(settings, active);
      } catch {
        active.contentKey.fill(0);
        throw new BindingError('local_storage_failed', 500);
      }
      if (!disposed) start(active);
      else active.contentKey.fill(0);
    } else if (binding) {
      try {
        await forgetRelay(settings, binding);
      } catch {
        return json({ error: 'forget_unavailable' }, 502);
      }
      disconnect();
      try {
        await clearBinding(settings);
        state = 'sign_in';
      } catch {
        state = 'local_storage_failed';
      }
    }
    return snapshot();
  }

  ctx.effect(() => () => {
    disposed = true;
    pc.dispose();
    disconnect();
  });
  ctx.connection.fetch.register({
    path: '/api/dsh-remote-relay/status',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch(request) {
      if (request.method === 'GET') return snapshot();
      return serialize(() => change(request)).catch(failure);
    },
  });
  ctx.connection.fetch.register({
    path: '/api/dsh-remote-relay/pc',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.method === 'GET') return json(pc.snapshot());
      const action = request.headers.get('x-dsh-remote-action');
      try {
        if (action === 'call') return json({ data: await pc.call(await input(request, 66_000)) });
        const body = action === 'login' ? await input(request) : undefined;
        return json(await serialize(() => pc.change(action, body)));
      } catch (error) {
        return failure(error);
      }
    },
  });
  await serialize(load);
  await serialize(pc.load);
}
