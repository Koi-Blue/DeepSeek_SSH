import { existsSync } from 'node:fs';

const packaged = new URL('../shared/', import.meta.url);
const shared = existsSync(new URL('src/relay-connection.mjs', packaged))
  ? packaged
  : new URL('../../desktop-link/', import.meta.url);

const [ws, binding, configuration, relay, errors] = await Promise.all([
  import(new URL('vendor/ws/index.js', shared)),
  import(new URL('src/desktop-binding.mjs', shared)),
  import(new URL('src/desktop-config.mjs', shared)),
  import(new URL('src/relay-connection.mjs', shared)),
  import(new URL('src/operation-error.mjs', shared)),
]);

export const WebSocket = ws.default;
export const { clearBinding, forgetRelay, loginRelay, readBinding, saveBinding } = binding;
export const { readConfiguration } = configuration;
export const { connectRelay } = relay;
export const { OperationError } = errors;
