import { createWorkspaceImageAssetStore } from "./assets/asset-store";
import { collectWorkspaceAssetRefs, createWorkspaceImageMarkdownCodec } from "./assets/markdown-images";
import { createIndexedDbWorkspaceAssetBackend } from "./assets/idb";
import type { EditorImageSync, EditorImageUploadResult } from "@/features/editor/types";
import { createWorkspaceImageRelayClient, type WorkspaceImageRelayOptions } from "./image-relay";
import type { RelayJoinResponse } from "@/features/backend/client";
import type { WorkspacePresenceMember } from "./assets/relay-protocol";
import type { WorkspaceImageAssetMeta } from "./assets/types";
import { createEncryptedImageRelayClient } from "./encrypted-assets";
import type { EncryptedRecordSession } from "./encrypted-record-session";
import type { EncryptedWorkspaceWatch } from "./encrypted-watch";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// 每轮只发少量图片请求。队列轮转，避免历史缺图挡住刚打开的文档。
const ASSET_REQUEST_BATCH_SIZE = 8;

export type WorkspaceImageSync = {
  editorSync: EditorImageSync;
  warmMarkdowns(markdowns: string[]): Promise<void>;
  refreshAssetUrls(container: ParentNode): void;
  updateReferences(previousMarkdown: string, nextMarkdown: string): Promise<void>;
  flushUploads(): Promise<boolean>;
  connect(): Promise<void>;
  disconnect(): void;
  announcePresence(displayName: string): void;
  getCommunityState(): WorkspaceCommunityState;
};

export type WorkspaceCommunityState = {
  members: WorkspacePresenceMember[];
};

type WorkspaceImageSyncOptions = {
  workspaceId: string;
  baseUrl: string;
  joinRelay: () => Promise<RelayJoinResponse>;
  sessionId: string;
  displayName: string;
  userId?: string;
  onAssetChanged?: () => void;
  onCommunityStateChange?: (state: WorkspaceCommunityState) => void;
  onWorkspaceInvalidated?: () => void;
  /** V2 的附件和在线状态使用相同的密文会话及通知连接。 */
  encrypted?: { store: EncryptedRecordSession; watch: EncryptedWorkspaceWatch };
};

export async function createWorkspaceImageSync(opts: WorkspaceImageSyncOptions): Promise<WorkspaceImageSync> {
  const backend = await createIndexedDbWorkspaceAssetBackend(
    opts.encrypted ? `justwork-assets-v2:${opts.workspaceId}:${opts.encrypted.store.info.key_generation}` : `justwork-assets:${opts.workspaceId}`,
    opts.encrypted?.store.cipher,
  );
  const store = createWorkspaceImageAssetStore({ workspaceId: opts.workspaceId, backend });
  const assetIdsByFilename = new Map<string, Set<string>>();

  const indexAsset = (assetId: string, filename?: string): void => {
    const key = filename?.trim();
    if (!key) return;
    let assetIds = assetIdsByFilename.get(key);
    if (!assetIds) {
      assetIds = new Set<string>();
      assetIdsByFilename.set(key, assetIds);
    }
    assetIds.add(assetId);
  };

  const unindexAsset = (assetId: string): void => {
    for (const [filename, assetIds] of assetIdsByFilename) {
      if (!assetIds.delete(assetId)) continue;
      if (assetIds.size === 0) {
        assetIdsByFilename.delete(filename);
      }
      break;
    }
  };

  const resolveAssetIdByFilename = (filename: string): string | null => {
    const assetIds = assetIdsByFilename.get(filename.trim());
    if (!assetIds || assetIds.size !== 1) return null;
    return assetIds.values().next().value ?? null;
  };

  const primeAssetFilenameIndex = async (): Promise<void> => {
    const assetIds = await store.listAssetIds();
    for (const assetId of assetIds) {
      const record = await store.get(assetId);
      indexAsset(assetId, record?.meta.filename);
    }
  };

  await primeAssetFilenameIndex();

  const codec = createWorkspaceImageMarkdownCodec({
    workspaceId: opts.workspaceId,
    store,
    resolveAssetIdByFilename,
  });
  let relayConnection: Promise<void> | undefined;
  let running = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 600;
  let uploadTask: Promise<void> | undefined;
  const pendingAssetIds = new Set<string>();
  const pendingUploadIds = new Set<string>();
  const localAssetIds = new Set<string>();
  const sentAssetIds = new Set<string>();
  const communityMembers = new Map<string, WorkspacePresenceMember>();
  const emitCommunityState = (): void => {
    opts.onCommunityStateChange?.({
      members: Array.from(communityMembers.values()),
    });
  };

  const relayOptions: WorkspaceImageRelayOptions = {
    baseUrl: opts.baseUrl,
    workspaceId: opts.workspaceId,
    joinRelay: opts.joinRelay,
    sessionId: opts.sessionId,
    displayName: opts.displayName,
    userId: opts.userId,
    onReady: (durableUploads = false) => {
      relay.syncPresence();
      // V1 发送不能证明归档已落盘。重连重放本机缓存，兼容未升级的服务器。
      if (!opts.encrypted) void store.listAssetIds().then((ids) => {
        if (!running) return;
        for (const id of ids) {
          if (!durableUploads || !sentAssetIds.has(id)) pendingUploadIds.add(id);
        }
        wakeTransfers();
      }).catch(() => undefined);
      wakeTransfers();
    },
    onClose: () => {
      relayConnection = undefined;
      scheduleRetry();
    },
    onRequest: (message) => {
      void store.get(message.assetId).then((record) => {
        if (record) return relay.sendAsset(record.meta, record.bytes);
        relay.notifyMissing(message.assetId);
      }).catch(() => undefined); // 断线时由请求者重试，避免异步消息处理异常。
    },
    onPresenceSnapshot: (message) => {
      communityMembers.clear();
      for (const member of message.members) {
        communityMembers.set(member.sessionId, member);
      }
      emitCommunityState();
    },
    onPresenceJoin: (message) => {
      communityMembers.set(message.member.sessionId, message.member);
      emitCommunityState();
    },
    onPresenceLeave: (message) => {
      communityMembers.delete(message.sessionId);
      emitCommunityState();
    },
    onWorkspaceInvalidated: () => {
      opts.onWorkspaceInvalidated?.();
    },
    onAssetComplete: async (meta, bytes) => {
      if (!running || meta.workspaceId !== opts.workspaceId
        || meta.sha256 !== meta.assetId || meta.sizeBytes !== bytes.byteLength) return;
      const next = await store.put({
        bytes,
        mimeType: meta.mimeType,
        filename: meta.filename,
        width: meta.width,
        height: meta.height,
        expectedAssetId: meta.assetId,
      }).catch(() => undefined);
      if (!next) return;
      indexAsset(next.assetId, next.filename);
      pendingAssetIds.delete(next.assetId);
      localAssetIds.add(next.assetId);
      if (opts.encrypted) {
        sentAssetIds.add(next.assetId);
        pendingUploadIds.delete(next.assetId);
      }
      opts.onAssetChanged?.();
    },
  };
  const relay = opts.encrypted
    ? createEncryptedImageRelayClient(relayOptions, opts.encrypted.store, opts.encrypted.watch)
    : createWorkspaceImageRelayClient(relayOptions);

  const ensureRelayConnected = async (): Promise<void> => {
    if (!relayConnection) {
      const connection = relay.connect();
      relayConnection = connection;
      void connection.catch(() => {
        if (relayConnection === connection) relayConnection = undefined;
        scheduleRetry();
      });
    }
    await relayConnection;
  };

  /** 对断线、上传失败或尚未到达的附件统一退避，收到新引用或上线时立即尝试。 */
  function scheduleRetry(): void {
    if (!running || navigator.onLine === false || retryTimer !== undefined) return;
    if (pendingAssetIds.size === 0 && pendingUploadIds.size === 0 && relayConnection) {
      retryDelay = 600;
      return;
    }
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retryDelay = Math.min(30_000, retryDelay * 2);
      flushTransfers();
    }, retryDelay);
  }

  /** 本地图片先落盘，网络发送串行，失败时保留队列和来源文件。 */
  function sendPendingUploads(): Promise<void> {
    if (uploadTask) return uploadTask;
    if (!running || navigator.onLine === false || pendingUploadIds.size === 0) return Promise.resolve();
    uploadTask = (async () => {
      // 支持归档的客户端直接走 HTTP。旧版中继未连接时会让队列重试。
      for (const id of pendingUploadIds) {
        if (!running) break;
        try {
          const record = await store.get(id);
          if (record) {
            await relay.sendAsset(record.meta, record.bytes);
            sentAssetIds.add(id);
          }
          pendingUploadIds.delete(id);
        } catch {
          // 单张图片失败要保留重试，后续图片仍然可以上传。
        }
      }
    })().catch(() => undefined).finally(() => {
      uploadTask = undefined;
      scheduleRetry();
    });
    return uploadTask;
  }

  function flushTransfers(): void {
    if (!running || navigator.onLine === false) return;
    void ensureRelayConnected().catch(() => undefined);
    const batch = [];
    for (const id of pendingAssetIds) {
      batch.push(id);
      if (batch.length === ASSET_REQUEST_BATCH_SIZE) break;
    }
    for (const id of batch) {
      pendingAssetIds.delete(id);
      pendingAssetIds.add(id);
      relay.requestAsset(id);
    }
    void sendPendingUploads();
    scheduleRetry();
  }

  function wakeTransfers(): void {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryDelay = 600;
    flushTransfers();
  }

  /** 收集正在显示的正文引用。旧缓存没有上传标志，首次遇到时检查远端清单。 */
  const warmMarkdowns = async (markdowns: string[]): Promise<void> => {
    const refs = new Set(markdowns.flatMap((markdown) => collectWorkspaceAssetRefs(markdown, opts.workspaceId)));
    let queued = false;
    let loaded = false;
    for (const id of refs) {
      if (localAssetIds.has(id) || pendingAssetIds.has(id)) continue;
      const record = await store.get(id);
      if (record) {
        localAssetIds.add(id);
        indexAsset(id, record.meta.filename);
        if (!sentAssetIds.has(id)) pendingUploadIds.add(id);
        loaded = true;
      } else {
        // 并发补拉可能在 IndexedDB 查询期间已完成，避免把已就绪的图片加入队列。
        if (localAssetIds.has(id)) continue;
        pendingAssetIds.add(id);
      }
      queued = true;
    }
    if (loaded) opts.onAssetChanged?.();
    if (queued) wakeTransfers();
  };

  const updateReferences = async (previousMarkdown: string, nextMarkdown: string): Promise<void> => {
    const beforeRefs = collectWorkspaceAssetRefs(previousMarkdown, opts.workspaceId);
    const afterRefs = collectWorkspaceAssetRefs(nextMarkdown, opts.workspaceId);
    await store.updateReferenceCounts(beforeRefs, afterRefs);
    // 仅回收有 V2 服务端提交证明的副本。V1 或未上传的缓存可能是恢复的唯一来源。
    if (opts.encrypted) {
      const removed = await store.sweepUnreferenced(undefined, (id) => sentAssetIds.has(id) && !pendingUploadIds.has(id));
      for (const id of removed) {
        localAssetIds.delete(id);
        unindexAsset(id);
      }
    }
  };

  const disconnect = (): void => {
    running = false;
    window.removeEventListener("online", wakeTransfers);
    clearTimeout(retryTimer);
    retryTimer = undefined;
    relay.disconnect();
    relayConnection = undefined;
  };

  const editorSync: EditorImageSync = {
    toEditorMarkdown: (markdown) => {
      // 编辑器也能收到绕过整页加载的协作内容，统一在渲染时补齐引用。
      void warmMarkdowns([markdown]).catch(() => undefined);
      return codec.rewriteForEditor(markdown);
    },
    fromEditorMarkdown: codec.rewriteFromEditor,
    uploadFiles: async (files) => {
      const results: EditorImageUploadResult[] = [];
      for (const file of files) {
        const bytes = await file.arrayBuffer();
        const meta: WorkspaceImageAssetMeta = await store.put({
          bytes,
          mimeType: file.type || "application/octet-stream",
          filename: file.name || "image",
        });
        indexAsset(meta.assetId, meta.filename);
        // put 已经创建 Blob URL，避免再从 IndexedDB 读取或解密同一张图片。
        const localUrl = store.resolveAssetUrlSync(meta.assetId);
        pendingAssetIds.delete(meta.assetId);
        localAssetIds.add(meta.assetId);
        if (!sentAssetIds.has(meta.assetId)) pendingUploadIds.add(meta.assetId);
        store.rememberAssetUrl(meta.assetId, localUrl);
        results.push({
          assetId: meta.assetId,
          localUrl,
          html: `<img src="${escapeHtml(localUrl)}" alt="${escapeHtml(file.name || "image")}" />`,
        });
      }
      wakeTransfers();
      return results;
    },
    dispose: () => {
      store.clearTransientUrls();
      disconnect();
    },
  };

  return {
    editorSync,
    warmMarkdowns,
    /** 附件到达后只替换图片节点，不重绘正文或打断输入。 */
    refreshAssetUrls(container: ParentNode) {
      for (const image of container.querySelectorAll("img")) {
        const url = image.getAttribute("src") ?? "";
        const assetId = store.resolveAssetIdFromUrl(url);
        if (!assetId) continue;
        const next = store.resolveAssetUrlSync(assetId);
        if (next !== url) image.src = next;
      }
    },
    updateReferences,
    /** 改密前等待所有已知附件上传，避免跳到新密钥后丢失尚未发布的图片。 */
    flushUploads: async () => {
      await sendPendingUploads();
      return pendingUploadIds.size === 0;
    },
    connect: async () => {
      running = true;
      window.addEventListener("online", wakeTransfers);
      wakeTransfers();
      await ensureRelayConnected();
      emitCommunityState();
    },
    disconnect,
    announcePresence: (displayName: string) => relay.announcePresence(displayName),
    getCommunityState: () => ({
      members: Array.from(communityMembers.values()),
    }),
  };
}
