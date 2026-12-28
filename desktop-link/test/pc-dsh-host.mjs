// Optional integration mode for DSH Desktop with an isolated profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function mountDesktop(executable, home, configPath, caPath, { createWorkspace = false } = {}) {
  const source = join(import.meta.dirname, '..');
  const { name, files } = JSON.parse(await readFile(join(source, 'package.json')));
  const profile = join(home, 'profiles', 'desktop');
  const plugin = join(profile, 'node_modules', name);
  await mkdir(plugin, { recursive: true });
  for (const entry of ['package.json', ...files]) {
    await cp(join(source, entry), join(plugin, entry), { recursive: true });
  }
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name];
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles } } }));
  if (createWorkspace) {
    // Let DSH initialize its own workspace format in the temporary host profile.
    const fixture = join(profile, 'test-workspace.mjs');
    await writeFile(fixture, `
      export const inject = ['workspaceRegistry'];
      export async function apply(ctx) { await ctx.workspaceRegistry.create(process.cwd()); }
    `);
    await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
      { insert: [{ id: 'test-workspace', name: fixture.replaceAll('\\', '/') }] },
    ]));
  }
  const resources = join(dirname(executable), 'resources');
  const runtime = join(resources, 'app.asar', 'dsh');
  const secret = randomBytes(32).toString('base64url');
  const host = spawn(executable, [
    '--expose-internals', join(runtime, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'),
    runtime, profile, join(resources, 'runtime/primary-runtime'),
  ], {
    cwd: profile, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home,
      DSH_REMOTE_CONFIG_PATH: configPath, DSH_REMOTE_PC_CA_PATH: caPath },
  });
  async function close() {
    if (!host.connected) return;
    const exit = once(host, 'exit', { signal: AbortSignal.timeout(7000) });
    host.send({ type: 'shutdown' }, () => {});
    try { await exit; } finally { if (host.exitCode === null) host.kill(); }
  }
  try {
    const signal = AbortSignal.timeout(15000);
    for (;;) {
      const [msg] = await once(host, 'message', { signal });
      if (msg.type === 'starting') host.send({ type: 'desktop-auth', secret });
      if (msg.type === 'fatal') throw new Error('DSH host failed to start: ' + msg.message);
      if (msg.type !== 'ready') continue;
      const url = name => new URL('/api/dsh-remote-relay/' + name, msg.url);
      assert.equal((await fetch(url('pc'))).status, 401);
      const endpoint = name => async (action, body, status = 200) => {
        const response = await fetch(url(name), {
          method: action ? 'POST' : 'GET', body: JSON.stringify(body),
          headers: { cookie: 'dsh-desktop-session=' + secret,
            ...(action && { 'x-dsh-remote-action': action, 'content-type': 'application/json' }) },
          signal: AbortSignal.timeout(12000),
        });
        assert.equal(response.status, status, name + ' ' + action);
        return response.json();
      };
      return { pc: endpoint('pc'), status: endpoint('status'), close };
    }
  } catch (error) {
    await close();
    throw error;
  }
}
