/**
 * Zero-Knowledge Encrypted Vault cryptography for DSH Cloud Sync.
 *
 * Uses a locally generated 256-bit Recovery Key + scrypt KDF + AES-256-GCM.
 * Raw keys and the Recovery Key remain strictly local (`<DSH_HOME>/cloud-sync/vault.key`, 0600)
 * and are never committed or pushed to GitHub.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { resolveCloudSyncDir, resolveDshHome, writeFileAtomic } from './paths.js';

export const VAULT_VERSION = 1;
export const VAULT_ALG = 'aes-256-gcm';
export const VAULT_KDF = 'scrypt';
export const VAULT_VERIFY_SENTINEL = 'dsh-cloud-vault-v1';
export const VAULT_VERIFY_AAD = 'vault-verify';
export const DEFAULT_KDF_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });

/**
 * Generate a 256-bit Recovery Key formatted as `DSH1-XXXXXXXX-...` (8 groups of 8 hex chars).
 * @returns {string}
 */
export function generateRecoveryKey() {
  const hex = crypto.randomBytes(32).toString('hex').toUpperCase();
  const groups = hex.match(/.{1,8}/g) || [hex];
  return `DSH1-${groups.join('-')}`;
}

/**
 * Normalize a user-supplied Recovery Key or high-entropy passphrase.
 * Accepts `DSH1-XXXX-...` (with arbitrary spacing, hyphens, or lowercase), raw 64-hex,
 * or a custom passphrase >= 32 characters.
 * @param {string} rawKey
 * @returns {string}
 */
export function normalizeRecoveryKey(rawKey) {
  const trimmed = String(rawKey ?? '').trim();
  if (!trimmed) {
    throw new Error('Recovery Key is required');
  }
  const compact = trimmed.replace(/[\s-]+/g, '').toUpperCase();
  if (compact.startsWith('DSH1')) {
    const hex = compact.slice(4);
    if (!/^[0-9A-F]{64}$/.test(hex)) {
      throw new Error('Invalid DSH1 Recovery Key format (expected 64 hexadecimal characters)');
    }
    return hex;
  }
  if (/^[0-9A-F]{64}$/.test(compact)) {
    return compact;
  }
  if (trimmed.length >= 32) {
    return trimmed;
  }
  throw new Error('Recovery Key must be a valid DSH1 key (64 hex chars) or at least 32 characters');
}

/**
 * Derive a 32-byte AES-256-GCM key via scrypt.
 * @param {string} recoveryKey
 * @param {Buffer|string} saltBuf
 * @param {{ N?: number, r?: number, p?: number }} [params]
 * @returns {Buffer}
 */
export function deriveVaultKey(recoveryKey, saltBuf, params = DEFAULT_KDF_PARAMS) {
  const canonical = normalizeRecoveryKey(recoveryKey);
  const salt = Buffer.isBuffer(saltBuf) ? saltBuf : Buffer.from(String(saltBuf || ''), 'base64');
  if (!Buffer.isBuffer(salt) || salt.length < 8) {
    throw new Error('Invalid vault KDF salt (minimum 8 bytes required)');
  }
  const N = Number(params?.N) || DEFAULT_KDF_PARAMS.N;
  const r = Number(params?.r) || DEFAULT_KDF_PARAMS.r;
  const p = Number(params?.p) || DEFAULT_KDF_PARAMS.p;
  return crypto.scryptSync(canonical, salt, 32, {
    N,
    r,
    p,
    maxmem: 64 * 1024 * 1024,
  });
}

/**
 * Encrypt plaintext buffer or UTF-8 string into a JSON-serializable AES-256-GCM envelope.
 * @param {Buffer|string} plaintext
 * @param {Buffer} keyBuf
 * @param {Buffer|string} [aad]
 * @returns {{ version: 1, alg: 'aes-256-gcm', kdf: 'scrypt', iv: string, tag: string, ciphertext: string }}
 */
export function encryptVaultPayload(plaintext, keyBuf, aad = '') {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    throw new Error('Vault encryption requires a 32-byte key');
  }
  const plainBuf = Buffer.isBuffer(plaintext)
    ? plaintext
    : Buffer.from(String(plaintext ?? ''), 'utf8');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(VAULT_ALG, keyBuf, iv);
  if (aad !== undefined && aad !== null && aad !== '') {
    cipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(String(aad), 'utf8'));
  }
  const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: VAULT_VERSION,
    alg: VAULT_ALG,
    kdf: VAULT_KDF,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/**
 * Decrypt an AES-256-GCM envelope produced by `encryptVaultPayload`.
 * @param {{ version: number, alg: string, iv: string, tag: string, ciphertext: string }} envelope
 * @param {Buffer} keyBuf
 * @param {Buffer|string} [aad]
 * @returns {Buffer}
 */
export function decryptVaultPayload(envelope, keyBuf, aad = '') {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid vault envelope: expected object');
  }
  if (envelope.version !== VAULT_VERSION || envelope.alg !== VAULT_ALG) {
    throw new Error(`Unsupported vault envelope version/alg: ${envelope.version}/${envelope.alg}`);
  }
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    throw new Error('Vault decryption requires a 32-byte key');
  }
  if (typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.ciphertext !== 'string') {
    throw new Error('Invalid vault envelope: missing iv, tag, or ciphertext');
  }

  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  if (iv.length !== 12) {
    throw new Error('Invalid vault envelope: IV must be 12 bytes');
  }
  if (tag.length !== 16) {
    throw new Error('Invalid vault envelope: auth tag must be 16 bytes');
  }

  const decipher = crypto.createDecipheriv(VAULT_ALG, keyBuf, iv);
  if (aad !== undefined && aad !== null && aad !== '') {
    decipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(String(aad), 'utf8'));
  }
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Failed to decrypt vault payload: wrong Recovery Key or tampered ciphertext');
  }
}

/**
 * Create `vault/vault.meta.json` metadata and derived key for a Recovery Key.
 * @param {string} recoveryKey
 * @param {{ kdfParams?: { N: number, r: number, p: number } }} [opts]
 */
export function createVaultMeta(recoveryKey, opts = {}) {
  const kdfParams = {
    N: Number(opts.kdfParams?.N) || DEFAULT_KDF_PARAMS.N,
    r: Number(opts.kdfParams?.r) || DEFAULT_KDF_PARAMS.r,
    p: Number(opts.kdfParams?.p) || DEFAULT_KDF_PARAMS.p,
  };
  const salt = crypto.randomBytes(16);
  const derivedKey = deriveVaultKey(recoveryKey, salt, kdfParams);
  const verify = encryptVaultPayload(VAULT_VERIFY_SENTINEL, derivedKey, VAULT_VERIFY_AAD);
  const keyId = crypto.createHash('sha256').update(derivedKey).digest('hex').slice(0, 16);

  return {
    meta: {
      version: VAULT_VERSION,
      alg: VAULT_ALG,
      kdf: VAULT_KDF,
      kdfParams,
      salt: salt.toString('base64'),
      verify,
      keyId,
      createdAt: new Date().toISOString(),
    },
    derivedKey,
    recoveryKey,
  };
}

/**
 * Verify a Recovery Key against `vault/vault.meta.json`.
 * @param {string} recoveryKey
 * @param {any} meta
 * @returns {{ ok: boolean, derivedKey?: Buffer, keyId?: string, error?: string }}
 */
export function verifyVaultKey(recoveryKey, meta) {
  try {
    if (!meta || typeof meta !== 'object' || !meta.salt || !meta.verify) {
      return { ok: false, error: 'Missing vault metadata' };
    }
    const saltBuf = Buffer.from(String(meta.salt), 'base64');
    const derivedKey = deriveVaultKey(recoveryKey, saltBuf, meta.kdfParams || DEFAULT_KDF_PARAMS);
    const plain = decryptVaultPayload(meta.verify, derivedKey, VAULT_VERIFY_AAD).toString('utf8');
    if (plain !== VAULT_VERIFY_SENTINEL) {
      return { ok: false, error: 'Vault verification sentinel mismatch' };
    }
    const keyId = crypto.createHash('sha256').update(derivedKey).digest('hex').slice(0, 16);
    if (meta.keyId && meta.keyId !== keyId) {
      return { ok: false, error: 'Vault keyId mismatch' };
    }
    return { ok: true, derivedKey, keyId };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export class VaultManager {
  /**
   * @param {{ dshHome?: string, logger?: any }} [opts]
   */
  constructor(opts = {}) {
    this.dshHome = resolveDshHome(opts.dshHome);
    this.cloudSyncDir = resolveCloudSyncDir(this.dshHome);
    this.keyFilePath = path.join(this.cloudSyncDir, 'vault.key');
    this.metaFilePath = path.join(this.cloudSyncDir, 'vault.meta.json');
    this.logger = opts.logger;
    this.state = null; // { keyId, derivedKey, saltB64, kdfParams, unlockedAt }
    this.meta = null;
    this.localKeyPresent = false;
  }

  async #persistKeyState(record) {
    await writeFileAtomic(this.keyFilePath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') {
      await fs.chmod(this.keyFilePath, 0o600).catch(() => {});
    }
    this.localKeyPresent = true;
  }

  async saveMeta(meta) {
    if (!meta || typeof meta !== 'object') return null;
    this.meta = { ...meta };
    await writeFileAtomic(this.metaFilePath, JSON.stringify(this.meta, null, 2) + '\n');
    return this.meta;
  }

  getMeta() {
    return this.meta ? { ...this.meta } : null;
  }

  async load() {
    try {
      const rawMeta = await fs.readFile(this.metaFilePath, 'utf8');
      this.meta = JSON.parse(rawMeta);
    } catch {
      this.meta = null;
    }

    try {
      const raw = await fs.readFile(this.keyFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.derivedKeyB64 === 'string') {
        const keyBuf = Buffer.from(parsed.derivedKeyB64, 'base64');
        if (keyBuf.length === 32) {
          this.localKeyPresent = true;
          this.state = {
            keyId: parsed.keyId || crypto.createHash('sha256').update(keyBuf).digest('hex').slice(0, 16),
            derivedKey: keyBuf,
            saltB64: parsed.saltB64 || '',
            kdfParams: parsed.kdfParams || { ...DEFAULT_KDF_PARAMS },
            unlockedAt: parsed.unlockedAt || new Date().toISOString(),
          };
          return this.getStatus();
        }
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        this.logger?.warn?.(`[dsh-multi-pc] Failed to load vault.key: ${err?.message || err}`);
      }
    }
    this.localKeyPresent = false;
    this.state = null;
    return this.getStatus();
  }

  isUnlocked() {
    return Boolean(this.state?.derivedKey && Buffer.isBuffer(this.state.derivedKey) && this.state.derivedKey.length === 32);
  }

  getDerivedKey() {
    return this.isUnlocked() ? Buffer.from(this.state.derivedKey) : null;
  }

  /**
   * @param {any} [remoteMeta]
   */
  getStatus(remoteMeta = null) {
    const effectiveMeta = remoteMeta || this.meta;
    const unlocked = this.isUnlocked();
    const keyId = this.state?.keyId || null;
    const remoteInitialized = Boolean(effectiveMeta && effectiveMeta.verify && effectiveMeta.salt);
    const keyMatchesRemote = remoteInitialized && unlocked && effectiveMeta.keyId
      ? effectiveMeta.keyId === keyId
      : null;

    return {
      unlocked,
      keyId,
      localKeyPresent: this.localKeyPresent,
      remoteInitialized,
      remoteKeyId: effectiveMeta?.keyId || null,
      keyMatchesRemote,
      unlockedAt: this.state?.unlockedAt || null,
    };
  }

  async setupNewVault(opts = {}) {
    const recoveryKey = generateRecoveryKey();
    const { meta, derivedKey } = createVaultMeta(recoveryKey, opts);
    const unlockedAt = new Date().toISOString();
    await this.#persistKeyState({
      version: VAULT_VERSION,
      keyId: meta.keyId,
      derivedKeyB64: derivedKey.toString('base64'),
      saltB64: meta.salt,
      kdfParams: meta.kdfParams,
      unlockedAt,
    });
    await this.saveMeta(meta);
    this.state = {
      keyId: meta.keyId,
      derivedKey,
      saltB64: meta.salt,
      kdfParams: meta.kdfParams,
      unlockedAt,
    };
    return { recoveryKey, meta };
  }

  async unlockWithRecoveryKey(recoveryKey, meta = null) {
    const targetMeta = meta || this.meta;
    const check = verifyVaultKey(recoveryKey, targetMeta);
    if (!check.ok || !check.derivedKey) {
      throw new Error(check.error || 'Invalid Recovery Key');
    }
    const unlockedAt = new Date().toISOString();
    await this.#persistKeyState({
      version: VAULT_VERSION,
      keyId: check.keyId,
      derivedKeyB64: check.derivedKey.toString('base64'),
      saltB64: targetMeta.salt,
      kdfParams: targetMeta.kdfParams || { ...DEFAULT_KDF_PARAMS },
      unlockedAt,
    });
    await this.saveMeta(targetMeta);
    this.state = {
      keyId: check.keyId,
      derivedKey: check.derivedKey,
      saltB64: targetMeta.salt,
      kdfParams: targetMeta.kdfParams || { ...DEFAULT_KDF_PARAMS },
      unlockedAt,
    };
    return { ok: true, keyId: check.keyId };
  }

  async rotateRecoveryKey(oldMeta = null, opts = {}) {
    if (!this.isUnlocked()) {
      throw new Error('Vault must be unlocked before rotating the Recovery Key');
    }
    const checkMeta = oldMeta || this.meta;
    if (checkMeta?.keyId && this.state.keyId && checkMeta.keyId !== this.state.keyId) {
      throw new Error('Cannot rotate Recovery Key: local vault key does not match remote vault.meta.json');
    }
    const oldKey = Buffer.from(this.state.derivedKey);
    const recoveryKey = generateRecoveryKey();
    const { meta, derivedKey } = createVaultMeta(recoveryKey, opts);
    const unlockedAt = new Date().toISOString();
    await this.#persistKeyState({
      version: VAULT_VERSION,
      keyId: meta.keyId,
      derivedKeyB64: derivedKey.toString('base64'),
      saltB64: meta.salt,
      kdfParams: meta.kdfParams,
      unlockedAt,
    });
    await this.saveMeta(meta);
    this.state = {
      keyId: meta.keyId,
      derivedKey,
      saltB64: meta.salt,
      kdfParams: meta.kdfParams,
      unlockedAt,
    };
    return { oldKey, newKey: derivedKey, recoveryKey, meta };
  }

  async lock({ forgetLocalKey = false } = {}) {
    if (this.state?.derivedKey && Buffer.isBuffer(this.state.derivedKey)) {
      this.state.derivedKey.fill(0);
    }
    this.state = null;
    if (forgetLocalKey) {
      this.localKeyPresent = false;
      await fs.rm(this.keyFilePath, { force: true }).catch(() => {});
    }
    return this.getStatus();
  }

  encryptBuffer(buf, aad = '') {
    if (!this.isUnlocked()) {
      throw new Error('Vault is locked: unlock with your Recovery Key first');
    }
    return encryptVaultPayload(buf, this.state.derivedKey, aad);
  }

  decryptBuffer(envelope, aad = '') {
    if (!this.isUnlocked()) {
      throw new Error('Vault is locked: unlock with your Recovery Key first');
    }
    return decryptVaultPayload(envelope, this.state.derivedKey, aad);
  }
}
