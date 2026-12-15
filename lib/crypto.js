/**
 * Device Ed25519 identity, pairing invite generation/verification, and
 * X25519 + HKDF-SHA256 + AES-256-GCM end-to-end encrypted transport cipher.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { writeFileAtomic } from './paths.js';

export const INVITE_TTL_MS = 5 * 60 * 1000;
const INVITE_PREFIX = 'dsh-pair://';

/**
 * Format 32-hex deviceId into a readable 16-char grouped fingerprint (XXXX-XXXX-XXXX-XXXX).
 * @param {string} deviceId
 * @returns {string}
 */
export function formatFingerprint(deviceId) {
  const upper = String(deviceId).slice(0, 16).toUpperCase();
  return upper.match(/.{1,4}/g)?.join('-') ?? upper;
}

/**
 * Compute deviceId (first 32 hex chars of SHA-256 of SPKI DER public key).
 * @param {string} publicKeyPem
 * @returns {string}
 */
export function computeDeviceId(publicKeyPem) {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  const spki = keyObj.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('hex').slice(0, 32);
}

/**
 * Load or generate persistent per-device Ed25519 keypair in <multiPcDir>/identity.json.
 * This file stays local and is never synced.
 * @param {string} multiPcDir
 * @returns {Promise<{ deviceId: string, fingerprint: string, publicKeyPem: string, privateKeyPem: string, createdAt: string }>}
 */
export async function loadOrCreateIdentity(multiPcDir) {
  const idPath = path.join(multiPcDir, 'identity.json');
  try {
    const raw = await fs.readFile(idPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.publicKeyPem === 'string' && typeof parsed.privateKeyPem === 'string') {
      const deviceId = computeDeviceId(parsed.publicKeyPem);
      return {
        deviceId,
        fingerprint: formatFingerprint(deviceId),
        publicKeyPem: parsed.publicKeyPem,
        privateKeyPem: parsed.privateKeyPem,
        createdAt: parsed.createdAt || new Date().toISOString(),
      };
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      // Corrupt or unreadable identity — fall back to generating a fresh one only if missing,
      // otherwise surface explicit error so device identity isn't silently rotated on I/O glitch.
      if (err?.name !== 'SyntaxError') throw err;
    }
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const deviceId = computeDeviceId(publicKey);
  const record = {
    version: 1,
    deviceId,
    fingerprint: formatFingerprint(deviceId),
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    createdAt: new Date().toISOString(),
  };
  await writeFileAtomic(idPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(idPath, 0o600).catch(() => {});
  }
  return record;
}

/**
 * Sign an arbitrary Buffer or UTF-8 string with an Ed25519 private key PEM.
 * @param {string} privateKeyPem
 * @param {Buffer|string} data
 * @returns {string} base64url signature
 */
export function signData(privateKeyPem, data) {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return crypto.sign(null, buf, privateKeyPem).toString('base64url');
}

/**
 * Verify an Ed25519 signature.
 * @param {string} publicKeyPem
 * @param {Buffer|string} data
 * @param {string} signatureB64u
 * @returns {boolean}
 */
export function verifySignature(publicKeyPem, data, signatureB64u) {
  try {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const sig = Buffer.from(signatureB64u, 'base64url');
    return crypto.verify(null, buf, publicKeyPem, sig);
  } catch {
    return false;
  }
}

/**
 * Create an ephemeral pairing invite payload and encoded `dsh-pair://...` token.
 * @param {{
 *   identity: { deviceId: string, fingerprint: string, publicKeyPem: string },
 *   deviceName: string,
 *   platform: string,
 *   urls: string[],
 *   ttlMs?: number
 * }} opts
 */
export function createPairingInvite({ identity, deviceName, platform, urls, ttlMs = INVITE_TTL_MS }) {
  const secret = crypto.randomBytes(24).toString('base64url');
  const shortCode = `${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const expiresAt = Date.now() + ttlMs;
  const payload = {
    v: 1,
    deviceId: identity.deviceId,
    fingerprint: identity.fingerprint,
    deviceName,
    platform,
    pubKey: identity.publicKeyPem,
    secret,
    shortCode,
    urls: Array.isArray(urls) ? urls.filter(Boolean) : [],
    expiresAt,
  };
  const token = INVITE_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { payload, token, shortCode, expiresAt };
}

/**
 * Parse and validate a `dsh-pair://...` token (or JSON string).
 * @param {string} token
 */
export function parsePairingInvite(token) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Pairing code is empty');
  }
  const trimmed = token.trim();
  let jsonStr;
  if (trimmed.startsWith(INVITE_PREFIX)) {
    const b64 = trimmed.slice(INVITE_PREFIX.length);
    jsonStr = Buffer.from(b64, 'base64url').toString('utf8');
  } else if (trimmed.startsWith('{')) {
    jsonStr = trimmed;
  } else {
    throw new Error('Invalid pairing invite format (expected dsh-pair://...)');
  }
  const data = JSON.parse(jsonStr);
  if (!data || data.v !== 1 || typeof data.deviceId !== 'string' || typeof data.pubKey !== 'string' || typeof data.secret !== 'string') {
    throw new Error('Malformed pairing invite payload');
  }
  if (computeDeviceId(data.pubKey) !== data.deviceId) {
    throw new Error('Pairing invite deviceId does not match public key');
  }
  if (typeof data.expiresAt !== 'number' || Date.now() > data.expiresAt) {
    throw new Error('Pairing invite has expired');
  }
  return data;
}

/**
 * Generate an ephemeral X25519 keypair for ECDH key exchange.
 * @returns {{ publicKeyB64: string, privateKey: crypto.KeyObject }}
 */
export function generateEphemeralX25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return {
    publicKeyB64: spki.toString('base64url'),
    privateKey,
  };
}

/**
 * Derive directional AES-256-GCM keys from local X25519 private key, peer X25519 SPKI base64url, and handshake transcript.
 * @param {{
 *   localPrivateKey: crypto.KeyObject,
 *   peerPublicKeyB64: string,
 *   transcriptBuffer: Buffer,
 *   role: 'initiator' | 'responder'
 * }} opts
 * @returns {{ txKey: Buffer, rxKey: Buffer }}
 */
export function deriveSessionKeys({ localPrivateKey, peerPublicKeyB64, transcriptBuffer, role }) {
  const peerPub = crypto.createPublicKey({
    key: Buffer.from(peerPublicKeyB64, 'base64url'),
    format: 'der',
    type: 'spki',
  });
  const sharedSecret = crypto.diffieHellman({
    privateKey: localPrivateKey,
    publicKey: peerPub,
  });
  const transcriptHash = crypto.createHash('sha256').update(transcriptBuffer).digest();
  const c2sKey = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, transcriptHash, Buffer.from('dsh-multi-pc-c2s-v1'), 32));
  const s2cKey = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, transcriptHash, Buffer.from('dsh-multi-pc-s2c-v1'), 32));
  return role === 'initiator'
    ? { txKey: c2sKey, rxKey: s2cKey }
    : { txKey: s2cKey, rxKey: c2sKey };
}

/**
 * Compute HMAC-SHA256 pairing secret proof bound to transcript hash.
 * @param {string} secret
 * @param {Buffer} transcriptBuffer
 * @returns {string}
 */
export function computePairingProof(secret, transcriptBuffer) {
  return crypto.createHmac('sha256', secret).update(transcriptBuffer).digest('base64url');
}

/**
 * Constant-time verify pairing proof.
 * @param {string} secret
 * @param {Buffer} transcriptBuffer
 * @param {string} proofB64
 * @returns {boolean}
 */
export function verifyPairingProof(secret, transcriptBuffer, proofB64) {
  try {
    const expected = Buffer.from(computePairingProof(secret, transcriptBuffer), 'base64url');
    const actual = Buffer.from(String(proofB64 || ''), 'base64url');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/**
 * Stateful directional AES-256-GCM packet cipher with strict monotonic sequence numbers
 * to prevent nonce reuse and replay attacks.
 * Wire binary frame layout:
 *   [8 bytes uint64BE seq][16 bytes GCM authTag][ciphertext...]
 */
export class SessionCipher {
  /**
   * @param {Buffer} txKey 32-byte encryption key
   * @param {Buffer} rxKey 32-byte decryption key
   * @param {'c2s' | 's2c'} txDir
   */
  constructor(txKey, rxKey, txDir) {
    this.txKey = txKey;
    this.rxKey = rxKey;
    this.txDir = txDir;
    this.rxDir = txDir === 'c2s' ? 's2c' : 'c2s';
    this.txSeq = 0n;
    this.rxNextSeq = 0n;
  }

  /**
   * Build 12-byte deterministic AES-GCM nonce: 4 bytes direction tag + 8 bytes uint64BE seq.
   * @param {string} dir
   * @param {bigint} seq
   */
  #nonce(dir, seq) {
    const iv = Buffer.allocUnsafe(12);
    iv.write(dir.padEnd(4, '\0').slice(0, 4), 0, 4, 'ascii');
    iv.writeBigUInt64BE(seq, 4);
    return iv;
  }

  /**
   * Encrypt a plaintext Buffer or UTF-8 string.
   * @param {Buffer|string} plaintext
   * @returns {Buffer}
   */
  encrypt(plaintext) {
    const seq = this.txSeq;
    this.txSeq += 1n;
    const iv = this.#nonce(this.txDir, seq);
    const aad = Buffer.allocUnsafe(12);
    aad.write(this.txDir.padEnd(4, '\0').slice(0, 4), 0, 4, 'ascii');
    aad.writeBigUInt64BE(seq, 4);

    const cipher = crypto.createCipheriv('aes-256-gcm', this.txKey, iv);
    cipher.setAAD(aad);
    const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
    const ct = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();

    const header = Buffer.allocUnsafe(24);
    header.writeBigUInt64BE(seq, 0);
    tag.copy(header, 8);
    return Buffer.concat([header, ct]);
  }

  /**
   * Decrypt a binary wire packet and enforce monotonic sequence order.
   * @param {Buffer} packet
   * @returns {Buffer}
   */
  decrypt(packet) {
    if (!Buffer.isBuffer(packet) || packet.length < 24) {
      throw new Error('Encrypted frame too short');
    }
    const seq = packet.readBigUInt64BE(0);
    if (seq !== this.rxNextSeq) {
      throw new Error(`Unexpected frame sequence ${seq} (expected ${this.rxNextSeq})`);
    }
    this.rxNextSeq += 1n;

    const tag = packet.subarray(8, 24);
    const ct = packet.subarray(24);
    const iv = this.#nonce(this.rxDir, seq);
    const aad = Buffer.allocUnsafe(12);
    aad.write(this.rxDir.padEnd(4, '\0').slice(0, 4), 0, 4, 'ascii');
    aad.writeBigUInt64BE(seq, 4);

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.rxKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

/**
 * Compute SHA-256 hex digest of a file or buffer.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function sha256File(filePath) {
  const handle = await fs.open(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/**
 * Compute SHA-256 hex digest of a Buffer or string.
 * @param {Buffer|string} data
 * @returns {string}
 */
export function sha256Buffer(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
