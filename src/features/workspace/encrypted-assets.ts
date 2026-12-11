/**
 * V2 附件按需下载。本地使用原有引用格式，远端地址由工作区密钥计算，
 * 附件清单、MIME 类型、原始摘要和分片内容都作为密文保存。
 */

import { BackendApiError } from "@/features/backend/client";
import type { WorkspaceCipher } from "@justwork/security";
import type { WorkspaceImageAssetMeta } from "./assets/types";
import { gunzipImage, gzipImageIfSmaller } from "./assets/compression";
import type { WorkspaceImageRelayOptions } from "./image-relay";
import type { EncryptedRecordSession, PlainRecordMutation } from "./encrypted-record-session";
import type { EncryptedWorkspaceWatch } from "./encrypted-watch";

const CHUNK_BYTES = 256 * 1024;
// 与编辑器原有的单文件上限一致，分片后一个批次仍小于服务端密文上限。
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

type Manifest = {
  meta: WorkspaceImageAssetMeta;
  chunks: number;
  /** 旧清单缺少此字段时，各分片直接拼接为原图。 */
  gzipBytes?: number;
};

export async function encryptedAssetAddress(store: { cipher: WorkspaceCipher }, assetId: string): Promise<string> {
  return `asset_${await store.cipher.opaqueId("attachment", assetId)}`;
}

function chunkId(assetAddress: string, index: number): string {
  return `${assetAddress}_${index}`;
}

/** 压缩发生在本机加密前。拆成清单与分片后，整张图片原子提交。 */
export async function encryptedAssetRecords(
  store: { workspaceId: string; cipher: WorkspaceCipher }, meta: WorkspaceImageAssetMeta, bytes: ArrayBuffer,
): Promise<PlainRecordMutation[]> {
  if (meta.workspaceId !== store.workspaceId || meta.sizeBytes !== bytes.byteLength || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error("encrypted attachment exceeds the upload limit or has invalid metadata");
  }
  const address = await encryptedAssetAddress(store, meta.assetId);
  const compressed = await gzipImageIfSmaller(bytes);
  const stored = compressed ?? bytes;
  const chunks = Math.ceil(stored.byteLength / CHUNK_BYTES);
  const value: Manifest = { meta, chunks };
  if (compressed) value.gzipBytes = compressed.byteLength;
  const records: PlainRecordMutation[] = [{ id: address, expectedRevision: 0, value }];
  for (let index = 0; index < chunks; index += 1) {
    records.push({
      id: chunkId(address, index),
      expectedRevision: 0,
      bytes: stored.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES),
    });
  }
  return records;
}

export async function downloadEncryptedAsset(
  store: EncryptedRecordSession, assetId: string,
): Promise<{ meta: WorkspaceImageAssetMeta; bytes: ArrayBuffer } | undefined> {
  const address = await encryptedAssetAddress(store, assetId);
  const { value: manifest } = await store.read<Manifest>(address);
  if (!manifest) return undefined;
  const { meta, chunks, gzipBytes } = manifest;
  if (
    !meta || meta.assetId !== assetId || meta.workspaceId !== store.workspaceId ||
    !Number.isSafeInteger(meta.sizeBytes) || meta.sizeBytes < 0 || meta.sizeBytes > MAX_ATTACHMENT_BYTES ||
    (gzipBytes !== undefined && (!Number.isSafeInteger(gzipBytes) || gzipBytes <= 0 || gzipBytes >= meta.sizeBytes))
  ) throw new Error("invalid encrypted attachment manifest");
  const storedSize = gzipBytes ?? meta.sizeBytes;
  if (chunks !== Math.ceil(storedSize / CHUNK_BYTES)) throw new Error("invalid encrypted attachment chunk count");
  if (chunks === 0) return { meta, bytes: new ArrayBuffer(0) };
  const ids = Array.from({ length: chunks }, (_, index) => chunkId(address, index));
  const received = await store.readBytesMany(ids);
  const bytes = new Uint8Array(storedSize);
  for (const [index, id] of ids.entries()) {
    const chunk = received.get(id)?.bytes;
    if (!chunk || chunk.byteLength !== Math.min(CHUNK_BYTES, storedSize - index * CHUNK_BYTES)) {
      throw new Error("incomplete encrypted attachment");
    }
    bytes.set(new Uint8Array(chunk), index * CHUNK_BYTES);
  }
  return { meta, bytes: gzipBytes === undefined ? bytes.buffer : await gunzipImage(bytes.buffer, meta.sizeBytes) };
}

/**
 * 使用现有图片编辑器和引用处理的接口。通知连接只分发游标和加密在线状态，
 * 图片按引用读取。重连不会重新上传工作区已有图片。
 */
export function createEncryptedImageRelayClient(
  options: WorkspaceImageRelayOptions, store: EncryptedRecordSession, watch: EncryptedWorkspaceWatch,
) {
  let stopChanges: (() => void) | undefined;
  let stopPresence: (() => void) | undefined;
  const activeDownloads = new Set<string>();

  const requestAsset = (assetId: string): void => {
    if (activeDownloads.has(assetId)) return;
    activeDownloads.add(assetId);
    void downloadEncryptedAsset(store, assetId).then(async (image) => {
      if (image) await options.onAssetComplete?.(image.meta, image.bytes);
    }).catch(() => undefined).finally(() => { activeDownloads.delete(assetId); });
  };

  return {
    async connect(): Promise<void> {
      if (stopChanges) return;
      stopChanges = watch.onChange(() => options.onWorkspaceInvalidated?.({
        type: "workspace.invalidated", workspaceId: store.workspaceId, updatedAt: new Date().toISOString(),
      }));
      stopPresence = watch.onPresence((members) => options.onPresenceSnapshot?.({
        type: "workspace.presence.snapshot", workspaceId: store.workspaceId, members,
      }));
      watch.setDisplayName(options.displayName);
      await watch.connect();
      options.onReady?.();
    },
    disconnect(): void {
      stopChanges?.();
      stopPresence?.();
      stopChanges = undefined;
      stopPresence = undefined;
      watch.disconnect();
    },
    async sendAsset(meta: WorkspaceImageAssetMeta, bytes: ArrayBuffer): Promise<void> {
      // 先查询清单，恢复本机已有图片时可跳过对已经同步的二进制分片重复加密。
      const address = await encryptedAssetAddress(store, meta.assetId);
      const already = await store.read<Manifest>(address);
      if (already.value?.meta.sha256 === meta.sha256) return;
      const records = await encryptedAssetRecords(store, meta, bytes);
      const commit = await store.prepare(records);
      try {
        await store.send(commit);
      } catch (error) {
        // 并行上传同一附件时，两端得到同一地址。已落盘的同一内容可复用。
        if (!(error instanceof BackendApiError) || error.status !== 409) throw error;
        const current = await store.read<Manifest>(address);
        if (current.value?.meta.sha256 !== meta.sha256) throw error;
      }
    },
    requestAsset,
    announcePresence: (name: string) => watch.setDisplayName(name),
    syncPresence: () => undefined,
    acknowledge: (_assetId: string) => undefined,
    notifyMissing: (_assetId: string) => undefined,
  };
}
