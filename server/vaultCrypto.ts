import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VaultSecretItem } from '../shared/types.ts';

const ENC_PREFIX = 'enc:v1:';
const KEYCHAIN_SERVICE = 'mark-vault-kek';
const KEYCHAIN_ACCOUNT = 'default';
let ephemeralTestKey: Buffer | null = null;

function resolveMarkHomeDir(): string {
  return process.env.MARK_HOME?.trim()
    ? path.resolve(process.env.MARK_HOME.trim())
    : path.join(os.homedir(), '.mark');
}

function secretToolExists(): boolean {
  return fs.existsSync('/usr/bin/secret-tool');
}

function readKeyFromSecretTool(): Buffer | null {
  if (!secretToolExists()) return null;
  try {
    const out = execFileSync(
      '/usr/bin/secret-tool',
      ['lookup', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
      { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (/^[0-9a-fA-F]{64}$/.test(out)) {
      return Buffer.from(out, 'hex');
    }
  } catch {
    // Keyring entry absent or locked
  }
  return null;
}

export function getVaultKeyStorageInfo(): {
  storage: 'env' | 'keychain' | 'file';
  secretToolAvailable: boolean;
} {
  if (process.env.MARK_VAULT_KEY?.trim()) {
    return { storage: 'env', secretToolAvailable: secretToolExists() };
  }
  const keyRefFile = path.join(resolveMarkHomeDir(), 'vault.keyref');
  if (fs.existsSync(keyRefFile)) {
    return { storage: 'keychain', secretToolAvailable: secretToolExists() };
  }
  return { storage: 'file', secretToolAvailable: secretToolExists() };
}

export function migrateVaultKeyToKeychain(): { ok: boolean; storage: string; error?: string } {
  if (!secretToolExists()) {
    return { ok: false, storage: 'file', error: 'secret-tool binary not installed' };
  }
  let key: Buffer;
  try {
    key = getMasterKey();
  } catch {
    return { ok: false, storage: 'file', error: 'Keychain migration failed' };
  }
  const hex = key.toString('hex');
  key.fill(0);
  try {
    execFileSync(
      '/usr/bin/secret-tool',
      ['store', '--label=Mark Security Vault KEK', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
      { input: hex, encoding: 'utf8', timeout: 4000 },
    );
    const markDir = resolveMarkHomeDir();
    fs.mkdirSync(markDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(markDir, 'vault.keyref'),
      JSON.stringify({ storage: 'keychain', service: KEYCHAIN_SERVICE, account: KEYCHAIN_ACCOUNT }) + '\n',
      { mode: 0o600 },
    );
    const keyFile = path.join(markDir, 'vault.key');
    if (fs.existsSync(keyFile)) {
      fs.writeFileSync(keyFile, Buffer.alloc(64, 0));
      fs.unlinkSync(keyFile);
    }
    return { ok: true, storage: 'keychain' };
  } catch {
    // Never echo the underlying error: it may carry command or path detail.
    return { ok: false, storage: 'file', error: 'Keychain migration failed' };
  }
}

const ENV_KDF_SALT = 'mark-vault-env-passphrase-v1';
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/** Legacy env-key derivation (single unsalted SHA-256). Decrypt-only fallback. */
function legacyEnvKey(envKey: string): Buffer {
  return crypto.createHash('sha256').update(envKey, 'utf8').digest();
}

/**
 * Primary env-passphrase derivation: memory-hard scrypt. The salt is a fixed
 * application label, so the cost factor is the brute-force defense; a bare
 * SHA-256 of a human passphrase was trivially dictionary-attackable.
 */
function deriveEnvKey(envKey: string): Buffer {
  return crypto.scryptSync(envKey, ENV_KDF_SALT, 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 128 * 1024 * 1024,
  });
}

function readKeyFile(keyFile: string): Buffer {
  const hex = fs.readFileSync(keyFile, 'utf8').trim();
  if (!HEX_64_RE.test(hex)) {
    throw new Error('Vault key file is malformed');
  }
  try {
    fs.chmodSync(keyFile, 0o600);
  } catch {
    // Best effort only; the key bytes were already validated above.
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Primary master key for encryption. Fail closed on damaged key material:
 * a malformed key file, or a keyref whose keychain entry is unavailable,
 * must never silently fall through to minting a divergent replacement key
 * (which would orphan every existing ciphertext).
 */
function getMasterKey(): Buffer {
  const envKey = process.env.MARK_VAULT_KEY?.trim();
  if (envKey) {
    if (HEX_64_RE.test(envKey)) {
      return Buffer.from(envKey, 'hex');
    }
    return deriveEnvKey(envKey);
  }

  if (process.env.MARK_DB_PATH === ':memory:' || process.env.VITEST) {
    if (!ephemeralTestKey) {
      ephemeralTestKey = crypto.randomBytes(32);
    }
    return Buffer.from(ephemeralTestKey);
  }

  const markDir = resolveMarkHomeDir();
  const keyRefFile = path.join(markDir, 'vault.keyref');
  if (fs.existsSync(keyRefFile)) {
    const kc = readKeyFromSecretTool();
    if (kc) return kc;
    throw new Error('Vault keychain key unavailable');
  }

  const keyFile = path.join(markDir, 'vault.key');
  if (fs.existsSync(keyFile)) {
    return readKeyFile(keyFile);
  }

  fs.mkdirSync(markDir, { recursive: true, mode: 0o700 });
  const raw = crypto.randomBytes(32);
  try {
    fs.writeFileSync(keyFile, raw.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    return raw;
  } catch (err) {
    // Lost a creation race: adopt the winner's key instead of overwriting it.
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      raw.fill(0);
      return readKeyFile(keyFile);
    }
    throw err;
  }
}

/**
 * Keys to try for decryption, primary first. Pre-upgrade ciphertexts written
 * under a non-hex MARK_VAULT_KEY passphrase used bare SHA-256; those remain
 * readable via the legacy fallback while all new writes use scrypt.
 */
function getDecryptKeys(): Buffer[] {
  const envKey = process.env.MARK_VAULT_KEY?.trim();
  if (envKey && !HEX_64_RE.test(envKey)) {
    return [deriveEnvKey(envKey), legacyEnvKey(envKey)];
  }
  return [getMasterKey()];
}

export function isEncryptedVaultValue(value: string): boolean {
  return value.startsWith(ENC_PREFIX);
}

/** Encrypt a sensitive credential at rest using AES-256-GCM and zeroize key material immediately. */
export function encryptVaultSecret(plaintext: string): string {
  if (isEncryptedVaultValue(plaintext)) return plaintext;
  const key = getMasterKey();
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  } finally {
    key.fill(0);
  }
}

/**
 * Strict canonical base64. Buffer.from(..., 'base64') silently drops invalid
 * characters and missing padding, which would let a tampered encoding (an
 * inserted '!', a stripped '=') decrypt as if it were the original bytes.
 * Re-encoding must reproduce the stored form exactly.
 */
function decodeStrictBase64(part: string): Buffer {
  if (part === '') return Buffer.alloc(0);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(part) || part.length % 4 !== 0) {
    throw new Error('Malformed encrypted vault payload');
  }
  const buf = Buffer.from(part, 'base64');
  if (buf.toString('base64') !== part) {
    throw new Error('Malformed encrypted vault payload');
  }
  return buf;
}

/** Decrypt a Vault ciphertext, zeroizing transient buffers immediately. */
export function decryptVaultSecret(stored: string): string {
  if (!isEncryptedVaultValue(stored)) return stored;
  const payload = stored.slice(ENC_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted vault payload');
  }
  const [ivB64, tagB64, cipherB64] = parts;
  const iv = decodeStrictBase64(ivB64);
  const tag = decodeStrictBase64(tagB64);
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed encrypted vault payload');
  }
  const cipherBuf = decodeStrictBase64(cipherB64);
  for (const key of getDecryptKeys()) {
    let plain = Buffer.alloc(0);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
      return plain.toString('utf8');
    } catch {
      // Wrong candidate key or tampered data: try the next candidate, if any.
    } finally {
      key.fill(0);
      if (plain.length > 0) plain.fill(0);
    }
  }
  // Generic message only: never surface OpenSSL detail or any payload bytes.
  throw new Error('Unable to decrypt vault secret');
}

export function maskSecretValue(value: string, kind: VaultSecretItem['kind']): string {
  const trimmed = value.trim();
  if (!trimmed) return '••••';
  if (kind === 'payment_card') {
    const digits = trimmed.replace(/\D/g, '');
    // Last-4 only for card-length numbers; shorter digit strings would be
    // mostly revealed by a last-4 preview.
    if (digits.length < 8) return '•••• •••• •••• ••••';
    return `•••• •••• •••• ${digits.slice(-4)}`;
  }
  if (kind === 'login') return '••••••••••••';
  // Never preview short secrets: first3+last3 on a 7-char secret revealed
  // all but one character. Long secrets show at most the conventional last 4.
  // Measure in code points: UTF-16 length counts an emoji as 2, so a 7-emoji
  // secret would slip past a <=12 gate and preview its last two emoji.
  const codePoints = [...trimmed];
  if (codePoints.length <= 12) return '••••••••••••';
  return `••••••••${codePoints.slice(-4).join('')}`;
}

export function maskLoginId(loginId: string): string {
  const trimmed = loginId.trim();
  if (!trimmed) return '';
  const at = trimmed.indexOf('@');
  if (at > 0) {
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at + 1);
    // A 1-3 char local part would be mostly revealed by a 2-char prefix.
    // Count code points so a 2-emoji local part is not read as length 4.
    const localPoints = [...local];
    const prefix = localPoints.length <= 3 ? '' : localPoints.slice(0, 2).join('');
    return `${prefix}••••@${domain}`;
  }
  const codePoints = [...trimmed];
  if (codePoints.length <= 6) return '••••••';
  return `${codePoints.slice(0, 2).join('')}••••${codePoints.slice(-1).join('')}`;
}

export function makeVaultHandle(label: string, domain?: string): string {
  const base = (domain || label || 'secret')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return `vault://${base || 'secret'}`;
}

function decodeBase32(raw: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = raw.toUpperCase().replace(/[\s=-]+/g, '');
  if (!cleaned || /[^A-Z2-7]/.test(cleaned)) {
    throw new Error('Invalid Base32 TOTP secret');
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function parseTotpInput(raw: string): {
  secret: string;
  digits: number;
  period: number;
  algo: 'sha1' | 'sha256' | 'sha512';
} {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('otpauth://')) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('Invalid otpauth URL');
    }
    if (url.hostname.toLowerCase() !== 'totp') {
      throw new Error('Only otpauth://totp links are supported');
    }
    const secret = url.searchParams.get('secret') || '';
    const digits = Number(url.searchParams.get('digits') || 6);
    const period = Number(url.searchParams.get('period') || 30);
    const algoRaw = (url.searchParams.get('algorithm') || 'SHA1').toLowerCase().replace('-', '');
    const algo = algoRaw === 'sha256' || algoRaw === 'sha512' ? algoRaw : 'sha1';
    decodeBase32(secret).fill(0);
    // Clamp to 1..3600s: 0/negative periods pin to 1s instead of silently
    // becoming the 30s default, +Infinity pins to 3600, NaN keeps the default.
    const safePeriod = Number.isNaN(period) ? 30 : Math.min(3600, Math.max(1, Math.trunc(period)));
    return { secret, digits: [6, 7, 8].includes(digits) ? digits : 6, period: safePeriod, algo };
  }
  decodeBase32(trimmed).fill(0);
  return { secret: trimmed.replace(/\s+/g, '').toUpperCase(), digits: 6, period: 30, algo: 'sha1' };
}

/** Generate an RFC 6238 TOTP code strictly in memory and zeroize the key buffer immediately. */
export function generateTotpCode(seedOrUri: string, nowMs = Date.now()): string {
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const spec = parseTotpInput(seedOrUri);
  const keyBuf = decodeBase32(spec.secret);
  const counterBuf = Buffer.alloc(8);
  try {
    const counter = Math.max(0, Math.floor(effectiveNowMs / 1000 / spec.period));
    counterBuf.writeBigUInt64BE(BigInt(counter), 0);
    const hmac = crypto.createHmac(spec.algo, keyBuf).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binCode =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);
    const otp = binCode % Math.pow(10, spec.digits);
    return String(otp).padStart(spec.digits, '0');
  } finally {
    keyBuf.fill(0);
    counterBuf.fill(0);
  }
}

export function extractDomainHost(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    return new URL(withProto).hostname.replace(/^www\./, '');
  } catch {
    return trimmed.replace(/^www\./, '').split('/')[0] || null;
  }
}

export function isDomainInScope(boundDomain?: string | null, targetUrl?: string | null): boolean {
  const expected = extractDomainHost(boundDomain);
  if (!expected) return true; // Unbound general API key or user-scoped secret
  const actual = extractDomainHost(targetUrl);
  if (!actual) return false;
  return actual === expected || actual.endsWith(`.${expected}`);
}
