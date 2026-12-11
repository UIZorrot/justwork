import assert from 'node:assert/strict';
import test from 'node:test';
import { encryptWorkspacePayload } from '@justwork/security';
import { createMemoryStorage, exportIdentityBackup, readIdentityBackup, restoreIdentityBackup, loadOrCreateLocalIdentity, RUNTIME_STORAGE_KEYS } from '../dist/index.js';

test('encrypted backup restores the same signing identity after reinstall', async () => {
  const original = await loadOrCreateLocalIdentity(createMemoryStorage());
  const backup = await exportIdentityBackup(original, 'a strong backup password');
  assert.equal(backup.includes(original.privateKeyJwk.d), false);
  const reinstalled = createMemoryStorage();
  await restoreIdentityBackup(reinstalled, backup, 'a strong backup password');
  assert.deepEqual(await loadOrCreateLocalIdentity(reinstalled), original);
});

test('wrong password and corrupted backups cannot overwrite the current identity', async () => {
  const storage = createMemoryStorage();
  const original = await loadOrCreateLocalIdentity(storage);
  const backup = await exportIdentityBackup(original, 'a strong backup password');
  await assert.rejects(restoreIdentityBackup(storage, backup, 'incorrect password'));
  const corrupt = JSON.parse(backup);
  corrupt.encrypted.payload.ciphertext = 'AAAA';
  await assert.rejects(restoreIdentityBackup(storage, JSON.stringify(corrupt), 'a strong backup password'));
  assert.deepEqual(await storage.get(RUNTIME_STORAGE_KEYS.IDENTITY), original);
});

test('import rejects forged identity, mismatched keys and excessive KDF work', async () => {
  const identity = await loadOrCreateLocalIdentity(createMemoryStorage());
  const other = await loadOrCreateLocalIdentity(createMemoryStorage());
  for (const forged of [{ ...identity, userId: other.userId }, { ...identity, privateKeyJwk: other.privateKeyJwk }]) {
    const encrypted = await encryptWorkspacePayload({ workspaceId: 'justwork-identity-backup-v1', plaintext: JSON.stringify(forged), password: 'a strong backup password' });
    await assert.rejects(readIdentityBackup(JSON.stringify({ format: 'justwork-identity-backup-v1', encrypted }), 'a strong backup password'));
  }
  const backup = JSON.parse(await exportIdentityBackup(identity, 'a strong backup password'));
  backup.encrypted.kdf.iterations = 2 ** 31;
  await assert.rejects(readIdentityBackup(JSON.stringify(backup), 'a strong backup password'), /format/);
  await assert.rejects(readIdentityBackup('x'.repeat(65537), ''), /large/);
  await assert.rejects(exportIdentityBackup(identity, 'short'), /12/);
});
