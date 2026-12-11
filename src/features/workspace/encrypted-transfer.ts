/** 本地解密旧工作区并分批上传 V2 密文，同时支持原子轮换整个工作区密钥。 */

import {
  canonicalJson, createWorkspaceCipher, decodeWorkspaceCipherBytes, decryptWorkspacePayload,
  encodeWorkspaceCipherBytes, sha256HexOfUtf8, type EncryptedWorkspacePayload, type WorkspaceCipher, type WorkspaceKeyEnvelope,
} from "@justwork/security";
import { mergeUpdates } from "yjs";
import type { BackendClient, WorkspaceRevisionEvent } from "@/features/backend/client";
import type { EncryptedRecordMutation } from "@/features/backend/encrypted-client";
import type { WorkspaceDoc } from "@/shared/storage-keys";
import { sha256Hex } from "./assets/hash";
import { createIndexedDbWorkspaceAssetBackend } from "./assets/idb";
import type { WorkspaceImageAssetMeta } from "./assets/types";
import { downloadEncryptedAsset, encryptedAssetRecords } from "./encrypted-assets";
import { EncryptedRecordIndex, importEncryptedDocumentRecords } from "./encrypted-documents";
import { EncryptedRecordSession, encryptRecords, type PlainRecordMutation } from "./encrypted-record-session";

type Transport = BackendClient["encrypted"];
type LegacyProfile = { nickname?: string; joinedAt?: string; updatedAt?: string };
type LegacyRevision = {
  id: string; operation: string; itemId: string; title: string; timestamp: string;
  before?: Record<string, unknown>; after?: Record<string, unknown>; actorUserId?: string;
  mutationId?: string; sourceRevisionId?: string; deltaVersion?: number;
  bodyDelta?: Record<string, { prefix: number; suffix: number; removed: string; added: string }>;
};
type LegacyState = {
  docs: WorkspaceDoc[]; workspaceTitle: string; activeDocId: string; workspaceRevision?: number;
  members?: Record<string, LegacyProfile>; revisionHistory?: LegacyRevision[];
};

const LEGACY_KDF_ITERATIONS = 120_000;
const LEGACY_ROOM_KDF_ITERATIONS = 310_000;
const DEVICE_ID = /^user_[A-Za-z0-9_-]{43}$/;
const ASSET_MANIFEST_ID = /^asset_[A-Za-z0-9_-]{43}$/;
const ASSET_CHUNK_ID = /^asset_[A-Za-z0-9_-]{43}_\d+$/;
const textEncoder = new TextEncoder();

function legacyBytes(data: string): Uint8Array<ArrayBuffer> {
  return decodeWorkspaceCipherBytes(data.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""));
}

/** 冻结前先验证旧密码，输错时服务器仍保持原有工作区状态。 */
export async function readLegacyMigrationSource(transport: Transport, workspaceId: string, password: string) {
  const source = await transport.exportLegacy(workspaceId);
  const old = JSON.parse(source.legacy_payload) as EncryptedWorkspacePayload;
  if (old.version !== 1 || old.workspaceId !== workspaceId || old.kdf.iterations !== LEGACY_KDF_ITERATIONS) {
    throw new Error("unsupported legacy workspace encryption format");
  }
  const state = JSON.parse(await decryptWorkspacePayload(old, password)) as LegacyState;
  if (!Array.isArray(state.docs) || !state.docs.some((doc) => doc.id === "root")) {
    throw new Error("legacy workspace catalog could not be validated");
  }
  const seen = new Set<string>();
  for (const doc of state.docs) {
    if (!/^[A-Za-z0-9_-]{1,90}$/.test(doc.id) || seen.has(doc.id) || typeof doc.markdown !== "string") {
      throw new Error("legacy workspace contains an invalid document");
    }
    seen.add(doc.id);
  }
  return { source, state };
}

/** 旧归档使用 V1 工作区派生密钥。它只在迁移期间进入本地内存。 */
async function legacyRoomKey(workspaceId: string, password: string): Promise<CryptoKey> {
  const salt = await crypto.subtle.digest("SHA-256", textEncoder.encode(`justwork:collaboration:${workspaceId}`));
  const material = textEncoder.encode(password);
  try {
    const key = await crypto.subtle.importKey("raw", material, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: salt.slice(0, 16), iterations: LEGACY_ROOM_KDF_ITERATIONS },
      key, { name: "AES-GCM", length: 256 }, false, ["decrypt"],
    );
  } finally {
    material.fill(0);
  }
}

async function readLegacyRoom(transport: Transport, workspaceId: string, itemId: string, key: CryptoKey) {
  const { epoch, chunks } = await transport.legacyRoom(workspaceId, itemId);
  if (chunks.length === 0) return undefined;
  const updates = await Promise.all(chunks.map(async ({ data, kind, version }) => {
    const bytes = legacyBytes(data);
    // 更早期的文件房间保存原始 Yjs。JWC1 房间使用 4 字节标记和 12 字节 nonce。
    if (bytes[0] !== 74 || bytes[1] !== 87 || bytes[2] !== 67 || bytes[3] !== 49) return bytes;
    const aad = textEncoder.encode([workspaceId, itemId, epoch, kind, version].join("\n"));
    const decoded = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(4, 16), additionalData: aad }, key, bytes.subarray(16),
    );
    return new Uint8Array(decoded);
  }));
  return { epoch, snapshot: encodeWorkspaceCipherBytes(mergeUpdates(updates)) };
}

/** Python 旧历史的文本区间按 Unicode 码点计数，迁移时按相同单位恢复快照。 */
function reverseLegacyDelta(value: string, delta: NonNullable<LegacyRevision["bodyDelta"]>[string]): string {
  const points = Array.from(value);
  const end = points.length - delta.suffix;
  if (delta.prefix < 0 || delta.suffix < 0 || end < delta.prefix || points.slice(delta.prefix, end).join("") !== delta.added) {
    throw new Error("invalid legacy history delta");
  }
  return points.slice(0, delta.prefix).join("") + delta.removed + points.slice(end).join("");
}

function convertHistory(state: LegacyState): PlainRecordMutation[] {
  const retained = state.revisionHistory ?? [];
  const bodies = new Map(state.docs.map((doc) => [doc.id, { markdown: doc.markdown, content: doc.content ?? null }]));
  const converted: PlainRecordMutation[] = [];
  let needsArchive = false;
  for (const event of [...retained].reverse()) {
    const before = { ...event.before };
    const after = { ...event.after };
    const body = bodies.get(event.itemId) ?? { markdown: "", content: null };
    if (event.deltaVersion === 1) {
      for (const key of ["markdown", "content"] as const) {
        const delta = event.bodyDelta?.[key];
        if (!delta) continue;
        after[key] = body[key];
        try {
          const previous = reverseLegacyDelta(key === "markdown" ? body.markdown : canonicalJson(body.content), delta);
          before[key] = key === "markdown" ? previous : JSON.parse(previous);
        } catch {
          // 损坏的旧链保留原始差量，避免自动迁移丢弃无法重建的历史。
          needsArchive = true;
        }
      }
    }
    if (typeof before.markdown === "string") body.markdown = before.markdown;
    if ("content" in before) body.content = before.content as WorkspaceDoc["content"] ?? null;
    bodies.set(event.itemId, body);
    const id = `history_${event.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100)}`;
    const value: WorkspaceRevisionEvent = {
      id, operation: event.operation, item_id: event.itemId, title: event.title, timestamp: event.timestamp,
      before, after, actor_user_id: event.actorUserId, mutation_id: event.mutationId, source_revision_id: event.sourceRevisionId,
    };
    converted.push({ id, expectedRevision: 0, value });
  }
  if (needsArchive) converted.push({ id: "legacy_history_deltas", expectedRevision: 0, value: retained });
  return converted.reverse();
}

/**
 * 每批控制密文大小和记录数。所有对象仍带客户端本地计算的认证标签。
 * 已上传批次的断线重试使用相同密文，原子发布前可取消。
 */
class StagedTransfer {
  private readonly id = crypto.randomUUID();
  private records = 0;

  constructor(
    readonly workspaceId: string,
    readonly cipher: WorkspaceCipher,
    private readonly transport: Transport,
    private readonly envelope: WorkspaceKeyEnvelope,
  ) {}

  async start(sourceRevision: string, members: string[]): Promise<void> {
    await this.transport.startTransfer(this.workspaceId, this.id, sourceRevision, this.envelope, members);
  }

  async upload(records: PlainRecordMutation[]): Promise<void> {
    for (let offset = 0; offset < records.length; offset += 24) {
      const sealed = await encryptRecords(this.cipher, records.slice(offset, offset + 24));
      let batch: EncryptedRecordMutation[] = [];
      let size = 0;
      for (const entry of sealed) {
        const bytes = entry.box?.ciphertext.length ?? 0;
        if (batch.length && size + bytes > 15 * 1024 * 1024) {
          await this.uploadBatch(batch);
          batch = [];
          size = 0;
        }
        batch.push(entry);
        size += bytes;
      }
      if (batch.length) await this.uploadBatch(batch);
    }
  }

  private async uploadBatch(batch: EncryptedRecordMutation[]): Promise<void> {
    let result: Awaited<ReturnType<Transport["transferBatch"]>>;
    try {
      result = await this.transport.transferBatch(this.workspaceId, this.id, batch);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      result = await this.transport.transferBatch(this.workspaceId, this.id, batch);
    }
    if (result.record_count !== this.records + batch.length) throw new Error("encrypted transfer record count mismatch");
    this.records = result.record_count;
  }

  async publish(renew?: (cipher: WorkspaceCipher) => Promise<void>): Promise<EncryptedRecordSession> {
    let failure: unknown;
    try {
      await this.transport.publishTransfer(this.workspaceId, this.id, this.records);
    } catch (error) {
      failure = error;
    }
    try {
      // 先用新密钥续签已登录成员，再读取提交结果；旧会话不能用于新密钥代。
      await renew?.(this.cipher);
      const info = await this.transport.open(this.workspaceId);
      if (failure && canonicalJson(info.envelope) !== canonicalJson(this.envelope)) throw failure;
      return new EncryptedRecordSession(this.workspaceId, info, this.cipher, this.transport);
    } catch (error) {
      throw failure ?? error;
    }
  }

  async cancel(): Promise<void> {
    await this.transport.cancelTransfer(this.workspaceId, this.id).catch(() => undefined);
  }
}

/** 迁移目录、保留历史、在线房间和归档附件。原工作区 ID 和成员身份保持稳定。 */
export async function migrateLegacyWorkspace(
  transport: Transport, workspaceId: string, ownerId: string, oldPassword: string, newPassword: string,
  input: Awaited<ReturnType<typeof readLegacyMigrationSource>>,
  renew?: (cipher: WorkspaceCipher) => Promise<void>,
): Promise<EncryptedRecordSession> {
  const { cipher, envelope } = await createWorkspaceCipher(workspaceId, newPassword);
  if (renew) envelope.member_verifier = await sha256HexOfUtf8(await cipher.memberJoinProof());
  const transfer = new StagedTransfer(workspaceId, cipher, transport, envelope);
  const { state, source } = input;
  const profiles = { ...state.members };
  profiles[ownerId] ??= { nickname: source.owner_nickname };
  const members = Object.keys(profiles).filter((id) => DEVICE_ID.test(id));
  try {
    await transfer.start(source.source_revision, members);
    const docs = state.docs.map((doc) => ({ ...doc, kind: doc.kind === "welcome" ? "page" as const : doc.kind }));
    await transfer.upload(importEncryptedDocumentRecords(
      state.workspaceTitle, state.activeDocId, state.workspaceRevision ?? 0, docs,
    ));
    const now = new Date().toISOString();
    await transfer.upload(members.map((id) => ({
      id: `profile_${id}`, expectedRevision: 0,
      value: {
        nickname: profiles[id]?.nickname ?? "",
        joined_at: profiles[id]?.joinedAt ?? now, updated_at: profiles[id]?.updatedAt ?? now,
      },
    })));
    await transfer.upload(convertHistory(state));
    const roomsKey = await legacyRoomKey(workspaceId, oldPassword);
    const collaborative = docs.filter((doc) => doc.kind === "page" || doc.kind === "table" || doc.kind === "board");
    for (let offset = 0; offset < collaborative.length; offset += 8) {
      const rooms = await Promise.all(collaborative.slice(offset, offset + 8).map(async (doc) => {
        const value = await readLegacyRoom(transport, workspaceId, doc.id, roomsKey);
        return { id: `room_${doc.id}`, expectedRevision: 0, value };
      }));
      await transfer.upload(rooms.filter((room) => room.value !== undefined));
    }
    const { asset_ids: assetIds } = await transport.legacyAssets(workspaceId);
    for (const id of assetIds) {
      const image = await transport.legacyAsset(workspaceId, id);
      const bytes = legacyBytes(image.data).buffer;
      if (await sha256Hex(bytes) !== image.meta.sha256) throw new Error("legacy attachment checksum mismatch");
      await transfer.upload(await encryptedAssetRecords(transfer, image.meta, bytes));
    }
    // 旧客户端可能有尚未上传的本地图片。迁移时将这部分也封装，避免离线草稿失去引用。
    const imported = new Set(assetIds);
    const local = await createIndexedDbWorkspaceAssetBackend(`justwork-assets:${workspaceId}`);
    for (const key of await local.listKeys(`${workspaceId}::`)) {
      const image = await local.get(key);
      if (!image || imported.has(image.meta.assetId)) continue;
      if (await sha256Hex(image.bytes) !== image.meta.sha256) throw new Error("legacy local attachment checksum mismatch");
      await transfer.upload(await encryptedAssetRecords(transfer, image.meta, image.bytes));
    }
    return await transfer.publish(renew);
  } catch (error) {
    await transfer.cancel();
    throw error;
  }
}

/** 换密码生成新的内容密钥，重新加密所有现存对象并撤销其他设备的读取权限。 */
export async function rotateEncryptedWorkspace(
  transport: Transport, store: EncryptedRecordSession, newPassword: string,
  renew?: (cipher: WorkspaceCipher) => Promise<void>,
): Promise<EncryptedRecordSession> {
  const info = await transport.open(store.workspaceId);
  if (!info.owner) throw new Error("workspace owner required");
  const { cipher, envelope } = await createWorkspaceCipher(store.workspaceId, newPassword);
  if (renew) envelope.member_verifier = await sha256HexOfUtf8(await cipher.memberJoinProof());
  const transfer = new StagedTransfer(store.workspaceId, cipher, transport, envelope);
  const index = new EncryptedRecordIndex(store);
  await index.refresh();
  try {
    await transfer.start(`e2ee_${info.cursor}_${info.key_generation}`, renew ? info.member_ids.filter((id) => id !== info.owner_id) : []);
    // 独立口令的公开分享随所有者撤权一起失效。
    const ids = [...index.entries.values()].filter((entry) => !entry.deleted && !entry.record_id.startsWith("shared_")).map((entry) => entry.record_id);
    const normal = ids.filter((id) => !ASSET_MANIFEST_ID.test(id) && !ASSET_CHUNK_ID.test(id));
    for (let offset = 0; offset < normal.length; offset += 24) {
      const source = await store.readBytesMany(normal.slice(offset, offset + 24));
      await transfer.upload([...source].map(([id, entry]) => {
        if (!entry.bytes) throw new Error("encrypted rotation source changed");
        return { id, expectedRevision: 0, bytes: entry.bytes };
      }));
    }
    for (const id of ids.filter((entry) => ASSET_MANIFEST_ID.test(entry))) {
      const manifest = await store.read<{ meta: WorkspaceImageAssetMeta }>(id);
      if (!manifest.value) throw new Error("encrypted rotation attachment missing");
      const image = await downloadEncryptedAsset(store, manifest.value.meta.assetId);
      if (!image) throw new Error("encrypted rotation attachment missing");
      await transfer.upload(await encryptedAssetRecords(transfer, image.meta, image.bytes));
    }
    return await transfer.publish(renew);
  } catch (error) {
    await transfer.cancel();
    throw error;
  }
}
