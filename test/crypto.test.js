import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  computeDeviceId,
  createPairingInvite,
  deriveSessionKeys,
  generateEphemeralX25519,
  loadOrCreateIdentity,
  parsePairingInvite,
  SessionCipher,
  signData,
  verifySignature,
} from '../lib/crypto.js';

describe('crypto & E2EE cipher', () => {
  it('loads and persists stable Ed25519 device identity', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-crypto-'));
    try {
      const id1 = await loadOrCreateIdentity(dir);
      const id2 = await loadOrCreateIdentity(dir);
      assert.equal(id1.deviceId, id2.deviceId);
      assert.equal(id1.fingerprint, id2.fingerprint);
      assert.equal(computeDeviceId(id1.publicKeyPem), id1.deviceId);

      const sig = signData(id1.privateKeyPem, 'hello world');
      assert.equal(verifySignature(id1.publicKeyPem, 'hello world', sig), true);
      assert.equal(verifySignature(id1.publicKeyPem, 'tampered', sig), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('creates, parses, and validates pairing invites & TTL', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mpc-inv-'));
    try {
      const identity = await loadOrCreateIdentity(dir);
      const inv = createPairingInvite({
        identity,
        deviceName: 'Test-PC',
        platform: 'win32',
        urls: ['ws://192.168.1.50:48731/ws'],
      });
      const parsed = parsePairingInvite(inv.token);
      assert.equal(parsed.deviceId, identity.deviceId);
      assert.equal(parsed.deviceName, 'Test-PC');
      assert.equal(parsed.urls[0], 'ws://192.168.1.50:48731/ws');

      const expired = createPairingInvite({
        identity,
        deviceName: 'Old-PC',
        platform: 'linux',
        urls: ['ws://127.0.0.1:1234/ws'],
        ttlMs: -1000,
      });
      assert.throws(() => parsePairingInvite(expired.token), /expired/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('derives directional AES-256-GCM keys and blocks replay or tampering', () => {
    const a = generateEphemeralX25519();
    const b = generateEphemeralX25519();
    const transcript = Buffer.from('handshake-transcript-test', 'utf8');

    const keysA = deriveSessionKeys({
      localPrivateKey: a.privateKey,
      peerPublicKeyB64: b.publicKeyB64,
      transcriptBuffer: transcript,
      role: 'initiator',
    });
    const keysB = deriveSessionKeys({
      localPrivateKey: b.privateKey,
      peerPublicKeyB64: a.publicKeyB64,
      transcriptBuffer: transcript,
      role: 'responder',
    });

    const cipherA = new SessionCipher(keysA.txKey, keysA.rxKey, 'c2s');
    const cipherB = new SessionCipher(keysB.txKey, keysB.rxKey, 's2c');

    const pkt1 = cipherA.encrypt('secret payload 1');
    const pkt2 = cipherA.encrypt('secret payload 2');

    assert.equal(cipherB.decrypt(pkt1).toString('utf8'), 'secret payload 1');
    // Replay rejected
    assert.throws(() => cipherB.decrypt(pkt1), /Unexpected frame sequence/);
    // Out-of-order after replay failure rejected if tampered
    const tampered = Buffer.from(pkt2);
    tampered[tampered.length - 1] ^= 0xff;
    assert.throws(() => cipherB.decrypt(tampered));

    const reply = cipherB.encrypt('reply from B');
    assert.equal(cipherA.decrypt(reply).toString('utf8'), 'reply from B');
  });
});
