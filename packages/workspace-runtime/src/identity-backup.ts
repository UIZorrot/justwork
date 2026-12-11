import { canonicalJson, decryptWorkspacePayload, encryptWorkspacePayload, sha256HexOfUtf8, signPayload, verifyPayloadSignature } from "@justwork/security";
import type { EncryptedWorkspacePayload } from "@justwork/security";
import type { StoredLocalIdentity } from "./identity-store.js";
import { RUNTIME_STORAGE_KEYS, type RuntimeStorage } from "./storage.js";

const DOMAIN = "justwork-identity-backup-v1";
const MAX_BYTES = 64 * 1024;

export async function validateLocalIdentity(value: unknown): Promise<StoredLocalIdentity> {
  const identity = value as StoredLocalIdentity | null;
  if (!identity || typeof identity.createdAt !== "string" || !Number.isFinite(Date.parse(identity.createdAt)) ||
      !identity.publicKeyJwk || !identity.privateKeyJwk || typeof identity.userId !== "string") {
    throw new Error("Invalid identity backup");
  }
  if (identity.publicKeyJwk.d !== undefined) throw new Error("Invalid public key");
  const digest = await sha256HexOfUtf8(canonicalJson(identity.publicKeyJwk));
  const bytes = Uint8Array.from(digest.match(/../g)!, (pair) => parseInt(pair, 16));
  const expected = `user_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
  if (identity.userId !== expected) throw new Error("Identity does not match its public key");
  const proof = { purpose: DOMAIN, challenge: crypto.randomUUID() };
  const signed = await signPayload(identity.privateKeyJwk, proof);
  if (!await verifyPayloadSignature(identity.publicKeyJwk, proof, signed.signature)) throw new Error("Identity key pair does not match");
  return identity;
}

export async function exportIdentityBackup(identity: StoredLocalIdentity, password: string): Promise<string> {
  if (password.length < 12) throw new Error("Use at least 12 characters for the backup password");
  await validateLocalIdentity(identity);
  const encrypted = await encryptWorkspacePayload({ workspaceId: DOMAIN, plaintext: JSON.stringify(identity), password });
  return JSON.stringify({ format: DOMAIN, encrypted });
}

export async function readIdentityBackup(text: string, password: string): Promise<StoredLocalIdentity> {
  if (new TextEncoder().encode(text).length > MAX_BYTES) throw new Error("Identity backup is too large");
  const value = JSON.parse(text) as { format?: string; encrypted?: EncryptedWorkspacePayload };
  const box = value?.encrypted;
  // Bound all attacker-controlled work before deriving a key.
  if (value?.format !== DOMAIN || !box || box.workspaceId !== DOMAIN || box.version !== 1 ||
      box.algorithm !== "AES-GCM" || box.kdf?.name !== "PBKDF2" || box.kdf.hash !== "SHA-256" ||
      box.kdf.iterations !== 120_000 || !box.check || !box.payload ||
      !/^[A-Za-z0-9_-]{22}$/.test(box.kdf.salt)) throw new Error("Invalid identity backup format");
  return validateLocalIdentity(JSON.parse(await decryptWorkspacePayload(box, password)));
}

export async function restoreIdentityBackup(storage: RuntimeStorage, text: string, password: string): Promise<StoredLocalIdentity> {
  const identity = await readIdentityBackup(text, password);
  await storage.set(RUNTIME_STORAGE_KEYS.IDENTITY, identity);
  return identity;
}
