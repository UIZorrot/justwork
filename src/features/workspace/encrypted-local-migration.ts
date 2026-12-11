/** 把旧版浏览器的工作区数据移入加密缓存，完成写入后才移除原条目。 */

import { encodeWorkspaceCipherBytes } from "@justwork/security";
import { STORAGE_KEYS } from "@/shared/storage-keys";
import { getBrowserLocalStorage } from "./local-runtime";
import { loadCollaborativeSnapshot, loadCollaborativeSnapshotEpoch, removeCollaborativeSnapshot } from "@/features/collaboration/collab-storage";
import { createIndexedDbWorkspaceAssetBackend } from "./assets/idb";
import type { EncryptedRecordSession } from "./encrypted-record-session";
import type { createEncryptedWorkspaceStorage } from "./encrypted-local-storage";
import { withStorageTransaction } from "./storage-transaction";

type Storage = Awaited<ReturnType<typeof createEncryptedWorkspaceStorage>>;
type LegacyStorage = Pick<Storage, "get" | "set" | "remove">;
const COMPLETED = "legacy-local-data-imported";

function belongsToWorkspace(key: string, workspaceId: string): boolean {
  return key === workspaceId || key.startsWith(`${workspaceId}::`) || key.startsWith(`${workspaceId}:`);
}

/**
 * 已同步数据优先使用服务器的 V2 版本。旧草稿和待同步操作原样保留，
 * 由现有修订冲突和恢复入口确认是否能安全重放。
 */
export async function migrateLegacyLocalWorkspaceData(
  store: EncryptedRecordSession, userId: string, docs: readonly string[],
  platform: LegacyStorage, legacySession: LegacyStorage, encrypted: Storage,
): Promise<void> {
  const workspaceId = store.workspaceId;
  await withStorageTransaction(`v2-local-migration:${workspaceId}`, async () => {
    if ((await encrypted.get(COMPLETED))[COMPLETED]) return;
    const saveIfMissing = async (key: string, value: unknown): Promise<void> => {
      if (value !== undefined && (await encrypted.get(key))[key] === undefined) await encrypted.set({ [key]: value });
    };
    const directKeys = [
      `justwork.workspace.localHistory.v1:${workspaceId}`,
      `justwork.workspace.inbox.v1:${workspaceId}:${userId}`,
    ];
    for (const docId of docs) {
      const key = `${STORAGE_KEYS.BACKEND_DOC_DRAFTS}:${encodeURIComponent(workspaceId)}:${encodeURIComponent(docId)}`;
      directKeys.push(key, `${key}:recovery`);
    }
    for (const key of directKeys) {
      const value = (await platform.get(key))[key];
      if (value === undefined) continue;
      await saveIfMissing(key, value);
      await platform.remove(key);
    }

    // 多工作区共用的旧字典和队列只移除此工作区的数据，并序列化读改写。
    const mapKeys = [
      STORAGE_KEYS.BACKEND_WORKSPACE_NICKNAMES, STORAGE_KEYS.BACKEND_WORKSPACE_MEMBER_DIRECTORY,
      STORAGE_KEYS.BACKEND_WORKSPACE_INBOX_COOLDOWN, STORAGE_KEYS.BACKEND_DOC_DRAFTS,
    ];
    for (const key of mapKeys) {
      await withStorageTransaction(key, async () => {
        const value = (await platform.get(key))[key];
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const entries = Object.entries(value);
        const selected = entries.filter(([id]) => belongsToWorkspace(id, workspaceId));
        if (!selected.length) return;
        const current = (await encrypted.get(key))[key];
        await encrypted.set({ [key]: { ...Object.fromEntries(selected), ...(typeof current === "object" && current ? current : {}) } });
        await platform.set({ [key]: Object.fromEntries(entries.filter(([id]) => !belongsToWorkspace(id, workspaceId))) });
      });
    }
    const oldestDrafts = (await legacySession.get(STORAGE_KEYS.BACKEND_DOC_DRAFTS))[STORAGE_KEYS.BACKEND_DOC_DRAFTS];
    if (oldestDrafts && typeof oldestDrafts === "object" && !Array.isArray(oldestDrafts)) {
      const pairs = Object.entries(oldestDrafts);
      const current = (await encrypted.get(STORAGE_KEYS.BACKEND_DOC_DRAFTS))[STORAGE_KEYS.BACKEND_DOC_DRAFTS];
      await encrypted.set({
        [STORAGE_KEYS.BACKEND_DOC_DRAFTS]: {
          ...Object.fromEntries(pairs.filter(([id]) => belongsToWorkspace(id, workspaceId))),
          ...(typeof current === "object" && current ? current : {}),
        },
      });
      await legacySession.set({
        [STORAGE_KEYS.BACKEND_DOC_DRAFTS]: Object.fromEntries(pairs.filter(([id]) => !belongsToWorkspace(id, workspaceId))),
      });
    }
    for (const key of [STORAGE_KEYS.OFFLINE_MUTATION_QUEUE, STORAGE_KEYS.OFFLINE_DELETE_MUTATION_QUEUE, STORAGE_KEYS.WORKSPACE_MUTATION_LOG]) {
      await withStorageTransaction(key, async () => {
        const value = (await platform.get(key))[key];
        if (!Array.isArray(value)) return;
        const belongs = (item: { workspaceId?: string } | null) => item?.workspaceId === workspaceId;
        const selected = value.filter(belongs);
        if (!selected.length) return;
        const current = (await encrypted.get(key))[key];
        const merged = new Map([...selected, ...(Array.isArray(current) ? current : [])].map((item) => [item.id, item]));
        await encrypted.set({ [key]: [...merged.values()] });
        await platform.set({ [key]: value.filter((item) => !belongs(item)) });
      });
    }

    // 旧快照含正文，先保留原房间代数再移除浏览器可读版本。
    const browser = getBrowserLocalStorage();
    const prefix = `${STORAGE_KEYS.COLLABORATIVE_MARKDOWN_SNAPSHOT_PREFIX}${workspaceId}::crdt-v3::`;
    const names = browser ? Array.from({ length: browser.length }, (_, index) => browser.key(index))
      .filter((key): key is string => Boolean(key?.startsWith(prefix)) && !key!.endsWith(":epoch")) : [];
    for (const storageKey of names) {
      const key = storageKey.slice(STORAGE_KEYS.COLLABORATIVE_MARKDOWN_SNAPSHOT_PREFIX.length);
      const snapshot = loadCollaborativeSnapshot(key);
      const epoch = loadCollaborativeSnapshotEpoch(key);
      if (snapshot) await saveIfMissing(`collaboration:${key}`, { payload: encodeWorkspaceCipherBytes(snapshot), epoch });
      removeCollaborativeSnapshot(key);
    }

    const oldAssets = await createIndexedDbWorkspaceAssetBackend(`justwork-assets:${workspaceId}`);
    const assets = await createIndexedDbWorkspaceAssetBackend(
      `justwork-assets-v2:${workspaceId}:${store.info.key_generation}`, store.cipher,
    );
    for (const key of await oldAssets.listKeys(`${workspaceId}::`)) {
      const asset = await oldAssets.get(key);
      if (!asset) continue;
      if (!await assets.get(key)) await assets.set(key, asset);
      await oldAssets.delete(key);
    }
    await encrypted.set({ [COMPLETED]: true });
  });
}
