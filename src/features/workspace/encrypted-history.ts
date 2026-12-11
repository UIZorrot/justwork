import DiffMatchPatch from "diff-match-patch";

import { BackendApiError, type WorkspaceRevisionEvent } from "@/features/backend/client";
import type { WorkspaceDoc, WorkspaceDocContent } from "@/shared/storage-keys";
import type { DocumentChangeOperation, EncryptedDocuments, EncryptedRecordIndex } from "./encrypted-documents";
import type { EncryptedRecordSession, PlainRecordMutation } from "./encrypted-record-session";

const HISTORY_PREFIX = "history_";
const SNAPSHOT_FIELDS = ["title", "markdown", "content", "parentId", "orderKey", "orderRank", "pinned", "inTrash"] as const;
type DocumentField = (typeof SNAPSHOT_FIELDS)[number];

function equals(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** 历史只保存变更字段。目录操作不会重复复制整篇正文或表格。 */
function changedSnapshots(before: WorkspaceDoc | undefined, after: WorkspaceDoc | undefined) {
  const oldValues: Record<string, unknown> = {};
  const newValues: Record<string, unknown> = {};
  for (const key of SNAPSHOT_FIELDS) {
    if (equals(before?.[key], after?.[key])) continue;
    if (before?.[key] !== undefined) oldValues[key] = before[key];
    if (after?.[key] !== undefined) newValues[key] = after[key];
  }
  return { before: oldValues, after: newValues };
}

/** 用现有工作台的历史格式生成密文对象。事件与文档变更同批提交。 */
export function encryptedHistoryMutation(
  actorId: string,
  operation: string,
  itemId: string,
  title: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  mutationId?: string,
): PlainRecordMutation {
  const id = `${HISTORY_PREFIX}${crypto.randomUUID()}`;
  const value: WorkspaceRevisionEvent = {
    id, operation, item_id: itemId, title, before, after,
    actor_user_id: actorId, mutation_id: mutationId ?? null, timestamp: new Date().toISOString(),
  };
  return { id, expectedRevision: 0, value };
}

export function encryptedDocumentHistory(
  actorId: string,
  operation: DocumentChangeOperation,
  before: WorkspaceDoc | undefined,
  after: WorkspaceDoc | undefined,
  mutationId?: string,
): PlainRecordMutation {
  const item = after ?? before;
  if (!item) throw new Error("encrypted document history requires an item");
  const snapshots = changedSnapshots(before, after);
  return encryptedHistoryMutation(actorId, operation, item.id, item.title, snapshots.before, snapshots.after, mutationId);
}

function rollbackConflict(): never {
  throw new BackendApiError(409, "conflict", "history rollback conflicts with newer document changes");
}

/** 本地计算逆操作。Markdown 使用可应用到新正文的逆补丁，其他字段校验是否已被改写。 */
function revertDocument(doc: WorkspaceDoc, event: WorkspaceRevisionEvent): WorkspaceDoc {
  if (event.operation === "create") return { ...doc, inTrash: true, pinned: false };
  if (event.operation === "hard-delete") return rollbackConflict();
  const previous = event.before;
  const result = { ...doc };
  for (const key of SNAPSHOT_FIELDS) {
    if (!(key in previous)) continue;
    if (key === "markdown" && typeof previous.markdown === "string" && typeof event.after.markdown === "string") {
      const diff = new DiffMatchPatch();
      const [markdown, applied] = diff.patch_apply(diff.patch_make(event.after.markdown, previous.markdown), doc.markdown);
      if (!applied.every(Boolean)) return rollbackConflict();
      result.markdown = markdown;
      continue;
    }
    const value = previous[key];
    if (!equals(doc[key], event.after[key])) return rollbackConflict();
    applyHistoricalField(result, key, value);
  }
  return result;
}

/** 历史可能来自旧数据，写回前按字段检查类型，避免无效快照覆盖当前文档。 */
function applyHistoricalField(doc: WorkspaceDoc, key: DocumentField, value: unknown): void {
  switch (key) {
    case "title":
    case "markdown":
    case "orderRank":
      if (typeof value === "string") doc[key] = value;
      break;
    case "parentId":
      if (value === null || typeof value === "string") doc.parentId = value;
      break;
    case "orderKey":
      if (typeof value === "number" && Number.isFinite(value)) doc.orderKey = value;
      break;
    case "pinned":
    case "inTrash":
      if (typeof value === "boolean") doc[key] = value;
      break;
    case "content":
      if (value === null || (typeof value === "object" && value)) doc.content = value as WorkspaceDocContent | null;
      break;
  }
}

/** 只在历史面板打开时批量取回历史密文，复用同一工作区的内存缓存。 */
export class EncryptedHistory {
  private readonly cached = new Map<string, WorkspaceRevisionEvent>();

  constructor(
    private readonly store: EncryptedRecordSession,
    private readonly index: EncryptedRecordIndex,
    private readonly docs: EncryptedDocuments,
    private readonly resetRoom: (doc: WorkspaceDoc) => Promise<PlainRecordMutation[]>,
  ) {}

  async listRevisions(): Promise<WorkspaceRevisionEvent[]> {
    await this.index.refresh();
    const ids = [...this.index.entries.values()]
      .filter((entry) => !entry.deleted && entry.record_id.startsWith(HISTORY_PREFIX))
      .sort((left, right) => right.cursor - left.cursor)
      .slice(0, this.store.info.history_limit)
      .map((entry) => entry.record_id);
    const missing = ids.filter((id) => !this.cached.has(id));
    const fresh = await this.store.readMany<WorkspaceRevisionEvent>(missing);
    for (const [id, record] of fresh) {
      if (record.value?.id !== id) throw new Error("invalid encrypted workspace history");
      this.cached.set(id, record.value);
    }
    const retained = new Set(ids);
    for (const id of this.cached.keys()) if (!retained.has(id)) this.cached.delete(id);
    return ids.flatMap((id) => {
      const event = this.cached.get(id);
      return event ? [event] : [];
    });
  }

  async revertRevision(id: string, expectedRevision: number, mutationId?: string): Promise<WorkspaceDoc> {
    const event = (await this.store.read<WorkspaceRevisionEvent>(id)).value;
    if (!event || event.id !== id || !id.startsWith(HISTORY_PREFIX)) {
      throw new BackendApiError(404, "not_found", "encrypted workspace history not found");
    }
    const bodyChanged = "markdown" in event.before || "content" in event.before;
    return this.docs.revertItem(
      event.item_id, expectedRevision, (doc) => revertDocument(doc, event), mutationId,
      bodyChanged ? this.resetRoom : undefined,
    );
  }
}
