import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { createAppServerClient } from '../../src/app-server.mjs';

export const APPROVAL_PROMPT = 'CDX_FIXTURE_APPROVAL';
export const APPROVAL_OUTPUT = 'CDX_APPROVAL_PROBE';
export const MODEL = 'cdx-fixture-model';
const LOCALHOST = '127.0.0.1';
const PROFILE_MARKER = 'Disposable CDX native test profile';

async function listen(server) {
  const ready = once(server, 'listening');
  server.listen(0, LOCALHOST);
  await ready;
  return server.address().port;
}

async function sparePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function inputOf(request) {
  let bytes = 0;
  const body = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error('Request exceeds fixture limit.');
    body.push(chunk);
  }
  return JSON.parse(Buffer.concat(body).toString('utf8'));
}

function eventStream(response, item) {
  const id = `resp_${randomUUID()}`;
  const events = [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

function respondToModel(body, response) {
  const input = Array.isArray(body.input) ? body.input : [];
  const latestUserIndex = input.findLastIndex(item => item?.role === 'user');
  const latestUser = input[latestUserIndex];
  const requestText = Array.isArray(latestUser?.content) ? latestUser.content.map(part => part?.text ?? '').join(' ') : '';
  const toolReturned = input.slice(latestUserIndex + 1).some(item => item?.type === 'function_call_output');
  if (requestText.includes(APPROVAL_PROMPT) && !toolReturned) {
    // This is a model tool call. Codex itself evaluates permissions and sends its native approval RPC.
    const cmd = process.platform === 'win32' ? `Write-Output ${APPROVAL_OUTPUT}` : `printf ${APPROVAL_OUTPUT}`;
    eventStream(response, { type: 'function_call', call_id: `call_${randomUUID()}`, name: 'exec_command',
      arguments: JSON.stringify({ cmd, sandbox_permissions: 'require_escalated', justification: 'Print a fixed isolated test marker.' }) });
    return;
  }
  eventStream(response, { type: 'message', role: 'assistant', id: `msg_${randomUUID()}`,
    content: [{ type: 'output_text', text: toolReturned ? 'The isolated approval test completed.' : 'The isolated thread is ready.' }] });
}

export async function startFixtureResponses(modelKey) {
  const requests = [];
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url, `http://${LOCALHOST}`);
      requests.push(`${request.method} ${url.pathname}`);
      if (request.method === 'POST' && ['/v1/responses', '/responses', '/backend-api/codex/responses'].includes(url.pathname)) {
        if (request.headers.authorization !== `Bearer ${modelKey}`) {
          response.writeHead(401).end();
          return;
        }
        respondToModel(await inputOf(request), response);
        return;
      }
      if (request.method === 'GET' && ['/v1/models', '/models'].includes(url.pathname)) {
        response.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'isolated-test' }] }));
        return;
      }
      response.writeHead(404).end();
    })().catch(() => response.writeHead(400).end());
  });
  const port = await listen(server);
  return { server, url: `http://${LOCALHOST}:${port}`, requests };
}

function isolatedEnvironment(root, profile, sqliteHome, modelKey) {
  const names = new Set(['path', 'pathext', 'systemroot', 'windir', 'systemdrive', 'comspec', 'os',
    'processor_architecture', 'number_of_processors', 'programfiles', 'programfiles(x86)', 'programw6432', 'commonprogramfiles',
    'lang', 'lc_all']);
  const windowsEnv = process.platform === 'win32' ? {
    USERPROFILE: profile, LOCALAPPDATA: path.join(root, 'local-app-data'), APPDATA: path.join(root, 'roaming-app-data'),
  } : {};
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => names.has(name.toLowerCase()))),
    ...windowsEnv,
    CODEX_SQLITE_HOME: sqliteHome,
    CDX_FIXTURE_MODEL_KEY: modelKey,
    TEMP: root, TMP: root, TMPDIR: root,
  };
}

function configText(modelUrl) {
  return [
    `model = ${JSON.stringify(MODEL)}`,
    'model_provider = "cdx_fixture"',
    'approval_policy = "on-request"',
    'approvals_reviewer = "user"',
    'sandbox_mode = "read-only"',
    'cli_auth_credentials_store = "file"',
    `openai_base_url = ${JSON.stringify(`${modelUrl}/v1`)}`,
    `chatgpt_base_url = ${JSON.stringify(`${modelUrl}/backend-api/`)}`,
    '',
    '[features]',
    'apps = false',
    'shell_snapshot = false',
    '',
    '[model_providers.cdx_fixture]',
    'name = "CDX isolated fixture"',
    `base_url = ${JSON.stringify(`${modelUrl}/v1`)}`,
    'env_key = "CDX_FIXTURE_MODEL_KEY"',
    'wire_api = "responses"',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
  ].join('\n');
}

function samePath(first, second) {
  if (typeof first !== 'string' || typeof second !== 'string') return false;
  const normalized = value => process.platform === 'win32'
    ? path.normalize(value.replace(/^\\\\\?\\/, '')).toLowerCase()
    : path.normalize(value);
  return normalized(first) === normalized(second);
}

async function verifiedTestProfile(testProfile) {
  if (typeof testProfile !== 'string' || !path.isAbsolute(testProfile)) {
    throw new Error('Launch the fixture as a disposable OS account and provide its absolute profile path.');
  }
  const profile = await realpath(testProfile);
  let knownHome;
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); [Environment]::GetFolderPath('UserProfile')"],
    { windowsHide: true, timeout: 5000 });
    knownHome = result.stdout.trim();
  } else knownHome = userInfo().homedir;
  if (!samePath(profile, await realpath(knownHome))) {
    throw new Error('The process must run under the supplied independent test account.');
  }
  const marker = await readFile(path.join(profile, '.cdx-native-test-profile'), 'utf8').catch(() => '');
  if (marker.trim() !== PROFILE_MARKER) throw new Error('The disposable profile marker is missing or invalid.');
  return profile;
}

export async function startIsolatedBackend({ testProfile, codexCommand = 'codex', appServerPort, startupTimeout = 60_000 } = {}) {
  const profile = await verifiedTestProfile(testProfile);
  const codexHome = path.join(profile, '.codex');
  await mkdir(codexHome).catch(error => {
    if (error.code === 'EEXIST') throw new Error('The disposable OS profile already contains a Codex home. The fixture requires a fresh one.');
    throw error;
  });
  let root;
  try {
    root = await realpath(await mkdtemp(path.join(profile, 'cdx-native-')));
  } catch (error) {
    await rmdir(codexHome);
    throw error;
  }
  const sqliteHome = path.join(root, 'sqlite');
  const workspace = path.join(root, 'workspace');
  const tokenFile = path.join(root, 'websocket-token');
  const modelKey = `sk-cdx-fixture-${randomBytes(24).toString('hex')}`;
  const token = randomBytes(32).toString('hex');
  let model;
  let child;
  let exited;
  let closed = false;

  async function close() {
    if (closed) return;
    closed = true;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await Promise.race([exited, delay(1500)]);
    }
    if (model) {
      model.server.closeAllConnections();
      await new Promise(resolve => model.server.close(resolve));
    }
    // Both paths were created afresh below the validated disposable OS profile.
    for (const directory of [root, codexHome]) {
      if (samePath(path.dirname(directory), profile) && samePath(await realpath(directory), directory)) {
        await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      }
    }
  }

  try {
    await Promise.all([sqliteHome, workspace, path.join(root, 'local-app-data'), path.join(root, 'roaming-app-data')]
      .map(directory => mkdir(directory)));
    model = await startFixtureResponses(modelKey);
    const port = appServerPort ?? await sparePort();
    const endpoint = `ws://${LOCALHOST}:${port}/rpc`;
    await Promise.all([
      writeFile(tokenFile, token, { mode: 0o600, flag: 'wx' }),
      writeFile(path.join(codexHome, 'config.toml'), configText(model.url), { mode: 0o600, flag: 'wx' }),
      writeFile(path.join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: modelKey }), { mode: 0o600, flag: 'wx' }),
    ]);
    child = spawn(codexCommand, ['app-server', '--listen', `ws://${LOCALHOST}:${port}`, '--ws-auth', 'capability-token', '--ws-token-file', tokenFile], {
      cwd: workspace, env: isolatedEnvironment(root, profile, sqliteHome, modelKey), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let diagnostic = '';
    child.stderr.on('data', bytes => { diagnostic = (diagnostic + bytes.toString()).slice(-16_384); });
    let spawnError;
    child.once('error', error => { spawnError = error; });
    exited = once(child, 'close').catch(() => []);
    const deadline = Date.now() + startupTimeout;
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`Isolated Codex could not launch (${spawnError.code ?? 'spawn failure'}).`);
      if (child.exitCode !== null || child.signalCode !== null) break;
      const ready = await fetch(`http://${LOCALHOST}:${port}/readyz`, { signal: AbortSignal.timeout(750), redirect: 'error' }).catch(() => null);
      if (ready?.ok) {
        const client = createAppServerClient({ endpoint, token, timeout: 4000 });
        try {
          const info = await client.connect();
          if (!samePath(info?.codexHome, codexHome)) throw new Error('Native Codex resolved a non-fixture home.');
          return { endpoint, tokenFile, workspace, codexHome, sqliteHome, root, modelUrl: model.url, modelRequests: model.requests, close };
        } finally {
          client.close();
        }
      }
      await delay(125);
    }
    const category = /address already in use|10048/i.test(diagnostic) ? 'listen address occupied'
      : /access denied|拒绝访问|10013/i.test(diagnostic) ? 'access denied'
        : /proxy|proxying/i.test(diagnostic) ? 'proxy problem' : 'no readiness signal';
    throw new Error(`Isolated Codex App Server failed to start (${category}, exit ${child.exitCode ?? 'running'}).`);
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({ options: { codex: { type: 'string' }, profile: { type: 'string' }, timeout: { type: 'string' } } });
  const backend = await startIsolatedBackend({ testProfile: values.profile, codexCommand: values.codex, startupTimeout: values.timeout && Number(values.timeout) });
  const { endpoint, tokenFile, workspace, codexHome, sqliteHome, root, modelUrl } = backend;
  process.stdout.write(`${JSON.stringify({ endpoint, tokenFile, workspace, codexHome, sqliteHome, root, modelUrl })}\n`);
  const stop = async () => { await backend.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdin.once('end', stop);
  process.stdin.resume();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
