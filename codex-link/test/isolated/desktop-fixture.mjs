import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startDesktopAuthAdapter } from './desktop-auth-adapter.mjs';
import { APPROVAL_PROMPT, startIsolatedBackend } from './native-backend.mjs';

async function main() {
  const { values } = parseArgs({
    options: { profile: { type: 'string' }, desktop: { type: 'string' }, codex: { type: 'string' } },
  });
  if (process.platform !== 'win32' || !values.desktop || !path.isAbsolute(values.desktop)) {
    throw new Error('Provide the installed Windows Codex Desktop executable as an absolute --desktop path.');
  }
  const desktop = await realpath(values.desktop);
  if (path.basename(desktop).toLowerCase() !== 'chatgpt.exe' || !(await stat(desktop)).isFile()) {
    throw new Error('Select app/ChatGPT.exe in the installed Codex package. The Codex.exe launcher exits early.');
  }

  // This backend verifies the current OS account and requires a fresh Codex
  // data directory before it creates any test files.
  const backend = await startIsolatedBackend({ testProfile: values.profile, codexCommand: values.codex });
  let adapter;
  let desktopChild;
  let desktopExit;
  let poll;
  const stop = () => desktopChild?.kill();
  try {
    adapter = await startDesktopAuthAdapter(backend);
    const desktopData = path.join(backend.root, 'desktop');
    await mkdir(desktopData);
    const handoff = path.join(backend.root, 'backend.json');
    const { endpoint, tokenFile, workspace } = backend;
    await writeFile(handoff, JSON.stringify({ endpoint, tokenFile, workspace }), { flag: 'wx', mode: 0o600 });

    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !['CODEX_HOME', 'CODEX_APP_SERVER_FORCE_CLI'].includes(name.toUpperCase())));
    desktopChild = spawn(desktop, [`--user-data-dir=${desktopData}`], {
      cwd: backend.workspace,
      env: {
        ...environment,
        CODEX_ELECTRON_USER_DATA_PATH: desktopData,
        CODEX_APP_SERVER_WS_URL: adapter.desktopUrl,
      },
      stdio: 'ignore',
      windowsHide: false,
    });
    desktopExit = once(desktopChild, 'close');
    await once(desktopChild, 'spawn');
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    console.log(JSON.stringify({ workspace, handoff, approvalPrompt: APPROVAL_PROMPT }));
    let observed = false;
    poll = setInterval(() => {
      if (!observed && adapter.snapshot().accepted > 0) {
        observed = true;
        console.log('The isolated desktop opened an authenticated App Server transport.');
      }
    }, 500);
    const [code] = await desktopExit;
    if (!observed && adapter.snapshot().accepted === 0) {
      throw new Error(`The isolated desktop exited before accepting the shared transport (exit ${code ?? 'signal'}).`);
    }
  } finally {
    clearInterval(poll);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (desktopChild?.exitCode === null && desktopChild?.signalCode === null) {
      stop();
      await desktopExit?.catch(() => {});
    }
    await adapter?.close();
    await backend.close();
  }
}

await main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
