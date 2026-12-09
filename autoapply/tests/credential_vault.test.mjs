import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createCredentialVault,
  createMemoryCredentialVault,
  detectVaultBackend,
  generateStrongAtsPassword,
  normalizeTenantHost,
} from '../autoapply/credential_vault.mjs';
import { assertPrivateFilePermissions } from '../autoapply/file_permissions.mjs';

test('generateStrongAtsPassword enforces length, character classes, and uniqueness', () => {
  assert.throws(() => generateStrongAtsPassword({ length: 11 }), RangeError);
  assert.throws(() => generateStrongAtsPassword({ length: 0 }), RangeError);

  const seen = new Set();
  for (let i = 0; i < 50; i += 1) {
    const pw = generateStrongAtsPassword();
    assert.equal(pw.length, 16);
    assert.ok((pw.match(/[A-Z]/g) || []).length >= 2, 'at least 2 uppercase');
    assert.ok((pw.match(/[a-z]/g) || []).length >= 2, 'at least 2 lowercase');
    assert.ok((pw.match(/[0-9]/g) || []).length >= 2, 'at least 2 digits');
    assert.ok((pw.match(/[!@#$%^&*_\-+=]/g) || []).length >= 2, 'at least 2 symbols');
    assert.equal(/["'\\\s]/.test(pw), false, 'no quotes, backslashes, or spaces');
    seen.add(pw);
  }
  assert.equal(seen.size, 50);

  const longPw = generateStrongAtsPassword({ length: 24 });
  assert.equal(longPw.length, 24);
});

test('normalizeTenantHost extracts lowercase hostname and rejects invalid/credential-bearing inputs', () => {
  assert.equal(
    normalizeTenantHost('https://ACME.wd5.MyWorkdayJobs.com/en-US/Careers'),
    'acme.wd5.myworkdayjobs.com'
  );
  assert.equal(normalizeTenantHost('boards.greenhouse.io'), 'boards.greenhouse.io');
  assert.equal(normalizeTenantHost('  JOBS.LEVER.CO  '), 'jobs.lever.co');

  assert.throws(() => normalizeTenantHost(''));
  assert.throws(() => normalizeTenantHost('   '));
  assert.throws(() => normalizeTenantHost('https://user:pass@acme.wd5.myworkdayjobs.com'));
  assert.throws(() => normalizeTenantHost('user@acme.wd5.myworkdayjobs.com'));
  assert.throws(() => normalizeTenantHost('acme.wd5.myworkdayjobs.com\n'));
  assert.throws(() => normalizeTenantHost('acme.wd5.myworkdayjobs.com\x00'));
  assert.throws(() => normalizeTenantHost('ftp://acme.wd5.myworkdayjobs.com'));
});

test('detectVaultBackend selects platform defaults and respects AUTOAPPLY_VAULT_BACKEND', () => {
  assert.equal(detectVaultBackend({ platform: 'darwin', env: {} }), 'macos_keychain');
  assert.equal(detectVaultBackend({ platform: 'win32', env: {} }), 'windows_dpapi');
  assert.equal(
    detectVaultBackend({
      platform: 'linux',
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
      hasSecretTool: true,
    }),
    'linux_secret_service'
  );
  assert.equal(
    detectVaultBackend({
      platform: 'linux',
      env: {},
      hasSecretTool: true,
    }),
    'encrypted_file'
  );
  assert.equal(
    detectVaultBackend({
      platform: 'linux',
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
      hasSecretTool: false,
    }),
    'encrypted_file'
  );
  assert.equal(detectVaultBackend({ platform: 'freebsd', env: {} }), 'encrypted_file');
  assert.equal(
    detectVaultBackend({
      platform: 'darwin',
      env: { AUTOAPPLY_VAULT_BACKEND: 'encrypted_file' },
    }),
    'encrypted_file'
  );
  assert.throws(() =>
    detectVaultBackend({
      platform: 'darwin',
      env: { AUTOAPPLY_VAULT_BACKEND: 'invalid_backend' },
    })
  );
});

test('encrypted_file AES-256-GCM round-trip, secret-free index, tamper detection, and passphrase mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-enc-'));
  try {
    const vault = createCredentialVault({ pilotDir: dir, backend: 'encrypted_file', env: {} });
    const secret = 'S3cur3!Pass#2027';
    vault.set('https://acme.wd5.myworkdayjobs.com/en-US/Careers', 'ada@example.com', secret, {
      loginUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/login',
    });

    const got = vault.get('acme.wd5.myworkdayjobs.com', 'ada@example.com');
    assert.deepEqual(got, {
      host: 'acme.wd5.myworkdayjobs.com',
      email: 'ada@example.com',
      password: secret,
      backend: 'encrypted_file',
    });

    const meta = vault.listMetadata();
    assert.equal(meta.length, 1);
    assert.equal(meta[0].host, 'acme.wd5.myworkdayjobs.com');
    assert.equal(meta[0].email, 'ada@example.com');
    assert.equal(meta[0].password, undefined);

    const encRaw = readFileSync(join(dir, 'vault.enc.json'), 'utf8');
    assert.equal(encRaw.includes(secret), false, 'ciphertext file must not contain plaintext');
    const indexRaw = readFileSync(join(dir, 'vault-index.json'), 'utf8');
    assert.equal(indexRaw.includes(secret), false, 'index file must not contain plaintext');

    if (process.platform !== 'win32') {
      assertPrivateFilePermissions(join(dir, 'vault.enc.json'));
      assertPrivateFilePermissions(join(dir, 'vault-index.json'));
      assertPrivateFilePermissions(join(dir, '.vault-key'));
    }

    // Tamper detection
    const envelope = JSON.parse(encRaw);
    envelope.ciphertext =
      (envelope.ciphertext.startsWith('aa') ? 'bb' : 'aa') + envelope.ciphertext.slice(2);
    writeFileSync(join(dir, 'vault.enc.json'), JSON.stringify(envelope), 'utf8');
    assert.throws(() => vault.get('acme.wd5.myworkdayjobs.com', 'ada@example.com'));

    // Passphrase mode
    const dir2 = mkdtempSync(join(tmpdir(), 'vault-pass-'));
    try {
      const passVault = createCredentialVault({
        pilotDir: dir2,
        backend: 'encrypted_file',
        env: { AUTOAPPLY_VAULT_PASSPHRASE: 'correct-horse-battery-staple' },
      });
      passVault.set('jobs.lever.co', 'ada@example.com', secret);
      assert.equal(passVault.get('jobs.lever.co', 'ada@example.com')?.password, secret);
      assert.equal(passVault.remove('jobs.lever.co', 'ada@example.com'), true);
      assert.equal(passVault.get('jobs.lever.co', 'ada@example.com'), null);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('macos_keychain passes password via stdin (-i) and never in argv', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-mac-'));
  try {
    const calls = [];
    const execMock = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (cmd === 'security' && args[0] === 'find-internet-password') {
        return 'MockedMacPass!99\n';
      }
      return '';
    };

    const vault = createCredentialVault({
      pilotDir: dir,
      backend: 'macos_keychain',
      execFileSyncFn: execMock,
    });
    const secret = 'MacKeychain!Pass2027';
    vault.set('acme.wd5.myworkdayjobs.com', 'ada@example.com', secret);

    const setCall = calls[0];
    assert.equal(setCall.cmd, 'security');
    assert.deepEqual(setCall.args, ['-i']);
    assert.equal(setCall.args.join(' ').includes(secret), false);
    assert.equal(setCall.opts.input.includes(secret), true);

    const got = vault.get('acme.wd5.myworkdayjobs.com', 'ada@example.com');
    assert.equal(got?.password, 'MockedMacPass!99');

    assert.equal(vault.remove('acme.wd5.myworkdayjobs.com', 'ada@example.com'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('windows_dpapi passes plaintext/ciphertext via stdin and never in argv', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-win-'));
  try {
    const calls = [];
    const execMock = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const script = args[args.length - 1] || '';
      if (script.includes('::Protect(')) {
        return Buffer.from(`PROTECTED:${opts.input}`, 'utf8').toString('base64');
      }
      if (script.includes('::Unprotect(')) {
        const decoded = Buffer.from(opts.input, 'base64').toString('utf8');
        return decoded.replace(/^PROTECTED:/, '');
      }
      return '';
    };

    const vault = createCredentialVault({
      pilotDir: dir,
      backend: 'windows_dpapi',
      execFileSyncFn: execMock,
    });
    const secret = 'WinDpapi!Pass2027';
    vault.set('acme.wd5.myworkdayjobs.com', 'ada@example.com', secret);

    const setCall = calls[0];
    assert.equal(setCall.cmd, 'powershell.exe');
    assert.equal(setCall.args.join(' ').includes(secret), false);
    assert.equal(typeof setCall.opts.input, 'string');

    const got = vault.get('acme.wd5.myworkdayjobs.com', 'ada@example.com');
    assert.equal(got?.password, secret);
    assert.equal(vault.remove('acme.wd5.myworkdayjobs.com', 'ada@example.com'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('linux_secret_service passes password via stdin and falls back to encrypted_file on error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-lin-'));
  try {
    const calls = [];
    const execMock = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      throw new Error('DBus keyring locked');
    };

    const vault = createCredentialVault({
      pilotDir: dir,
      backend: 'linux_secret_service',
      env: {},
      execFileSyncFn: execMock,
    });
    const secret = 'LinuxFallback!2027';
    vault.set('acme.wd5.myworkdayjobs.com', 'ada@example.com', secret);

    assert.equal(calls[0].cmd, 'secret-tool');
    assert.equal(calls[0].args[0], 'store');
    assert.equal(calls[0].args.join(' ').includes(secret), false);
    assert.equal(calls[0].opts.input, secret);

    // Falls back to encrypted_file seamlessly
    const got = vault.get('acme.wd5.myworkdayjobs.com', 'ada@example.com');
    assert.equal(got?.password, secret);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportChromeCsv writes RFC-4180 CSV with 0600 permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-csv-'));
  try {
    const vault = createMemoryCredentialVault();
    const secret = 'P@ss"with,quotes!';
    vault.set('https://acme.wd5.myworkdayjobs.com/en-US/Careers', 'ada@example.com', secret, {
      loginUrl: 'https://acme.wd5.myworkdayjobs.com/login',
    });

    const csvPath = join(dir, 'chrome-passwords.csv');
    const res = vault.exportChromeCsv(csvPath);
    assert.deepEqual(res, { path: csvPath, count: 1 });

    const content = readFileSync(csvPath, 'utf8');
    const lines = content.trim().split('\n');
    assert.equal(lines[0], 'name,url,username,password,note');
    assert.ok(lines[1].includes('"P@ss""with,quotes!"'));

    if (process.platform !== 'win32') {
      assertPrivateFilePermissions(csvPath);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createMemoryCredentialVault full round-trip', () => {
  const vault = createMemoryCredentialVault();
  assert.equal(vault.backend, 'memory');
  vault.set('boards.greenhouse.io', 'ada@example.com', 'MemPass!123');
  assert.equal(vault.get('boards.greenhouse.io', 'ada@example.com')?.password, 'MemPass!123');
  assert.equal(vault.listMetadata().length, 1);
  assert.equal(vault.remove('boards.greenhouse.io', 'ada@example.com'), true);
  assert.equal(vault.get('boards.greenhouse.io', 'ada@example.com'), null);
  assert.equal(vault.listMetadata().length, 0);
});

test('validatePassword rejects control characters without echoing password', () => {
  const vault = createMemoryCredentialVault();
  for (const bad of ['line1\nline2', 'line1\rline2', 'null\x00byte']) {
    assert.throws(
      () => vault.set('acme.wd5.myworkdayjobs.com', 'ada@example.com', bad),
      (err) => err instanceof Error && !err.message.includes(bad)
    );
  }
});

test('macos_keychain escapes quotes, backslashes, and symbols in stdin command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-mac-esc-'));
  try {
    const calls = [];
    const execMock = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return '';
    };
    const vault = createCredentialVault({
      pilotDir: dir,
      backend: 'macos_keychain',
      execFileSyncFn: execMock,
    });
    const secret = 'P@ss"word\\$!#';
    vault.set('acme.wd5.myworkdayjobs.com', 'ada@example.com', secret);
    assert.equal(calls[0].args.join(' ').includes(secret), false);
    assert.ok(calls[0].opts.input.includes('"P@ss\\"word\\\\$!#"'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('windows_dpapi throws when powershell returns empty output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-win-empty-'));
  try {
    const vault = createCredentialVault({
      pilotDir: dir,
      backend: 'windows_dpapi',
      execFileSyncFn: () => '   \n',
    });
    assert.throws(
      () => vault.set('acme.wd5.myworkdayjobs.com', 'ada@example.com', 'ValidPass!2027'),
      /Windows DPAPI/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('Fix #11: encrypted_file and vault-index.json use file locks and preserve 0600 permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-lock-'));
  try {
    const vault = createCredentialVault({
      pilotDir: dir,
      backend: 'encrypted_file',
      env: { AUTOAPPLY_VAULT_PASSPHRASE: 'synthetic-passphrase-1' },
    });
    vault.set('acme.wd5.myworkdayjobs.com', 'ada@example.test', 'ValidPass!2027');
    vault.set('beta.wd5.myworkdayjobs.com', 'ada@example.test', 'ValidPass!2028');
    assert.equal(vault.listMetadata().length, 2);
    assert.equal(statSync(join(dir, 'vault.enc.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'vault-index.json')).mode & 0o777, 0o600);
    assert.equal(existsSync(join(dir, 'vault.enc.json.lock')), false);
    assert.equal(existsSync(join(dir, 'vault-index.json.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
