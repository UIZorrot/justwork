import { decodeWorkspaceCipherBytes, encodeWorkspaceCipherBytes, MEMBER_CODE_PATTERN } from "@justwork/security";
import type { RuntimeStorage } from "@justwork/workspace-runtime";
import { openWorkspaceDatabase, requestResult, txComplete } from "./assets/idb";

export type RememberedMember = { id: string; nickname: string; nonce: string; box: string };
const keyStore = "keys";
const memberIndexKey = (workspaceId: string) => `justwork.member-identities:${workspaceId}`;
const encoder = new TextEncoder();

/** 本机存储保存昵称、成员索引和密封登录码。加密钥匙只在此浏览器的 IndexedDB 中使用。 */
export function createRememberedMemberStore(storage: RuntimeStorage) {
  let deviceKey: Promise<CryptoKey> | undefined;
  const getDeviceKey = () => {
    deviceKey ??= (async () => {
      const db = await openWorkspaceDatabase("justwork-member-device", keyStore);
      try {
        const generated = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        // 读写事务确保同时打开的标签页只生成一把持久密钥。
        const tx = db.transaction(keyStore, "readwrite");
        const completed = txComplete(tx);
        const keys = tx.objectStore(keyStore);
        const existing = await requestResult<CryptoKey | undefined>(keys.get("member-code"));
        if (!existing) keys.put(generated, "member-code");
        await completed;
        return existing ?? generated;
      } finally {
        db.close();
      }
    })().catch((error) => { deviceKey = undefined; throw error; });
    return deviceKey;
  };
  const context = (workspaceId: string, memberId: string) => encoder.encode(JSON.stringify(["justwork-member-code", workspaceId, memberId]));
  const list = async (workspaceId: string): Promise<RememberedMember[]> => {
    const records = await storage.get<unknown>(memberIndexKey(workspaceId));
    if (!Array.isArray(records)) return [];
    return records.filter((entry): entry is RememberedMember =>
      Boolean(entry) && typeof entry.id === "string" && typeof entry.nickname === "string"
      && typeof entry.nonce === "string" && typeof entry.box === "string");
  };
  /** 同工作区的注册、登录与移除串行更新，避免两个标签页相互覆盖身份。 */
  const update = (workspaceId: string, change: (saved: RememberedMember[]) => RememberedMember[]) => {
    const key = memberIndexKey(workspaceId);
    const write = async () => storage.set(key, change(await list(workspaceId)));
    return navigator.locks ? navigator.locks.request(key, write) : write();
  };
  return {
    list,
    async remember(workspaceId: string, memberId: string, nickname: string, code: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const box = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: context(workspaceId, memberId) },
        await getDeviceKey(), encoder.encode(code),
      );
      const entry = { id: memberId, nickname, nonce: encodeWorkspaceCipherBytes(iv), box: encodeWorkspaceCipherBytes(new Uint8Array(box)) };
      await update(workspaceId, (saved) => saved.some(({ id }) => id === memberId)
        ? saved.map((previous) => previous.id === memberId ? entry : previous)
        : [...saved, entry]);
    },
    async recall(workspaceId: string, entry: RememberedMember) {
      const raw = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decodeWorkspaceCipherBytes(entry.nonce), additionalData: context(workspaceId, entry.id) },
        await getDeviceKey(), decodeWorkspaceCipherBytes(entry.box),
      );
      const code = new TextDecoder().decode(raw);
      if (!MEMBER_CODE_PATTERN.test(code)) throw new Error("invalid local member credential");
      return code;
    },
    forget: (workspaceId: string, entry: RememberedMember) =>
      update(workspaceId, (saved) => saved.filter(({ id, box }) => id !== entry.id || box !== entry.box)),
  };
}
