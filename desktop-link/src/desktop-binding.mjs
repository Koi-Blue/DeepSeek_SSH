import { spawn } from 'node:child_process';
import { createHash, pbkdf2, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { decodeContentKey } from './box.mjs';
import { relayAddress } from './desktop-config.mjs';
import { isProtectedLinux, protectLinux, unprotectLinux } from './linux-keyring.mjs';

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

function protect(operation, bytes, path) {
  if (process.platform === 'linux') {
    return operation === 'encrypt' ? protectLinux(bytes, path) : unprotectLinux(bytes, path);
  }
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
  if (saved.length > 16384) throw new BindingError('local_storage_failed', 500);
  const migrate = process.platform === 'linux' && !isProtectedLinux(saved);
  const plaintext = migrate ? saved : await protect('decrypt', saved, settings.bindingPath);
  try {
    const parsed = JSON.parse(plaintext.toString('utf8'));
    const pc = settings.role === 'pc';
    if (pc) {
      if (parsed.role !== 'pc' || relayAddress(parsed.relayUrl).relayUrl !== parsed.relayUrl) {
        throw new BindingError('local_storage_failed', 500);
      }
    } else if (parsed.role || parsed.relayUrl !== settings.relayUrl || parsed.ownerFingerprint !== setupFingerprint(settings)) {
      return null;
    }
    // An older PC token was issued without host approval and cannot be renewed.
    if (pc && !parsed.refreshToken && typeof parsed.token === 'string' && TOKEN.test(parsed.token)) {
      await clearBinding(settings);
      throw new BindingError('revoked', 401);
    }
    const secret = pc ? parsed.refreshToken : parsed.token;
    if (typeof parsed.id !== 'string' || !ID.test(parsed.id) || typeof secret !== 'string' || !TOKEN.test(secret)
        || typeof parsed.desktopId !== 'string' || !parsed.desktopId || parsed.desktopId.length > 128) {
      throw new BindingError('local_storage_failed', 500);
    }
    if (pc && migrate) throw new BindingError('local_storage_failed', 500);
    const active = {
      id: parsed.id, desktopId: parsed.desktopId, contentKey: decodeContentKey(parsed.contentKey),
      ...(pc ? { relayUrl: parsed.relayUrl, refreshToken: secret } : { token: secret }),
    };
    if (migrate) {
      try {
        await saveBinding(settings, active);
      } catch (error) {
        active.contentKey.fill(0);
        throw error;
      }
    }
    return active;
  } finally {
    plaintext.fill(0);
  }
}

export async function saveBinding(settings, binding) {
  const bytes = Buffer.from(JSON.stringify({
    id: binding.id, desktopId: binding.desktopId, relayUrl: settings.relayUrl,
    ...(settings.role === 'pc' ? { role: 'pc', refreshToken: binding.refreshToken }
      : { token: binding.token, ownerFingerprint: setupFingerprint(settings) }),
    contentKey: binding.contentKey.toString('base64url'),
  }), 'utf8');
  const temporary = `${settings.bindingPath}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(temporary), { recursive: true, mode: 0o700 });
    const encoded = await protect('encrypt', bytes, settings.bindingPath);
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
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    if (operation === '/v2/login' && body?.role === 'desktop') headers['x-dsh-pc-approval'] = '1';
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
        if (response.statusCode === 204 || (response.statusCode === 202 && !result)) return resolve({ status: response.statusCode });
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
    const pc = settings.role === 'pc';
    const response = await requestRelay(settings, '/v2/login', pc ? undefined : settings.ownerToken, {
      role: pc ? 'pc' : 'desktop', id, passwordProof, deviceName: hostname().slice(0, 30),
      ...(pc && { approvalRequired: true }),
    });
    if (pc) {
      if (response.status === 200 || response.status === 400) throw new BindingError('relay_upgrade_required', 400);
      if (response.status === 404) throw new BindingError('desktop_not_registered', 404);
      if (response.status === 409) {
        throw new BindingError(response.body?.error === 'pc_pending' ? 'pc_pending' : 'desktop_offline', 409);
      }
      if (response.status !== 202) throw relayFailure(response.status, 'login');
      const { ticket, code, expiresAt, desktopId } = response.body ?? {};
      if (typeof ticket !== 'string' || !TOKEN.test(ticket) || typeof code !== 'string' || !/^\d{6}$/.test(code)
          || !Number.isFinite(Date.parse(expiresAt)) || !validDeviceId(desktopId)) {
        throw new BindingError('invalid_relay_response', 502);
      }
      return { id, ticket, code, expiresAt, desktopId, contentKey };
    }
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

export function validDeviceId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{20}$/.test(id);
}

export async function pcAccess(settings, active) {
  const claim = Boolean(active.ticket);
  const { status, body } = await requestRelay(settings, claim ? '/v2/pc/claim' : '/v2/pc/refresh',
    claim ? active.ticket : active.refreshToken);
  if (claim && status === 202) return null;
  if ([401, 403, 410].includes(status)) throw new BindingError(claim ? 'approval_expired' : 'revoked', status);
  if (status !== 200) throw relayFailure(status, 'refresh');
  const { token, refreshToken, desktopId, expiresAt } = body ?? {};
  if (desktopId !== active.desktopId || typeof token !== 'string' || !TOKEN.test(token)
      || !Number.isFinite(Date.parse(expiresAt)) || claim && (typeof refreshToken !== 'string' || !TOKEN.test(refreshToken))) {
    throw new BindingError('invalid_relay_response', 502);
  }
  return { token, expiresAt, refreshToken: claim ? refreshToken : active.refreshToken };
}

export async function pcAction(settings, active, action, body) {
  const { status } = await requestRelay(settings, '/v2/pc/' + action,
    action === 'cancel' ? active.ticket : active.token, body);
  if (status === 410 && action === 'cancel') return;
  if (status === 410) throw new BindingError('approval_expired', 410);
  if (status !== 204) throw new BindingError(action === 'revoke' ? 'pc_revoke_failed' : 'approval_failed', 409);
}

export async function phoneAccess(settings, active, allow) {
  const result = await requestRelay(settings, allow ? '/v2/phone/allow' : '/v2/phone/cancel', active.token);
  if (!allow && result.status === 204) return undefined;
  if (allow && result.status === 200 && Number.isFinite(Date.parse(result.body?.expiresAt))) return result.body.expiresAt;
  throw new BindingError('phone_allow_failed', 409);
}

export async function logoutPC(settings, active) {
  const { status } = await requestRelay(settings, '/v2/logout', active.refreshToken);
  if (status !== 204 && status !== 401) throw new BindingError('logout_unavailable', 502);
}

export async function forgetRelay(settings, active) {
  const { status } = await requestRelay(settings, '/v2/forget', active.token);
  if (status !== 204 && status !== 401) throw relayFailure(status, 'forget');
}
