import type { EncryptedRecord, EncryptedWorkspaceInfo } from "@/features/backend/encrypted-client";
import { openWorkspaceDatabase, requestResult, txComplete } from "./assets/idb";

const STORE = "ciphertext";

/** 缓存服务器原样返回的密钥包和密文，用于断网时通过密码在本地解锁。 */
export async function createEncryptedOfflineCache(workspaceId: string, deviceId?: string) {
  if (!deviceId || typeof indexedDB === "undefined") return undefined;
  const db = await openWorkspaceDatabase(`justwork-offline-v2:${workspaceId}:${deviceId}`, STORE);
  const get = async <T>(key: string): Promise<T | undefined> => {
    const tx = db.transaction(STORE, "readonly");
    const completed = txComplete(tx);
    const result = await requestResult<T | undefined>(tx.objectStore(STORE).get(key));
    await completed;
    return result;
  };
  const set = async <T>(key: string, value: T, canReplace: (current: T | undefined, next: T) => boolean): Promise<void> => {
    const tx = db.transaction(STORE, "readwrite");
    const completed = txComplete(tx);
    const values = tx.objectStore(STORE);
    const previous = await requestResult<T | undefined>(values.get(key));
    if (canReplace(previous, value)) values.put(value, key);
    await completed;
  };
  return {
    info: () => get<EncryptedWorkspaceInfo>("workspace-info"),
    saveInfo: (info: EncryptedWorkspaceInfo) => set("workspace-info", info, (old, next) =>
      !old || old.key_generation < next.key_generation ||
      (old.key_generation === next.key_generation && old.cursor <= next.cursor)),
    record: (id: string, generation: number) => get<EncryptedRecord | null>(`record:${generation}:${id}`),
    saveRecord: (id: string, generation: number, record: EncryptedRecord | null) =>
      set(`record:${generation}:${id}`, record, (old, next) => !old || (next?.revision ?? 0) >= old.revision),
  };
}
