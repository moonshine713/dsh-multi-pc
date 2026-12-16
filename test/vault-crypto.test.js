import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  VaultManager,
  createVaultMeta,
  decryptVaultPayload,
  deriveVaultKey,
  encryptVaultPayload,
  generateRecoveryKey,
  normalizeRecoveryKey,
  verifyVaultKey,
} from '../lib/vault-crypto.js';

describe('vault-crypto & VaultManager', () => {
  it('generates and normalizes 256-bit Recovery Keys consistently', () => {
    const rk = generateRecoveryKey();
    assert.match(rk, /^DSH1(-[0-9A-F]{8}){8}$/);

    const normCanonical = normalizeRecoveryKey(rk);
    assert.equal(normCanonical.length, 64);

    // Tolerates lowercase, spaces, missing hyphens, and optional DSH1 prefix
    const messy = `  ${rk.toLowerCase().replace(/-/g, '  ')} `;
    assert.equal(normalizeRecoveryKey(messy), normCanonical);
    assert.equal(normalizeRecoveryKey(normCanonical.toLowerCase()), normCanonical);

    assert.throws(() => normalizeRecoveryKey('DSH1-TOOSHORT'), /Invalid DSH1 Recovery Key/);
    assert.throws(() => normalizeRecoveryKey('short'), /at least 32/);
  });

  it('encrypts/decrypts via scrypt + AES-256-GCM and rejects wrong keys or tampering', () => {
    const rk = generateRecoveryKey();
    const wrongRk = generateRecoveryKey();
    const { meta, derivedKey } = createVaultMeta(rk);

    assert.equal(verifyVaultKey(rk, meta).ok, true);
    assert.equal(verifyVaultKey(wrongRk, meta).ok, false);

    const secret = Buffer.from('deepseek-api-key=sk-test-1234567890', 'utf8');
    const env = encryptVaultPayload(secret, derivedKey, 'credentials.yaml');
    assert.equal(env.version, 1);
    assert.equal(env.alg, 'aes-256-gcm');
    assert.equal(env.kdf, 'scrypt');

    const dec = decryptVaultPayload(env, derivedKey, 'credentials.yaml');
    assert.deepEqual(dec, secret);

    const wrongDerived = deriveVaultKey(wrongRk, meta.salt, meta.kdfParams);
    assert.throws(() => decryptVaultPayload(env, wrongDerived, 'credentials.yaml'), /wrong Recovery Key|tampered/i);
    assert.throws(() => decryptVaultPayload(env, derivedKey, 'other-aad'), /wrong Recovery Key|tampered/i);

    const tampered = { ...env, ciphertext: Buffer.from('corrupt').toString('base64') };
    assert.throws(() => decryptVaultPayload(tampered, derivedKey, 'credentials.yaml'), /wrong Recovery Key|tampered/i);
  });

  it('persists local key (0600), unlocks across instances, locks, and rotates keys', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-vault-'));
    try {
      const vm1 = new VaultManager({ dshHome: tmp });
      await vm1.load();
      assert.equal(vm1.isUnlocked(), false);

      const { recoveryKey, meta } = await vm1.setupNewVault();
      assert.equal(vm1.isUnlocked(), true);
      assert.ok(vm1.getStatus(meta).keyMatchesRemote);

      const keyStat = await fs.stat(path.join(tmp, 'cloud-sync', 'vault.key'));
      assert.equal(keyStat.isFile(), true);
      if (process.platform !== 'win32') {
        assert.equal(keyStat.mode & 0o777, 0o600);
      }

      const envelope = vm1.encryptBuffer(Buffer.from('OPENAI_API_KEY=sk-abc'), '.env');

      // Reload from disk without re-entering Recovery Key
      const vmReloaded = new VaultManager({ dshHome: tmp });
      await vmReloaded.load();
      assert.equal(vmReloaded.isUnlocked(), true);
      assert.equal(vmReloaded.decryptBuffer(envelope, '.env').toString('utf8'), 'OPENAI_API_KEY=sk-abc');

      // Secondary PC without vault.key must unlock with Recovery Key
      const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-vault-pc2-'));
      try {
        const vm2 = new VaultManager({ dshHome: tmp2 });
        await vm2.load();
        assert.equal(vm2.isUnlocked(), false);

        await assert.rejects(() => vm2.unlockWithRecoveryKey(generateRecoveryKey(), meta), /Invalid Recovery Key|mismatch|Failed/i);
        await vm2.unlockWithRecoveryKey(recoveryKey.toLowerCase(), meta);
        assert.equal(vm2.isUnlocked(), true);
        assert.equal(vm2.decryptBuffer(envelope, '.env').toString('utf8'), 'OPENAI_API_KEY=sk-abc');

        // Rotate Recovery Key
        const rotated = await vm2.rotateRecoveryKey(meta);
        assert.notEqual(rotated.recoveryKey, recoveryKey);
        assert.notEqual(rotated.meta.keyId, meta.keyId);
        assert.equal(verifyVaultKey(rotated.recoveryKey, rotated.meta).ok, true);
        assert.equal(verifyVaultKey(recoveryKey, rotated.meta).ok, false);

        // Lock and forget
        await vm2.lock({ forgetLocalKey: true });
        assert.equal(vm2.isUnlocked(), false);
        assert.equal(vm2.getStatus(rotated.meta).localKeyPresent, false);
      } finally {
        await fs.rm(tmp2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
