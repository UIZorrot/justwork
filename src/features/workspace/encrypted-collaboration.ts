/**
 * V2 协作房间由客户端合并 Yjs。初始快照和不可变增量都是密文对象。
 * 房间代数区分重置前后的更新，压实由客户端在保留修订校验的事务中完成。
 */

import { mergeUpdates } from "yjs";
import { decodeWorkspaceCipherBytes, encodeWorkspaceCipherBytes } from "@justwork/security";
import { BackendApiError } from "@/features/backend/client";
import type { CollaborativeTransport, CollaborativeUpdateHandler } from "@/features/collaboration/collab-transport";
import { createMarkdownCollaborator } from "@/features/collaboration/yjs-markdown";
import { createStructuredCollaborator } from "@/features/collaboration/yjs-structured";
import type { WorkspaceDoc } from "@/shared/storage-keys";
import type { EncryptedDocuments, EncryptedRecordIndex } from "./encrypted-documents";
import type { EncryptedRecordSession, PlainRecordMutation } from "./encrypted-record-session";
import type { EncryptedWorkspaceWatch } from "./encrypted-watch";
import { normalizeStructuredDocumentContent } from "./structured-document";

type Room = { epoch: string; snapshot: string };
type Update = { payload: string };
type RoomView = { revision: number; room: Room; updates: { id: string; revision: number; bytes: Uint8Array }[] };

const BATCH_DELAY_MS = 250;
const FAST_POLL_MS = 350;
const IDLE_POLL_MS = 2_000;
const MAX_COMPACTION_UPDATES = 48;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const roomId = (id: string) => `room_${id}`;
const updatePrefix = (id: string, epoch: string) => `u_${id}_${epoch}_`;

/** 将编辑器的常规 Base64 更新转成 V2 密文对象内部的 Base64URL。 */
function normalizeBase64(value: string): string {
  return value.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function forEditor(value: Uint8Array): string {
  return encodeWorkspaceCipherBytes(value).replaceAll("-", "+").replaceAll("_", "/");
}

/** 本地生成一次初始状态。多设备并发创建时只有一个房间修订能提交。 */
function makeRoom(doc: WorkspaceDoc): Room {
  const epoch = crypto.randomUUID().replaceAll("-", "");
  if (doc.kind === "page") {
    const local = createMarkdownCollaborator({ initialMarkdown: doc.markdown });
    try {
      return { epoch, snapshot: encodeWorkspaceCipherBytes(local.encodeUpdate()) };
    } finally {
      local.destroy();
    }
  }
  if (doc.kind === "table" || doc.kind === "board") {
    const local = createStructuredCollaborator({
      kind: doc.kind,
      initialContent: normalizeStructuredDocumentContent(doc.kind, doc.content ?? {}),
    });
    try {
      return { epoch, snapshot: encodeWorkspaceCipherBytes(local.encodeUpdate()) };
    } finally {
      local.destroy();
    }
  }
  throw new Error("folders have no encrypted collaboration state");
}

function merged(view: RoomView): Uint8Array {
  return mergeUpdates([decodeWorkspaceCipherBytes(view.room.snapshot), ...view.updates.map((update) => update.bytes)]);
}

export class EncryptedCollaboration {
  private readonly retiring = new Set<string>();
  private readonly compacting = new Set<string>();

  constructor(
    private readonly store: EncryptedRecordSession,
    private readonly index: EncryptedRecordIndex,
    private readonly docs: EncryptedDocuments,
    private readonly watch: EncryptedWorkspaceWatch,
  ) {}

  private async existence(itemId: string): Promise<{ revision: number; room: Room }> {
    const id = roomId(itemId);
    const existing = await this.store.read<Room>(id);
    if (existing.value) return { revision: existing.revision, room: existing.value };
    const room = makeRoom(await this.docs.loadItem(itemId));
    try {
      await this.store.send(await this.store.prepare([{ id, expectedRevision: existing.revision, value: room }]));
      return { revision: existing.revision + 1, room };
    } catch (error) {
      if (!(error instanceof BackendApiError) || error.status !== 409) throw error;
      const winner = await this.store.read<Room>(id);
      if (!winner.value) throw error;
      return { revision: winner.revision, room: winner.value };
    }
  }

  private async readUpdates(itemId: string, epoch: string, omit: ReadonlySet<string>): Promise<RoomView["updates"] | null> {
    const prefix = updatePrefix(itemId, epoch);
    const keys = [...this.index.entries.values()]
      .filter((entry) => !entry.deleted && entry.record_id.startsWith(prefix) && !omit.has(entry.record_id))
      .sort((left, right) => left.cursor - right.cursor)
      .map((entry) => entry.record_id);
    const records = await this.store.readMany<Update>(keys);
    const updates: RoomView["updates"] = [];
    for (const id of keys) {
      const entry = records.get(id);
      // 另一个客户端可能刚写入压实后的快照。调用方应重新读取快照再尝试。
      if (!entry?.value) return null;
      updates.push({ id, revision: entry.revision, bytes: decodeWorkspaceCipherBytes(entry.value.payload) });
    }
    return updates;
  }

  async load(itemId: string, omit: ReadonlySet<string> = new Set()): Promise<RoomView> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { room, revision } = await this.existence(itemId);
      await this.index.refresh();
      if ((this.index.entries.get(roomId(itemId))?.revision ?? revision) > revision) continue;
      const updates = await this.readUpdates(itemId, room.epoch, omit);
      if (updates) return { revision, room, updates };
    }
    throw new BackendApiError(409, "conflict", "encrypted room changed during synchronization");
  }

  /** 加入房间时返回可供现有编辑器应用的合并状态。网络请求只传密文。 */
  async state(itemId: string) {
    const view = await this.load(itemId);
    return {
      ok: true,
      workspace_id: this.store.workspaceId,
      item_id: itemId,
      room_epoch: view.room.epoch,
      snapshot_base64: forEditor(merged(view)),
    };
  }

  /** 重置时生成独立房间代数，调用者与正文一并提交，旧增量不会复活。 */
  async resetMutation(doc: WorkspaceDoc): Promise<PlainRecordMutation[]> {
    if (doc.kind === "folder" || doc.kind === "welcome") return [];
    const id = roomId(doc.id);
    const record = await this.store.read<Room>(id);
    return [{ id, expectedRevision: record.revision, value: makeRoom(doc) }];
  }

  /** 处理保存请求附带的尚未确认增量，本地合并后确定可保存的正文。 */
  async includeLocalUpdate(doc: WorkspaceDoc, epoch: string, payload: string): Promise<{
    markdown?: string; content?: WorkspaceDoc["content"]; extra: PlainRecordMutation[];
  }> {
    const view = await this.load(doc.id);
    if (view.room.epoch !== epoch) throw new BackendApiError(409, "conflict", "encrypted room epoch conflict");
    const bytes = decodeWorkspaceCipherBytes(normalizeBase64(payload));
    const state = mergeUpdates([merged(view), bytes]);
    const extra = [this.updateMutation(doc.id, epoch, bytes)];
    if (doc.kind === "page") {
      const client = createMarkdownCollaborator();
      try {
        client.applyRemoteUpdate(state);
        return { markdown: client.getMarkdown(), extra };
      } finally {
        client.destroy();
      }
    }
    if (doc.kind === "table" || doc.kind === "board") {
      const client = createStructuredCollaborator({ kind: doc.kind });
      try {
        client.applyRemoteUpdate(state);
        return { content: client.getContent(), extra };
      } finally {
        client.destroy();
      }
    }
    throw new Error("folders have no encrypted collaboration state");
  }

  private updateMutation(itemId: string, epoch: string, update: Uint8Array): PlainRecordMutation {
    const id = updatePrefix(itemId, epoch) + crypto.randomUUID().replaceAll("-", "");
    return { id, expectedRevision: 0, value: { payload: encodeWorkspaceCipherBytes(update) } };
  }

  /** 客户端将一组确认的更新折入快照，使用修订检查确保其他写入不会被清除。 */
  private async compact(itemId: string, view: RoomView): Promise<void> {
    if (view.updates.length < MAX_COMPACTION_UPDATES || this.compacting.has(itemId)) return;
    this.compacting.add(itemId);
    try {
      const folded = view.updates.slice(0, MAX_COMPACTION_UPDATES);
      const snapshot = encodeWorkspaceCipherBytes(merged({ ...view, updates: folded }));
      await this.store.send(await this.store.prepare([
        { id: roomId(itemId), expectedRevision: view.revision, value: { ...view.room, snapshot } },
        ...folded.map((update) => ({ id: update.id, expectedRevision: update.revision })),
      ]));
    } finally {
      this.compacting.delete(itemId);
    }
  }

  /**
   * 复用工作台的协作传输接口。每 250 毫秒合并本地增量，跟随工作区游标读取更新。
   * 网络短暂失败时保留同一份待提交密文，重试不会生成重复历史。
   */
  connect(itemId: string, epoch: string): CollaborativeTransport {
    const handlers = new Set<CollaborativeUpdateHandler>();
    const statusHandlers = new Set<(status: number) => void>();
    const seen = new Set<string>();
    const key = roomId(itemId);
    let readyState: number = WebSocket.OPEN;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let queued: Uint8Array[] = [];
    let queuedBytes = 0;
    let pending: Awaited<ReturnType<EncryptedRecordSession["prepare"]>> | undefined;
    let syncing = false;
    let disposed = false;
    let idleMs = FAST_POLL_MS;
    let roomRevision = 0;

    const notify = () => { for (const handler of statusHandlers) handler(readyState); };
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!disposed) timer = setTimeout(() => { timer = undefined; void sync(); }, delay);
    };
    const sendQueued = async () => {
      if (!pending && queued.length > 0) {
        const batch = queued;
        queued = [];
        queuedBytes = 0;
        const mutation = this.updateMutation(itemId, epoch, mergeUpdates(batch));
        pending = await this.store.prepare([mutation]);
      }
      if (!pending) return;
      await this.store.send(pending);
      seen.add(pending.records[0]!.record_id);
      pending = undefined;
    };
    const sync = async () => {
      if (syncing || disposed) return;
      syncing = true;
      try {
        await this.index.refresh();
        const currentRevision = this.index.entries.get(key)?.revision ?? 0;
        if (currentRevision > roomRevision) {
          const current = await this.store.read<Room>(key);
          if (!current.value || current.value.epoch !== epoch) {
            readyState = WebSocket.CLOSED;
            disposed = true;
            notify();
            return;
          }
          roomRevision = current.revision;
          const snapshot = decodeWorkspaceCipherBytes(current.value.snapshot);
          for (const handler of handlers) handler(snapshot);
        }
        await sendQueued();
        const updates = await this.readUpdates(itemId, epoch, seen);
        if (updates?.length) {
          for (const update of updates) seen.add(update.id);
          const delta = mergeUpdates(updates.map((update) => update.bytes));
          for (const handler of handlers) handler(delta);
          idleMs = FAST_POLL_MS;
        } else {
          idleMs = Math.min(IDLE_POLL_MS, idleMs + 150);
        }
        // 只在有足够多未折叠的更新时启动压实，更新热路径不等待压实写入。
        const total = [...this.index.entries.values()].filter((entry) =>
          !entry.deleted && entry.record_id.startsWith(updatePrefix(itemId, epoch))).length;
        if (total >= MAX_COMPACTION_UPDATES && !this.compacting.has(itemId)) {
          void this.load(itemId).then((view) => this.compact(itemId, view)).catch(() => undefined);
        }
      } catch (error) {
        if (error instanceof BackendApiError && (error.status === 403 || error.status === 426)) {
          readyState = WebSocket.CLOSED;
          disposed = true;
          notify();
        }
        idleMs = IDLE_POLL_MS;
      } finally {
        syncing = false;
        schedule(queued.length > 0 || pending ? BATCH_DELAY_MS : this.watch.connected ? 12_000 : idleMs);
      }
    };

    const stopChanges = this.watch.onChange(() => {
      if (!syncing) schedule(0);
    });
    schedule(0);
    return {
      get readyState() { return readyState; },
      sendUpdate: (update) => {
        if (disposed) throw new Error("encrypted collaboration transport is closed");
        if (queuedBytes + update.byteLength > MAX_BUFFERED_BYTES) throw new Error("encrypted collaboration buffer is full");
        queued.push(update.slice());
        queuedBytes += update.byteLength;
        if (!syncing) schedule(BATCH_DELAY_MS);
      },
      onUpdate: (handler) => { handlers.add(handler); return () => { handlers.delete(handler); }; },
      onStatus: (handler) => { statusHandlers.add(handler); return () => { statusHandlers.delete(handler); }; },
      close: () => {
        disposed = true;
        readyState = WebSocket.CLOSED;
        stopChanges();
        clearTimeout(timer);
        handlers.clear();
        statusHandlers.clear();
        // 切换文档时尽力提交当前批次，持久化草稿仍保留未确认的本地编辑。
        if ((queued.length || pending) && !syncing && !this.retiring.has(key)) {
          this.retiring.add(key);
          void sendQueued().catch(() => undefined).finally(() => this.retiring.delete(key));
        }
      },
    };
  }
}
