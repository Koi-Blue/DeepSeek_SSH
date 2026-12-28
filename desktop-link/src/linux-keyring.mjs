import childProcess from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

const HEADER = Buffer.from('DSH-LINUX-1\0');
const IV_SIZE = 12;
const TAG_SIZE = 16;
const KEY_SIZE = 32;

function unavailable() {
  return new Error('Linux credential storage unavailable');
}

// secret-tool reads the secret from stdin. Neither credentials nor paths are
// passed on the command line, and its diagnostics never reach the UI.
function secretTool(attributes, input) {
  const args = input ? ['store', '--label=DSH Remote Relay', ...attributes] : ['lookup', ...attributes];
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile('/usr/bin/secret-tool', args, {
      shell: false, timeout: 8_000, killSignal: 'SIGKILL', encoding: 'buffer', maxBuffer: 512,
    }, (error, stdout, stderr) => {
      try {
        if (error) {
          if (!input && error.code === 1 && !stdout.length && !stderr.length) return resolve(null);
          return reject(unavailable());
        }
        if (input) return resolve();
        const value = stdout.toString('utf8');
        if (!/^[0-9a-f]{64}\n?$/.test(value)) return reject(unavailable());
        resolve(Buffer.from(value.trimEnd(), 'hex'));
      } finally {
        stdout.fill(0);
        stderr.fill(0);
      }
    });
    child.stdin.once('error', () => reject(unavailable()));
    child.stdin.end(input);
  });
}

async function fileKey(path, bindingPath) {
  if (!isAbsolute(path) || resolve(path) === bindingPath) throw unavailable();
  // Check the opened descriptor, not an earlier stat of a replaceable path.
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== userInfo().uid ||
        ![0o400, 0o600].includes(stat.mode & 0o7777) || stat.size !== KEY_SIZE) throw unavailable();
    const key = await file.readFile();
    if (key.length === KEY_SIZE) return key;
    key.fill(0);
    throw unavailable();
  } finally {
    await file.close();
  }
}

async function loadKey(path, create) {
  const keyFile = process.env.DSH_REMOTE_KEY_FILE;
  if (keyFile !== undefined) return fileKey(keyFile, path);
  const attributes = ['application', 'dsh-plugin-remote-relay', 'binding', createHash('sha256').update(path).digest('hex')];
  const existing = await secretTool(attributes);
  if (existing) return existing;
  if (!create) throw unavailable();
  const key = randomBytes(KEY_SIZE);
  try {
    await secretTool(attributes, key.toString('hex'));
    return key;
  } catch (error) {
    key.fill(0);
    throw error;
  }
}

export function isProtectedLinux(bytes) {
  return bytes.subarray(0, HEADER.length).equals(HEADER);
}

export async function protectLinux(bytes, bindingPath) {
  const path = resolve(bindingPath);
  const key = await loadKey(path, true);
  try {
    const iv = randomBytes(IV_SIZE);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE });
    cipher.setAAD(Buffer.from(path));
    return Buffer.concat([HEADER, iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  } finally {
    key.fill(0);
  }
}

export async function unprotectLinux(bytes, bindingPath) {
  if (!isProtectedLinux(bytes) || bytes.length < HEADER.length + IV_SIZE + TAG_SIZE) throw unavailable();
  const path = resolve(bindingPath);
  const key = await loadKey(path, false);
  try {
    const iv = bytes.subarray(HEADER.length, HEADER.length + IV_SIZE);
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE });
    decipher.setAAD(Buffer.from(path));
    decipher.setAuthTag(bytes.subarray(-TAG_SIZE));
    return Buffer.concat([decipher.update(bytes.subarray(HEADER.length + IV_SIZE, -TAG_SIZE)), decipher.final()]);
  } finally {
    key.fill(0);
  }
}
