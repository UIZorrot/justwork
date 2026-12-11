import type { WorkspaceCiphertext, WorkspaceKeyEnvelope } from "@justwork/security";
import type { WorkspaceImageAssetMeta } from "@/features/workspace/assets/types";

/** 对象当前修订与密文。删除标记保留修订，用于检测离线写入冲突。 */
export type EncryptedRecord = {
  record_id: string;
  revision: number;
  cursor: number;
  box: WorkspaceCiphertext | null;
};

/** 记录已在本地加密。删除时省略 box，让跨语言签名的 JSON 形式保持一致。 */
export type EncryptedRecordMutation = {
  record_id: string;
  expected_revision: number;
  box?: WorkspaceCiphertext;
};

export type EncryptedWorkspaceInfo = {
  workspace_id: string;
  envelope: WorkspaceKeyEnvelope;
  cursor: number;
  acl_revision: number;
  key_generation: number;
  owner: boolean;
  owner_id: string;
  member_ids: string[];
  plan: "free" | "paid";
  used_bytes: number;
  limit_bytes: number;
  page_limit: number;
  folder_limit: number;
  history_limit: number;
};

export type EncryptedChange = Omit<EncryptedRecord, "box"> & { deleted: boolean };

type SignedEncryptedPost = <T>(
  workspaceId: string,
  route: string,
  body: Record<string, unknown>,
) => Promise<T>;

/** 远程工作区密文传输层，扩展和网页端共用。这个接口不接收工作区密码。 */
export function createEncryptedEndpoints(post: SignedEncryptedPost) {
  const workspacePath = (workspaceId: string) => `/v2/workspaces/${encodeURIComponent(workspaceId)}`;

  return {
    create(
      workspaceId: string,
      envelope: WorkspaceKeyEnvelope,
      records: EncryptedRecordMutation[],
    ): Promise<{ ok: true; workspace_id: string; cursor: number }> {
      return post(workspaceId, "/v2/workspaces", { workspace_id: workspaceId, envelope, records });
    },
    createPaid(
      workspaceId: string, envelope: WorkspaceKeyEnvelope, records: EncryptedRecordMutation[],
      purchase: { checkoutSessionId: string; customDatabaseUrl?: string },
    ): Promise<{ ok: true; workspace_id: string }> {
      return post(workspaceId, "/v2/workspaces/paid/complete", {
        workspace_id: workspaceId, envelope, records, checkout_session_id: purchase.checkoutSessionId,
        ...(purchase.customDatabaseUrl ? { custom_database_url: purchase.customDatabaseUrl } : {}),
      });
    },
    open(workspaceId: string): Promise<{ ok: true } & EncryptedWorkspaceInfo> {
      return post(workspaceId, `${workspacePath(workspaceId)}/open`, {});
    },
    watchTicket(workspaceId: string): Promise<{ ok: true; ticket: string }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/watch`, {});
    },
    read(workspaceId: string, recordId: string): Promise<{ ok: true; record: EncryptedRecord | null }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/record`, { record_id: recordId });
    },
    readMany(workspaceId: string, recordIds: string[]): Promise<{ ok: true; records: EncryptedRecord[] }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/records`, { record_ids: recordIds });
    },
    changes(
      workspaceId: string,
      after: number,
    ): Promise<{ ok: true; cursor: number; has_more: boolean; records: EncryptedChange[] }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/changes`, { after });
    },
    commit(
      workspaceId: string,
      transactionId: string,
      records: EncryptedRecordMutation[],
      keyGeneration: number,
    ): Promise<{ ok: true; cursor: number }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/commit`, { transaction_id: transactionId, records, key_generation: keyGeneration });
    },
    setMember(
      workspaceId: string,
      memberId: string,
      allowed: boolean,
      expectedRevision: number,
    ): Promise<{ ok: true; acl_revision: number }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/member`, {
        member_id: memberId,
        allow: allowed,
        expected_revision: expectedRevision,
      });
    },
    exportLegacy(workspaceId: string): Promise<{ source_revision: string; legacy_payload: string; owner_nickname: string }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/legacy-export`, {});
    },
    legacyRoom(workspaceId: string, id: string): Promise<{
      epoch: string; chunks: { kind: "file" | "snapshot" | "update"; version: number; data: string }[];
    }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/legacy-room`, { record_id: id });
    },
    legacyAssets(workspaceId: string): Promise<{ asset_ids: string[] }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/legacy-assets`, {});
    },
    legacyAsset(workspaceId: string, id: string): Promise<{ meta: WorkspaceImageAssetMeta; data: string }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/legacy-asset`, { record_id: id });
    },
    startTransfer(
      workspaceId: string, id: string, sourceRevision: string, envelope: WorkspaceKeyEnvelope, members: string[],
    ): Promise<{ ok: true }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/transfer-start`, {
        transfer_id: id, source_revision: sourceRevision, envelope, members,
      });
    },
    transferBatch(workspaceId: string, id: string, records: EncryptedRecordMutation[]): Promise<{ record_count: number }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/transfer-batch`, { transfer_id: id, records });
    },
    publishTransfer(workspaceId: string, id: string, count: number): Promise<{ cursor: number; key_generation: number }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/transfer-publish`, { transfer_id: id, record_count: count });
    },
    cancelTransfer(workspaceId: string, id: string): Promise<{ ok: true }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/transfer-cancel`, { transfer_id: id });
    },
    share(
      workspaceId: string, token: string, keyGeneration: number, envelope: WorkspaceKeyEnvelope, box: WorkspaceCiphertext,
    ): Promise<{ ok: true }> {
      return post(workspaceId, `${workspacePath(workspaceId)}/share`, {
        share_token: token, key_generation: keyGeneration, envelope, box,
      });
    },
  };
}
