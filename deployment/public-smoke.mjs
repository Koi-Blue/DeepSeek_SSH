import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from '../desktop-link/vendor/ws/index.js';
import { open, seal } from '../desktop-link/src/box.mjs';

const publicHost = process.env.DSH_RELAY_PUBLIC_HOST?.toLowerCase();
assert(publicHost && publicHost.length <= 253 && publicHost.split('.').every(
    label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)),
    'Set DSH_RELAY_PUBLIC_HOST to a bare DNS name or IPv4 address.');
const actualConfig = join(process.env.LOCALAPPDATA, 'DeepSeek_SSH', 'desktop.json');
const { relayUrl, desktopToken } = JSON.parse(await readFile(actualConfig, 'utf8'));
assert(relayUrl === 'https://' + publicHost && new URL(relayUrl).hostname === publicHost,
    'Public host does not match the local relay configuration.');
const home = process.argv[2];
assert(home, 'Pass an isolated DSH home with the plugin installed');
const profile = join(home, 'profiles', 'desktop');
const scratch = await mkdtemp(join(home, 'public-smoke-'));
const settings = join(scratch, 'desktop.json');
const app = 'C:/Apps/DeepSeekH';
const bundled = join(app, 'resources/app.asar/dsh');
const id = 'smoke-' + randomBytes(8).toString('hex');
const password = randomBytes(32).toString('base64url');
const material = pbkdf2Sync(password, 'dsh-remote-v2:' + id, 600_000, 64, 'sha256');
const passwordProof = material.subarray(0, 32).toString('base64url');
const key = material.subarray(32);
let host;
let phone;
let token;
let mutate;
let ownsTestPair = false;

function relay(path, options = {}) {
    return fetch(new URL(path, relayUrl), { ...options, redirect: 'error', signal: AbortSignal.timeout(8000) });
}

function signIn(proof) {
    return relay('/v2/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'phone', id, passwordProof: proof, deviceName: 'Temporary smoke phone' }),
    });
}

async function startHost() {
    // DSH 0.3 requires a fresh parent credential over IPC before it can become ready.
    const secret = randomBytes(32).toString('base64url');
    host = spawn(join(app, 'DeepSeek Harness.exe'), [
        '--expose-internals', join(bundled, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'),
        bundled, profile, join(app, 'resources/runtime/primary-runtime'),
    ], {
        cwd: profile,
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, DSH_REMOTE_CONFIG_PATH: settings },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const startup = AbortSignal.timeout(15000);
    let ready;
    while (!ready) {
        const [message] = await once(host, 'message', { signal: startup });
        if (message.type === 'starting') host.send({ type: 'desktop-auth', secret });
        if (message.type === 'fatal') throw new Error('Isolated Desktop Host failed to start');
        if (message.type === 'ready') ready = message;
    }
    const endpoint = new URL('/api/dsh-remote-relay/status', ready.url);
    assert.equal((await fetch(endpoint)).status, 401);
    let cookie = 'dsh-desktop-session=' + secret;
    const status = () => fetch(endpoint, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
    let response = await status();
    if (response.status === 401) {
        // DSH 0.2 issues the owner cookie from its authenticated startup URL.
        const owner = await fetch(ready.url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
        cookie = owner.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
        assert(cookie, 'Expected a local DSH owner cookie');
        response = await status();
    }
    assert.equal(response.status, 200, 'DSH did not load the relay status endpoint');
    const { capabilities } = await response.json();
    assert(capabilities.sessions.read && capabilities.sessions.write, 'DSH session API unavailable');
    mutate = (action, body) => fetch(endpoint, {
        method: 'POST',
        headers: { cookie, 'x-dsh-remote-action': action, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
    });
}

async function stopHost() {
    if (!host || host.exitCode !== null) return;
    const exit = once(host, 'exit', { signal: AbortSignal.timeout(7000) });
    host.send({ type: 'shutdown' });
    await exit;
}

const responses = new Map();
let latestPresence;
function accept(raw) {
    const message = JSON.parse(raw);
    if (message.type === 'presence') latestPresence = message;
    else responses.get(message.id)?.resolve(message);
}

async function waitPresence(online) {
    for (let attempt = 0; attempt < 80; attempt += 1) {
        if (latestPresence?.online === online) return latestPresence;
        await sleep(150);
    }
    throw new Error('Timed out waiting for public desktop presence');
}

async function request(op, args = {}) {
    const requestId = randomUUID();
    const result = Promise.withResolvers();
    const deadline = setTimeout(() => result.reject(new Error(op + ' timed out')), 10000);
    responses.set(requestId, result);
    try {
        phone.send(JSON.stringify({ type: 'request', id: requestId, box: seal(key, 'request', requestId, { op, args }) }));
        const message = await result.promise;
        return message.type === 'response' ? open(key, 'response', requestId, message.box) : message;
    } finally {
        clearTimeout(deadline);
        responses.delete(requestId);
    }
}

try {
    await writeFile(settings, JSON.stringify({ relayUrl, desktopToken }));
    assert.equal((await relay('/healthz')).status, 200);
    assert.equal((await relay('/v2/pc/refresh', { method: 'POST' })).status, 401);
    assert.equal((await relay('/v1/pair', { method: 'POST' })).status, 410);
    assert.equal((await signIn(passwordProof)).status, 404);
    await startHost();
    const registered = await mutate('login', { id, password });
    assert.equal(registered.status, 200, 'Plug-in rejected local shared ID registration');
    ownsTestPair = true;
    assert.equal((await signIn(randomBytes(32).toString('base64url'))).status, 401);
    assert.equal((await signIn(passwordProof)).status, 403);
    assert.equal((await mutate('phone-allow')).status, 200);
    const authenticated = await signIn(passwordProof);
    assert.equal(authenticated.status, 200);
    ({ token } = await authenticated.json());
    phone = new WebSocket(new URL('/v2/socket', relayUrl.replace(/^https:/, 'wss:')), {
        headers: { authorization: 'Bearer ' + token },
        handshakeTimeout: 8000,
    });
    phone.on('error', () => {});
    phone.on('message', accept);
    await once(phone, 'open', { signal: AbortSignal.timeout(9000) });
    await waitPresence(true);
    const workspaces = await request('workspaces.list');
    assert(workspaces.ok && workspaces.data.length, 'Isolated profile needs a workspace');
    const created = await request('sessions.create', {
        workspaceId: workspaces.data[0].id, prompt: 'DSH public match smoke test.',
    });
    assert(created.ok, 'The public relay did not create a DSH session');
    const sessionId = created.data.id;
    const text = 'This message verifies continuation in the same DSH session.';
    assert((await request('sessions.reply', { sessionId, prompt: text })).ok);
    assert((await request('sessions.get', { sessionId })).data.messages.some((entry) => entry.text === text));
    await stopHost();
    assert((await waitPresence(false)).lastSeen);
    assert.equal((await request('sessions.list')).error, 'desktop_offline');
    await startHost();
    await waitPresence(true);
    assert((await request('sessions.list')).data.some((entry) => entry.id === sessionId));
    const closed = once(phone, 'close', { signal: AbortSignal.timeout(10000) });
    const forgotten = await mutate('forget');
    assert.equal(forgotten.status, 200);
    assert.equal((await closed)[0], 4401);
    assert.equal((await relay('/v2/forget', { method: 'POST', headers: { authorization: 'Bearer ' + token } })).status, 401);
    assert.equal((await signIn(passwordProof)).status, 404);
    ownsTestPair = false;
    console.log('Public ID match, wrong-password rejection, session continuation, offline, restart persistence, and bilateral forget verified.');
} finally {
    if (ownsTestPair) {
        const removed = token
            ? await relay('/v2/forget', { method: 'POST', headers: { authorization: 'Bearer ' + token } }).catch(() => null)
            : await mutate?.('forget').catch(() => null);
        if (!removed || (!removed.ok && removed.status !== 401)) {
            console.error('Temporary login may require an explicit desktop-side forget.');
        }
    }
    phone?.terminate();
    host?.kill();
    await rm(scratch, { recursive: true, force: true });
    material.fill(0);
}
