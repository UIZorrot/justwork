import type { WorkspaceCiphertext } from "@justwork/security";
import { BackendApiError, type BackendClient } from "@/features/backend/client";
import type { WorkspacePresenceMember } from "./assets/relay-protocol";
import type { EncryptedRecordSession } from "./encrypted-record-session";

type PresenceEntry = { session_id: string; actor_id: string; box: WorkspaceCiphertext };
type Listener<T> = (value: T) => void;

/** 同一工作区复用一条通知连接。显示名、成员状态等内容始终由客户端解密。 */
export class EncryptedWorkspaceWatch {
  private socket: WebSocket | undefined;
  private connecting: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private sessionId: string | undefined;
  private displayName = "";
  private retryMs = 400;
  private joinedAt = "";
  private generation = 0;
  private readonly members = new Map<string, WorkspacePresenceMember>();
  private readonly changes = new Set<Listener<number>>();
  private readonly presence = new Set<Listener<WorkspacePresenceMember[]>>();

  constructor(private readonly client: BackendClient, private readonly store: EncryptedRecordSession) {}

  get connected(): boolean {
    return Boolean(this.sessionId && this.socket?.readyState === WebSocket.OPEN);
  }

  onChange(listener: Listener<number>): () => void {
    this.changes.add(listener);
    return () => { this.changes.delete(listener); };
  }

  onPresence(listener: Listener<WorkspacePresenceMember[]>): () => void {
    this.presence.add(listener);
    return () => { this.presence.delete(listener); };
  }

  async connect(): Promise<void> {
    this.stopped = false;
    if (this.connected || this.socket?.readyState === WebSocket.CONNECTING) return;
    if (!this.connecting) {
      const generation = this.generation;
      this.connecting = this.open(generation).catch((error) => {
        if (error instanceof BackendApiError && (error.status === 403 || error.status === 426)) this.stopped = true;
        this.retry();
      }).finally(() => { this.connecting = undefined; });
    }
    await this.connecting;
  }

  private async open(generation: number): Promise<void> {
    const { ticket } = await this.client.encrypted.watchTicket(this.store.workspaceId);
    if (this.stopped || generation !== this.generation) return;
    const url = new URL(`/v2/workspaces/${encodeURIComponent(this.store.workspaceId)}/watch`, this.client.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // 票据放在协商头里，避免短期凭据进入 URL 访问日志。
    const socket = new WebSocket(url, ["justwork.v2", `ticket.${ticket}`]);
    this.socket = socket;
    let delivery = Promise.resolve();
    socket.addEventListener("open", () => {
      if (generation !== this.generation || this.stopped) socket.close();
    });
    socket.addEventListener("message", (event) => {
      // 保持各帧验证和解密顺序，避免迟到的在线信息覆盖离线通知。
      delivery = delivery.then(() => {
        if (this.socket === socket && generation === this.generation && !this.stopped) return this.receive(event.data);
      }).catch(() => undefined);
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.sessionId = undefined;
      this.members.clear();
      this.emitPresence();
      if (event.code === 4403) this.stopped = true;
      this.retry();
    });
  }

  private retry(): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.connect();
    }, this.retryMs);
    this.retryMs = Math.min(5_000, this.retryMs * 2);
  }

  private emitPresence(): void {
    for (const listener of this.presence) listener([...this.members.values()]);
  }

  private async updatePresence(entry: PresenceEntry): Promise<void> {
    const member = await this.store.cipher.decryptJson<{ displayName: string; joinedAt: string }>(
      { purpose: "presence", objectId: `${entry.actor_id}:${entry.session_id}`, revision: 0 },
      entry.box,
    );
    if (typeof member.displayName !== "string" || typeof member.joinedAt !== "string") return;
    this.members.set(entry.session_id, {
      sessionId: entry.session_id, userId: entry.actor_id, displayName: member.displayName, joinedAt: member.joinedAt,
    });
  }

  private async receive(payload: unknown): Promise<void> {
    if (typeof payload !== "string") return;
    const frame = JSON.parse(payload) as {
      type?: string; cursor?: number; session_id?: string; actor_id?: string;
      entries?: PresenceEntry[]; entry?: PresenceEntry;
    };
    if (frame.type === "hello" && frame.session_id && frame.actor_id) {
      this.sessionId = frame.session_id;
      this.joinedAt = new Date().toISOString();
      this.retryMs = 400;
      await this.sendPresence(frame.actor_id);
    }
    if ((frame.type === "hello" || frame.type === "changed") && Number.isSafeInteger(frame.cursor)) {
      for (const listener of this.changes) listener(frame.cursor!);
    }
    if (frame.type === "presence.snapshot" && Array.isArray(frame.entries)) {
      this.members.clear();
      await Promise.allSettled(frame.entries.map((entry) => this.updatePresence(entry)));
      this.emitPresence();
    }
    if (frame.type === "presence.join" && frame.entry) {
      await this.updatePresence(frame.entry);
      this.emitPresence();
    }
    if (frame.type === "presence.leave" && frame.session_id) {
      this.members.delete(frame.session_id);
      this.emitPresence();
    }
  }

  private actorId: string | undefined;

  setDisplayName(value: string): void {
    this.displayName = value.trim().slice(0, 256);
    if (this.actorId) void this.sendPresence(this.actorId).catch(() => undefined);
  }

  private async sendPresence(actorId: string): Promise<void> {
    this.actorId = actorId;
    const socket = this.socket;
    const sessionId = this.sessionId;
    if (!socket || socket.readyState !== WebSocket.OPEN || !sessionId || !this.displayName) return;
    const box = await this.store.cipher.encryptJson(
      { purpose: "presence", objectId: `${actorId}:${sessionId}`, revision: 0 },
      { displayName: this.displayName, joinedAt: this.joinedAt },
    );
    if (this.socket === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(box));
  }

  disconnect(): void {
    this.stopped = true;
    this.generation += 1;
    clearTimeout(this.timer);
    this.timer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    this.sessionId = undefined;
    this.actorId = undefined;
    if (socket?.readyState === WebSocket.OPEN) socket.close();
    this.members.clear();
    this.emitPresence();
  }
}
