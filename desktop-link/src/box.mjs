import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const BOX_FORMAT = /^[a-zA-Z0-9_-]+$/;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const MAX_REQUEST_CHARS = 88_000;
// A single history page alone can contain 160 KiB of plaintext.
export const MAX_RESPONSE_CHARS = 2 * 1024 * 1024;

function aad(direction, id) {
  return Buffer.from(`dsh-remote-v1:${direction}:${id}`, 'utf8');
}

export function decodeContentKey(value) {
  if (typeof value !== 'string' || value.length !== 43 || !BOX_FORMAT.test(value)) {
    throw new TypeError('Invalid content key');
  }
  const key = Buffer.from(value, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== value) throw new TypeError('Invalid content key');
  return key;
}

export function seal(key, direction, id, value) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(direction, id));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
}

export function open(key, direction, id, box) {
  const limit = direction === 'response' ? MAX_RESPONSE_CHARS : MAX_REQUEST_CHARS;
  if (typeof box !== 'string' || box.length > limit || !BOX_FORMAT.test(box)) {
    throw new TypeError('Invalid encrypted frame');
  }
  const bytes = Buffer.from(box, 'base64url');
  if (bytes.length <= IV_BYTES + TAG_BYTES || bytes.toString('base64url') !== box) {
    throw new TypeError('Invalid encrypted frame');
  }
  const iv = bytes.subarray(0, IV_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad(direction, id));
  decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
  const plaintext = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}
