import type { RelayJoinResponse } from "@/features/backend/client";
import {
  base64ToBytes,
  bytesToBase64,
  chunkBytes,
  parseRelayMessage,
  type RelayMessage,
} from "./assets/relay-protocol";
import type { WorkspaceImageAssetMeta } from "./assets/types";
import { gzipImageIfSmaller } from "./assets/compression";

type RelayHandlers = {
  onJoin?: (message: Extract<RelayMessage, { type: "relay.join" }>) => void;
  onLeave?: (message: Extract<RelayMessage, { type: "relay.leave" }>) => void;
  onManifest?: (message: Extract<RelayMessage, { type: "asset.manifest" }>) => void;
  onRequest?: (message: Extract<RelayMessage, { type: "asset.request" }>) => void;
  onMissing?: (message: Extract<RelayMessage, { type: "asset.missing" }>) => void;
  onAck?: (message: Extract<RelayMessage, { type: "asset.ack" }>) => void;
  onPresenceSnapshot?: (message: Extract<RelayMessage, { type: "workspace.presence.snapshot" }>) => void;
  onPresenceJoin?: (message: Extract<RelayMessage, { type: "workspace.presence.join" }>) => void;
  onPresenceLeave?: (message: Extract<RelayMessage, { type: "workspace.presence.leave" }>) => void;
  onWorkspaceInvalidated?: (message: Extract<RelayMessage, { type: "workspace.invalidated" }>) => void;
  onAssetComplete?: (meta: WorkspaceImageAssetMeta, bytes: ArrayBuffer) => Promise<void> | void;
  onReady?: (durableUploads?: boolean) => void;
  onClose?: () => void;
};

export type WorkspaceImageRelayOptions = RelayHandlers & {
  baseUrl: string;
  workspaceId: string;
  joinRelay: () => Promise<RelayJoinResponse>;
  sessionId: string;
  displayName: string;
  userId?: string;
};

function websocketUrl(baseUrl: string, workspaceId: string, ticket: string): string {
  const url = new URL(`/v1/workspaces/${encodeURIComponent(workspaceId)}/relay`, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

function isOpen(socket: WebSocket | undefined): socket is WebSocket {
  return !!socket && socket.readyState === WebSocket.OPEN;
}

function concatArrayBuffers(chunks: ArrayBuffer[]): ArrayBuffer {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export function createWorkspaceImageRelayClient(opts: WorkspaceImageRelayOptions) {
  let socket: WebSocket | undefined;
  let currentTicket: string | undefined;
  let archiveTicket: RelayJoinResponse | undefined;
  let joinRequest: Promise<RelayJoinResponse> | undefined;
  let generation = 0;
  const manifests = new Map<string, WorkspaceImageAssetMeta>();
  const partialChunks = new Map<string, { total: number; chunks: ArrayBuffer[] }>();
  const activeArchiveReads = new Set<string>();

  /** 图片归档和在线状态共用票据。HTTP 传输无需等 WebSocket 建连。 */
  function getArchiveTicket(fresh = false): Promise<RelayJoinResponse> {
    if (!fresh && archiveTicket && Date.parse(archiveTicket.expires_at) > Date.now() + 10_000) {
      return Promise.resolve(archiveTicket);
    }
    if (joinRequest) return joinRequest;
    const attempt = generation;
    const pending = opts.joinRelay().then((ticket) => {
      if (attempt !== generation) throw new Error("workspace image relay disconnected");
      archiveTicket = ticket;
      return ticket;
    }).finally(() => { if (joinRequest === pending) joinRequest = undefined; });
    joinRequest = pending;
    return pending;
  }

  const archiveUrl = (assetId: string): URL =>
    new URL(`/v1/image-archive/${encodeURIComponent(opts.workspaceId)}/${encodeURIComponent(assetId)}`, opts.baseUrl);

  const send = (message: RelayMessage): void => {
    if (!isOpen(socket)) return;
    socket.send(JSON.stringify(message));
  };

  const sendAsset = async (meta: WorkspaceImageAssetMeta, bytes: ArrayBuffer): Promise<void> => {
    const ticket = await getArchiveTicket();
    if (ticket.archive_upload) {
      // 直接上传二进制压缩包，成功响应表示图片已经持久化，不依赖另一台设备在线。
      const compressed = await gzipImageIfSmaller(bytes);
      const response = await fetch(archiveUrl(meta.assetId), {
        method: "PUT",
        redirect: "error",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-JustWork-Relay-Ticket": ticket.ticket,
          "X-JustWork-Image-Metadata": bytesToBase64(new TextEncoder().encode(JSON.stringify(meta)).buffer),
          "X-JustWork-Image-Encoding": compressed ? "gzip" : "identity",
        },
        body: compressed ?? bytes,
      });
      if (!response.ok) {
        if (response.status === 401 && archiveTicket === ticket) archiveTicket = undefined;
        throw new Error(`workspace image archive rejected upload (${response.status})`);
      }
      return;
    }
    // 旧版发送只有在连接打开时才有效。调用方会保留未发送的本地图片。
    if (!isOpen(socket)) throw new Error("workspace image relay is disconnected");
    send({ type: "asset.manifest", meta });
    const chunks = chunkBytes(bytes);
    chunks.forEach((chunk, index) => {
      send({
        type: "asset.chunk",
        workspaceId: meta.workspaceId,
        assetId: meta.assetId,
        index,
        total: chunks.length,
        chunkBase64: bytesToBase64(chunk),
      });
    });
  };

  const connect = async (): Promise<void> => {
    const attempt = generation;
    const ticket = await getArchiveTicket(true);
    if (attempt !== generation) return;
    currentTicket = ticket.ticket;
    archiveTicket = ticket;
    return await new Promise<void>((resolve, reject) => {
      const connection = new WebSocket(websocketUrl(opts.baseUrl, opts.workspaceId, ticket.ticket));
      socket = connection;
      let opened = false;
      connection.addEventListener("open", () => {
        if (socket !== connection) return;
        opened = true;
        send({
          type: "relay.join",
          workspaceId: opts.workspaceId,
          ticket: ticket.ticket,
          sessionId: opts.sessionId,
          displayName: opts.displayName,
          userId: opts.userId,
        });
        send({ type: "workspace.presence.sync", workspaceId: opts.workspaceId });
        opts.onReady?.(ticket.archive_upload);
        resolve();
      });
      connection.addEventListener("message", async (event) => {
        if (socket !== connection) return;
        let payload: unknown;
        try {
          payload = JSON.parse(String(event.data));
        } catch {
          return;
        }
        const parsed = parseRelayMessage(payload);
        if (!parsed) return;
        switch (parsed.type) {
          case "relay.join":
            opts.onJoin?.(parsed);
            break;
          case "relay.leave":
            opts.onLeave?.(parsed);
            break;
          case "asset.manifest":
            manifests.set(parsed.meta.assetId, parsed.meta);
            opts.onManifest?.(parsed);
            break;
          case "asset.request":
            opts.onRequest?.(parsed);
            break;
          case "asset.missing":
            opts.onMissing?.(parsed);
            break;
          case "asset.ack":
            opts.onAck?.(parsed);
            break;
          case "workspace.presence.snapshot":
            opts.onPresenceSnapshot?.(parsed);
            break;
          case "workspace.presence.join":
            opts.onPresenceJoin?.(parsed);
            break;
          case "workspace.presence.leave":
            opts.onPresenceLeave?.(parsed);
            break;
          case "workspace.invalidated":
            opts.onWorkspaceInvalidated?.(parsed);
            break;
          case "asset.chunk": {
            const current = partialChunks.get(parsed.assetId) ?? { total: parsed.total, chunks: [] };
            current.total = parsed.total;
            current.chunks[parsed.index] = base64ToBytes(parsed.chunkBase64);
            partialChunks.set(parsed.assetId, current);
            if (current.chunks.filter(Boolean).length === current.total) {
              const meta = manifests.get(parsed.assetId);
              if (meta) {
                const bytes = concatArrayBuffers(current.chunks);
                partialChunks.delete(parsed.assetId);
                manifests.delete(parsed.assetId);
                await opts.onAssetComplete?.(meta, bytes);
              }
            }
            break;
          }
        }
      });
      connection.addEventListener("close", () => {
        if (socket !== connection) {
          if (!opened) reject(new Error("workspace relay disconnected"));
          return;
        }
        socket = undefined;
        currentTicket = undefined;
        manifests.clear();
        partialChunks.clear();
        if (opened) opts.onClose?.();
        else reject(new Error("workspace relay websocket closed before opening"));
      });
    });
  };

  const disconnect = (): void => {
    generation += 1;
    archiveTicket = undefined;
    joinRequest = undefined;
    if (!socket) return;
    try {
      send({ type: "relay.leave", workspaceId: opts.workspaceId, sessionId: opts.sessionId });
    } finally {
      socket.close();
      socket = undefined;
      currentTicket = undefined;
      manifests.clear();
      partialChunks.clear();
    }
  };

  return {
    connect,
    disconnect,
    send,
    sendAsset,
    requestAsset(assetId: string): void {
      if (activeArchiveReads.has(assetId)) return;
      activeArchiveReads.add(assetId);
      const attempt = generation;
      void getArchiveTicket().then(async (ticket) => {
        if (ticket.archive_upload) {
          // 有归档时不经过中继；服务器暂缺文件时仍可请求来源设备补传。
          const response = await fetch(archiveUrl(assetId), {
            cache: "no-store", redirect: "error", headers: { "X-JustWork-Relay-Ticket": ticket.ticket },
          });
          if (response.ok) {
            const header = response.headers.get("X-JustWork-Image-Metadata");
            if (!header) throw new Error("archived image metadata is missing");
            const meta = JSON.parse(new TextDecoder().decode(base64ToBytes(header))) as WorkspaceImageAssetMeta;
            const bytes = await response.arrayBuffer();
            if (attempt === generation && meta.assetId === assetId) await opts.onAssetComplete?.(meta, bytes);
            return;
          }
          if (response.status === 401 && archiveTicket === ticket) archiveTicket = undefined;
        }
        if (attempt === generation) send({ type: "asset.request", workspaceId: opts.workspaceId, assetId });
      }).catch(() => {
        if (attempt === generation) send({ type: "asset.request", workspaceId: opts.workspaceId, assetId });
      }).finally(() => { activeArchiveReads.delete(assetId); });
    },
    syncPresence(): void {
      send({ type: "workspace.presence.sync", workspaceId: opts.workspaceId });
    },
    announcePresence(displayName: string): void {
      if (!currentTicket) return;
      send({
        type: "relay.join",
        workspaceId: opts.workspaceId,
        ticket: currentTicket,
        sessionId: opts.sessionId,
        displayName,
        userId: opts.userId,
      });
    },
    notifyMissing(assetId: string): void {
      send({ type: "asset.missing", workspaceId: opts.workspaceId, assetId });
    },
    acknowledge(assetId: string): void {
      send({ type: "asset.ack", workspaceId: opts.workspaceId, assetId });
    },
  };
}
