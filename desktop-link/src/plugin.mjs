import { BindingError, clearBinding, forgetRelay, loginRelay, readBinding, saveBinding } from './desktop-binding.mjs';
import { readConfiguration } from './desktop-config.mjs';
import { connectRelay } from './relay-connection.mjs';
import { createSessionOperations } from './sessions.mjs';
import { createQuestionBridge } from './questions.mjs';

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
  let actions = Promise.resolve();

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
  }

  function start(active) {
    disconnect();
    binding = active;
    closeRelay = connectRelay({
      socketUrl: settings.socketUrl, desktopToken: active.token, contentKey: active.contentKey, ca: settings.ca,
    }, operations, next => {
      if (binding !== active) return;
      state = next;
      if (next === 'connecting' || next === 'offline' || next === 'rejected') presence = undefined;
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
    }, peer => {
      if (binding === active) presence = peer;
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
      relayUrl: settings?.relayUrl,
      binding: binding ? { id: binding.id, ...presence } : null,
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
    if (!['login', 'forget'].includes(action)) return json({ error: 'forbidden' }, 403);
    if (!settings) return json({ error: 'not_configured' }, 409);
    if (action === 'login') {
      if (binding) return json({ error: 'desktop_already_linked' }, 409);
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        return json({ error: 'invalid_input' }, 400);
      }
      const raw = await request.text();
      if (raw.length > 4096) return json({ error: 'invalid_input' }, 400);
      let credentials;
      try {
        credentials = JSON.parse(raw);
        if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw new Error();
      } catch {
        return json({ error: 'invalid_input' }, 400);
      }
      const active = await loginRelay(settings, credentials);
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
    disconnect();
  });
  ctx.connection.fetch.register({
    path: '/api/dsh-remote-relay/status',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch(request) {
      if (request.method === 'GET') return snapshot();
      return serialize(() => change(request)).catch(error => {
        if (error instanceof BindingError) return json({ error: error.code }, error.status);
        return json({ error: 'relay_unavailable' }, 502);
      });
    },
  });
  await serialize(load);
}
