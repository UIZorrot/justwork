import { createWorkspaceCipher, unlockWorkspaceCipher, type WorkspaceCipher } from "@justwork/security";
import { BackendApiError, type BackendClient } from "@/features/backend/client";
import type { EncryptedRecord, EncryptedRecordMutation, EncryptedWorkspaceInfo } from "@/features/backend/encrypted-client";
import { createEncryptedOfflineCache } from "./encrypted-offline-cache";

type EncryptedTransport = BackendClient["encrypted"];
type OfflineCache = Awaited<ReturnType<typeof createEncryptedOfflineCache>>;
const historyEncoder = new TextEncoder();
const recordDecoder = new TextDecoder("utf-8", { fatal: true });
const MAX_EXPANDED_HISTORY_BYTES = 24 * 1024 * 1024;

export type PlainRecordMutation = {
  id: string;
  expectedRevision: number;
  /** value 和 bytes 均为空表示删除。JSON null 是可序列化的正常内容。 */
  value?: unknown;
  bytes?: BufferSource;
};

export type PreparedEncryptedCommit = {
  id: string;
  records: EncryptedRecordMutation[];
};

/** 在本地编码并加密变更，使传输层的参数只能是密文。 */
export async function encryptRecords(cipher: WorkspaceCipher, mutations: PlainRecordMutation[]): Promise<EncryptedRecordMutation[]> {
  return Promise.all(mutations.map(async ({ id, expectedRevision, value, bytes }) => {
    const record = { record_id: id, expected_revision: expectedRevision };
    const context = { purpose: "record", objectId: id, revision: expectedRevision + 1 } as const;
    if (bytes !== undefined) return { ...record, box: await cipher.encrypt(context, bytes) };
    if (value === undefined) return record;
    if (id.startsWith("history_") && typeof CompressionStream !== "undefined") {
      const json = historyEncoder.encode(JSON.stringify(value));
      if (json.byteLength >= 4096 && json.byteLength <= MAX_EXPANDED_HISTORY_BYTES) {
        // 历史中变更前后的长正文通常高度重复，先压缩单条记录再加密。
        const zipped = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
        return { ...record, box: await cipher.encrypt(context, zipped.byteLength < json.byteLength ? zipped : json) };
      }
    }
    const box = await cipher.encryptJson(context, value);
    return { ...record, box };
  }));
}

/** 解密后的 Gzip 历史限制解压上界，普通对象保持原有 JSON 格式。 */
async function decodeHistoryRecord<T>(bytes: ArrayBuffer): Promise<T> {
  const header = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  if (header[0] !== 31 || header[1] !== 139) return JSON.parse(recordDecoder.decode(bytes)) as T;
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > MAX_EXPANDED_HISTORY_BYTES) throw new Error("encrypted history decompresses beyond its size limit");
      parts.push(Uint8Array.from(next.value));
    }
    return JSON.parse(await new Blob(parts).text()) as T;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** 客户端解锁后的密文同步会话。对象按需读取，密码仅进入创建或解锁函数。 */
export class EncryptedRecordSession {
  constructor(
    readonly workspaceId: string,
    readonly info: EncryptedWorkspaceInfo,
    readonly cipher: WorkspaceCipher,
    private readonly transport: EncryptedTransport,
    private cache?: OfflineCache,
  ) {}

  /** 迁移和换密钥已持有新密钥，直接启用离线缓存，避免再次派生密码。 */
  async enableOfflineCache(deviceId: string): Promise<void> {
    this.cache = await createEncryptedOfflineCache(this.workspaceId, deviceId).catch(() => undefined);
    await this.cache?.saveInfo(this.info).catch(() => undefined);
  }

  /** 读取一个对象。解密时用请求的 ID 进行认证，并拒绝服务端返回不同的记录。 */
  async read<T>(id: string): Promise<{ revision: number; value: T | undefined }> {
    const record = await this.readCiphertext(id);
    return this.decryptRecord<T>(id, record);
  }

  /** 只有网络错误可读本地副本，服务端拒绝和协议错误保持原样。 */
  private async readCiphertext(id: string): Promise<EncryptedRecord | null> {
    const generation = this.info.key_generation;
    try {
      const { record } = await this.transport.read(this.workspaceId, id);
      return record;
    } catch (error) {
      if (!(error instanceof TypeError) || !this.cache) throw error;
      const cached = await this.cache.record(id, generation);
      if (cached === undefined) throw error;
      return cached;
    }
  }

  private async decryptRecord<T>(id: string, record: EncryptedRecord | null): Promise<{ revision: number; value: T | undefined }> {
    if (!record) {
      this.rememberCiphertext(id, null);
      return { revision: 0, value: undefined };
    }
    if (record.record_id !== id) throw new Error("encrypted workspace record ID mismatch");
    if (!record.box) {
      this.rememberCiphertext(id, record);
      return { revision: record.revision, value: undefined };
    }
    const context = { purpose: "record", objectId: id, revision: record.revision } as const;
    const value = id.startsWith("history_")
      ? await decodeHistoryRecord<T>(await this.cipher.decrypt(context, record.box))
      : await this.cipher.decryptJson<T>(context, record.box);
    this.rememberCiphertext(id, record);
    return { revision: record.revision, value };
  }

  /** 二进制附件块不先做明文 Base64，减少加密前后的内存和传输开销。 */
  async readBytes(id: string): Promise<{ revision: number; bytes: ArrayBuffer | undefined }> {
    const record = await this.readCiphertext(id);
    return this.decryptBytes(id, record);
  }

  private async decryptBytes(id: string, record: EncryptedRecord | null): Promise<{ revision: number; bytes: ArrayBuffer | undefined }> {
    if (!record) return { revision: 0, bytes: undefined };
    if (record.record_id !== id) throw new Error("encrypted workspace record ID mismatch");
    const context = { purpose: "record", objectId: id, revision: record.revision } as const;
    const bytes = record.box ? await this.cipher.decrypt(context, record.box) : undefined;
    this.rememberCiphertext(id, record);
    return { revision: record.revision, bytes };
  }

  /** 认证失败的密文不得覆盖上一次可读的离线版本。 */
  private rememberCiphertext(id: string, record: EncryptedRecord | null): void {
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    void this.cache?.saveRecord(id, this.info.key_generation, record).catch(() => undefined);
  }

  /** 限制每批读取的对象数量和密文体积，服务端要求时继续平分批次。 */
  private async readBatches<T>(
    ids: string[], decrypt: (id: string, record: EncryptedRecord | null) => Promise<T>,
  ): Promise<Map<string, T>> {
    const result = new Map<string, T>();
    const readBatch = async (batch: string[]): Promise<void> => {
      try {
        const { records } = await this.transport.readMany(this.workspaceId, batch);
        const byId = new Map(records.map((record) => [record.record_id, record]));
        const decrypted = await Promise.all(batch.map((id) => decrypt(id, byId.get(id) ?? null)));
        batch.forEach((id, index) => result.set(id, decrypted[index]!));
      } catch (error) {
        if (error instanceof TypeError && this.cache) {
          const cached = await Promise.all(batch.map((id) => this.cache!.record(id, this.info.key_generation)));
          if (cached.some((record) => record === undefined)) throw error;
          const decoded = await Promise.all(batch.map((id, index) => decrypt(id, cached[index] ?? null)));
          batch.forEach((id, index) => result.set(id, decoded[index]!));
          return;
        }
        if (!(error instanceof BackendApiError) || error.status !== 413 || batch.length <= 1) throw error;
        const middle = Math.floor(batch.length / 2);
        await readBatch(batch.slice(0, middle));
        await readBatch(batch.slice(middle));
      }
    };
    for (let offset = 0; offset < ids.length; offset += 32) await readBatch(ids.slice(offset, offset + 32));
    return result;
  }

  readMany<T>(ids: string[]): Promise<Map<string, { revision: number; value: T | undefined }>> {
    return this.readBatches(ids, (id, record) => this.decryptRecord<T>(id, record));
  }

  readBytesMany(ids: string[]): Promise<Map<string, { revision: number; bytes: ArrayBuffer | undefined }>> {
    return this.readBatches(ids, (id, record) => this.decryptBytes(id, record));
  }

  /** 先生成固定的密文批次。同一个批次可安全重试，即使首次请求的响应中断。 */
  async prepare(mutations: PlainRecordMutation[], id: string = crypto.randomUUID()): Promise<PreparedEncryptedCommit> {
    return { id, records: await encryptRecords(this.cipher, mutations) };
  }

  /** 服务端原子提交批次，返回用于后续增量查询的游标。 */
  async send(commit: PreparedEncryptedCommit): Promise<number> {
    const { cursor } = await this.transport.commit(this.workspaceId, commit.id, commit.records, this.info.key_generation);
    return cursor;
  }

  /** 同步摘要不含文档数据，客户端只重新拉取已经打开或即将显示的对象。 */
  async changes(after: number): ReturnType<EncryptedTransport["changes"]> {
    try {
      return await this.transport.changes(this.workspaceId, after);
    } catch (error) {
      if (!(error instanceof TypeError) || !this.cache) throw error;
      // 断网期间保留当前游标。重连后从原游标补齐所有更改。
      return { ok: true, cursor: after, has_more: false, records: [] };
    }
  }
}

/** 创建远程 V2 工作区。首批对象由调用方生成，并与工作区密钥包原子提交。 */
export async function createEncryptedRecordSession(
  transport: EncryptedTransport,
  workspaceId: string,
  password: string,
  records: Readonly<Record<string, unknown>>,
  purchase?: { checkoutSessionId: string; customDatabaseUrl?: string },
  deviceId?: string,
): Promise<EncryptedRecordSession> {
  const { envelope, cipher } = await createWorkspaceCipher(workspaceId, password);
  const mutations = Object.entries(records).map(([id, value]) => ({ id, value, expectedRevision: 0 }));
  const ciphertext = await encryptRecords(cipher, mutations);
  const create = () => purchase
    ? transport.createPaid(workspaceId, envelope, ciphertext, purchase)
    : transport.create(workspaceId, envelope, ciphertext);
  try {
    await create();
  } catch (error) {
    if (!(error instanceof TypeError) || (typeof navigator !== "undefined" && !navigator.onLine)) throw error;
    await create();
  }
  const info = await transport.open(workspaceId);
  const cache = await createEncryptedOfflineCache(workspaceId, deviceId).catch(() => undefined);
  await cache?.saveInfo(info).catch(() => undefined);
  return new EncryptedRecordSession(workspaceId, info, cipher, transport, cache);
}

/** 先通过设备鉴权获得密钥包，再在用户设备上验证密码并解锁。 */
export async function openEncryptedRecordSession(
  transport: EncryptedTransport,
  workspaceId: string,
  password: string,
  deviceId?: string,
): Promise<EncryptedRecordSession> {
  const cache = await createEncryptedOfflineCache(workspaceId, deviceId).catch(() => undefined);
  let info: EncryptedWorkspaceInfo;
  try {
    info = await transport.open(workspaceId);
  } catch (error) {
    if (!(error instanceof TypeError) || !cache) throw error;
    const previous = await cache.info();
    if (!previous || previous.workspace_id !== workspaceId) throw error;
    info = previous;
  }
  const cipher = await unlockWorkspaceCipher(workspaceId, password, info.envelope);
  await cache?.saveInfo(info).catch(() => undefined);
  return new EncryptedRecordSession(workspaceId, info, cipher, transport, cache);
}
