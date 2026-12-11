import type { WorkspaceCipher, WorkspaceCiphertext } from "@justwork/security";
import { openWorkspaceDatabase, requestResult, txComplete } from "./assets/idb";

const STORE = "workspace-local";

/** 为通过密码解锁的工作区提供与浏览器 StorageArea 一致的异步接口。 */
export async function createEncryptedWorkspaceStorage(workspaceId: string, cipher: WorkspaceCipher) {
  const db = await openWorkspaceDatabase(`justwork-local-v2:${workspaceId}`, STORE);
  const context = (key: string) => ({ purpose: "local" as const, objectId: key, revision: 0 });

  return {
    async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
      const tx = db.transaction(STORE, "readonly");
      const completed = txComplete(tx);
      const values = tx.objectStore(STORE);
      const names = typeof keys === "string" ? [keys]
        : Array.isArray(keys) ? keys
          : keys ? Object.keys(keys)
            : (await requestResult(values.getAllKeys())).map(String);
      const entries = await Promise.all(names.map((name) => requestResult<WorkspaceCiphertext | undefined>(values.get(name))));
      await completed;
      const defaults = keys && !Array.isArray(keys) && typeof keys === "object" ? keys : {};
      const output = await Promise.all(names.map(async (key, index) => {
        const box = entries[index];
        return [key, box ? await cipher.decryptJson(context(key), box) : defaults[key]];
      }));
      return Object.fromEntries(output.filter((entry) => entry[1] !== undefined));
    },
    async set(items: Record<string, unknown>): Promise<void> {
      // IndexedDB 写事务开始之前完成所有加密，密文批次原子落盘。
      const ciphertexts = await Promise.all(Object.entries(items).map(async ([key, value]) =>
        [key, await cipher.encryptJson(context(key), value)] as const));
      const tx = db.transaction(STORE, "readwrite");
      const completed = txComplete(tx);
      const values = tx.objectStore(STORE);
      for (const [key, box] of ciphertexts) values.put(box, key);
      await completed;
    },
    async remove(keys: string | string[]): Promise<void> {
      const tx = db.transaction(STORE, "readwrite");
      const completed = txComplete(tx);
      const values = tx.objectStore(STORE);
      for (const key of typeof keys === "string" ? [keys] : keys) values.delete(key);
      await completed;
    },
  };
}
