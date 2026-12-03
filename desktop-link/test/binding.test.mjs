import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

test('a saved authorization restores only on the same configured relay and desktop', async () => {
  const location = await mkdtemp(fileURLToPath(new URL('../.test-binding-', import.meta.url)));
  const settings = { relayUrl: 'https://localhost', bindingPath: join(location, 'binding'), ownerToken: 'owner' };
  const original = {
    id: 'test-desk', desktopId: 'relay-desk', token: randomBytes(32).toString('base64url'), contentKey: randomBytes(32),
  };
  try {
    assert.equal(await readBinding(settings), null);
    await saveBinding(settings, original);
    if (process.platform === 'win32') {
      const raw = await readFile(settings.bindingPath);
      assert(!raw.includes(original.token));
      assert(!raw.includes(original.contentKey));
    }
    assert.deepEqual(await readBinding(settings), original);
    assert.equal(await readBinding({ ...settings, relayUrl: 'https://other.example' }), null);
    assert.equal(await readBinding({ ...settings, ownerToken: 'different' }), null);
    const refreshed = { ...original, token: randomBytes(32).toString('base64url') };
    await saveBinding(settings, refreshed);
    assert.deepEqual(await readBinding(settings), refreshed);
    await clearBinding(settings);
    assert.equal(await readBinding(settings), null);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});
