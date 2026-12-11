import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VaultSecretItem } from '../shared/types.ts';

const ENC_PREFIX = 'enc:v1:';
const KEYCHAIN_SERVICE = 'lark-vault-kek';
const KEYCHAIN_ACCOUNT = 'default';
let ephemeralTestKey: Buffer | null = null;

function resolveLarkHomeDir(): string {
  return process.env.LARK_HOME?.trim()
    ? path.resolve(process.env.LARK_HOME.trim())
    : path.join(os.homedir(), '.lark');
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
  if (process.env.LARK_VAULT_KEY?.trim()) {
    return { storage: 'env', secretToolAvailable: secretToolExists() };
  }
  const keyRefFile = path.join(resolveLarkHomeDir(), 'vault.keyref');
  if (fs.existsSync(keyRefFile) && readKeyFromSecretTool()) {
    return { storage: 'keychain', secretToolAvailable: secretToolExists() };
  }
  return { storage: 'file', secretToolAvailable: secretToolExists() };
}

export function migrateVaultKeyToKeychain(): { ok: boolean; storage: string; error?: string } {
  if (!secretToolExists()) {
    return { ok: false, storage: 'file', error: 'secret-tool binary not installed' };
  }
  const key = getMasterKey();
  const hex = key.toString('hex');
  key.fill(0);
  try {
    execFileSync(
      '/usr/bin/secret-tool',
      ['store', '--label=Lark Security Vault KEK', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
      { input: hex, encoding: 'utf8', timeout: 4000 },
    );
    const larkDir = resolveLarkHomeDir();
    fs.mkdirSync(larkDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(larkDir, 'vault.keyref'),
      JSON.stringify({ storage: 'keychain', service: KEYCHAIN_SERVICE, account: KEYCHAIN_ACCOUNT }) + '\n',
      { mode: 0o600 },
    );
    const keyFile = path.join(larkDir, 'vault.key');
    if (fs.existsSync(keyFile)) {
      fs.writeFileSync(keyFile, Buffer.alloc(64, 0));
      fs.unlinkSync(keyFile);
    }
    return { ok: true, storage: 'keychain' };
  } catch (err) {
    return { ok: false, storage: 'file', error: err instanceof Error ? err.message : String(err) };
  }
}

function getMasterKey(): Buffer {
  const envKey = process.env.LARK_VAULT_KEY?.trim();
  if (envKey) {
    if (/^[0-9a-fA-F]{64}$/.test(envKey)) {
      return Buffer.from(envKey, 'hex');
    }
    return crypto.createHash('sha256').update(envKey, 'utf8').digest();
  }

  if (process.env.LARK_DB_PATH === ':memory:' || process.env.VITEST) {
    if (!ephemeralTestKey) {
      ephemeralTestKey = crypto.randomBytes(32);
    }
    return Buffer.from(ephemeralTestKey);
  }

  const larkDir = resolveLarkHomeDir();
  const keyRefFile = path.join(larkDir, 'vault.keyref');
  if (fs.existsSync(keyRefFile)) {
    const kc = readKeyFromSecretTool();
    if (kc) return kc;
  }

  const keyFile = path.join(larkDir, 'vault.key');

  try {
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
  } catch {
    // Regenerate below if unreadable
  }

  fs.mkdirSync(larkDir, { recursive: true, mode: 0o700 });
  const raw = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, raw.toString('hex') + '\n', { mode: 0o600 });
  return raw;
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

/** Decrypt a Vault ciphertext, zeroizing transient buffers immediately. */
export function decryptVaultSecret(stored: string): string {
  if (!isEncryptedVaultValue(stored)) return stored;
  const payload = stored.slice(ENC_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted vault payload');
  }
  const [ivB64, tagB64, cipherB64] = parts;
  const key = getMasterKey();
  let plain = Buffer.alloc(0);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    plain = Buffer.concat([
      decipher.update(Buffer.from(cipherB64, 'base64')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  } finally {
    key.fill(0);
    if (plain.length > 0) plain.fill(0);
  }
}

export function maskSecretValue(value: string, kind: VaultSecretItem['kind']): string {
  const trimmed = value.trim();
  if (!trimmed) return '••••';
  if (kind === 'payment_card') {
    const digits = trimmed.replace(/\D/g, '');
    const last4 = digits.slice(-4) || trimmed.slice(-4);
    return `•••• •••• •••• ${last4}`;
  }
  if (kind === 'login') return '••••••••••••';
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-3)}`;
}

export function maskLoginId(loginId: string): string {
  const trimmed = loginId.trim();
  if (!trimmed) return '';
  const at = trimmed.indexOf('@');
  if (at > 0) {
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at + 1);
    const prefix = local.slice(0, Math.min(2, local.length));
    return `${prefix}••••@${domain}`;
  }
  if (trimmed.length <= 3) return '•••';
  return `${trimmed.slice(0, 2)}••••${trimmed.slice(-1)}`;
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
    const url = new URL(trimmed);
    if (url.hostname.toLowerCase() !== 'totp') {
      throw new Error('Only otpauth://totp links are supported');
    }
    const secret = url.searchParams.get('secret') || '';
    const digits = Number(url.searchParams.get('digits') || 6);
    const period = Number(url.searchParams.get('period') || 30);
    const algoRaw = (url.searchParams.get('algorithm') || 'SHA1').toLowerCase().replace('-', '');
    const algo = algoRaw === 'sha256' || algoRaw === 'sha512' ? algoRaw : 'sha1';
    decodeBase32(secret).fill(0);
    return { secret, digits: [6, 7, 8].includes(digits) ? digits : 6, period: period > 0 ? period : 30, algo };
  }
  decodeBase32(trimmed).fill(0);
  return { secret: trimmed.replace(/\s+/g, '').toUpperCase(), digits: 6, period: 30, algo: 'sha1' };
}

/** Generate an RFC 6238 TOTP code strictly in memory and zeroize the key buffer immediately. */
export function generateTotpCode(seedOrUri: string, nowMs = Date.now()): string {
  const spec = parseTotpInput(seedOrUri);
  const keyBuf = decodeBase32(spec.secret);
  const counterBuf = Buffer.alloc(8);
  try {
    const counter = Math.floor(nowMs / 1000 / spec.period);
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
