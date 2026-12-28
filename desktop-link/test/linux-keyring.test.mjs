import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { isProtectedLinux, protectLinux, unprotectLinux } from '../src/linux-keyring.mjs';

const binding = resolve('fixture/desktop.json.binding-v2');
const pc = resolve('fixture/desktop.json.pc.binding-v2');
const bytes = Buffer.from('{"token":"example-only","contentKey":"fixture"}');

function fixture(t, file) {
  const previous = process.env.DSH_REMOTE_KEY_FILE;
  if (file) process.env.DSH_REMOTE_KEY_FILE = file;
  else delete process.env.DSH_REMOTE_KEY_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_REMOTE_KEY_FILE;
    else process.env.DSH_REMOTE_KEY_FILE = previous;
  });
  const ring = { keys: new Map(), calls: [] };
  t.mock.method(childProcess, 'execFile', (program, args, options, done) => {
    assert.equal(program, '/usr/bin/secret-tool');
    assert.equal(options.shell, false);
    assert(options.timeout > 0 && options.timeout <= 10_000);
    assert(options.maxBuffer <= 1024);
    const id = args.at(-1);
    ring.calls.push(args[0]);
    return { stdin: {
      once() {},
      end(input) {
        if (ring.failure) return done({ code: 1 }, Buffer.alloc(0), Buffer.from('keyring locked'));
        if (args[0] === 'store') {
          assert.match(input, /^[0-9a-f]{64}$/);
          assert(!args.join(' ').includes(input));
          assert(!args.join(' ').includes(binding));
          ring.keys.set(id, input);
          return done(null, Buffer.alloc(0), Buffer.alloc(0));
        }
        assert.equal(input, undefined);
        if (!ring.keys.has(id)) return done({ code: 1 }, Buffer.alloc(0), Buffer.alloc(0));
        done(null, Buffer.from(ring.keys.get(id) + '\n'), Buffer.alloc(0));
      },
    } };
  });
  return ring;
}

test('Secret Service creates a per-path key and restores only authenticated bindings', async t => {
  const ring = fixture(t);
  assert.equal(isProtectedLinux(bytes), false);
  await assert.rejects(unprotectLinux(bytes, binding));
  assert.equal(ring.calls.length, 0);
  const sealed = await protectLinux(bytes, binding);
  assert(isProtectedLinux(sealed));
  assert(!sealed.includes('example-only'));
  assert.deepEqual(await unprotectLinux(sealed, binding), bytes);
  assert.notDeepEqual(await protectLinux(bytes, binding), sealed);
  assert.equal(ring.calls.filter(x => x === 'store').length, 1);
  const changed = Buffer.from(sealed);
  changed[changed.length - 1] ^= 1;
  await assert.rejects(unprotectLinux(changed, binding));
  await assert.rejects(unprotectLinux(sealed, pc));
  ring.keys.clear();
  await assert.rejects(unprotectLinux(sealed, binding));
  assert.equal(ring.keys.size, 0);
});

test('locked or malformed Secret Service does not permit plaintext or replace an existing key', async t => {
  const ring = fixture(t);
  ring.failure = true;
  await assert.rejects(protectLinux(bytes, binding), /storage unavailable/);
  assert.deepEqual(ring.calls, ['lookup']);
  ring.failure = false;
  const sealed = await protectLinux(bytes, binding);
  const id = [...ring.keys.keys()][0];
  ring.keys.set(id, 'not-a-key');
  await assert.rejects(protectLinux(bytes, binding));
  await assert.rejects(unprotectLinux(sealed, binding));
  assert.equal(ring.keys.get(id), 'not-a-key');
});

test('explicit file uses a private 32-byte key and never falls back to Secret Service', async t => {
  const file = resolve('fixture/private.key');
  const ring = fixture(t, file);
  const key = randomBytes(32);
  const valid = { uid: userInfo().uid, mode: 0o600, size: 32, nlink: 1, isFile: () => true };
  let stat = valid;
  let closes = 0;
  const open = t.mock.method(fs, 'open', async (path, flags) => {
    assert.equal(path, file);
    if (process.platform === 'linux') assert(flags & constants.O_NOFOLLOW);
    return { stat: async () => stat, readFile: async () => Buffer.from(key), close: () => { closes++; } };
  });
  const sealed = await protectLinux(bytes, binding);
  stat = { ...valid, mode: 0o400 };
  assert.deepEqual(await unprotectLinux(sealed, binding), bytes);
  await assert.rejects(unprotectLinux(sealed, pc));
  key[0] ^= 1;
  await assert.rejects(unprotectLinux(sealed, binding));
  for (const invalid of [{ mode: 0o644 }, { uid: 42 + valid.uid }, { size: 31 }, { nlink: 2 }, { isFile: () => false }]) {
    stat = { ...valid, ...invalid };
    await assert.rejects(protectLinux(bytes, binding));
  }
  process.env.DSH_REMOTE_KEY_FILE = 'relative.key';
  await assert.rejects(protectLinux(bytes, binding));
  assert.equal(open.mock.callCount(), closes);
  assert.equal(ring.calls.length, 0);
});
