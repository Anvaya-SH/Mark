import crypto from 'node:crypto';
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
  generateTotpCode,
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

function captureThrow(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected function to throw');
}

const BS = String.fromCharCode(92);

afterEach(() => {
  clearRegisteredRedactions();
  vi.restoreAllMocks();
});

test('crypto round-trips new writes (incl. empty and unicode) and rejects tampering fail-closed', () => {
  for (const plain of ['roundtrip-secret-value-1', '', 'pässwörd-🔑-42 secret']) {
    const enc = encryptVaultSecret(plain);
    expect(decryptVaultSecret(enc)).toBe(plain);
    if (plain) expect(enc).not.toContain(plain);
  }
  // Fresh IV per write.
  const plain = 'tamper-probe-secret-99';
  const enc = encryptVaultSecret(plain);
  expect(encryptVaultSecret(plain)).not.toBe(enc);
  const parts = enc.split(':');
  expect(parts).toHaveLength(5);
  expect(parts[3]).toContain('='); // 16-byte tag always base64-pads
  expect(parts[4]).toContain('='); // 22-byte plaintext pads too
  const flipFirst = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  const tamperedValue: Array<[string, string]> = [
    // Valid-alphabet flips change the bytes: GCM tag check must reject.
    ['cipher-flip', [parts[0], parts[1], parts[2], parts[3], flipFirst(parts[4])].join(':')],
    ['tag-flip', [parts[0], parts[1], parts[2], flipFirst(parts[3]), parts[4]].join(':')],
    ['iv-flip', [parts[0], parts[1], flipFirst(parts[2]), parts[3], parts[4]].join(':')],
    // Truncation by a full base64 quad stays canonical: GCM must reject.
    ['cipher-truncated', [parts[0], parts[1], parts[2], parts[3], parts[4].slice(0, -4)].join(':')],
    ['cipher-emptied', [parts[0], parts[1], parts[2], parts[3], ''].join(':')],
  ];
  for (const [label, bad] of tamperedValue) {
    const message = captureThrow(() => decryptVaultSecret(bad));
    expect(message, label).toBe('Unable to decrypt vault secret');
    expect(message).not.toContain(plain);
    expect(message).not.toContain(parts[4].slice(0, 8));
  }
  const malformed: Array<[string, string]> = [
    // Inserted invalid char: Buffer base64 would silently drop it (lenient).
    ['cipher-inserted-bang', [parts[0], parts[1], parts[2], parts[3], parts[4].slice(0, 4) + '!' + parts[4].slice(4)].join(':')],
    ['tag-inserted-bang', [parts[0], parts[1], parts[2], parts[3].slice(0, 4) + '!' + parts[3].slice(4), parts[4]].join(':')],
    // Stripped padding is a truncated encoding, not the original ciphertext.
    ['cipher-padding-stripped', [parts[0], parts[1], parts[2], parts[3], parts[4].replace(/=+$/, '')].join(':')],
    ['tag-padding-stripped', [parts[0], parts[1], parts[2], parts[3].replace(/=+$/, ''), parts[4]].join(':')],
    ['payload-truncated-last-char', enc.slice(0, -1)],
    ['missing-segments', 'enc:v1:AAAA'],
    ['extra-segment', enc + ':extra'],
    ['only-prefix', 'enc:v1:'],
    ['iv-shortened', [parts[0], parts[1], parts[2].slice(0, -4), parts[3], parts[4]].join(':')],
    ['whitespace-in-cipher', [parts[0], parts[1], parts[2], parts[3], parts[4].slice(0, 4) + ' ' + parts[4].slice(4)].join(':')],
  ];
  for (const [label, bad] of malformed) {
    const message = captureThrow(() => decryptVaultSecret(bad));
    expect(message, label).toBe('Malformed encrypted vault payload');
    expect(message).not.toContain(plain);
    expect(message).not.toContain(parts[4].slice(0, 8));
  }
});

test('legacy SHA-256 ciphertexts still decrypt; new writes use scrypt; wrong keys fail generically', () => {
  const passphrase = 'legacy-passphrase-probe-42!';
  const plain = 'legacy-fixture-secret-value';
  const legacyKey = crypto.createHash('sha256').update(passphrase, 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
  const legacyBody = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const legacyStored =
    'enc:v1:' + iv.toString('base64') + ':' + cipher.getAuthTag().toString('base64') + ':' + legacyBody.toString('base64');
  withEnv({ MARK_VAULT_KEY: passphrase }, () => {
    // Legacy fallback reads pre-upgrade ciphertexts.
    expect(decryptVaultSecret(legacyStored)).toBe(plain);
    // New writes are scrypt-derived: the legacy key alone must not open them.
    const fresh = encryptVaultSecret(plain);
    expect(decryptVaultSecret(fresh)).toBe(plain);
    const fp = fresh.split(':');
    const legacyDecipher = crypto.createDecipheriv('aes-256-gcm', legacyKey, Buffer.from(fp[2], 'base64'));
    legacyDecipher.setAuthTag(Buffer.from(fp[3], 'base64'));
    expect(() =>
      Buffer.concat([legacyDecipher.update(Buffer.from(fp[4], 'base64')), legacyDecipher.final()]),
    ).toThrow();
  });
  withEnv({ MARK_VAULT_KEY: 'wrong-passphrase-probe-99!' }, () => {
    expect(captureThrow(() => decryptVaultSecret(legacyStored))).toBe('Unable to decrypt vault secret');
  });
  // 64-hex env keys round-trip directly, and do not open passphrase ciphertexts.
  const hexKey = 'ab'.repeat(32);
  withEnv({ MARK_VAULT_KEY: hexKey }, () => {
    const enc = encryptVaultSecret(plain);
    expect(decryptVaultSecret(enc)).toBe(plain);
    expect(captureThrow(() => decryptVaultSecret(legacyStored))).toBe('Unable to decrypt vault secret');
  });
});

test('mask rules table: short values fully masked, unicode measured in code points', () => {
  const FULL = '••••••••••••';
  // 1-3 char and up-to-12-char secrets reveal nothing.
  for (const short of ['a', 'ab', 'abc', 'abcd1234', 'shortsecret1']) {
    expect(maskSecretValue(short, 'api_key')).toBe(FULL);
    expect(maskSecretValue(short, 'api_key')).not.toContain(short);
  }
  expect(maskSecretValue('', 'api_key')).toBe('••••');
  expect(maskSecretValue('   ', 'api_key')).toBe('••••');
  // 13+ chars: at most the last 4 code points.
  expect(maskSecretValue('0123456789abc', 'api_key')).toBe('••••••••9abc');
  expect(maskSecretValue('0123456789abcdef0123', 'api_key')).toBe('••••••••0123');
  // 7 emoji are 7 code points (14 UTF-16 units): must not preview the last two.
  expect(maskSecretValue('🔑🔑🔑🔑🔑🔑🔑', 'api_key')).toBe(FULL);
  expect(maskSecretValue('ééééééé', 'api_key')).toBe(FULL);
  expect(maskSecretValue('abcdefghijklm🔑', 'api_key')).toBe('••••••••klm🔑');
  // Login kind never previews, whatever the length.
  expect(maskSecretValue('x', 'login')).toBe(FULL);
  expect(maskSecretValue('UltraSecretPass!99', 'login')).toBe(FULL);
  // Payment cards: fewer than 8 digits fully masked, card-length shows last 4.
  const FULLCARD = '•••• •••• •••• ••••';
  for (const shortCard of ['1', '12', '123', '1234567']) {
    expect(maskSecretValue(shortCard, 'payment_card')).toBe(FULLCARD);
    expect(maskSecretValue(shortCard, 'payment_card')).not.toContain(shortCard);
  }
  expect(maskSecretValue('4111 1111 1111 1111', 'payment_card')).toBe('•••• •••• •••• 1111');
  expect(maskSecretValue('12345678', 'payment_card')).toBe('•••• •••• •••• 5678');
});

test('maskLoginId table: 1-3 char local parts reveal no prefix; unicode by code point', () => {
  expect(maskLoginId('')).toBe('');
  expect(maskLoginId('a@example.com')).toBe('••••@example.com');
  expect(maskLoginId('ab@example.com')).toBe('••••@example.com');
  expect(maskLoginId('abc@example.com')).toBe('••••@example.com');
  expect(maskLoginId('abcd@example.com')).toBe('ab••••@example.com');
  expect(maskLoginId('alice@example.com')).toBe('al••••@example.com');
  // 2-emoji local part is length 2, not UTF-16 length 4.
  expect(maskLoginId('🔑🔑@example.com')).toBe('••••@example.com');
  expect(maskLoginId('🔑🔑🔑@example.com')).toBe('••••@example.com');
  // Non-email logins: up to 6 code points fully masked, then first2 + last1.
  expect(maskLoginId('abc')).toBe('••••••');
  expect(maskLoginId('abcdef')).toBe('••••••');
  expect(maskLoginId('abcdefg')).toBe('ab••••g');
  expect(maskLoginId('🔑🔑🔑🔑🔑🔑🔑')).toBe('🔑🔑••••🔑');
});

test('TOTP period clamp table (1..3600, NaN default 30) and clamp applies to generation', () => {
  const seed = 'JBSWY3DPEHPK3PXP';
  const table: Array<[string, number]> = [
    ['0', 1],
    ['-5', 1],
    ['-Infinity', 1],
    ['0.5', 1],
    ['1', 1],
    ['29.9', 29],
    ['30', 30],
    ['3600', 3600],
    ['3600.9', 3600],
    ['3601', 3600],
    ['999999', 3600],
    ['Infinity', 3600],
    ['abc', 30],
    ['NaN', 30],
    ['', 30],
  ];
  for (const [raw, expected] of table) {
    const uri = 'otpauth://totp/Mark:probe?secret=' + seed + '&period=' + encodeURIComponent(raw);
    expect(parseTotpInput(uri).period, 'period=' + raw).toBe(expected);
  }
  // period=0 must behave as 1s, not as the 30s default.
  const at59s = 59_000;
  expect(generateTotpCode('otpauth://totp/x?secret=' + seed + '&period=0', at59s)).toBe(
    generateTotpCode('otpauth://totp/x?secret=' + seed + '&period=1', at59s),
  );
  expect(generateTotpCode('otpauth://totp/x?secret=' + seed + '&period=999999', at59s)).toBe(
    generateTotpCode('otpauth://totp/x?secret=' + seed + '&period=3600', at59s),
  );
  // Pre-epoch timestamps clamp to counter 0 instead of throwing RangeError.
  expect(generateTotpCode(seed, -1000)).toBe(generateTotpCode(seed, 0));
  expect(generateTotpCode(seed, Number.NaN)).toMatch(/^\d{6}$/);
});

test('DLP scrubs encoded forms of registered secrets (base64, hex, URL, JSON-escaped)', () => {
  const secret = 'MyP/ss phrase-99!';
  registerRedactedSecret(secret);
  const bytes = Buffer.from(secret, 'utf8');
  const b64 = bytes.toString('base64');
  const b64Url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  const hex = bytes.toString('hex');
  const mixedHex = hex.split('').map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('');
  const urlForm = 'MyP%2Fss%20phrase-99!';
  const urlFormLower = urlForm.replace('%2F', '%2f');
  const forms = [
    secret,
    secret.toUpperCase(),
    b64,
    b64.replace(/=+$/, ''),
    b64Url,
    b64Url.replace(/=+$/, ''),
    hex,
    hex.toUpperCase(),
    mixedHex,
    urlForm,
    urlFormLower,
    JSON.stringify(secret).slice(1, -1),
    [...secret].join(' '),
    [...secret].join('-'),
  ];
  for (const form of forms) {
    const out = scrubSensitiveText('dump ' + form + ' tail');
    expect(out, 'form should be scrubbed: ' + form.slice(0, 24)).not.toContain(form);
    expect(out).toContain('[REDACTED:VAULT#');
  }
  // Base64 of the secret embedded in a larger blob at 1- and 2-byte offsets.
  for (const prefix of ['X', 'XY', 'prefix-bytes!']) {
    const blob = Buffer.concat([Buffer.from(prefix), bytes, Buffer.from('suffix-bytes!')]).toString('base64');
    const out = scrubSensitiveText('dump ' + blob + ' tail');
    expect(out, 'blob prefix=' + prefix).not.toContain(blob);
    expect(out).toContain('[REDACTED:VAULT#');
  }
  // Whitespace-wrapped base64.
  const wrapped = b64.replace(/=+$/, '').match(/.{1,8}/g)!.join('\n');
  const wrappedOut = scrubSensitiveText('dump ' + wrapped + ' tail');
  expect(wrappedOut).not.toContain(b64.slice(0, 16));
  expect(wrappedOut).toContain('[REDACTED:VAULT#');
  // Ordinary prose survives.
  expect(scrubSensitiveText('the deploy finished at noon')).toBe('the deploy finished at noon');
});

test('DLP scrubs JSON-escaped secrets with quotes, backslashes and unicode escapes', () => {
  const secret = 'päss"word\\99';
  registerRedactedSecret(secret);
  const jsonDump = JSON.stringify(secret);
  expect(scrubSensitiveText('x ' + jsonDump + ' y')).not.toContain('word');
  expect(scrubSensitiveText('x ' + jsonDump + ' y')).toContain('[REDACTED:VAULT#');
  const unicodeLower = jsonDump.replace('ä', BS + 'u00e4');
  const unicodeUpper = jsonDump.replace('ä', BS + 'u00E4');
  for (const form of [unicodeLower, unicodeUpper]) {
    const out = scrubSensitiveText('x ' + form + ' y');
    expect(out).not.toContain(BS + 'u00e4');
    expect(out).not.toContain(BS + 'u00E4');
    expect(out).not.toContain('äss');
    expect(out).toContain('[REDACTED:VAULT#');
  }
});

test('DLP grouped forms: hyphen/dot/underscore/space separators and dotted digit codes', () => {
  registerRedactedSecret('JBSWY3DPEHPK3PXP');
  registerRedactedSecret('482910');
  registerRedactedSecret('abcd1234efgh');
  const out = scrubSensitiveText(
    'a JBSW-Y3DP-EHPK-3PXP b JBSW.Y3DP.EHPK.3PXP c JBSW_Y3DP_EHPK_3PXP d 482.910 e 482  910 f abcd 1234 efgh g abcd-1234-efgh h',
  );
  expect(out).not.toContain('JBSWY3DPEHPK3PXP');
  expect(out).not.toContain('JBSW-Y3DP');
  expect(out).not.toContain('JBSW.Y3DP');
  expect(out).not.toContain('JBSW_Y3DP');
  expect(out).not.toContain('482.910');
  expect(out).not.toContain('482  910');
  expect(out).not.toContain('abcd 1234 efgh');
  expect(out).not.toContain('abcd-1234-efgh');
  expect(out).toContain('[REDACTED:VAULT#');
});

test('DLP case variants of one secret share one sequential tag (no per-casing tag churn)', () => {
  registerRedactedSecret('CaseUser99');
  registerRedactedSecret('caseuser99');
  registerRedactedSecret('CASEUSER99');
  const out = scrubSensitiveText('a CaseUser99 b CASEUSER99 c caseuser99');
  const tags = out.match(/\[REDACTED:VAULT#\d+\]/g) ?? [];
  expect(tags).toHaveLength(3);
  expect(new Set(tags).size).toBe(1);
  expect(out.toLowerCase()).not.toContain('caseuser99');
});

test('DLP pattern scrubs: lowercase PEM, dotted cards, URL userinfo, escaped JSON credentials', () => {
  clearRegisteredRedactions();
  const pemOut = scrubSensitiveText('-----begin private key-----\nabc123456789keymaterial99\n-----end private key-----');
  expect(pemOut).not.toContain('keymaterial99');
  expect(pemOut).not.toContain('begin private key');
  expect(scrubSensitiveText('card 4111.1111.1111.1111 end')).toContain('[REDACTED:CARD]');
  expect(scrubSensitiveText('card 4111.1111.1111.1111 end')).not.toContain('4111.1111');
  const urlOut = scrubSensitiveText('open https://user99:hunter2secret@example.com/login');
  expect(urlOut).not.toContain('hunter2secret');
  expect(urlOut).toContain('[REDACTED:AUTH]@example.com');
  // Ports are not passwords: no @, no redaction.
  expect(scrubSensitiveText('open https://example.com:8080/login')).toContain('example.com:8080/login');
  const jsonCred = '{"password":"abc' + BS + '"defsecret99"}';
  const credOut = scrubSensitiveText(jsonCred);
  expect(credOut).not.toContain('defsecret99');
  expect(credOut).toContain('[REDACTED:CREDENTIAL]');
  const cookieOut = scrubSensitiveText('Cookie: sessionid=abc123456def');
  expect(cookieOut).not.toContain('abc123456def');
  const authzOut = scrubSensitiveText('authorization=hunter2secret99');
  expect(authzOut).not.toContain('hunter2secret99');
  const authzSchemeOut = scrubSensitiveText('Authorization: Token abc123456789token');
  expect(authzSchemeOut).not.toContain('abc123456789token');
  expect(authzSchemeOut).toContain('[REDACTED:AUTH]');
});

test('scrubUnknown keeps shared acyclic references and still flags true cycles', () => {
  const shared = { note: 'hello' };
  const out = scrubUnknown({ a: shared, b: shared, list: [shared, shared] }) as {
    a: unknown;
    b: unknown;
    list: unknown[];
  };
  expect(out.a).toEqual({ note: 'hello' });
  expect(out.b).toEqual({ note: 'hello' });
  expect(out.list[0]).toEqual({ note: 'hello' });
  expect(out.list[1]).toEqual({ note: 'hello' });
  const cyclic: Record<string, unknown> = { label: 'x' };
  cyclic.self = cyclic;
  const cyclicOut = scrubUnknown(cyclic) as Record<string, unknown>;
  expect(cyclicOut.self).toBe('[REDACTED:CIRCULAR]');
});

test('approval bound to an origin cannot be used with no target URL (unbound secret)', () => {
  const password = 'OriginBoundPass99zz';
  const stored = vaultMod.storeVaultSecret({
    label: 'OriginBound',
    kind: 'api_key',
    value: password,
    approved: false,
  });
  const minted = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://origin-a.example/login',
  });
  expect(minted.ok).toBe(false);
  if (minted.ok) return;
  expect(minted.approval?.domain).toBe('origin-a.example');
  vaultMod.resolveMarkApproval(minted.approval!.id, true);
  // Same approval, no target URL at all: origin cannot be proven, fail closed.
  const noTarget = vaultMod.detokenizeVaultSecretForHandoff({ secretId: stored.id, approvalId: minted.approval!.id });
  expect(noTarget.ok).toBe(false);
  expect(JSON.stringify(noTarget)).not.toContain(password);
  // Wrong origin fails; the minted origin and its subdomain succeed.
  const wrong = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://origin-b.example/login',
    approvalId: minted.approval!.id,
  });
  expect(wrong.ok).toBe(false);
  const evilSuffix = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://origin-a.example.evil.example/login',
    approvalId: minted.approval!.id,
  });
  expect(evilSuffix.ok).toBe(false);
  const right = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://origin-a.example/login',
    approvalId: minted.approval!.id,
  });
  expect(right.ok).toBe(true);
  if (right.ok) expect(right.plaintextValue).toBe(password);
  const subdomain = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://app.origin-a.example/login',
    approvalId: minted.approval!.id,
  });
  expect(subdomain.ok).toBe(true);
});

test('approved approvals still expire: reuse after TTL and at the exact expiry millisecond fails', () => {
  const password = 'ExpiryBoundPass99zz';
  const stored = vaultMod.storeVaultSecret({
    label: 'ExpiryBound',
    domain: 'github.com',
    kind: 'login',
    value: password,
    approved: false,
  });
  const minted = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://github.com/login',
  });
  expect(minted.ok).toBe(false);
  if (minted.ok) return;
  const approval = minted.approval!;
  vaultMod.resolveMarkApproval(approval.id, true);
  // One millisecond before expiry: live.
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => approval.expiresAt! - 1);
  try {
    const justLive = vaultMod.detokenizeVaultSecretForHandoff({
      secretId: stored.id,
      targetUrl: 'https://github.com/login',
      approvalId: approval.id,
    });
    expect(justLive.ok).toBe(true);
  } finally {
    nowSpy.mockRestore();
  }
  // Exactly at expiry: dead (same <= boundary as pending expiry in the db layer).
  const boundarySpy = vi.spyOn(Date, 'now').mockImplementation(() => approval.expiresAt!);
  try {
    const atExpiry = vaultMod.detokenizeVaultSecretForHandoff({
      secretId: stored.id,
      targetUrl: 'https://github.com/login',
      approvalId: approval.id,
    });
    expect(atExpiry.ok).toBe(false);
    expect(JSON.stringify(atExpiry)).not.toContain(password);
    if (!atExpiry.ok) {
      expect(atExpiry.needsApproval).toBe(true);
      expect(atExpiry.approval?.id).not.toBe(approval.id);
    }
    // A pending approval at its exact expiry reads as expired and cannot be resolved.
    const pending = vaultMod.requestApprovalGate({
      kind: 'secret_fill_approval',
      title: 'boundary pending',
      description: 'x',
      secretId: stored.id,
      domain: 'github.com',
    });
    const pendingSpy = vi.spyOn(Date, 'now').mockImplementation(() => pending.expiresAt!);
    try {
      expect(dbMod.getApprovalRequest(pending.id)?.status).toBe('expired');
      expect(vaultMod.resolveMarkApproval(pending.id, true)?.status).toBe('expired');
    } finally {
      pendingSpy.mockRestore();
    }
  } finally {
    boundarySpy.mockRestore();
  }
  // expires_at moved into the past in storage: approved status must not resurrect it.
  const stored2 = vaultMod.storeVaultSecret({
    label: 'ExpiryBound2',
    domain: 'github.com',
    kind: 'login',
    value: 'ExpiryBound2Pass99zz',
    approved: false,
  });
  const minted2 = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored2.id,
    targetUrl: 'https://github.com/login',
  });
  expect(minted2.ok).toBe(false);
  if (minted2.ok) return;
  vaultMod.resolveMarkApproval(minted2.approval!.id, true);
  dbMod.db
    .prepare('UPDATE approval_requests SET expires_at = ? WHERE id = ?')
    .run(Date.now() - 1000, minted2.approval!.id);
  const reuse = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored2.id,
    targetUrl: 'https://github.com/login',
    approvalId: minted2.approval!.id,
  });
  expect(reuse.ok).toBe(false);
  expect(JSON.stringify(reuse)).not.toContain('ExpiryBound2Pass99zz');
});

test('approval TTL sanitizing: 0/negative/NaN become the 300s default, explicit values honoured', () => {
  for (const bad of [0, -50, Number.NaN]) {
    const gate = vaultMod.requestApprovalGate({
      kind: 'secret_fill_approval',
      title: 'ttl probe',
      description: 'x',
      ttlSeconds: bad,
    });
    expect(gate.expiresAt).toBeDefined();
    expect(gate.expiresAt! - gate.createdAt).toBe(300_000);
  }
  const fractional = vaultMod.requestApprovalGate({
    kind: 'payment_challenge',
    title: 'ttl fractional',
    description: 'x',
    ttlSeconds: 0.5,
  });
  expect(fractional.expiresAt! - fractional.createdAt).toBe(1000);
  const explicit = vaultMod.requestApprovalGate({
    kind: 'secret_fill_approval',
    title: 'ttl explicit',
    description: 'x',
    ttlSeconds: 60,
  });
  expect(explicit.expiresAt! - explicit.createdAt).toBe(60_000);
  const device = vaultMod.requestApprovalGate({
    kind: 'device_permission',
    title: 'ttl device',
    description: 'x',
    ttlSeconds: 0,
  });
  expect(device.expiresAt! - device.createdAt).toBe(991_000);
});

test('resolveMarkApproval never flips a decided or expired approval', () => {
  const denied = vaultMod.requestApprovalGate({
    kind: 'secret_fill_approval',
    title: 'flip denied',
    description: 'x',
  });
  expect(vaultMod.resolveMarkApproval(denied.id, false)?.status).toBe('denied');
  expect(vaultMod.resolveMarkApproval(denied.id, true)?.status).toBe('denied');
  expect(dbMod.getApprovalRequest(denied.id)?.status).toBe('denied');
  const approved = vaultMod.requestApprovalGate({
    kind: 'secret_fill_approval',
    title: 'flip approved',
    description: 'x',
  });
  expect(vaultMod.resolveMarkApproval(approved.id, true)?.status).toBe('approved');
  expect(vaultMod.resolveMarkApproval(approved.id, false)?.status).toBe('approved');
  // The denied-then-flipped secret must not become silently pre-approved.
  const password = 'FlipGuardPass99zz';
  const stored = vaultMod.storeVaultSecret({
    label: 'FlipGuard',
    domain: 'github.com',
    kind: 'login',
    value: password,
    approved: false,
  });
  const gate = vaultMod.requestApprovalGate({
    kind: 'secret_fill_approval',
    title: 'flip bound',
    description: 'x',
    secretId: stored.id,
    domain: 'github.com',
  });
  vaultMod.resolveMarkApproval(gate.id, false);
  vaultMod.resolveMarkApproval(gate.id, true);
  const detok = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://github.com/login',
  });
  expect(detok.ok).toBe(false);
  expect(JSON.stringify(detok)).not.toContain(password);
});

test('cross-secret pending approvals are not echoed; wrong-kind approvals authorize nothing', () => {
  const passwordA = 'CrossAlphaPass99zz';
  const passwordB = 'CrossBravoPass99zz';
  const a = vaultMod.storeVaultSecret({ label: 'CrossA', domain: 'github.com', kind: 'login', value: passwordA, approved: false });
  const b = vaultMod.storeVaultSecret({ label: 'CrossB', domain: 'github.com', kind: 'login', value: passwordB, approved: false });
  const resA = vaultMod.detokenizeVaultSecretForHandoff({ secretId: a.id, targetUrl: 'https://github.com/login' });
  const resB = vaultMod.detokenizeVaultSecretForHandoff({ secretId: b.id, targetUrl: 'https://github.com/login' });
  expect(resA.ok).toBe(false);
  expect(resB.ok).toBe(false);
  if (resA.ok || resB.ok) return;
  const cross = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: a.id,
    targetUrl: 'https://github.com/login',
    approvalId: resB.approval!.id,
  });
  expect(cross.ok).toBe(false);
  if (!cross.ok) {
    expect(cross.approval?.id).not.toBe(resB.approval!.id);
    expect(cross.approval?.secretId).toBe(a.id);
  }
  expect(JSON.stringify(cross)).not.toContain(passwordA);
  expect(JSON.stringify(cross)).not.toContain(passwordB);
  // A device_permission approval bound to the very same secret still authorizes no fill.
  const wrongKind = vaultMod.requestApprovalGate({
    kind: 'device_permission',
    title: 'wrong kind probe',
    description: 'x',
    secretId: a.id,
    domain: 'github.com',
  });
  vaultMod.resolveMarkApproval(wrongKind.id, true);
  const kindSwap = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: a.id,
    targetUrl: 'https://github.com/login',
    approvalId: wrongKind.id,
  });
  expect(kindSwap.ok).toBe(false);
  expect(JSON.stringify(kindSwap)).not.toContain(passwordA);
});

test('detokenize errors never leak a secret embedded in the vault label', () => {
  const password = 'LabelLeakPass99zz';
  const stored = vaultMod.storeVaultSecret({
    label: 'GitHub ' + password,
    domain: 'github.com',
    kind: 'login',
    value: password,
    approved: false,
  });
  const wrongOrigin = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://evil.example/login',
  });
  expect(wrongOrigin.ok).toBe(false);
  expect(JSON.stringify(wrongOrigin)).not.toContain(password);
  const needsApproval = vaultMod.detokenizeVaultSecretForHandoff({
    secretId: stored.id,
    targetUrl: 'https://github.com/login',
  });
  expect(needsApproval.ok).toBe(false);
  expect(JSON.stringify(needsApproval)).not.toContain(password);
});
