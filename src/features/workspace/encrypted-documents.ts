/**
 * 面向共用工作台的 V2 文档模型。目录保存显示所需的摘要，正文单独按需读取。
 * 正文编辑只提交受影响的文档和历史记录，目录改动与文档修订原子提交。
 */

import { BackendApiError, type BackendWorkspaceItemKind, type WorkspaceTreeItem } from "@/features/backend/client";
import type { EncryptedChange } from "@/features/backend/encrypted-client";
import type { WorkspaceDoc, WorkspaceDocContent } from "@/shared/storage-keys";
import { orderKeyForInsertion, orderRankForInsertion } from "./document-order";
import type { EncryptedRecordSession, PlainRecordMutation } from "./encrypted-record-session";
import { createDefaultBoardContent, createDefaultTableContent } from "./structured-document";

export const ENCRYPTED_CATALOG_ID = "catalog";
const ROOT_ID = "root";

type DocSummary = Omit<WorkspaceDoc, "markdown" | "content">;
type Catalog = { title: string; activeId: string; settingsRevision: number; items: DocSummary[] };
type DocumentBody = Pick<WorkspaceDoc, "markdown" | "content" | "updatedAt">;
type VersionedCatalog = { revision: number; value: Catalog };

export type DocumentChangeOperation = "create" | "update" | "pin" | "move" | "trash" | "restore" | "hard-delete" | "history-revert";
type RecordDocumentChange = (
  operation: DocumentChangeOperation,
  before: WorkspaceDoc | undefined,
  after: WorkspaceDoc | undefined,
  mutationId?: string,
) => PlainRecordMutation;

type ExtraDocumentRecords = (doc: WorkspaceDoc) => Promise<PlainRecordMutation[]>;

function summarize(doc: WorkspaceDoc): DocSummary {
  const { markdown: _markdown, content: _content, ...summary } = doc;
  return summary;
}

function documentBody(doc: WorkspaceDoc): DocumentBody {
  return { markdown: doc.markdown, content: doc.content ?? null, updatedAt: doc.updatedAt };
}

function makeDocument(
  items: DocSummary[], id: string, kind: BackendWorkspaceItemKind, title: string, parentId: string | null,
): WorkspaceDoc {
  const now = new Date().toISOString();
  const siblings = items.map((item) => ({ ...item, markdown: "" }));
  return {
    id, kind, title, parentId, markdown: "", revision: 1, updatedAt: now, lastVisitedAt: now,
    content: kind === "table" ? createDefaultTableContent() : kind === "board" ? createDefaultBoardContent() : null,
    orderKey: orderKeyForInsertion(siblings, parentId, null),
    orderRank: orderRankForInsertion(siblings, parentId, null),
    pinned: false,
    inTrash: false,
  };
}

/** 创建站点和扩展一致的初始目录与空白文档，调用方在发起网络请求前加密。 */
export function initialEncryptedDocumentRecords(title: string): Record<string, unknown> {
  const root = makeDocument([], ROOT_ID, "folder", "根目录", null);
  const page = makeDocument([], `doc_${crypto.randomUUID().replaceAll("-", "")}`, "page", "Untitled", ROOT_ID);
  const catalog: Catalog = { title: title.trim() || "Untitled workspace", activeId: page.id, settingsRevision: 0, items: [summarize(root), summarize(page)] };
  return {
    [ENCRYPTED_CATALOG_ID]: catalog,
    [root.id]: documentBody(root),
    [page.id]: documentBody(page),
  };
}

/** 迁移保留旧目录、文档 ID 和顺序；每个新密文对象从传输修订 1 开始。 */
export function importEncryptedDocumentRecords(
  title: string, activeId: string, settingsRevision: number, docs: WorkspaceDoc[],
): PlainRecordMutation[] {
  const items = docs.map((doc) => summarize({ ...doc, revision: 1 }));
  return [
    { id: ENCRYPTED_CATALOG_ID, expectedRevision: 0, value: { title, activeId, settingsRevision, items } satisfies Catalog },
    ...docs.map((doc) => ({ id: doc.id, expectedRevision: 0, value: documentBody(doc) })),
  ];
}

function treeItem(doc: DocSummary): WorkspaceTreeItem {
  return {
    id: doc.id, title: doc.title, kind: doc.kind === "welcome" ? "page" : doc.kind,
    parent_id: doc.parentId, order_key: doc.orderKey, order_rank: doc.orderRank ?? "",
    pinned: doc.pinned, in_trash: doc.inTrash, revision: doc.revision, updated_at: doc.updatedAt,
  };
}

/** 以现有工作台的冲突类型报告错误，离线队列仍能区分冲突与断网。 */
function conflict(detail: string): never {
  throw new BackendApiError(409, "conflict", detail);
}

function requireEntry<T>(entry: T | undefined, detail: string): T {
  if (entry === undefined) throw new BackendApiError(404, "not_found", detail);
  return entry;
}

/** 加载并缓存修订摘要，防止并发刷新将游标或目录回退。 */
export class EncryptedRecordIndex {
  private cursor = 0;
  private refreshInFlight: Promise<void> | undefined;
  readonly entries = new Map<string, EncryptedChange>();

  constructor(private readonly store: EncryptedRecordSession) {}

  refresh(): Promise<void> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.consumeChanges().finally(() => { this.refreshInFlight = undefined; });
    }
    return this.refreshInFlight;
  }

  private async consumeChanges(): Promise<void> {
    while (true) {
      const page = await this.store.changes(this.cursor);
      if (page.cursor < this.cursor || (page.has_more && page.cursor === this.cursor)) {
        throw new Error("encrypted workspace change cursor moved backwards");
      }
      for (const entry of page.records) this.entries.set(entry.record_id, entry);
      this.cursor = page.cursor;
      if (!page.has_more) return;
    }
  }
}

/** 将 V2 密文对象还原成共用工作台的目录、文档和结构化数据。 */
export class EncryptedDocuments {
  private catalogCache: VersionedCatalog | undefined;

  constructor(
    private readonly store: EncryptedRecordSession,
    private readonly index: EncryptedRecordIndex,
    private readonly recordChange: RecordDocumentChange,
  ) {}

  private async catalog(refresh = false): Promise<VersionedCatalog> {
    if (refresh || !this.catalogCache) await this.index.refresh();
    const indexRevision = this.index.entries.get(ENCRYPTED_CATALOG_ID)?.revision ?? 0;
    if (!this.catalogCache || indexRevision > this.catalogCache.revision) {
      const loaded = await this.store.read<Catalog>(ENCRYPTED_CATALOG_ID);
      if (!loaded.value || !Array.isArray(loaded.value.items) || typeof loaded.value.title !== "string") {
        throw new Error("invalid encrypted workspace catalog");
      }
      if (!this.catalogCache || this.catalogCache.revision < loaded.revision) {
        this.catalogCache = { revision: loaded.revision, value: loaded.value };
      }
    }
    return this.catalogCache;
  }

  /** 只有目录变化时重取目录密文。正文的修订通过变更摘要更新。 */
  async loadTree() {
    const { value } = await this.catalog(true);
    return {
      active_item_id: value.activeId,
      workspace_title: value.title,
      workspace_revision: value.settingsRevision,
      items: value.items.map((doc) => treeItem({
        ...doc,
        revision: this.index.entries.get(doc.id)?.revision ?? doc.revision,
      })),
    };
  }

  private async getDoc(itemId: string, catalog: Catalog): Promise<WorkspaceDoc> {
    const meta = requireEntry(catalog.items.find((item) => item.id === itemId), "encrypted document not found");
    const body = await this.store.read<DocumentBody>(itemId);
    if (!body.value || typeof body.value.markdown !== "string") {
      throw new BackendApiError(404, "not_found", "encrypted document body not found");
    }
    return { ...meta, ...body.value, revision: body.revision };
  }

  /** 文档正文按 ID 加载，服务端从始至终只接触密文。 */
  async loadItem(itemId: string): Promise<WorkspaceDoc> {
    let { value } = await this.catalog();
    if (!value.items.some((item) => item.id === itemId)) ({ value } = await this.catalog(true));
    return this.getDoc(itemId, value);
  }

  /** 本地全文搜索按批读取需要索引的正文；普通目录显示仍只读取摘要。 */
  async search(query: string) {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return [];
    const { value } = await this.catalog(true);
    const items = value.items.filter((item) => !item.inTrash && item.kind !== "folder" && item.kind !== "welcome");
    const results = [];
    for (let offset = 0; offset < items.length; offset += 32) {
      const batch = items.slice(offset, offset + 32);
      const bodies = await this.store.readMany<DocumentBody>(batch.map((item) => item.id));
      for (const item of batch) {
        const body = bodies.get(item.id)?.value;
        const text = body?.markdown || (body?.content ? JSON.stringify(body.content) : "");
        const hit = text.toLocaleLowerCase().indexOf(needle);
        const titleMatches = item.title.toLocaleLowerCase().includes(needle);
        if (!titleMatches && hit < 0) continue;
        results.push({
          id: item.id, title: item.title, kind: item.kind, parent_id: item.parentId,
          score: titleMatches ? 2 : 1,
          excerpt: text.slice(Math.max(0, hit - 45), Math.max(0, hit) + needle.length + 90),
        });
      }
    }
    return results.sort((left, right) => right.score - left.score).slice(0, 100);
  }

  private async write(records: PlainRecordMutation[], nextCatalog?: VersionedCatalog): Promise<void> {
    const batch = await this.store.prepare(records);
    try {
      await this.store.send(batch);
    } catch (error) {
      // HTTP 响应丢失时重试同一份密文和事务 ID，由服务端回执避免重复提交。
      if (!(error instanceof TypeError) || (typeof navigator !== "undefined" && navigator.onLine === false)) throw error;
      await this.store.send(batch);
    }
    if (nextCatalog && (!this.catalogCache || this.catalogCache.revision < nextCatalog.revision)) {
      this.catalogCache = nextCatalog;
    }
  }

  private catalogMutation(current: VersionedCatalog, next: Catalog): PlainRecordMutation {
    return { id: ENCRYPTED_CATALOG_ID, expectedRevision: current.revision, value: next };
  }

  /** 新对象、目录摘要和创建历史一起写入。沿用离线队列生成的对象 ID。 */
  async createItem(
    kind: BackendWorkspaceItemKind, title: string, parentId: string | null = ROOT_ID,
    itemId?: string | null, mutationId?: string | null,
  ): Promise<WorkspaceDoc> {
    const current = await this.catalog(true);
    const id = itemId ?? `doc_${crypto.randomUUID().replaceAll("-", "")}`;
    if (current.value.items.some((item) => item.id === id)) return this.getDoc(id, current.value);
    // 类别保留在加密目录中，因此页数和文件夹数由已解锁客户端执行，服务器校验密文字节。
    const folder = kind === "folder";
    const limit = folder ? this.store.info.folder_limit : this.store.info.page_limit;
    const used = current.value.items.filter((item) => item.id !== ROOT_ID && (item.kind === "folder") === folder).length;
    if (limit && used >= limit) throw new BackendApiError(409, folder ? "folder_count_exceeded" : "page_count_exceeded", "workspace item limit exceeded");
    const parent = current.value.items.find((item) => item.id === (parentId ?? ROOT_ID));
    if (!parent || parent.kind !== "folder" || parent.inTrash) conflict("parent must be an active folder");
    const doc = makeDocument(current.value.items, id, kind, title.trim() || "Untitled", parent.id);
    const next = {
      ...current.value,
      activeId: kind === "folder" ? current.value.activeId : id,
      items: [...current.value.items, summarize(doc)],
    };
    await this.write([
      { id, expectedRevision: 0, value: documentBody(doc) },
      this.catalogMutation(current, next),
      this.recordChange("create", undefined, doc, mutationId ?? undefined),
    ], { revision: current.revision + 1, value: next });
    return doc;
  }

  /** 更新文档正文或标题。只有涉及目录显示的字段时才重写目录。 */
  async saveItem(
    id: string,
    patch: { title?: string; markdown?: string; content?: WorkspaceDocContent | null; expectedRevision: number; mutationId?: string },
    extra?: ExtraDocumentRecords,
  ): Promise<WorkspaceDoc> {
    return this.changeItem(id, patch.expectedRevision, "update", (doc) => ({
      ...doc,
      title: patch.title ?? doc.title,
      markdown: doc.kind === "page" ? patch.markdown ?? doc.markdown : doc.markdown,
      content: doc.kind === "table" || doc.kind === "board"
        ? patch.content === undefined ? doc.content : patch.content
        : doc.content,
    }), patch.mutationId, extra);
  }

  async setPinned(id: string, pinned: boolean, expectedRevision: number, mutationId?: string | null): Promise<WorkspaceDoc> {
    return this.changeItem(id, expectedRevision, "pin", (doc) => ({ ...doc, pinned }), mutationId ?? undefined);
  }

  /** 移动前校验目标文件夹及父链，阻止目录形成环。 */
  async moveItem(
    id: string, parentId: string | null, order: number | string, expectedRevision: number, mutationId?: string | null,
  ): Promise<WorkspaceDoc> {
    return this.changeItem(id, expectedRevision, "move", (doc, catalog) => {
      if (parentId !== null) {
        const byId = new Map(catalog.items.map((item) => [item.id, item]));
        let parent = byId.get(parentId);
        if (!parent || parent.kind !== "folder" || parent.inTrash) conflict("parent must be an active folder");
        const seen = new Set([id]);
        while (parent) {
          if (seen.has(parent.id)) conflict("invalid encrypted document parent");
          seen.add(parent.id);
          parent = parent.parentId ? byId.get(parent.parentId) : undefined;
        }
      }
      return typeof order === "string"
        ? { ...doc, parentId, orderRank: order }
        : { ...doc, parentId, orderKey: order, orderRank: undefined };
    }, mutationId ?? undefined);
  }

  async trashItem(id: string, expectedRevision: number, mutationId?: string | null): Promise<WorkspaceDoc> {
    return this.changeItem(id, expectedRevision, "trash", (doc) => ({ ...doc, inTrash: true, pinned: false }), mutationId ?? undefined);
  }

  async restoreItem(id: string, expectedRevision: number, mutationId?: string | null): Promise<WorkspaceDoc> {
    return this.changeItem(id, expectedRevision, "restore", (doc, catalog) => {
      if (catalog.items.find((item) => item.id === doc.parentId)?.inTrash) conflict("parent is still in trash");
      return { ...doc, inTrash: false };
    }, mutationId ?? undefined);
  }

  async hardDeleteItem(id: string, expectedRevision: number, mutationId?: string | null): Promise<WorkspaceDoc> {
    return this.changeItem(id, expectedRevision, "hard-delete", (doc, catalog) => {
      if (!doc.inTrash || catalog.items.some((item) => item.parentId === id)) conflict("item must be in trash and have no children");
      return doc;
    }, mutationId ?? undefined);
  }

  private async changeItem(
    id: string, expectedRevision: number, operation: DocumentChangeOperation,
    transform: (doc: WorkspaceDoc, catalog: Catalog) => WorkspaceDoc, mutationId?: string, extra?: ExtraDocumentRecords,
  ): Promise<WorkspaceDoc> {
    const current = await this.catalog(operation !== "update");
    const original = await this.getDoc(id, current.value);
    if (original.revision !== expectedRevision) conflict("encrypted document revision conflict");
    if (id === ROOT_ID) conflict("protected item cannot be updated");
    const changed = transform(original, current.value);
    const nextDoc = { ...changed, revision: original.revision + 1, updatedAt: new Date().toISOString() };
    const removed = operation === "hard-delete";
    const records: PlainRecordMutation[] = [
      { id, expectedRevision, value: removed ? undefined : documentBody(nextDoc) },
      this.recordChange(operation, original, removed ? undefined : nextDoc, mutationId),
      ...(extra ? await extra(nextDoc) : []),
    ];
    if (
      (operation === "update" || operation === "history-revert")
      && original.title === nextDoc.title
      && original.parentId === nextDoc.parentId
      && original.orderKey === nextDoc.orderKey
      && original.orderRank === nextDoc.orderRank
      && original.pinned === nextDoc.pinned
      && original.inTrash === nextDoc.inTrash
    ) {
      await this.write(records);
      return nextDoc;
    }
    const items = current.value.items.flatMap((item) => {
      if (item.id === id) return removed ? [] : [summarize(nextDoc)];
      return [item];
    });
    // 垃圾箱状态存在目录中。移动整个文件夹时子文档正文仍保持独立，不用下载或重加密。
    if (operation === "trash" || operation === "restore") {
      const descendants = new Set([id]);
      for (let size = -1; size !== descendants.size;) {
        size = descendants.size;
        for (const item of items) if (item.parentId && descendants.has(item.parentId)) descendants.add(item.id);
      }
      for (const item of items) {
        if (item.id === id || !descendants.has(item.id)) continue;
        const index = items.indexOf(item);
        items[index] = { ...item, inTrash: nextDoc.inTrash, pinned: nextDoc.inTrash ? false : item.pinned };
      }
    }
    const activeId = items.some((item) => item.id === current.value.activeId && !item.inTrash)
      ? current.value.activeId
      : items.find((item) => item.kind !== "folder" && !item.inTrash)?.id ?? ROOT_ID;
    const next = { ...current.value, items, activeId };
    await this.write([...records, this.catalogMutation(current, next)], { revision: current.revision + 1, value: next });
    return nextDoc;
  }

  /** 历史处理提供针对当前文档的逆变换，仍经过同一套修订和目录事务。 */
  revertItem(
    id: string, expectedRevision: number, transform: (doc: WorkspaceDoc) => WorkspaceDoc, mutationId?: string,
    extra?: ExtraDocumentRecords,
  ): Promise<WorkspaceDoc> {
    return this.changeItem(id, expectedRevision, "history-revert", transform, mutationId, extra);
  }

  /** 工作区设置自带修订，独立于目录记录的传输修订。 */
  async updateWorkspaceTitle(title: string, expectedRevision: number): Promise<{ title: string; revision: number }> {
    const current = await this.catalog(true);
    if (current.value.settingsRevision !== expectedRevision) conflict("encrypted workspace settings revision conflict");
    const next = { ...current.value, title: title.trim() || "Untitled workspace", settingsRevision: expectedRevision + 1 };
    await this.write([this.catalogMutation(current, next)], { revision: current.revision + 1, value: next });
    return { title: next.title, revision: next.settingsRevision };
  }
}
