import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearBinding, deriveCredentials, readBinding, saveBinding } from '../src/desktop-binding.mjs';

test('matching credentials use the shared Android fixture and reject ambiguous encodings', async () => {
  const password = '远程办公🔑RedKey-2026';
  const matching = await deriveCredentials({ id: '\t Desk-LAB_01 ', password });
  assert.equal(matching.id, 'desk-lab_01');
  assert.equal(matching.passwordProof, 'Ci4-lC2IfMNjjsDauopvZnqSiJ5SKie6unwVc9OpJ88');
  assert.equal(matching.contentKey.toString('base64url'), 'pdBrVPxBNNuMxO3yam67klToVz4GYQAgMtjOMRaEfcY');
  await assert.rejects(deriveCredentials({ id: '\u00a0desk-lab_01', password }), { code: 'invalid_id' });
  await assert.rejects(deriveCredentials({ id: 'desk-lab_01', password: password + '\ud800' }), { code: 'invalid_password' });
});

async function bindingDirectory(t) {
  const location = await mkdtemp(fileURLToPath(new URL('../.test-binding-', import.meta.url)));
  t.after(() => rm(location, { recursive: true, force: true }));
  if (process.platform === 'linux') {
    const original = process.env.DSH_REMOTE_KEY_FILE;
    t.after(() => {
      if (original === undefined) delete process.env.DSH_REMOTE_KEY_FILE;
      else process.env.DSH_REMOTE_KEY_FILE = original;
    });
    process.env.DSH_REMOTE_KEY_FILE = join(location, 'test.key');
    await writeFile(process.env.DSH_REMOTE_KEY_FILE, randomBytes(32), { mode: 0o600, flag: 'wx' });
  }
  return location;
}

test('a PC restores an encrypted refresh credential and content key without any temporary authorization', async t => {
  const location = await bindingDirectory(t);
  const settings = { role: 'pc', relayUrl: 'https://localhost', bindingPath: join(location, 'pc.binding') };
  const active = {
    id: 'test-desk', desktopId: randomBytes(15).toString('base64url'),
    refreshToken: randomBytes(32).toString('base64url'), contentKey: randomBytes(32),
  };
  await saveBinding(settings, { ...active, token: randomBytes(32).toString('base64url'), ticket: 'temporary' });
  const stored = await readFile(settings.bindingPath);
  if (['win32', 'linux'].includes(process.platform)) {
    assert(!stored.includes(active.refreshToken));
    assert(!stored.includes(active.contentKey.toString('base64url')));
  }
  assert.deepEqual(await readBinding(settings), { ...active, relayUrl: settings.relayUrl });
  assert.equal(await readBinding({ ...settings, role: 'desktop', ownerToken: 'owner' }), null);
});

test('a saved authorization restores only on the same configured relay and desktop', async t => {
  const location = await bindingDirectory(t);
  const settings = { relayUrl: 'https://localhost', bindingPath: join(location, 'binding'), ownerToken: 'owner' };
  const original = {
    id: 'test-desk', desktopId: 'relay-desk', token: randomBytes(32).toString('base64url'), contentKey: randomBytes(32),
  };
  assert.equal(await readBinding(settings), null);
  await saveBinding(settings, original);
  if (['win32', 'linux'].includes(process.platform)) {
    const raw = await readFile(settings.bindingPath);
    assert(!raw.includes(original.token));
    assert(!raw.includes(original.contentKey.toString('base64url')));
  }
  assert.deepEqual(await readBinding(settings), original);
  assert.equal(await readBinding({ ...settings, relayUrl: 'https://other.example' }), null);
  assert.equal(await readBinding({ ...settings, ownerToken: 'different' }), null);
  const refreshed = { ...original, token: randomBytes(32).toString('base64url') };
  await saveBinding(settings, refreshed);
  assert.deepEqual(await readBinding(settings), refreshed);
  await clearBinding(settings);
  assert.equal(await readBinding(settings), null);
});
