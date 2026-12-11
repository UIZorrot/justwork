import type { WorkspaceCipher, WorkspaceCiphertext } from "@justwork/security";
import type { WorkspaceAssetBackend, WorkspaceImageAssetRecord } from "./types";

const DB_VERSION = 1;
const STORE_NAME = "assets";

/** 每个本地数据库各自创建对象仓库，V1 附件和 V2 缓存使用独立名称。 */
export function openWorkspaceDatabase(name: string, storeName = STORE_NAME): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("indexedDB is not available"));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, DB_VERSION);
    request.onerror = () => reject(request.error ?? new Error("failed to open indexedDB"));
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName);
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

export function txComplete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("indexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("indexedDB transaction aborted"));
  });
}

export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error ?? new Error("indexedDB request failed"));
    request.onsuccess = () => resolve(request.result);
  });
}

type EncryptedAsset = { metadata: WorkspaceCiphertext; body: WorkspaceCiphertext };

/** V2 对本地附件的二进制和元数据分别加密，解锁后才重新生成 Blob。 */
export async function createIndexedDbWorkspaceAssetBackend(name: string, cipher?: WorkspaceCipher): Promise<WorkspaceAssetBackend> {
  const db = await openWorkspaceDatabase(name);
  const context = (key: string, kind: "metadata" | "body") => ({
    purpose: "local" as const, objectId: `asset:${kind}:${key}`, revision: 0,
  });

  return {
    async get(key: string) {
      const tx = db.transaction(STORE_NAME, "readonly");
      const completed = txComplete(tx);
      const store = tx.objectStore(STORE_NAME);
      const record = await requestResult(store.get(key));
      await completed;
      if (cipher && record) {
        const { metadata, body } = record as EncryptedAsset;
        const [detail, bytes] = await Promise.all([
          cipher.decryptJson<Omit<WorkspaceImageAssetRecord, "bytes">>(context(key, "metadata"), metadata),
          cipher.decrypt(context(key, "body"), body),
        ]);
        return { ...detail, bytes };
      }
      return (record as WorkspaceImageAssetRecord | undefined) ? { ...(record as WorkspaceImageAssetRecord), meta: { ...(record as WorkspaceImageAssetRecord).meta }, bytes: (record as WorkspaceImageAssetRecord).bytes.slice(0) } : undefined;
    },
    async set(key: string, record: WorkspaceImageAssetRecord) {
      const { bytes, ...metadata } = record;
      const stored = cipher
        ? {
            metadata: await cipher.encryptJson(context(key, "metadata"), metadata),
            body: await cipher.encrypt(context(key, "body"), bytes),
          }
        : { ...metadata, meta: { ...metadata.meta }, bytes: bytes.slice(0) };
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put(stored, key);
      await txComplete(tx);
    },
    async delete(key: string) {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      await txComplete(tx);
    },
    async listKeys(prefix: string) {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const keys: string[] = [];
      const request = store.openKeyCursor();
      await new Promise<void>((resolve, reject) => {
        request.onerror = () => reject(request.error ?? new Error("indexedDB cursor failed"));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve();
            return;
          }
          const key = String(cursor.key);
          if (key.startsWith(prefix)) keys.push(key);
          cursor.continue();
        };
      });
      await txComplete(tx);
      return keys;
    },
  };
}

