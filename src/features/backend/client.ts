/**
 * Backend API client — 第三方 Agent 与插件共用同一 HTTP 契约。
 * 响应体与 FastAPI/Pydantic 一致，字段为 snake_case。
 */

import {
  attachWriteSigningEnvelope,
  parseWorkspaceIdFromApiPath,
  shouldSignWriteRequest,
  signingTargetIdForPath,
} from "./sign-write";
import { createEncryptedEndpoints } from "./encrypted-client";
import type { WorkspaceKeyEnvelope } from "@justwork/security";
import type { WorkspaceDocContent } from "@/shared/storage-keys";

export type BackendErrorBody = {
  ok: false;
  error: { code: string; message: string };
};

export class BackendApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "BackendApiError";
    this.status = status;
    this.code = code;
  }
}

// --- API shapes (snake_case) ---

export type BackendWorkspaceItemKind = "page" | "folder" | "table" | "board";

export type WorkspaceSummary = {
  workspace_id: string;
  owner_user_id: string;
  owner_nickname: string;
  owner_display_name: string;
  encrypted_payload: string;
  updated_at: string;
  plan: "free" | "paid";
  billing_status: string;
};

export type PaidWorkspaceBillingConfig = {
  ok: boolean;
  enabled: boolean;
  checkout_mode: "payment" | "subscription";
  price_label: string;
  storage_multiplier: number;
  history_limit: number;
  custom_database_enabled: boolean;
};

export type PaidWorkspaceCheckout = {
  ok: boolean;
  checkout_session_id: string;
  checkout_url: string;
};

export type PaidWorkspaceCheckoutStatus = {
  ok: boolean;
  checkout_session_id: string;
  status: string;
  paid: boolean;
};

export type WorkspaceTreeItem = {
  id: string;
  title: string;
  kind: BackendWorkspaceItemKind;
  parent_id: string | null;
  order_key: number;
  order_rank: string;
  pinned: boolean;
  in_trash: boolean;
  revision: number;
  updated_at: string;
};

export type WorkspaceItem = {
  id: string;
  title: string;
  markdown: string;
  content?: WorkspaceDocContent | null;
  kind: BackendWorkspaceItemKind;
  parent_id: string | null;
  order_key: number;
  order_rank: string;
  pinned: boolean;
  in_trash: boolean;
  revision: number;
  updated_at: string;
};

export type WorkspaceRevisionEvent = {
  id: string;
  operation: string;
  item_id: string;
  title: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  actor_user_id?: string | null;
  mutation_id?: string | null;
  source_revision_id?: string | null;
  timestamp: string;
};

export type ProfileBody = {
  user_id: string;
  nickname: string;
  display_name: string;
  revision: number;
};

export type WorkspaceMemberBody = {
  user_id: string;
  nickname: string;
  display_name: string;
  joined_at: string;
  updated_at: string;
  revision: number;
  is_owner: boolean;
};

export type WorkspaceQuotaBody = {
  plan: string;
  used_bytes: number;
  limit_bytes: number;
  usage_ratio: number;
  unlimited?: boolean;
};

export type SearchResult = {
  id: string;
  title: string;
  kind: string;
  parent_id: string | null;
  score: number;
  excerpt: string;
};

export type OutlineHeading = {
  level: number;
  text: string;
  line: number;
};

export type CreateWorkspaceBody = {
  owner_user_id: string;
  nickname?: string;
  password: string;
  title?: string;
};

export type CompletePaidWorkspaceBody = CreateWorkspaceBody & {
  checkout_session_id: string;
  custom_database_url?: string | null;
};

export type PasswordBody = {
  password: string;
  expected_revision?: number | null;
  client_mutation_id?: string | null;
};

export type RevisionMutationBody = {
  password: string;
  expected_revision: number;
  client_mutation_id?: string | null;
};

export type UpdateItemBody = {
  password: string;
  title?: string | null;
  markdown?: string | null;
  content?: WorkspaceDocContent | null;
  collaborative_update?: string | null;
  collaborative_epoch?: string | null;
  reset_collaborative_state?: boolean;
  expected_revision: number;
  client_mutation_id?: string | null;
};

export type CreateItemBody = {
  password: string;
  kind: BackendWorkspaceItemKind;
  title?: string;
  parent_id?: string | null;
  client_item_id?: string | null;
  client_mutation_id?: string | null;
};

export type PinItemBody = {
  password: string;
  pinned: boolean;
  expected_revision: number;
  client_mutation_id?: string | null;
};

export type UpdateWorkspaceSettingsBody = {
  password: string;
  title: string;
  expected_revision: number;
};

export type ChangeWorkspacePasswordBody = {
  password: string;
  new_password: string;
  expected_revision: number;
};

export type ChangeWorkspacePasswordResponse = {
  ok: boolean;
  workspace_id: string;
  revision: number;
  removed_member_count: number;
};

export type MoveItemBody = {
  password: string;
  parent_id: string | null;
  order_key?: number | null;
  order_rank?: string | null;
  expected_revision: number;
  client_mutation_id?: string | null;
};

export type SearchBody = {
  password: string;
  query: string;
};

export type PatchBody = {
  password: string;
  find: string;
  replace?: string;
  dry_run?: boolean;
  expected_revision: number;
  client_mutation_id?: string | null;
};

export type PatchResponse = {
  ok: boolean;
  workspace_id: string;
  item: WorkspaceItem;
  changed: boolean;
  preview_markdown: string;
};

export type RelayJoinBody = {
  password: string;
};

export type RelayJoinResponse = {
  ok: boolean;
  workspace_id: string;
  ticket: string;
  expires_at: string;
  /** 老后端没有此字段，客户端继续使用原图片中继协议。 */
  archive_upload?: boolean;
};

export type CollaborativeJoinBody = {
  password: string;
  protocol_version?: number;
};

export type CollaborativeJoinResponse = {
  ok: boolean;
  workspace_id: string;
  item_id: string;
  ticket: string;
  expires_at: string;
  bootstrap_owner: boolean;
  room_epoch: string;
  snapshot_base64: string | null;
};

export type CollaborativeStateResponse = {
  ok: boolean;
  workspace_id: string;
  item_id: string;
  room_epoch: string;
  snapshot_base64: string | null;
};

/** Same shape as `@justwork/security` IdentityKeyPair — inlined to avoid circular workspace deps in types. */
export type SigningIdentity = {
  userId: string;
  publicKeyJwk: JsonWebKey;
  privateKeyJwk: JsonWebKey;
};

export type BackendClientOptions = {
  baseUrl: string;
  getToken?: () => string | undefined;
  /** 与部署级 Authorization 分开，存放在当前工作台会话内存。 */
  getMemberSession?: () => string | undefined;
  /** When set, mutating workspace writes include ECDSA P-256 signing envelope fields. */
  signingIdentity?: SigningIdentity;
};

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

async function parseJson(res: Response): Promise<unknown> {
  if (res.headers.get("cf-mitigated") === "challenge") {
    const ray = res.headers.get("cf-ray");
    throw new BackendApiError(res.status, "cloudflare_challenge",
      `Cloudflare challenged this API request${ray ? ` (CF-Ray: ${ray})` : ""}. The operator must allow machine API access; retrying a workspace password will not resolve this.`);
  }
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BackendApiError(res.status, "invalid_json", `Expected JSON from the backend (HTTP ${res.status}).`);
  }
}

function isErrorPayload(v: unknown): v is BackendErrorBody {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as BackendErrorBody).ok === false &&
    typeof (v as BackendErrorBody).error?.code === "string"
  );
}

export function createBackendClient(opts: BackendClientOptions) {
  const base = normalizeBaseUrl(opts.baseUrl);

  const headers = (): HeadersInit => {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const t = opts.getToken?.();
    if (t) h.Authorization = `Bearer ${t}`;
    const member = opts.getMemberSession?.();
    if (member) h["X-JustWork-Member-Session"] = member;
    return h;
  };

  // V2 同时签名读取和写入。workspaceId 显式传入，以支持创建工作区时的固定路径。
  const request = async <T>(method: string, path: string, body?: unknown, encryptedWorkspaceId?: string): Promise<T> => {
    let outgoing: unknown = body;
    if (encryptedWorkspaceId && !opts.signingIdentity) {
      throw new Error("encrypted workspace requires a local signing identity");
    }
    if (
      opts.signingIdentity &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (encryptedWorkspaceId || shouldSignWriteRequest(method, path))
    ) {
      const ws = encryptedWorkspaceId ?? parseWorkspaceIdFromApiPath(path);
      if (ws) {
        outgoing = await attachWriteSigningEnvelope(opts.signingIdentity, {
          method,
          path,
          workspaceId: ws,
          targetId: encryptedWorkspaceId ? "" : signingTargetIdForPath(path),
          body: body as Record<string, unknown>,
        });
      }
    }
    const res = await fetch(`${base}${path}`, {
      method,
      headers: headers(),
      body: outgoing === undefined ? undefined : JSON.stringify(outgoing),
      ...(encryptedWorkspaceId || opts.getMemberSession?.() || path.startsWith("/v1/member-auth/")
        ? { cache: "no-store", redirect: "error" } as const : {}),
    });
    const data = await parseJson(res);
    if (!res.ok) {
      if (isErrorPayload(data)) {
        throw new BackendApiError(res.status, data.error.code, data.error.message);
      }
      throw new BackendApiError(res.status, "http_error", `HTTP ${res.status}`);
    }
    return data as T;
  };

  const requestBytes = async (method: string, path: string, body?: unknown): Promise<Uint8Array> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(opts.getMemberSession?.() ? { cache: "no-store", redirect: "error" } as const : {}),
    });
    if (!res.ok) {
      const data = await parseJson(res);
      if (isErrorPayload(data)) {
        throw new BackendApiError(res.status, data.error.code, data.error.message);
      }
      throw new BackendApiError(res.status, "http_error", `HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  };

  return {
    baseUrl: base,
    encrypted: createEncryptedEndpoints((workspaceId, path, body) => request("POST", path, body, workspaceId)),
    /** 成员引导只返回协议版本和允许公开获取的密钥包。 */
    memberAuthInfo(workspaceId: string): Promise<{ version: 1 | 2; active: boolean; owner_id: string; envelope?: WorkspaceKeyEnvelope }> {
      return request("GET", `/v1/member-auth/${encodeURIComponent(workspaceId)}`);
    },
    checkMemberWorkspacePassword(workspaceId: string, password: string): Promise<{ ok: true }> {
      return request("POST", `/v1/member-auth/${encodeURIComponent(workspaceId)}/check-password`, { password });
    },
    registerMember(workspaceId: string, body: {
      login_proof: string; identity_box: string; password?: string; join_proof?: string;
    }): Promise<{ member_id: string; session: string }> {
      return request("POST", `/v1/member-auth/${encodeURIComponent(workspaceId)}/register`, body, workspaceId);
    },
    loginMember(workspaceId: string, body: { login_proof: string; password?: string; join_proof?: string }): Promise<{
      member_id: string; identity_box: string; session: string;
    }> {
      return request("POST", `/v1/member-auth/${encodeURIComponent(workspaceId)}/login`, body);
    },
    listRegisteredMemberIds(workspaceId: string): Promise<{ member_ids: string[] }> {
      return request("GET", `/v1/member-auth/${encodeURIComponent(workspaceId)}/members`);
    },
    deleteRegisteredMember(workspaceId: string, memberId: string): Promise<{ reassigned_to: string }> {
      return request("DELETE", `/v1/member-auth/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(memberId)}`);
    },

    health(): Promise<{ ok: boolean; mode?: string }> {
      return request("GET", "/v1/health");
    },

    getPaidWorkspaceBillingConfig(): Promise<PaidWorkspaceBillingConfig> {
      return request("GET", "/v1/billing/paid-workspace/config");
    },

    createPaidWorkspaceCheckout(ownerUserId: string): Promise<PaidWorkspaceCheckout> {
      return request("POST", "/v1/billing/paid-workspace/checkout", { owner_user_id: ownerUserId });
    },

    getPaidWorkspaceCheckoutStatus(checkoutSessionId: string): Promise<PaidWorkspaceCheckoutStatus> {
      return request("GET", `/v1/billing/paid-workspace/checkout/${encodeURIComponent(checkoutSessionId)}`);
    },

    completePaidWorkspace(
      body: CompletePaidWorkspaceBody,
    ): Promise<{
      ok: boolean;
      workspace: WorkspaceSummary;
      workspace_title: string;
      workspace_revision: number;
      active_item_id: string;
      items: WorkspaceTreeItem[];
    }> {
      return request("POST", "/v1/workspaces/paid/complete", body);
    },

    createWorkspace(
      body: CreateWorkspaceBody,
    ): Promise<{
      ok: boolean;
      workspace: WorkspaceSummary;
      workspace_title: string;
      workspace_revision: number;
      active_item_id: string;
      items: WorkspaceTreeItem[];
    }> {
      return request("POST", "/v1/workspaces", body);
    },

    getWorkspace(workspaceId: string): Promise<{ ok: boolean; workspace: WorkspaceSummary | null }> {
      return request("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}`);
    },

    getTree(
      workspaceId: string,
      body: PasswordBody,
    ): Promise<{
      ok: boolean;
      workspace_id: string;
      workspace_title: string;
      workspace_revision: number;
      active_item_id: string;
      items: WorkspaceTreeItem[];
    }> {
      return request("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/tree`, body);
    },

    listRevisions(
      workspaceId: string,
      body: PasswordBody,
    ): Promise<{ ok: boolean; workspace_id: string; revisions: WorkspaceRevisionEvent[] }> {
      return request("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/revisions`, body);
    },

    revertRevision(
      workspaceId: string,
      revisionId: string,
      body: RevisionMutationBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/revisions/${encodeURIComponent(revisionId)}/revert`,
        body,
      );
    },

    updateWorkspaceSettings(
      workspaceId: string,
      body: UpdateWorkspaceSettingsBody,
    ): Promise<{ ok: boolean; workspace_id: string; title: string; revision: number }> {
      return request("PUT", `/v1/workspaces/${encodeURIComponent(workspaceId)}/settings`, body);
    },

    changeWorkspacePassword(
      workspaceId: string,
      body: ChangeWorkspacePasswordBody,
    ): Promise<ChangeWorkspacePasswordResponse> {
      return request("PUT", `/v1/workspaces/${encodeURIComponent(workspaceId)}/password`, body);
    },

    getItem(
      workspaceId: string,
      itemId: string,
      body: PasswordBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}`,
        body,
      );
    },

    updateItem(
      workspaceId: string,
      itemId: string,
      body: UpdateItemBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "PUT",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}`,
        body,
      );
    },

    createItem(
      workspaceId: string,
      body: CreateItemBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/items`, body);
    },

    pinItem(
      workspaceId: string,
      itemId: string,
      body: PinItemBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "PUT",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/pin`,
        body,
      );
    },

    moveItem(
      workspaceId: string,
      itemId: string,
      body: MoveItemBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "PUT",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/move`,
        body,
      );
    },

    trashItem(
      workspaceId: string,
      itemId: string,
      body: RevisionMutationBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "PUT",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/trash`,
        body,
      );
    },

    restoreItem(
      workspaceId: string,
      itemId: string,
      body: RevisionMutationBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "PUT",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/restore`,
        body,
      );
    },

    hardDeleteItem(
      workspaceId: string,
      itemId: string,
      body: RevisionMutationBody,
    ): Promise<{ ok: boolean; workspace_id: string; item: WorkspaceItem }> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/hard-delete`,
        body,
      );
    },

    search(
      workspaceId: string,
      body: SearchBody,
    ): Promise<{ ok: boolean; workspace_id: string; results: SearchResult[] }> {
      return request("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/search`, body);
    },

    outline(
      workspaceId: string,
      itemId: string,
      body: PasswordBody,
    ): Promise<{ ok: boolean; workspace_id: string; item_id: string; headings: OutlineHeading[] }> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/outline`,
        body,
      );
    },

    patchItem(
      workspaceId: string,
      itemId: string,
      body: PatchBody,
    ): Promise<PatchResponse> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/patch`,
        body,
      );
    },

    createShareLink(
      workspaceId: string,
      itemId: string,
    ): Promise<{ ok: boolean; workspace_id: string; item_id: string; share_url: string }> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/share`,
      );
    },

    getProfile(workspaceId: string): Promise<{ ok: boolean; profile: ProfileBody }> {
      return request("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/profile`);
    },

    listMembers(
      workspaceId: string,
      body: PasswordBody,
    ): Promise<{ ok: boolean; workspace_id: string; members: WorkspaceMemberBody[] }> {
      return request("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/members`, body);
    },

    getQuota(workspaceId: string): Promise<{ ok: boolean; workspace_id: string; quota: WorkspaceQuotaBody }> {
      return request("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/quota`);
    },

    updateProfile(
      workspaceId: string,
      body: { nickname: string; password: string; expected_revision: number },
    ): Promise<{ ok: boolean; profile: ProfileBody }> {
      return request("PUT", `/v1/workspaces/${encodeURIComponent(workspaceId)}/profile`, body);
    },

    joinRelay(workspaceId: string, body: RelayJoinBody): Promise<RelayJoinResponse> {
      return request("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/join`, body);
    },

    joinCollaborativeMarkdown(
      workspaceId: string,
      itemId: string,
      body: CollaborativeJoinBody,
    ): Promise<CollaborativeJoinResponse> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/collab/join`,
        body,
      );
    },

    getCollaborativeMarkdownState(
      workspaceId: string,
      itemId: string,
      body: PasswordBody,
    ): Promise<CollaborativeStateResponse> {
      return request(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(itemId)}/collab/state?protocol_version=2`,
        body,
      );
    },
  };
}

export type BackendClient = ReturnType<typeof createBackendClient>;
