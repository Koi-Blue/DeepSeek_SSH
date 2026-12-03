import { spawn } from 'node:child_process';
import { createHash, pbkdf2, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { decodeContentKey } from './box.mjs';

const deriveKey = promisify(pbkdf2);
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DPAPI_SCRIPT = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Security
  $operation = [Console]::ReadLine()
  $data = [Convert]::FromBase64String([Console]::ReadLine())
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($operation -eq 'encrypt') {
      $output = [Security.Cryptography.ProtectedData]::Protect($data, $null, $scope)
  } else {
      $output = [Security.Cryptography.ProtectedData]::Unprotect($data, $null, $scope)
  }
  [Console]::Write([Convert]::ToBase64String($output))
`;

export class BindingError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export async function deriveCredentials({ id, password } = {}) {
  const rawId = typeof id === 'string' ? id.replace(/^[\x09-\x0d\x20]+|[\x09-\x0d\x20]+$/g, '') : '';
  if (!ID.test(rawId)) throw new BindingError('invalid_id');
  if (typeof password !== 'string' || !password.isWellFormed()) throw new BindingError('invalid_password');
  const length = [...password].length;
  if (length < 12 || length > 128) throw new BindingError('invalid_password');
  const normalized = rawId.toLowerCase();
  const bytes = Buffer.from(password, 'utf8');
  try {
    const derived = await deriveKey(bytes, `dsh-remote-v2:${normalized}`, 600_000, 64, 'sha256');
    try {
      return {
        id: normalized,
        passwordProof: derived.subarray(0, 32).toString('base64url'),
        contentKey: Buffer.from(derived.subarray(32)),
      };
    } finally {
      derived.fill(0);
    }
  } finally {
    bytes.fill(0);
  }
}

function protect(operation, bytes) {
  // The plugin's supported desktop UI is Windows; retain file-mode protection
  // for developers using the package in an isolated Unix DSH environment.
  if (process.platform !== 'win32') return Promise.resolve(bytes);
  const encoded = Buffer.from(DPAPI_SCRIPT, 'utf16le').toString('base64');
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 8_000,
    });
    let result = '';
    child.stdout.setEncoding('ascii');
    child.stdout.on('data', chunk => { result += chunk; });
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.once('close', code => {
      if (code === 0 && /^[A-Za-z0-9+/]+=*$/.test(result)) resolve(Buffer.from(result, 'base64'));
      else reject(new BindingError('local_storage_failed', 500));
    });
    child.stdin.end(`${operation}\n${bytes.toString('base64')}\n`);
  });
}

function setupFingerprint(settings) {
  return createHash('sha256').update(settings.ownerToken).digest('base64url');
}

export async function readBinding(settings) {
  let saved;
  try {
    saved = await readFile(settings.bindingPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (saved.length > 8192) throw new BindingError('local_storage_failed', 500);
  const plaintext = await protect('decrypt', saved);
  try {
    const parsed = JSON.parse(plaintext.toString('utf8'));
    if (parsed.relayUrl !== settings.relayUrl || parsed.ownerFingerprint !== setupFingerprint(settings)) return null;
    if (typeof parsed.id !== 'string' || !ID.test(parsed.id) || !TOKEN.test(parsed.token)
        || typeof parsed.desktopId !== 'string' || parsed.desktopId.length > 128) {
      throw new BindingError('local_storage_failed', 500);
    }
    return {
      id: parsed.id, desktopId: parsed.desktopId, token: parsed.token, contentKey: decodeContentKey(parsed.contentKey),
    };
  } finally {
    plaintext.fill(0);
  }
}

export async function saveBinding(settings, binding) {
  const bytes = Buffer.from(JSON.stringify({
    ...binding, relayUrl: settings.relayUrl, ownerFingerprint: setupFingerprint(settings),
    contentKey: binding.contentKey.toString('base64url'),
  }), 'utf8');
  const temporary = `${settings.bindingPath}.${randomUUID()}.tmp`;
  try {
    const encoded = await protect('encrypt', bytes);
    await mkdir(dirname(temporary), { recursive: true, mode: 0o700 });
    await writeFile(temporary, encoded, { mode: 0o600, flag: 'wx' });
    await rename(temporary, settings.bindingPath);
  } finally {
    bytes.fill(0);
    await rm(temporary, { force: true });
  }
}

export function clearBinding(settings) {
  return rm(settings.bindingPath, { force: true });
}

function requestRelay(settings, operation, token, body) {
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}` };
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }
    const request = httpsRequest(new URL(operation, settings.relayUrl), {
      method: 'POST', headers, ca: settings.ca, signal: AbortSignal.timeout(12_000),
    }, response => {
      let result = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        result += chunk;
        if (result.length > 4096) response.destroy(new BindingError('invalid_relay_response', 502));
      });
      response.once('error', reject);
      response.once('end', () => {
        if (response.statusCode === 204) return resolve({ status: 204 });
        try {
          resolve({ status: response.statusCode, body: JSON.parse(result) });
        } catch {
          if (response.statusCode === 401) return resolve({ status: 401 });
          reject(new BindingError('invalid_relay_response', 502));
        }
      });
    });
    request.once('error', reject);
    request.end(payload);
  });
}

function relayFailure(status, kind) {
  if (status === 401) return new BindingError(kind === 'login' ? 'invalid_credentials' : 'revoked', 401);
  if (status === 409) return new BindingError('desktop_already_linked', 409);
  if (status === 429) return new BindingError('rate_limited', 429);
  return new BindingError('relay_unavailable', 502);
}

export async function loginRelay(settings, credentials) {
  const { id, passwordProof, contentKey } = await deriveCredentials(credentials);
  try {
    const response = await requestRelay(settings, '/v2/login', settings.ownerToken, {
      role: 'desktop', id, passwordProof, deviceName: hostname().slice(0, 30),
    });
    if (response.status !== 200) throw relayFailure(response.status, 'login');
    const { token, desktopId } = response.body ?? {};
    if (typeof token !== 'string' || !TOKEN.test(token) || typeof desktopId !== 'string'
        || !desktopId || desktopId.length > 128) throw new BindingError('invalid_relay_response', 502);
    return { id, token, desktopId, contentKey };
  } catch (error) {
    contentKey.fill(0);
    throw error;
  }
}

export async function forgetRelay(settings, active) {
  const { status } = await requestRelay(settings, '/v2/forget', active.token);
  if (status !== 204 && status !== 401) throw relayFailure(status, 'forget');
}
