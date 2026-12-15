import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// scrypt (N=32768) derivations under parallel-agent CPU contention need room.
vi.setConfig({ testTimeout: 60_000 });

import {
  clearRegisteredRedactions,
  registerRedactedSecret,
  scrubSensitiveText,
  scrubUnknown,
} from '../server/dlp.ts';
import {
  decryptVaultSecret,
  encryptVaultSecret,
  extractDomainHost,
  generateTotpCode,
  isDomainInScope,
  maskLoginId,
  maskSecretValue,
  parseTotpInput,
} from '../server/vaultCrypto.ts';

// db.ts opens MARK_DB_PATH at import time; force the in-memory DB before the
// lazily imported vault/db modules load so no test ever touches data/mark.db.
process.env.MARK_DB_PATH = ':memory:';
let vaultMod: typeof import('../server/vault.ts');
let dbMod: typeof import('../server/db.ts');
beforeAll(async () => {
  dbMod = await import('../server/db.ts');
  vaultMod = await import('../server/vault.ts');
});

function withEnv(patch: Record<string, string | undefined>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(patch)) {
    saved.set(key, process.env[key]);
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try {
    fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

afterEach(() => {
  clearRegisteredRedactions();
  vi.restoreAllMocks();
});

test('scrubs registered secrets in exact, case-variant, grouped-code and spaced-seed forms without leaking a hash fingerprint', () => {
  const email = 'CaseUser@Example.com';
  const code = '482910';
  const seed = 'JBSWY3DPEHPK3PXP';
  registerRedactedSecret(email);
  registerRedactedSecret(code);
  registerRedactedSecret(seed);

  const out = scrubSensitiveText(
    `a CASEUSER@EXAMPLE.COM b 482 910 c 482-910 d JBSW Y3DP EHPK 3PXP e ${email} ${code} ${seed}`,
  );
  expect(out.toLowerCase()).not.toContain('caseuser@example.com');
  expect(out).not.toContain('482910');
  expect(out).not.toContain('482 910');
  expect(out).not.toContain('482-910');
  expect(out).not.toContain(seed);
  expect(out).not.toContain('JBSW Y3DP EHPK 3PXP');
  expect(out).toContain('[REDACTED:VAULT#');
  // The tag must not be a truncated hash of the secret: for a 6-digit code a
  // 32-bit hash prefix is brute-forceable straight out of scrubbed output.
  for (const secret of [email, code, seed]) {
    const hashPrefix = crypto.createHash('sha256').update(secret).digest('hex').slice(0, 8);
    expect(out).not.toContain(hashPrefix);
  }
});

test('longest registered secret wins over its own prefix', () => {
  registerRedactedSecret('zebra9');
  registerRedactedSecret('zebra9TAIL99');
  const out = scrubSensitiveText('leak zebra9TAIL99 end');
  expect(out).not.toContain('zebra9TAIL99');
  expect(out).not.toContain('TAIL99');
});

test('pattern scrubs cover auth headers, JWT, AWS, slack, credential assignments, Luhn cards and truncated PEM', () => {
  const knownBad = [
    'abcdefghijklmnopqrstuvwxyz0123456789',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123',
    'AKIAIOSFODNN7EXAMPLE',
    'xoxb-123456789012-abcdefghijkl',
    'hunter2secret99',
    'jsonsecretvalue99',
    '4111 1111 1111 1111',
    '4111111111111111',
    'truncatedkeymaterial99',
  ];
  const input = [
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    `jwt ${knownBad[1]} end`,
    'aws AKIAIOSFODNN7EXAMPLE end',
    'slack xoxb-123456789012-abcdefghijkl end',
    'password: hunter2secret99 next',
    '{"api_key":"jsonsecretvalue99"}',
    'card 4111 1111 1111 1111 end',
    'card2 4111111111111111 end',
    'order 1234567890123456 stays',
    'the deploy finished at noon',
    '-----BEGIN PRIVATE KEY-----',
    'truncatedkeymaterial99',
  ].join('\n');
  const out = scrubSensitiveText(input);
  for (const bad of knownBad) {
    expect(out).not.toContain(bad);
  }
  expect(out).not.toContain('-----BEGIN PRIVATE KEY-----');
  // Non-Luhn digit strings and ordinary prose survive: scrubbing is surgical.
  expect(out).toContain('1234567890123456');
  expect(out).toContain('the deploy finished at noon');
  expect(out).toContain('[REDACTED:CARD]');
  expect(out).toContain('[REDACTED:CREDENTIAL]');
});

test('scrubUnknown scrubs object keys and survives circular structures', () => {
  const secret = 'key-position-secret-42';
  registerRedactedSecret(secret);
  const circular: Record<string, unknown> = { label: `value ${secret}`, [secret]: 'keyed', list: [secret] };
  circular.self = circular;
  const out = scrubUnknown(circular) as Record<string, unknown>;
  const dumped = JSON.stringify(out);
  expect(dumped).not.toContain(secret);
  expect(Object.keys(out).some((k) => k.includes(secret))).toBe(false);
  expect(out.self).toBe('[REDACTED:CIRCULAR]');
});

test('re-registering refreshes the DLP TTL; sub-4-char values are ignored', () => {
  let now = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const secret = 'ttl-refresh-secret-value';
  registerRedactedSecret(secret);
  now += 50 * 60 * 1000;
  registerRedactedSecret(secret);
  now += 50 * 60 * 1000; // 100m after first registration, 50m after refresh
  expect(scrubSensitiveText(`x ${secret}`)).not.toContain(secret);
  now += 11 * 60 * 1000; // 61m after the refresh: expired
  expect(scrubSensitiveText(`x ${secret}`)).toContain(secret);

  vi.restoreAllMocks();
  clearRegisteredRedactions();
  registerRedactedSecret('wxyz');
  expect(scrubSensitiveText('a wxyz b')).not.toContain('wxyz');
  registerRedactedSecret('q7!');
  expect(scrubSensitiveText('a q7! b')).toContain('q7!');
});

test('DLP registry evicts the oldest entry beyond the cap', () => {
  for (let i = 0; i < 260; i++) {
    registerRedactedSecret(`evict-secret-${i}-padding`);
  }
  expect(scrubSensitiveText('x evict-secret-0-padding')).toContain('evict-secret-0-padding');
  expect(scrubSensitiveText('x evict-secret-259-padding')).not.toContain('evict-secret-259-padding');
});

test('AES-256-GCM round-trips with fresh IVs and errors never echo payload bytes', () => {
  const plain = 'correct-horse-battery-staple-99';
  const c1 = encryptVaultSecret(plain);
  const c2 = encryptVaultSecret(plain);
  expect(c1).not.toBe(c2);
  expect(c1.split(':')[2]).not.toBe(c2.split(':')[2]);
  expect(c1).not.toContain(plain);
  expect(decryptVaultSecret(c1)).toBe(plain);
  expect(decryptVaultSecret(c2)).toBe(plain);

  const [enc, ver, iv, tag, cipher] = c1.split(':');
  const prefix = `${enc}:${ver}`;
  const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  for (const tampered of [
    [prefix, iv, tag, flip(cipher)].join(':'),
    [prefix, iv, flip(tag), cipher].join(':'),
  ]) {
    let message = '';
    try {
      decryptVaultSecret(tampered);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toBe('Unable to decrypt vault secret');
    expect(message).not.toContain(plain);
    expect(message).not.toContain(cipher.slice(0, 8));
  }

  let malformed = '';
  try {
    decryptVaultSecret('enc:v1:PWNEDMARKER99');
  } catch (err) {
    malformed = err instanceof Error ? err.message : String(err);
  }
  expect(malformed).toBe('Malformed encrypted vault payload');
  expect(malformed).not.toContain('PWNEDMARKER99');
});

test('non-hex env passphrase uses scrypt for new writes but still reads legacy SHA-256 ciphertexts', () => {
  const passphrase = 'vault-passphrase-for-test-42!';
  const plain = 'legacy-compat-secret-value';
  withEnv({ MARK_VAULT_KEY: passphrase }, () => {
    const encrypted = encryptVaultSecret(plain);
    expect(decryptVaultSecret(encrypted)).toBe(plain);

    // New writes must NOT be readable under the legacy single-SHA-256 key.
    const [, , ivB64, tagB64, cipherB64] = encrypted.split(':');
    const legacyKey = crypto.createHash('sha256').update(passphrase, 'utf8').digest();
    const legacyDecipher = crypto.createDecipheriv('aes-256-gcm', legacyKey, Buffer.from(ivB64, 'base64'));
    legacyDecipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    expect(() =>
      Buffer.concat([legacyDecipher.update(Buffer.from(cipherB64, 'base64')), legacyDecipher.final()]),
    ).toThrow();

    // Ciphertexts minted by the legacy derivation remain readable.
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
    const legacyCipher = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const legacyStored = `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${legacyCipher.toString('base64')}`;
    expect(decryptVaultSecret(legacyStored)).toBe(plain);
  });

  withEnv({ MARK_VAULT_KEY: 'a-different-passphrase-99!' }, () => {
    const encryptedElsewhere = (() => {
      const saved = process.env.MARK_VAULT_KEY;
      process.env.MARK_VAULT_KEY = passphrase;
      try {
        return encryptVaultSecret(plain);
      } finally {
        process.env.MARK_VAULT_KEY = saved;
      }
    })();
    let message = '';
    try {
      decryptVaultSecret(encryptedElsewhere);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toBe('Unable to decrypt vault secret');
    expect(message).not.toContain(plain);
  });
});

test('masking never previews short secrets or short login local parts', () => {
  expect(maskSecretValue('abcdefghij', 'api_key')).toBe('••••••••••••');
  expect(maskSecretValue('abcdefghij', 'api_key')).not.toContain('abc');
  const long = maskSecretValue('0123456789abcdef0123', 'api_key');
  expect(long).not.toContain('01234567');
  expect(long.endsWith('0123')).toBe(true);
  expect(maskSecretValue('1234', 'payment_card')).not.toContain('1234');
  const card = maskSecretValue('4111 1111 1111 1111', 'payment_card');
  expect(card.endsWith('1111')).toBe(true);
  expect(card).not.toContain('4111111111111111');
  expect(maskSecretValue('UltraSecretPass!99', 'login')).not.toContain('Ultra');

  expect(maskLoginId('ab@example.com')).not.toContain('ab@');
  expect(maskLoginId('alice@example.com')).toBe('al••••@example.com');
  expect(maskLoginId('abcd')).toBe('••••••');
});

test('TOTP matches RFC 6238 vectors, clamps period, and errors never echo the seed', () => {
  const rfcSeed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII 12345678901234567890
  expect(generateTotpCode(rfcSeed, 59_000)).toBe('287082');
  expect(
    generateTotpCode(
      `otpauth://totp/Mark:test?secret=${rfcSeed}&digits=8&period=30&algorithm=SHA1`,
      59_000,
    ),
  ).toBe('94287082');
  expect(
    parseTotpInput(`otpauth://totp/Mark:test?secret=${rfcSeed}&period=999999`).period,
  ).toBe(3600);

  let message = '';
  try {
    generateTotpCode('BAD!SEED!MARKER99');
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message).toBe('Invalid Base32 TOTP secret');
  expect(message).not.toContain('MARKER99');
});

test('domain scope is suffix-safe and strips userinfo', () => {
  expect(isDomainInScope('github.com', 'https://login.github.com/x')).toBe(true);
  expect(isDomainInScope('github.com', 'https://github.com.evil.example/')).toBe(false);
  expect(isDomainInScope('github.com', 'https://evilgithub.com/')).toBe(false);
  expect(isDomainInScope('github.com', 'https://user:creds99@github.com/login')).toBe(true);
  expect(extractDomainHost('https://user:creds99@github.com/login')).toBe('github.com');
  expect(extractDomainHost('https://user:creds99@github.com/login')).not.toContain('creds99');
  expect(isDomainInScope('github.com', undefined)).toBe(false);
  expect(isDomainInScope(undefined, 'https://anything.example/')).toBe(true);
});

test('malformed key file and unavailable keychain fail closed without minting replacement keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mark-vault-keys-'));
  try {
    withEnv(
      { MARK_HOME: dir, MARK_VAULT_KEY: undefined, VITEST: undefined, MARK_DB_PATH: undefined },
      () => {
        const keyFile = join(dir, 'vault.key');
        writeFileSync(keyFile, 'garbage-not-hex\n', { mode: 0o600 });
        expect(() => encryptVaultSecret('some-secret-value-1')).toThrow('Vault key file is malformed');
        // The damaged key file is left untouched, never silently overwritten.
        expect(readFileSync(keyFile, 'utf8')).toBe('garbage-not-hex\n');

        rmSync(keyFile, { force: true });
        writeFileSync(join(dir, 'vault.keyref'), '{}\n', { mode: 0o600 });
        expect(() => encryptVaultSecret('some-secret-value-1')).toThrow('Vault keychain key unavailable');
        // No divergent file key is minted behind the keychain's back.
        expect(existsSync(keyFile)).toBe(false);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storing registers secrets immediately and model handles expose none of them', () => {
  const password = 'StoreTimePass!99zz';
  const loginId = 'store.user@example.com';
  const seed = 'JBSWY3DPEHPK3PXP';
  const stored = vaultMod.storeVaultSecret({
    label: `GitHub ${password}`,
    domain: 'github.com',
    kind: 'login',
    value: password,
    loginId,
    totpSecret: seed,
    approved: true,
  });
  expect(JSON.stringify(stored)).not.toContain(password);
  expect(JSON.stringify(stored)).not.toContain(loginId);
  expect(JSON.stringify(stored)).not.toContain(seed);

  const scrubbed = scrubSensitiveText(`dump ${password} ${loginId} ${seed}`);
  expect(scrubbed).not.toContain(password);
  expect(scrubbed).not.toContain(loginId);
  expect(scrubbed).not.toContain(seed);

  const handle = vaultMod.listVaultHandlesForModel().find((h) => h.id === stored.id);
  expect(handle).toBeDefined();
  expect(handle).not.toHaveProperty('maskedValue');
  const handleDump = JSON.stringify(handle);
  expect(handleDump).not.toContain(password);
  expect(handleDump).not.toContain(loginId);
  expect(handleDump).not.toContain(seed);
  expect(handle!.label).toContain('GitHub');
  expect(handle!.label).not.toContain(password);
});

test('bundle detokenization registers loginId, password, TOTP seed and neighbouring codes', () => {
  const password = 'BundlePass!42zz';
  const loginId = 'bundle.user@example.com';
  const seed = 'JBSWY3DPEHPK3PXP';
  const stored = vaultMod.storeVaultSecret({
    label: 'Bundle Account',
    domain: 'github.com',
    kind: 'login',
    value: password,
    loginId,
    totpSecret: seed,
    approved: true,
  });
  const bundle = vaultMod.detokenizeVaultBundleForSystem({
    secretId: stored.id,
    targetUrl: 'https://github.com/login',
    fields: ['login_id', 'password', 'totp'],
  });
  expect(bundle.ok).toBe(true);
  if (!bundle.ok) return;
  expect(bundle.loginId).toBe(loginId);
  expect(bundle.password).toBe(password);
  expect(bundle.totpCode).toMatch(/^\d{6}$/);

  const previousCode = generateTotpCode(seed, Date.now() - 30_000);
  const spacedCode = `${bundle.totpCode!.slice(0, 3)} ${bundle.totpCode!.slice(3)}`;
  const spacedSeed = seed.replace(/(.{4})/g, '$1 ').trim();
  const dump = `${loginId.toUpperCase()} ${password} ${bundle.totpCode} ${spacedCode} ${previousCode} ${seed} ${spacedSeed}`;
  const scrubbed = scrubSensitiveText(dump);
  expect(scrubbed.toLowerCase()).not.toContain(loginId.toLowerCase());
  expect(scrubbed).not.toContain(password);
  expect(scrubbed).not.toContain(bundle.totpCode!);
  expect(scrubbed).not.toContain(spacedCode);
  expect(scrubbed).not.toContain(previousCode);
  expect(scrubbed).not.toContain(seed);
  expect(scrubbed).not.toContain(spacedSeed);
});

test('approvals are bound to the exact secret and origin; generic approvals authorize nothing; secret fills expire', () => {
  const passwordA = 'AlphaPass!99zz';
  const a = vaultMod.storeVaultSecret({
    label: 'Alpha',
    domain: 'github.com',
    kind: 'login',
    value: passwordA,
    approved: false,
  });
  const resA = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: a.id,
    targetUrl: 'https://github.com/login',
  });
  expect(resA.ok).toBe(false);
  if (resA.ok) return;
  expect(resA.needsApproval).toBe(true);
  expect(resA.approval).toBeDefined();
  expect(JSON.stringify(resA)).not.toContain(passwordA);
  expect(resA.approval!.expiresAt! - resA.approval!.createdAt).toBe(300_000);
  vaultMod.resolveMarkApproval(resA.approval!.id, true);

  // Cross-secret use of A's approval must not authorize B.
  const passwordB = 'BravoPass!99zz';
  const b = vaultMod.storeVaultSecret({
    label: 'Bravo',
    domain: 'github.com',
    kind: 'login',
    value: passwordB,
    approved: false,
  });
  const cross = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: b.id,
    targetUrl: 'https://github.com/login',
    approvalId: resA.approval!.id,
  });
  expect(cross.ok).toBe(false);
  expect(JSON.stringify(cross)).not.toContain(passwordB);

  // A generic approval minted without a secret binding authorizes nothing.
  const generic = vaultMod.requestApprovalGate({
    kind: 'secret_fill_approval',
    title: 'Generic fill approval',
    description: 'No secret bound to this approval',
  });
  vaultMod.resolveMarkApproval(generic.id, true);
  const passwordC = 'CharliePass!99zz';
  const c = vaultMod.storeVaultSecret({
    label: 'Charlie',
    kind: 'api_key',
    value: passwordC,
    approved: false,
  });
  const genericUse = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: c.id,
    approvalId: generic.id,
  });
  expect(genericUse.ok).toBe(false);
  expect(JSON.stringify(genericUse)).not.toContain(passwordC);

  // An approval minted for one origin does not authorize another origin.
  const passwordD = 'DeltaPass!99zz';
  const d = vaultMod.storeVaultSecret({
    label: 'Delta',
    kind: 'api_key',
    value: passwordD,
    approved: false,
  });
  const resD = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: d.id,
    targetUrl: 'https://origin-a.example/login',
  });
  expect(resD.ok).toBe(false);
  if (resD.ok) return;
  vaultMod.resolveMarkApproval(resD.approval!.id, true);
  const wrongOrigin = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: d.id,
    targetUrl: 'https://origin-b.example/login',
    approvalId: resD.approval!.id,
  });
  expect(wrongOrigin.ok).toBe(false);
  expect(JSON.stringify(wrongOrigin)).not.toContain(passwordD);
  const rightOrigin = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: d.id,
    targetUrl: 'https://origin-a.example/login',
    approvalId: resD.approval!.id,
  });
  expect(rightOrigin.ok).toBe(true);
  if (rightOrigin.ok) expect(rightOrigin.plaintextValue).toBe(passwordD);
});

test('corrupt ciphertexts and missing ids fail generically without echoing stored bytes', () => {
  const password = 'CorruptPass!99zz';
  const stored = vaultMod.storeVaultSecret({
    label: 'Corrupt',
    kind: 'api_key',
    value: password,
    approved: true,
  });
  dbMod.db
    .prepare('UPDATE vault_secrets SET secret_value = ? WHERE id = ?')
    .run('enc:v1:AAAA:BBBB:MARKERBYTES99', stored.id);
  const res = vaultMod.detokenizeVaultSecretForHandoff({ secretId: stored.id });
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error).toBe('Vault secret could not be decrypted');
  expect(JSON.stringify(res)).not.toContain('MARKERBYTES99');
  expect(JSON.stringify(res)).not.toContain(password);

  const missing = vaultMod.detokenizeVaultSecretForHandoff({ secretId: 'missing-MARKERID77' });
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(missing.error).not.toContain('MARKERID77');
});

test('approval gate scrubs registered secrets from title, description and metadata', () => {
  const secret = 'meta-secret-value-77';
  const stored = vaultMod.storeVaultSecret({
    label: 'Meta',
    kind: 'api_key',
    value: secret,
    approved: false,
  });
  const gate = vaultMod.requestApprovalGate({
    kind: 'secret_fill_approval',
    title: `fill ${secret}`,
    description: `use ${secret} now`,
    secretId: stored.id,
    metadata: { note: secret, count: 3 },
  });
  expect(JSON.stringify(gate)).not.toContain(secret);
  expect(gate.metadata?.count).toBe(3);
});