/** 共用工作台的 V2 会话。所有面向后端的内容经过密文记录层。 */

import { BackendApiError, type BackendClient, type ProfileBody, type WorkspaceMemberBody } from "@/features/backend/client";
import type { BackendWorkspaceSession } from "./backend-runtime";
import { EncryptedCollaboration } from "./encrypted-collaboration";
import { EncryptedDocuments, EncryptedRecordIndex } from "./encrypted-documents";
import { EncryptedHistory, encryptedDocumentHistory, encryptedHistoryMutation } from "./encrypted-history";
import type { EncryptedRecordSession } from "./encrypted-record-session";
import { EncryptedWorkspaceWatch } from "./encrypted-watch";

type Profile = Pick<WorkspaceMemberBody, "nickname" | "joined_at" | "updated_at">;
const profileKey = (id: string) => `profile_${id}`;

/**
 * 将密文记录接到工作台的既有操作接口。创建和解锁端交付已解封的密钥，
 * 此处不接受、缓存或透传工作区密码。
 */
export function createEncryptedBackendWorkspaceSession(
  client: BackendClient, store: EncryptedRecordSession, actorId: string,
) {
  const index = new EncryptedRecordIndex(store);
  const watch = new EncryptedWorkspaceWatch(client, store);
  const docs = new EncryptedDocuments(store, index, (op, before, after, mutation) =>
    encryptedDocumentHistory(actorId, op, before, after, mutation));
  const rooms = new EncryptedCollaboration(store, index, docs, watch);
  const history = new EncryptedHistory(store, index, docs, (doc) => rooms.resetMutation(doc));
  const readInfo = () => client.encrypted.open(store.workspaceId);

  return {
    client,
    workspaceId: store.workspaceId,
    encrypted: { store, watch, rooms },
    async joinRelay(): ReturnType<BackendWorkspaceSession["joinRelay"]> {
      // 附件和通知使用 V2 连接；旧接口在加密会话中不可调用。
      throw new Error("use encrypted workspace relay");
    },
    async joinCollaborativeMarkdown(itemId: string) {
      const state = await rooms.state(itemId);
      return { ...state, ticket: "", expires_at: "", bootstrap_owner: false };
    },
    loadCollaborativeMarkdownState: (itemId: string) => rooms.state(itemId),
    loadTree: docs.loadTree.bind(docs),
    listRevisions: history.listRevisions.bind(history),
    revertRevision: history.revertRevision.bind(history),
    updateWorkspaceTitle: docs.updateWorkspaceTitle.bind(docs),
    async listMembers(): Promise<WorkspaceMemberBody[]> {
      const info = await readInfo();
      const profiles = await store.readMany<Profile>(info.member_ids.map(profileKey));
      return info.member_ids.flatMap((userId) => {
        const record = profiles.get(profileKey(userId));
        if (!record?.value) return [];
        return [{
          ...record.value,
          user_id: userId,
          display_name: record.value.nickname || userId,
          revision: record.revision,
          is_owner: userId === info.owner_id,
        }];
      });
    },
    async updateProfile(nickname: string, expectedRevision: number): Promise<ProfileBody> {
      const id = profileKey(actorId);
      const current = await store.read<Profile>(id);
      if (current.revision !== expectedRevision) {
        throw new BackendApiError(409, "conflict", "encrypted profile revision conflict");
      }
      const now = new Date().toISOString();
      const value = { nickname: nickname.trim(), updated_at: now, joined_at: current.value?.joined_at ?? now };
      const operation = current.value ? "member-profile" : "member-join";
      await store.send(await store.prepare([
        { id, expectedRevision, value },
        encryptedHistoryMutation(actorId, operation, actorId, value.nickname, current.value ?? {}, value),
      ]));
      return { user_id: actorId, nickname: value.nickname, display_name: value.nickname || actorId, revision: expectedRevision + 1 };
    },
    loadItem: docs.loadItem.bind(docs),
    async saveItem(itemId: string, patch: Parameters<BackendWorkspaceSession["saveItem"]>[1]) {
      if (patch.collaborativeUpdate && patch.collaborativeEpoch && !patch.resetCollaborativeState) {
        const document = await docs.loadItem(itemId);
        const { extra, ...merged } = await rooms.includeLocalUpdate(document, patch.collaborativeEpoch, patch.collaborativeUpdate);
        return docs.saveItem(itemId, { ...patch, ...merged }, async () => extra);
      }
      const reset = patch.resetCollaborativeState || patch.markdown !== undefined || patch.content !== undefined;
      return docs.saveItem(itemId, patch, reset ? (doc) => rooms.resetMutation(doc) : undefined);
    },
    createItem: docs.createItem.bind(docs),
    setPinned: docs.setPinned.bind(docs),
    moveItem: docs.moveItem.bind(docs),
    trashItem: docs.trashItem.bind(docs),
    restoreItem: docs.restoreItem.bind(docs),
    hardDeleteItem: docs.hardDeleteItem.bind(docs),
    search: docs.search.bind(docs),
    async setAccess(memberId: string, allow: boolean): Promise<void> {
      const info = await readInfo();
      await client.encrypted.setMember(store.workspaceId, memberId, allow, info.acl_revision);
    },
    readInfo,
  } satisfies Omit<BackendWorkspaceSession, "changePassword"> & {
    encrypted: { store: EncryptedRecordSession; watch: EncryptedWorkspaceWatch; rooms: EncryptedCollaboration };
    setAccess: (memberId: string, allow: boolean) => Promise<void>;
    readInfo: typeof readInfo;
  };
}
