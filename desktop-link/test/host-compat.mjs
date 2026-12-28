// Run with the installed Desktop executable in ELECTRON_RUN_AS_NODE mode.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const runtime = join(dirname(process.execPath), 'resources/app.asar/dsh');
const boot = join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js');
const { evaluatePluginCompatibility, getDshRuntimeVersion, loadProfileDirectory } = await import(pathToFileURL(boot));
const source = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const name = 'dsh-plugin-remote-relay';
assert.equal(manifest.name, name);
assert.equal(evaluatePluginCompatibility(manifest), undefined);
// DSH includes prereleases in its range checks. Exercise upgrades with its own matcher.
for (const version of [
  '0.2.2-rc.3', '0.2.2-rc.5', '0.2.2', '0.2.3-alpha.1', '0.2.3',
  '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0', '0.3.1-rc.1', '0.4.0-rc.1', '0.4.0',
  '0.5.0-beta.1', '1.0.0-rc.1', '1.0.0',
]) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version);
}
for (const version of ['0.2.1', '0.2.2-alpha.1', '0.2.2-rc.2']) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, version)?.exempted, false, version);
}

const profile = await mkdtemp(join(tmpdir(), 'dsh-relay-compat-'));
try {
  const plugin = join(profile, 'node_modules', name);
  await mkdir(plugin, { recursive: true });
  for (const entry of ['package.json', ...manifest.files]) {
    await cp(join(source, entry), join(plugin, entry), { recursive: true });
  }
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [name] } } }));
  const result = loadProfileDirectory('dsh', profile, join(runtime, 'package.json'));
  assert.deepEqual(result.skippedBundles, []);
  assert(result.layers.some(layer => layer.packageName === name && layer.patches.length > 0));
  console.log(`DSH ${getDshRuntimeVersion()} accepted ${name}@${manifest.version} without exemptions.`);
} finally {
  await rm(profile, { recursive: true, force: true });
}
