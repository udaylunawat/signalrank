import { execFileSync } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireFileLock, releaseFileLock } from './pilot_guard.mjs';

const UPPERCASE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWERCASE_CHARS = 'abcdefghijklmnopqrstuvwxyz';
const DIGIT_CHARS = '0123456789';
const SYMBOL_CHARS = '!@#$%^&*_-+=';
const ALL_PASSWORD_CHARS = UPPERCASE_CHARS + LOWERCASE_CHARS + DIGIT_CHARS + SYMBOL_CHARS;

const VALID_BACKENDS = new Set([
  'macos_keychain',
  'windows_dpapi',
  'linux_secret_service',
  'encrypted_file',
  'memory',
]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Unbiased CSPRNG integer in [0, max) using rejection sampling over randomBytes.
 */
function csprngInt(max) {
  if (!Number.isInteger(max) || max <= 0 || max > 0xffffffff) {
    throw new RangeError('max must be a positive 32-bit integer');
  }
  const limit = 0x100000000 - (0x100000000 % max);
  while (true) {
    const val = randomBytes(4).readUInt32BE(0);
    if (val < limit) {
      return val % max;
    }
  }
}

function pickRandomChar(alphabet) {
  return alphabet[csprngInt(alphabet.length)];
}

/**
 * Generate a strong, ATS-safe password using CSPRNG with rejection sampling.
 * Guarantees at least 2 uppercase, 2 lowercase, 2 digits, and 2 ATS-safe symbols.
 */
export function generateStrongAtsPassword({ length = 16 } = {}) {
  if (!Number.isInteger(length) || length < 12) {
    throw new RangeError('Password length must be an integer >= 12');
  }

  const chars = [
    pickRandomChar(UPPERCASE_CHARS),
    pickRandomChar(UPPERCASE_CHARS),
    pickRandomChar(LOWERCASE_CHARS),
    pickRandomChar(LOWERCASE_CHARS),
    pickRandomChar(DIGIT_CHARS),
    pickRandomChar(DIGIT_CHARS),
    pickRandomChar(SYMBOL_CHARS),
    pickRandomChar(SYMBOL_CHARS),
  ];

  while (chars.length < length) {
    chars.push(pickRandomChar(ALL_PASSWORD_CHARS));
  }

  // CSPRNG Fisher-Yates shuffle
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = csprngInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

/**
 * Normalize a URL or bare hostname to a lowercase hostname.
 * Rejects empty, credential-bearing, or control-character inputs.
 */
export function normalizeTenantHost(rawUrlOrHost) {
  if (typeof rawUrlOrHost !== 'string') {
    throw new TypeError('Tenant host or URL must be a non-empty string');
  }
  if (CONTROL_CHAR_RE.test(rawUrlOrHost)) {
    throw new Error('Tenant host or URL contains invalid control characters');
  }
  const trimmed = rawUrlOrHost.trim();
  if (!trimmed) {
    throw new Error('Tenant host or URL must not be empty');
  }
  if (/\s/.test(trimmed)) {
    throw new Error('Tenant host or URL contains invalid whitespace');
  }

  let parsed;
  if (trimmed.includes('://')) {
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Invalid tenant URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Tenant URL must use http or https');
    }
  } else {
    if (trimmed.includes('@')) {
      throw new Error('Tenant host must not contain credentials');
    }
    try {
      parsed = new URL(`https://${trimmed}`);
    } catch {
      throw new Error('Invalid tenant host');
    }
  }

  if (parsed.username || parsed.password) {
    throw new Error('Tenant URL must not contain embedded credentials');
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || CONTROL_CHAR_RE.test(host) || /["'\\]/.test(host)) {
    throw new Error('Invalid normalized tenant host');
  }
  return host;
}

function validateEmail(email) {
  if (typeof email !== 'string') {
    throw new TypeError('Account email must be a string');
  }
  const trimmed = email.trim();
  if (!trimmed) {
    throw new Error('Account email must not be empty');
  }
  if (CONTROL_CHAR_RE.test(trimmed) || /["'\\]/.test(trimmed)) {
    throw new Error('Account email contains invalid characters');
  }
  return trimmed;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string');
  }
  if (CONTROL_CHAR_RE.test(password)) {
    throw new Error('Password contains invalid control characters');
  }
}

function probeSecretToolAvailable(execFileSyncFn = execFileSync) {
  try {
    execFileSyncFn('secret-tool', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect the appropriate credential vault backend for the current platform/environment.
 */
export function detectVaultBackend({
  platform = process.platform,
  env = process.env,
  hasSecretTool = null,
} = {}) {
  const override = env?.AUTOAPPLY_VAULT_BACKEND;
  if (override !== undefined && override !== '') {
    if (!VALID_BACKENDS.has(override)) {
      throw new Error(`Unsupported AUTOAPPLY_VAULT_BACKEND: ${override}`);
    }
    return override;
  }

  if (platform === 'darwin') {
    return 'macos_keychain';
  }
  if (platform === 'win32') {
    return 'windows_dpapi';
  }
  if (platform === 'linux') {
    const secretToolOk =
      typeof hasSecretTool === 'function'
        ? Boolean(hasSecretTool())
        : hasSecretTool !== null
          ? Boolean(hasSecretTool)
          : probeSecretToolAvailable();
    if (secretToolOk && Boolean(env?.DBUS_SESSION_BUS_ADDRESS)) {
      return 'linux_secret_service';
    }
    return 'encrypted_file';
  }
  return 'encrypted_file';
}

function writeFileAtomicPrivate(filePath, content, { encoding = 'utf8' } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`
  );
  try {
    writeFileSync(tmpPath, content, { encoding, mode: 0o600, flag: 'wx' });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on platforms without POSIX chmod
    }
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort on platforms without POSIX chmod
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function csvEscape(value) {
  const str = String(value ?? '');
  return `"${str.replace(/"/g, '""')}"`;
}

function writeChromeCsvFile(outputPath, entries) {
  const lines = ['name,url,username,password,note'];
  for (const entry of entries) {
    const url = entry.loginUrl || `https://${entry.host}`;
    lines.push(
      [
        csvEscape(entry.host),
        csvEscape(url),
        csvEscape(entry.email),
        csvEscape(entry.password),
        csvEscape(`AutoApply ATS (${entry.backend})`),
      ].join(',')
    );
  }
  writeFileAtomicPrivate(outputPath, `${lines.join('\n')}\n`, { encoding: 'utf8' });
  return { path: outputPath, count: entries.length };
}

function makeEntryKey(host, email) {
  return `${host}\0${email}`;
}

function readIndex(indexPath) {
  if (!existsSync(indexPath)) {
    return [];
  }
  const raw = readFileSync(indexPath, 'utf8');
  if (!raw.trim()) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function writeIndex(indexPath, entries) {
  const sanitized = entries.map((e) => ({
    host: e.host,
    email: e.email,
    loginUrl: e.loginUrl ?? null,
    backend: e.backend,
    updated_at: e.updated_at,
  }));
  writeFileAtomicPrivate(indexPath, `${JSON.stringify(sanitized, null, 2)}\n`);
}

function withFileLock(targetPath, fn) {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const handle = acquireFileLock(`${targetPath}.lock`);
  try {
    return fn();
  } finally {
    releaseFileLock(handle);
  }
}

function upsertIndexEntry(indexPath, { host, email, loginUrl, backend }) {
  return withFileLock(indexPath, () => {
    const entries = readIndex(indexPath);
    const now = new Date().toISOString();
    const next = entries.filter((e) => !(e.host === host && e.email === email));
    next.push({
      host,
      email,
      loginUrl: loginUrl ?? null,
      backend,
      updated_at: now,
    });
    writeIndex(indexPath, next);
  });
}

function removeIndexEntry(indexPath, host, email) {
  return withFileLock(indexPath, () => {
    const entries = readIndex(indexPath);
    const next = entries.filter((e) => !(e.host === host && e.email === email));
    const removed = next.length !== entries.length;
    if (removed) {
      writeIndex(indexPath, next);
    }
    return removed;
  });
}

// --- Backend: encrypted_file (AES-256-GCM) ---

function createEncryptedFileStore({ pilotDir, env }) {
  const vaultPath = join(pilotDir, 'vault.enc.json');
  const keyPath = join(pilotDir, '.vault-key');

  function getOrCreateKey(saltHex) {
    const passphrase = env?.AUTOAPPLY_VAULT_PASSPHRASE;
    if (typeof passphrase === 'string' && passphrase.length > 0) {
      return {
        key: scryptSync(passphrase, Buffer.from(saltHex, 'hex'), 32),
        mode: 'passphrase',
      };
    }

    if (!existsSync(keyPath)) {
      mkdirSync(pilotDir, { recursive: true, mode: 0o700 });
      const rawKey = randomBytes(32).toString('hex');
      try {
        writeFileSync(keyPath, rawKey, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        try {
          chmodSync(keyPath, 0o600);
        } catch {
          // Best-effort
        }
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
    }

    const keyHex = readFileSync(keyPath, 'utf8').trim();
    return {
      key: Buffer.from(keyHex, 'hex'),
      mode: 'keyfile',
    };
  }

  function loadMap() {
    if (!existsSync(vaultPath)) {
      return {};
    }
    const envelope = JSON.parse(readFileSync(vaultPath, 'utf8'));
    if (envelope?.alg !== 'aes-256-gcm') {
      throw new Error('Unsupported encrypted vault algorithm');
    }
    const { key } = getOrCreateKey(envelope.salt);
    if (key.length !== 32) {
      throw new Error('Invalid encrypted vault key length');
    }
    const iv = Buffer.from(envelope.iv, 'hex');
    if (iv.length !== 12) {
      throw new Error('Invalid encrypted vault IV length');
    }
    const authTag = Buffer.from(envelope.authTag, 'hex');
    if (authTag.length !== 16) {
      throw new Error('Invalid encrypted vault authTag length');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'hex')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(plaintext);
  }

  function saveMap(map) {
    const salt = randomBytes(16).toString('hex');
    const { key } = getOrCreateKey(salt);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(map), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const envelope = {
      v: 1,
      alg: 'aes-256-gcm',
      salt,
      iv: iv.toString('hex'),
      authTag: authTag.toString('hex'),
      ciphertext: ciphertext.toString('hex'),
    };
    writeFileAtomicPrivate(vaultPath, `${JSON.stringify(envelope, null, 2)}\n`);
  }

  return {
    get(host, email) {
      const map = loadMap();
      const val = map[makeEntryKey(host, email)];
      return typeof val === 'string' ? val : null;
    },
    set(host, email, password) {
      return withFileLock(vaultPath, () => {
        const map = loadMap();
        map[makeEntryKey(host, email)] = password;
        saveMap(map);
      });
    },
    remove(host, email) {
      return withFileLock(vaultPath, () => {
        const map = loadMap();
        const key = makeEntryKey(host, email);
        if (!(key in map)) return false;
        delete map[key];
        saveMap(map);
        return true;
      });
    },
  };
}

// --- Backend: macos_keychain ---

function escapeSecurityInteractiveArg(val) {
  return `"${String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function createMacosKeychainStore({ execFileSyncFn }) {
  return {
    get(host, email) {
      try {
        const out = execFileSyncFn(
          'security',
          [
            'find-internet-password',
            '-s',
            host,
            '-a',
            email,
            '-l',
            `autoapply-ats:${host}`,
            '-w',
          ],
          { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
        );
        const password = String(out ?? '').replace(/\r?\n$/, '');
        return password.length > 0 ? password : null;
      } catch {
        return null;
      }
    },
    set(host, email, password) {
      // Pass password via stdin (-i interactive mode) so it never appears in process argv.
      const cmd = [
        'add-internet-password',
        '-U',
        '-a',
        escapeSecurityInteractiveArg(email),
        '-s',
        escapeSecurityInteractiveArg(host),
        '-l',
        escapeSecurityInteractiveArg(`autoapply-ats:${host}`),
        '-w',
        escapeSecurityInteractiveArg(password),
      ].join(' ');
      try {
        execFileSyncFn('security', ['-i'], {
          input: `${cmd}\n`,
          encoding: 'utf8',
        });
      } catch {
        throw new Error(`Failed to store credential in macOS Keychain for ${host}`);
      }
    },
    remove(host, email) {
      try {
        execFileSyncFn(
          'security',
          [
            'delete-internet-password',
            '-s',
            host,
            '-a',
            email,
            '-l',
            `autoapply-ats:${host}`,
          ],
          { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}

// --- Backend: windows_dpapi ---

function createWindowsDpapiStore({ pilotDir, execFileSyncFn }) {
  const dpapiPath = join(pilotDir, 'vault.dpapi');

  function protectString(plaintext) {
    const b64 = Buffer.from(plaintext, 'utf8').toString('base64');
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.Security',
      '$b64 = [Console]::In.ReadToEnd().Trim()',
      '$bytes = [Convert]::FromBase64String($b64)',
      "$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')",
      '[Console]::Out.Write([Convert]::ToBase64String($protected))',
    ].join('; ');
    try {
      const out = execFileSyncFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          input: b64,
          encoding: 'utf8',
          windowsHide: true,
        }
      ).trim();
      if (!out) {
        throw new Error('Empty DPAPI output');
      }
      return out;
    } catch {
      throw new Error('Failed to encrypt credential store with Windows DPAPI');
    }
  }

  function unprotectString(cipherB64) {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.Security',
      '$b64 = [Console]::In.ReadToEnd().Trim()',
      '$bytes = [Convert]::FromBase64String($b64)',
      "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')",
      '[Console]::Out.Write([Convert]::ToBase64String($plain))',
    ].join('; ');
    try {
      const plainB64 = execFileSyncFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          input: cipherB64.trim(),
          encoding: 'utf8',
          windowsHide: true,
        }
      ).trim();
      if (!plainB64) {
        throw new Error('Empty DPAPI output');
      }
      return Buffer.from(plainB64, 'base64').toString('utf8');
    } catch {
      throw new Error('Failed to decrypt credential store with Windows DPAPI');
    }
  }

  function loadMap() {
    if (!existsSync(dpapiPath)) return {};
    const cipherB64 = readFileSync(dpapiPath, 'utf8').trim();
    if (!cipherB64) return {};
    return JSON.parse(unprotectString(cipherB64));
  }

  function saveMap(map) {
    const protectedB64 = protectString(JSON.stringify(map));
    writeFileAtomicPrivate(dpapiPath, `${protectedB64}\n`);
  }

  return {
    get(host, email) {
      const map = loadMap();
      const val = map[makeEntryKey(host, email)];
      return typeof val === 'string' ? val : null;
    },
    set(host, email, password) {
      return withFileLock(dpapiPath, () => {
        const map = loadMap();
        map[makeEntryKey(host, email)] = password;
        saveMap(map);
      });
    },
    remove(host, email) {
      return withFileLock(dpapiPath, () => {
        const map = loadMap();
        const key = makeEntryKey(host, email);
        if (!(key in map)) return false;
        delete map[key];
        saveMap(map);
        return true;
      });
    },
  };
}

// --- Backend: linux_secret_service (with encrypted_file runtime fallback) ---

function createLinuxSecretServiceStore({ pilotDir, env, execFileSyncFn }) {
  const fallback = createEncryptedFileStore({ pilotDir, env });

  return {
    get(host, email) {
      try {
        const out = execFileSyncFn(
          'secret-tool',
          ['lookup', 'service', 'autoapply-ats', 'host', host, 'account', email],
          { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
        );
        const password = String(out ?? '').replace(/\r?\n$/, '');
        if (password.length > 0) return password;
      } catch {
        // Fall through to encrypted_file fallback
      }
      return fallback.get(host, email);
    },
    set(host, email, password) {
      try {
        execFileSyncFn(
          'secret-tool',
          [
            'store',
            '--label',
            `AutoApply ATS (${host})`,
            'service',
            'autoapply-ats',
            'host',
            host,
            'account',
            email,
          ],
          { input: password, encoding: 'utf8' }
        );
      } catch {
        fallback.set(host, email, password);
      }
    },
    remove(host, email) {
      let removed = false;
      try {
        execFileSyncFn(
          'secret-tool',
          ['clear', 'service', 'autoapply-ats', 'host', host, 'account', email],
          { encoding: 'utf8' }
        );
        removed = true;
      } catch {
        // Ignore and try fallback
      }
      const fallbackRemoved = fallback.remove(host, email);
      return removed || fallbackRemoved;
    },
  };
}

/**
 * Create an in-memory credential vault for fast, zero-disk-side-effect tests.
 */
export function createMemoryCredentialVault() {
  const store = new Map();
  const metadata = new Map();

  return {
    backend: 'memory',
    get(hostOrUrl, email) {
      const host = normalizeTenantHost(hostOrUrl);
      const validEmail = validateEmail(email);
      const key = makeEntryKey(host, validEmail);
      const password = store.get(key);
      if (password === undefined) return null;
      return { host, email: validEmail, password, backend: 'memory' };
    },
    set(hostOrUrl, email, password, { loginUrl = null } = {}) {
      const host = normalizeTenantHost(hostOrUrl);
      const validEmail = validateEmail(email);
      validatePassword(password);
      const key = makeEntryKey(host, validEmail);
      store.set(key, password);
      metadata.set(key, {
        host,
        email: validEmail,
        loginUrl: loginUrl ?? null,
        backend: 'memory',
        updated_at: new Date().toISOString(),
      });
    },
    remove(hostOrUrl, email) {
      const host = normalizeTenantHost(hostOrUrl);
      const validEmail = validateEmail(email);
      const key = makeEntryKey(host, validEmail);
      const deleted = store.delete(key);
      metadata.delete(key);
      return deleted;
    },
    listMetadata() {
      return Array.from(metadata.values());
    },
    exportChromeCsv(outputPath) {
      const entries = [];
      for (const [key, meta] of metadata.entries()) {
        const password = store.get(key);
        if (password !== undefined) {
          entries.push({ ...meta, password });
        }
      }
      return writeChromeCsvFile(outputPath, entries);
    },
  };
}

/**
 * Create a cross-platform credential vault backed by OS keyring, DPAPI, or AES-256-GCM file.
 */
export function createCredentialVault({
  pilotDir,
  backend = null,
  platform = process.platform,
  env = process.env,
  execFileSyncFn = execFileSync,
} = {}) {
  const resolvedBackend =
    backend ||
    detectVaultBackend({
      platform,
      env,
      hasSecretTool: () => probeSecretToolAvailable(execFileSyncFn),
    });
  if (!VALID_BACKENDS.has(resolvedBackend)) {
    throw new Error(`Unsupported vault backend: ${resolvedBackend}`);
  }
  if (resolvedBackend === 'memory') {
    return createMemoryCredentialVault();
  }
  if (typeof pilotDir !== 'string' || !pilotDir.trim()) {
    throw new Error('pilotDir is required for persistent credential vault');
  }

  const indexPath = join(pilotDir, 'vault-index.json');
  let store;
  if (resolvedBackend === 'macos_keychain') {
    store = createMacosKeychainStore({ execFileSyncFn });
  } else if (resolvedBackend === 'windows_dpapi') {
    store = createWindowsDpapiStore({ pilotDir, execFileSyncFn });
  } else if (resolvedBackend === 'linux_secret_service') {
    store = createLinuxSecretServiceStore({ pilotDir, env, execFileSyncFn });
  } else {
    store = createEncryptedFileStore({ pilotDir, env });
  }

  return {
    backend: resolvedBackend,
    get(hostOrUrl, email) {
      const host = normalizeTenantHost(hostOrUrl);
      const validEmail = validateEmail(email);
      const password = store.get(host, validEmail);
      if (password === null) return null;
      return { host, email: validEmail, password, backend: resolvedBackend };
    },
    set(hostOrUrl, email, password, { loginUrl = null } = {}) {
      const host = normalizeTenantHost(hostOrUrl);
      const validEmail = validateEmail(email);
      validatePassword(password);
      store.set(host, validEmail, password);
      upsertIndexEntry(indexPath, {
        host,
        email: validEmail,
        loginUrl,
        backend: resolvedBackend,
      });
    },
    remove(hostOrUrl, email) {
      const host = normalizeTenantHost(hostOrUrl);
      const validEmail = validateEmail(email);
      const removedFromStore = store.remove(host, validEmail);
      const removedFromIndex = removeIndexEntry(indexPath, host, validEmail);
      return removedFromStore || removedFromIndex;
    },
    listMetadata() {
      return readIndex(indexPath);
    },
    exportChromeCsv(outputPath) {
      const entries = [];
      for (const meta of readIndex(indexPath)) {
        const password = store.get(meta.host, meta.email);
        if (password !== null) {
          entries.push({ ...meta, password });
        }
      }
      return writeChromeCsvFile(outputPath, entries);
    },
  };
}
