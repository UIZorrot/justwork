/** JustWork online workbench: all durable document operations go through the fixed Backend API. */

import { loadOrCreateLocalIdentity } from "@justwork/workspace-runtime";
import { decodeWorkspaceCipherBytes, encodeWorkspaceCipherBytes, generateIdentity, memberCodeKeys, newMemberCode, sha256HexOfUtf8, unlockWorkspaceCipher, type WorkspaceCipher } from "@justwork/security";
import { setupIdentityRecovery } from "@/features/workspace/identity-recovery";
import { chooseRememberedMember, packMemberIdentity, promptWorkspaceMember, showIssuedMemberCode, unpackMemberIdentity } from "@/features/workspace/member-login";
import { createRememberedMemberStore } from "@/features/workspace/member-device-storage";
import DiffMatchPatch from "diff-match-patch";
import { mergeUpdates } from "yjs";
import {
  BackendApiError,
  createBackendClient,
  type BackendWorkspaceItemKind,
  type WorkspaceRevisionEvent,
} from "@/features/backend/client";
import { warmBackendLink } from "@/features/backend/link-open";
import { createWysiwygEditor } from "@/features/editor/vditor/create-editor";
import { shouldResyncEditorMarkdown } from "@/features/editor/editor-resync-policy";
import type { DocEditor } from "@/features/editor/types";
import { createMentionPicker } from "@/features/mentions/mention-picker";
import { encodeMentionToken } from "@/features/mentions/mention-token";
import { createCollaborativeTransport, type CollaborativeTransport } from "@/features/collaboration/collab-transport";
import * as legacySnapshots from "@/features/collaboration/collab-storage";
import { normalizeLegacyWelcomeDoc } from "@/features/docs/repo";
import {
  buildDocsStateFromTree,
  createBackendWorkspaceSession,
  ROOT_FOLDER_ID,
} from "@/features/workspace/backend-runtime";
import { createEncryptedBackendWorkspaceSession } from "@/features/workspace/encrypted-backend-runtime";
import { initialEncryptedDocumentRecords } from "@/features/workspace/encrypted-documents";
import { createEncryptedWorkspaceStorage } from "@/features/workspace/encrypted-local-storage";
import { createEncryptedRecordSession, openEncryptedRecordSession, type EncryptedRecordSession } from "@/features/workspace/encrypted-record-session";
import { migrateLegacyWorkspace, readLegacyMigrationSource, rotateEncryptedWorkspace } from "@/features/workspace/encrypted-transfer";
import { createEncryptedDocumentShare } from "@/features/workspace/encrypted-share";
import { migrateLegacyLocalWorkspaceData } from "@/features/workspace/encrypted-local-migration";
import {
  applyOptimisticRestoreState,
  applyOptimisticTrashState,
} from "@/features/workspace/trash-state";
import {
  applyOptimisticMove,
  applyOptimisticPinned,
} from "@/features/workspace/optimistic-doc-state";
import {
  discardPendingDocSave,
  releasePendingDocSaveBlock,
  shouldSkipDocSave,
  waitForPendingDocSavesToSettle,
} from "@/features/workspace/delete-sync";
import {
  createWorkspaceImageSync,
  type WorkspaceCommunityState,
  type WorkspaceImageSync,
} from "@/features/workspace/image-sync";
import { displayTitleOrFallback, normalizeDocTitleInput, titleInputValue } from "@/features/workspace/title-policy";
import { createBoardView, type BoardViewHandle } from "@/features/workspace/board-view";
import {
  appendMentionNotificationsWithCooldown,
  dismissLocalInboxNotification,
  extractMentionNotifications,
  loadLocalInboxState,
  markAllLocalInboxNotificationsRead,
  markLocalInboxNotificationRead,
  type LocalInboxState,
} from "@/features/workspace/local-inbox";
import {
  appendLocalHistoryEvent,
  isRevertableLocalHistoryEvent,
  listLocalHistoryEvents,
  type LocalHistoryEvent,
  type LocalHistoryOp,
  type LocalHistorySnapshot,
} from "@/features/workspace/local-history";
import { runHistoryRevertWithRetry } from "@/features/workspace/history-revert";
import { createChromeRuntimeStorage } from "@/features/workspace/local-runtime";
import {
  loadWorkspaceJoinedMembers,
  mergeWorkspacePeople,
  upsertWorkspaceJoinedMembers,
  type WorkspaceJoinedMember,
  type WorkspacePeopleEntry,
} from "@/features/workspace/member-directory";
import {
  enqueueOfflineMutation,
  loadOfflineMutations,
  removeOfflineMutation,
  type OfflineMutationPatch,
} from "@/features/workspace/offline-queue";
import {
  applyOfflineDeleteMutationsToDocs,
  enqueueOfflineDeleteMutation,
  loadOfflineDeleteMutations,
  removeOfflineDeleteMutation,
  type OfflineDeleteMutationKind,
} from "@/features/workspace/offline-delete-queue";
import {
  applyWorkspaceOperationJournal,
  type WorkspaceOperation,
  type WorkspaceOperationPatch,
} from "@/features/workspace/operation-journal";
import {
  applyWorkspaceMutationLog,
  enqueueStoredWorkspaceMutation,
  loadWorkspaceMutationLog,
  removeStoredWorkspaceMutation,
  replaceStoredWorkspaceMutationLogForWorkspace,
} from "@/features/workspace/mutation-log";
import {
  createDefaultBoardContent,
  createDefaultTableContent,
  normalizeStructuredDocumentContent,
  type BoardDocumentContent,
  type StructuredDocumentContent,
  type TableDocumentContent,
} from "@/features/workspace/structured-document";
import {
  clearOptimisticCreatePatch,
  promoteOptimisticCreateDoc,
  stageOptimisticCreatePatch,
} from "@/features/workspace/optimistic-create-patches";
import { createBackendDraftStore } from "@/features/workspace/backend-draft-store";
import {
  applyBackendDocDraft,
  draftIndicatesNewerLocalEdit,
  type BackendDocDraft,
} from "@/features/workspace/backend-doc-drafts";
import { mergeSyncValue, syncValuesEqual } from "@/features/workspace/three-way-merge";
import { compareDocumentOrder, orderKeyForInsertion, orderRankForInsertion } from "@/features/workspace/document-order";
import { createTableView, type TableViewHandle } from "@/features/workspace/table-view";
import { overlayDirtyCollaborativeDocs } from "@/features/collaboration/dirty-docs";
import {
  isMeaningfulPageEdit,
  planPageEditPersistence,
  shouldReplayUnboundPageEdit,
  shouldPersistCollaborativeMarkdown,
} from "@/features/collaboration/page-edit-persistence";
import { shouldResetCollaborativeLineage } from "@/features/collaboration/room-epoch";
import { isTransportUsable, safeSendCollaborativeUpdate } from "@/features/collaboration/transport-resilience";
import { createMarkdownCollaborator } from "@/features/collaboration/yjs-markdown";
import { createStructuredCollaborator } from "@/features/collaboration/yjs-structured";
import { replayMarkdownEdit } from "@/features/collaboration/yjs-vditor-binding";
import {
  hasNewerLocalEditGeneration,
  hasUnexpectedCollaborativeSaveResult,
  reconcileCollaborativeSave,
  resolveSaveMutationId,
} from "@/features/collaboration/save-race";
import { JUSTWORK_BACKEND_URL } from "@/shared/backend-config";
import {
  applyI18n,
  createTranslator,
  observePreferredLocaleChanges,
  resolvePreferredLocale,
  savePreferredLocale,
  SUPPORTED_LOCALES,
  type Locale,
  type Translator,
} from "@/shared/i18n";
import {
  STORAGE_KEYS,
  type WorkspaceDoc,
  type WorkspaceDocContent,
  type WorkspaceDocsState,
} from "@/shared/storage-keys";
import {
  getLocalStorageArea,
  getSessionStorageArea,
  getRuntimeUrl,
} from "@/shared/browser-platform";
import { showToast, type ToastVariant } from "@/shared/toast";
import { formatBackendOrUnknownError } from "@/shared/user-facing-error";

declare const __JUSTWORK_WEB_APP__: boolean;

const DRAG_TYPE = "application/x-justwork-doc-id";
const OPTIMISTIC_DOC_ID_PREFIX = "optimistic_";
// Realtime relay invalidations are the primary refresh path. This interval is
// only a recovery net for a missed relay message, so avoid full tree/quota/member
// reads every five seconds for every visible client.
const REMOTE_WORKSPACE_POLL_MS = 60_000;

const MAX_BACKEND_WORKSPACE_RECENTS = 12;

const WELCOME_DOC_ID = "welcome";
let i18n: Translator = createTranslator("en");
const t = (key: Parameters<Translator["t"]>[0], params?: Parameters<Translator["t"]>[1]): string =>
  i18n.t(key, params);

const LANGUAGE_LABELS: Record<Locale, string> = {
  en: "EN",
  "zh-CN": "中文",
};

function languageLabel(locale: Locale): string {
  return LANGUAGE_LABELS[locale] ?? locale;
}

function isOptimisticDocId(docId: string): boolean {
  return docId.startsWith(OPTIMISTIC_DOC_ID_PREFIX);
}

function createClientDocId(): string {
  return `doc_${crypto.randomUUID().replace(/-/g, "")}`;
}

function displayDocTitle(doc: WorkspaceDoc): string {
  if (doc.kind === "welcome") return t("doc.welcome");
  if (doc.id === ROOT_FOLDER_ID) return t("doc.root");
  if (doc.kind === "folder") return displayTitleOrFallback(doc.title, t("editor.untitledFolder"));
  if (doc.kind === "table") return displayTitleOrFallback(doc.title, t("editor.untitledTable"));
  if (doc.kind === "board") return displayTitleOrFallback(doc.title, t("editor.untitledBoard"));
  return displayTitleOrFallback(doc.title, t("editor.untitledDocument"));
}

function docKindLabel(doc: WorkspaceDoc): string {
  if (doc.kind === "table") return t("doc.table");
  if (doc.kind === "board") return t("doc.board");
  if (doc.kind === "folder") return t("doc.folder");
  return t("editor.pageTag");
}

function defaultTitleForKind(kind: BackendWorkspaceItemKind): string {
  if (kind === "table") return t("editor.untitledTable");
  if (kind === "board") return t("editor.untitledBoard");
  if (kind === "folder") return t("editor.untitledFolder");
  return t("editor.untitledPage");
}

/** 为旧项目生成 V1 接入说明，只提供公开的连接信息和只读初始化步骤。 */
function buildLegacyConnectAgentPrompt(workspaceId: string): string {
  return [
    "This JustWork workspace uses the legacy V1 Backend API.",
    `Backend URL: ${JUSTWORK_BACKEND_URL}`,
    `Skill URL: ${new URL("/agent/SKILL.md", JUSTWORK_BACKEND_URL)}`,
    `Workspace ID: ${workspaceId}`,
    "Use a terminal HTTP client to check GET /v1/health if the page reader cannot open the Skill URL.",
    `Discover the login mode with GET /v1/member-auth/${workspaceId}. For version 1 with active false, use only the workspace password. If active is true, follow the Skill to obtain a member session.`,
    `Read the directory with POST /v1/workspaces/${workspaceId}/tree and a JSON password field, then POST to the selected item's V1 endpoint to read its revision. Use private local input for credentials.`,
    "Check the revision before proposing an edit. If a request fails, report its HTTP status and any cf-mitigated or CF-Ray header.",
  ].join("\n");
}

/** V2 Agent 启动文本只包含地址和 ID，解锁交给经授权设备上的 CLI。 */
function buildConnectAgentPrompt(workspaceId: string): string {
  const backendUrl = JUSTWORK_BACKEND_URL;
  const skillUrl = new URL("/agent/SKILL.md", JUSTWORK_BACKEND_URL).toString();
  return [
    "Use the JustWork CLI on the device that will read or edit this encrypted workspace.",
    `Backend URL: ${backendUrl}`,
    `Skill URL: ${skillUrl}`,
    `Workspace ID: ${workspaceId}`,
    "Run `justwork remote device` and give its public device ID to the workspace owner.",
    `After approval, run \`justwork remote --backend ${backendUrl} tree ${workspaceId}\` to verify access.`,
    "Enter the password at the local CLI prompt. Read a document with `justwork remote get` and confirm before editing.",
    "If the API response includes cf-mitigated: challenge, record the URL, status and CF-Ray for the operator.",
  ].join("\n");
}

function displayDocIcon(doc: WorkspaceDoc): string {
  if (doc.kind === "folder") return "\uD83D\uDCC1";
  if (doc.kind === "table") return "\u25A6";
  if (doc.kind === "board") return "\u2630";
  return "\uD83D\uDCC4";
}

function buildLocalizedWelcomeMarkdown(state: WorkspaceDocsState): string {
  const recent = state.docs
    .filter((d) => d.kind !== "welcome" && d.id !== ROOT_FOLDER_ID && !d.inTrash)
    .sort((a, b) => b.lastVisitedAt.localeCompare(a.lastVisitedAt))
    .slice(0, 8);

  const recentLines = recent.length
    ? recent.map((d, idx) => `${idx + 1}. ${displayDocTitle(d)}`).join("\n")
    : t("doc.welcomeMarkdownRecentEmpty");

  return [
    `# ${t("doc.welcomeMarkdownTitle")}`,
    "",
    state.workspaceDescription,
    "",
    `## ${t("doc.welcomeMarkdownRecentHeading")}`,
    "",
    recentLines,
    "",
    `## ${t("doc.welcomeMarkdownOverviewHeading")}`,
    "",
    `- ${t("doc.welcomeMarkdownIntro1")}`,
    `- ${t("doc.welcomeMarkdownIntro2")}`,
  ].join("\n");
}

function formatWorkspaceTitle(title: string | undefined, unnamedLabel: string): string {
  const trimmed = title?.trim() ?? "";
  if (trimmed) return trimmed;
  return unnamedLabel;
}

type RecentWorkspaceEntry = {
  workspaceId: string;
  label: string;
  lastUsedAt: string;
};

function collaborativeMarkdownSnapshotKey(workspaceId: string, itemId: string): string {
  // v3 snapshots are accepted only after their durable server room epoch matches.
  return `${workspaceId}::crdt-v3::${itemId}`;
}

function encodeCollaborativeUpdate(update: Uint8Array): string {
  let binary = "";
  for (const byte of update) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeCollaborativeUpdate(encoded: string | null | undefined): Uint8Array {
  if (!encoded) return new Uint8Array();
  const binary = atob(encoded);
  const update = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    update[index] = binary.charCodeAt(index);
  }
  return update;
}

type WorkspaceNicknameMap = Record<string, string>;
type RememberedWorkspacePasswordMap = Record<string, string>;

function workspaceNicknameStorageKey(): string {
  return STORAGE_KEYS.BACKEND_WORKSPACE_NICKNAMES;
}

function workspaceNicknameMapKey(workspaceId: string, userId: string): string {
  return `${workspaceId}::${userId}`;
}

const localStorageArea = getLocalStorageArea() as unknown as chrome.storage.StorageArea;

async function loadWorkspaceNicknameMap(storage = localStorageArea): Promise<WorkspaceNicknameMap> {
  const raw = await storage.get(workspaceNicknameStorageKey());
  const value = raw[workspaceNicknameStorageKey()];
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const next: WorkspaceNicknameMap = {};
  for (const [workspaceId, nickname] of Object.entries(value as WorkspaceNicknameMap)) {
    if (typeof nickname === "string") next[workspaceId] = nickname;
  }
  return next;
}

async function getWorkspaceNickname(workspaceId: string, userId: string, storage = localStorageArea): Promise<string> {
  const map = await loadWorkspaceNicknameMap(storage);
  return map[workspaceNicknameMapKey(workspaceId, userId)]?.trim() ?? "";
}

async function setWorkspaceNickname(workspaceId: string, userId: string, nickname: string, storage = localStorageArea): Promise<void> {
  const map = await loadWorkspaceNicknameMap(storage);
  map[workspaceNicknameMapKey(workspaceId, userId)] = nickname.trim();
  await storage.set({ [workspaceNicknameStorageKey()]: map });
}

async function loadRememberedWorkspacePasswordMap(): Promise<RememberedWorkspacePasswordMap> {
  const raw = await localStorageArea.get(STORAGE_KEYS.BACKEND_WORKSPACE_PASSWORDS);
  const value = raw[STORAGE_KEYS.BACKEND_WORKSPACE_PASSWORDS];
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const next: RememberedWorkspacePasswordMap = {};
  for (const [workspaceId, password] of Object.entries(value as RememberedWorkspacePasswordMap)) {
    if (typeof password === "string") next[workspaceId] = password;
  }
  return next;
}

/** 成功开启 V2 后清理旧版曾在本机保存的密码。 */
async function removeRememberedWorkspacePassword(workspaceId: string): Promise<void> {
  const id = workspaceId.trim();
  if (!id) return;
  const map = await loadRememberedWorkspacePasswordMap();
  if (!(id in map)) return;
  delete map[id];
  await localStorageArea.set({ [STORAGE_KEYS.BACKEND_WORKSPACE_PASSWORDS]: map });
}

const WORKSPACE_SESSION_ID_KEY = "justwork.backend.workspaceSessionId.v1";

function getOrCreateWorkspaceSessionId(): string {
  const existing = sessionStorage.getItem(WORKSPACE_SESSION_ID_KEY);
  if (existing) return existing;
  const next = crypto.randomUUID();
  sessionStorage.setItem(WORKSPACE_SESSION_ID_KEY, next);
  return next;
}

async function loadRecentWorkspaceEntries(): Promise<RecentWorkspaceEntry[]> {
  const raw = await localStorageArea.get(STORAGE_KEYS.BACKEND_WORKSPACE_RECENTS);
  const v = raw[STORAGE_KEYS.BACKEND_WORKSPACE_RECENTS];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is RecentWorkspaceEntry => {
    if (!x || typeof x !== "object") return false;
    const e = x as RecentWorkspaceEntry;
    return typeof e.workspaceId === "string" && typeof e.label === "string";
  });
}

async function saveRecentWorkspaceEntries(list: RecentWorkspaceEntry[]): Promise<void> {
  await localStorageArea.set({ [STORAGE_KEYS.BACKEND_WORKSPACE_RECENTS]: list });
}

/** 最近列表需要在解锁前读取。只在本机保存已解锁的名称，兼容曾把 ID 写进名称的记录。 */
function recentWorkspaceName(workspaceId: string, label: string | undefined): string {
  const name = label?.trim() ?? "";
  return name === workspaceId ? "" : name;
}

async function touchRecentWorkspaceEntry(workspaceId: string, label: string | undefined): Promise<void> {
  const now = new Date().toISOString();
  let list = await loadRecentWorkspaceEntries();
  list = list.filter((e) => e.workspaceId !== workspaceId);
  list.unshift({
    workspaceId,
    label: recentWorkspaceName(workspaceId, label),
    lastUsedAt: now,
  });
  list = list.slice(0, MAX_BACKEND_WORKSPACE_RECENTS);
  await saveRecentWorkspaceEntries(list);
}

async function removeRecentWorkspaceEntry(workspaceId: string): Promise<void> {
  const list = (await loadRecentWorkspaceEntries()).filter((e) => e.workspaceId !== workspaceId);
  await saveRecentWorkspaceEntries(list);
}

function debounce<T extends (...args: unknown[]) => void>(fn: T, ms: number): T {
  let t: ReturnType<typeof setTimeout> | undefined;
  return ((...args: Parameters<T>) => {
    if (t !== undefined) clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  }) as T;
}

function buildDepthMap(docs: WorkspaceDoc[]): Map<string, number> {
  const map = new Map<string, number>();
  const byId = new Map(docs.map((d) => [d.id, d]));
  const depthOf = (id: string): number => {
    if (map.has(id)) return map.get(id)!;
    let depth = 0;
    let cur = byId.get(id);
    while (cur?.parentId) {
      depth += 1;
      cur = byId.get(cur.parentId);
      if (!cur) break;
    }
    map.set(id, Math.min(depth, 6));
    return map.get(id)!;
  };
  docs.forEach((d) => depthOf(d.id));
  return map;
}

function flattenTree(docs: WorkspaceDoc[], rootId: string, collapsedFolderIds: Set<string> = new Set()): WorkspaceDoc[] {
  const byParent = new Map<string, WorkspaceDoc[]>();
  docs.forEach((d) => {
    const key = d.parentId ?? "";
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key)!.push(d);
  });
  for (const siblings of byParent.values()) siblings.sort(compareDocumentOrder);

  const out: WorkspaceDoc[] = [];
  const seen = new Set<string>();
  const pushUnique = (doc: WorkspaceDoc): void => {
    if (seen.has(doc.id)) return;
    seen.add(doc.id);
    out.push(doc);
  };
  const visit = (id: string) => {
    const cur = docs.find((d) => d.id === id);
    if (!cur) return;
    pushUnique(cur);
    if (cur.kind === "folder" && collapsedFolderIds.has(cur.id)) return;
    (byParent.get(id) || []).forEach((child) => {
      visit(child.id);
    });
  };
  visit(rootId);
  // Include top-level docs (parentId null), such as Welcome or manually moved items.
  (byParent.get("") || []).forEach((doc) => {
    if (doc.id === rootId) return;
    visit(doc.id);
  });
  return out;
}

function saveStatus(el: HTMLElement, text: string): void {
  el.textContent = text;
}

function setSidebarActionLabel(btn: HTMLButtonElement, label: string): void {
  const textEl = btn.querySelector("span:last-child");
  if (textEl) {
    textEl.textContent = label;
    return;
  }
  btn.textContent = label;
}

function formatBytesCompact(bytes: number): string {
  const safe = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  const mb = safe / (1024 * 1024);
  if (mb >= 10) return `${Math.round(mb)} MB`;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = safe / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

function notifyError(err: unknown): void {
  showToast({
    message: formatBackendOrUnknownError(err),
    variant: "error",
    durationMs: 5600,
  });
}

function setHealthStatus(el: HTMLElement, status: "checking" | "online" | "offline" | "error", text: string): void {
  el.dataset.status = status;
  el.textContent = text;
}

function isOfflineError(error: unknown): boolean {
  return !(error instanceof BackendApiError) || error.status === 0;
}

function shouldQueueAsOfflinePending(error: unknown): boolean {
  if (isOfflineError(error)) return true;
  if (!(error instanceof BackendApiError)) return true;
  // Treat transient backend failures as offline-like to avoid data loss.
  return error.status >= 500 || error.status === 408 || error.status === 429;
}

function mutationId(): string {
  return `offline_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function formatHistoryTime(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(locale);
}

function historyEventTitle(op: string, translate: Translator["t"]): string {
  switch (op) {
    case "workspace.item.set":
      return translate("history.modify");
    case "workspace.item.create":
      return translate("history.create");
    case "workspace.item.move":
      return translate("history.move");
    case "workspace.item.pin":
      return translate("history.pin");
    case "workspace.item.trash":
      return translate("history.trash");
    case "workspace.item.restore":
      return translate("history.restore");
    case "workspace.item.hard_delete":
      return translate("history.hardDelete");
    case "workspace.settings":
      return translate("history.workspaceSettings");
    case "workspace.member.profile":
      return translate("history.memberProfile");
    case "workspace.member.join":
      return translate("history.memberJoined");
    case "workspace.security.password":
      return translate("history.passwordChange");
    case "doc.patch":
      return translate("history.patch");
    case "history.revert":
      return translate("history.revert");
    default:
      return op;
  }
}

function docSnapshotFromDoc(
  doc: Pick<WorkspaceDoc, "title" | "markdown" | "content" | "pinned" | "inTrash" | "parentId" | "orderKey" | "orderRank">,
): LocalHistorySnapshot {
  return {
    title: doc.title,
    markdown: doc.markdown,
    content: doc.content ?? null,
    pinned: doc.pinned,
    inTrash: doc.inTrash,
    parentId: doc.parentId,
    orderKey: doc.orderKey,
    orderRank: doc.orderRank,
  };
}

export async function startBackendWorkbench(): Promise<void> {
  const locale = await resolvePreferredLocale();
  i18n = createTranslator(locale);
  applyI18n(document, i18n);

  const editorRoot = document.getElementById("editor-root") as HTMLElement | null;
  const titleInput = document.getElementById("doc-title-input") as HTMLInputElement | null;
  const pinnedList = document.getElementById("pinned-list") as HTMLUListElement | null;
  const docTree = document.getElementById("doc-tree") as HTMLUListElement | null;
  const trashList = document.getElementById("trash-list") as HTMLUListElement | null;
  const pageKindTag = document.getElementById("page-kind-tag") as HTMLElement | null;
  const newFileBtn = document.getElementById("new-file-btn") as HTMLButtonElement | null;
  const newTableBtn = document.getElementById("new-table-btn") as HTMLButtonElement | null;
  const newBoardBtn = document.getElementById("new-board-btn") as HTMLButtonElement | null;
  const newFolderBtn = document.getElementById("new-folder-btn") as HTMLButtonElement | null;
  const pinBtn = document.getElementById("pin-btn") as HTMLButtonElement | null;
  const shareBtn = document.getElementById("share-btn") as HTMLButtonElement | null;
  const deleteBtn = document.getElementById("delete-btn") as HTMLButtonElement | null;
  const searchInput = document.getElementById("search-input") as HTMLInputElement | null;
  const saveStatusEl = document.getElementById("save-status") as HTMLElement | null;
  const topbarQuota = document.getElementById("topbar-quota") as HTMLElement | null;
  const topbarQuotaFill = document.getElementById("topbar-quota-fill") as HTMLElement | null;
  const topbarQuotaText = document.getElementById("topbar-quota-text") as HTMLElement | null;
  const languageSwitcher = document.getElementById("language-switcher") as HTMLDivElement | null;
  const languageSwitcherBtn = document.getElementById("language-switcher-btn") as HTMLButtonElement | null;
  const languageSwitcherLabel = document.getElementById("language-switcher-label") as HTMLElement | null;
  const languageSwitcherMenu = document.getElementById("language-switcher-menu") as HTMLDivElement | null;
  const backendHealthStatus = document.getElementById("backend-health-status") as HTMLElement | null;
  const shell = document.querySelector(".workspace-shell") as HTMLElement | null;
  const gate = document.getElementById("workspace-gate") as HTMLElement | null;
  const setupPanel = document.getElementById("workspace-setup-panel") as HTMLElement | null;
  const unlockPanel = document.getElementById("workspace-unlock-panel") as HTMLElement | null;
  const setupPasswordInput = document.getElementById("setup-password-input") as HTMLInputElement | null;
  const unlockPasswordInput = document.getElementById("unlock-password-input") as HTMLInputElement | null;
  const setupWorkspaceBtn = document.getElementById("setup-workspace-btn") as HTMLButtonElement | null;
  const loginWorkspaceBtn = document.getElementById("login-workspace-btn") as HTMLButtonElement | null;
  const unlockWorkspaceBtn = document.getElementById("unlock-workspace-btn") as HTMLButtonElement | null;
  const createWorkspaceBtn = document.getElementById("create-workspace-btn") as HTMLButtonElement | null;
  const createPaidWorkspaceBtn = document.getElementById("create-paid-workspace-btn") as HTMLButtonElement | null;
  const resumePaidWorkspaceBtn = document.getElementById("resume-paid-workspace-btn") as HTMLButtonElement | null;
  const pendingCheckoutLink = document.getElementById("pending-workspace-checkout-link") as HTMLAnchorElement | null;
  const lockWorkspaceBtn = document.getElementById("lock-workspace-btn") as HTMLButtonElement | null;
  const gateError = document.getElementById("workspace-gate-error") as HTMLElement | null;
  const backendTitleSetup = document.getElementById("backend-title-setup-input") as HTMLInputElement | null;
  const backendWorkspaceIdInput = document.getElementById("backend-workspace-id-input") as HTMLInputElement | null;
  const workspacePlanFreeInput = document.getElementById("workspace-plan-free") as HTMLInputElement | null;
  const workspacePlanPaidInput = document.getElementById("workspace-plan-paid") as HTMLInputElement | null;
  const workspacePlanPaidCard = document.getElementById("workspace-plan-paid-card") as HTMLElement | null;
  const workspacePlanPaidPrice = document.getElementById("workspace-plan-paid-price") as HTMLElement | null;
  const paidWorkspaceExtras = document.getElementById("paid-workspace-extras") as HTMLElement | null;
  const paidWorkspaceDatabaseUrl = document.getElementById("paid-workspace-database-url") as HTMLInputElement | null;
  const paidWorkspaceDatabaseHint = document.getElementById("paid-workspace-database-hint") as HTMLElement | null;
  const workspaceInfoDrawerRoot = document.getElementById("workspace-info-drawer-root") as HTMLElement | null;
  const historyDrawerRoot = document.getElementById("history-drawer-root") as HTMLElement | null;
  const historyDrawerBackdrop = document.getElementById("history-drawer-backdrop") as HTMLElement | null;
  const historyDrawerCloseBtn = document.getElementById("history-drawer-close-btn") as HTMLButtonElement | null;
  const historyDrawerOpenBtn = document.getElementById("history-drawer-open-btn") as HTMLButtonElement | null;
  const historyList = document.getElementById("history-list") as HTMLUListElement | null;
  const historyRefreshBtn = document.getElementById("history-refresh-btn") as HTMLButtonElement | null;
  const historyDetailDrawerRoot = document.getElementById("history-detail-drawer-root") as HTMLElement | null;
  const historyDetailDrawerBackdrop = document.getElementById("history-detail-drawer-backdrop") as HTMLElement | null;
  const historyDetailDrawerCloseBtn = document.getElementById("history-detail-drawer-close-btn") as HTMLButtonElement | null;
  const historyDetailTitle = document.getElementById("history-detail-title") as HTMLElement | null;
  const historyDetailOperation = document.getElementById("history-detail-operation") as HTMLElement | null;
  const historyDetailTime = document.getElementById("history-detail-time") as HTMLElement | null;
  const historyDetailActor = document.getElementById("history-detail-actor") as HTMLElement | null;
  const historyDetailTarget = document.getElementById("history-detail-target") as HTMLElement | null;
  const historyDetailEventId = document.getElementById("history-detail-event-id") as HTMLElement | null;
  const historyDetailMutationRow = document.getElementById("history-detail-mutation-row") as HTMLElement | null;
  const historyDetailMutationId = document.getElementById("history-detail-mutation-id") as HTMLElement | null;
  const historyDetailDiff = document.getElementById("history-detail-diff") as HTMLElement | null;
  const historyDetailBefore = document.getElementById("history-detail-before") as HTMLElement | null;
  const historyDetailAfter = document.getElementById("history-detail-after") as HTMLElement | null;
  const workspaceInfoDrawerBackdrop = document.getElementById("workspace-info-drawer-backdrop") as HTMLElement | null;
  const workspaceInfoDrawerCloseBtn = document.getElementById("workspace-info-drawer-close-btn") as HTMLButtonElement | null;
  const workspaceInfoDrawerOpenBtn = document.getElementById("workspace-info-drawer-open-btn") as HTMLButtonElement | null;
  const workspaceMessageDrawerRoot = document.getElementById("workspace-message-drawer-root") as HTMLElement | null;
  const workspaceMessageDrawerBackdrop = document.getElementById("workspace-message-drawer-backdrop") as HTMLElement | null;
  const workspaceMessageDrawer = document.getElementById("workspace-message-drawer") as HTMLElement | null;
  const workspaceMessageDrawerOpenBtn = document.getElementById("workspace-message-drawer-open-btn") as HTMLButtonElement | null;
  const workspaceMessageUnreadBadge = document.getElementById("workspace-message-unread-badge") as HTMLElement | null;
  const workspaceMessageDrawerCloseBtn = document.getElementById("workspace-message-drawer-close-btn") as HTMLButtonElement | null;
  const workspaceMessageMarkReadBtn = document.getElementById("workspace-message-mark-read-btn") as HTMLButtonElement | null;
  const workspaceMessageDrawerCount = document.getElementById("workspace-message-drawer-count") as HTMLElement | null;
  const workspaceMessageMembers = document.getElementById("workspace-message-members") as HTMLElement | null;
  const workspaceMessageLog = document.getElementById("workspace-message-log") as HTMLElement | null;
  const workspacePeopleCount = document.getElementById("workspace-people-count") as HTMLElement | null;
  const workspacePeopleList = document.getElementById("workspace-people-list") as HTMLElement | null;
  const workspacePeopleToggle = document.getElementById("workspace-people-toggle") as HTMLButtonElement | null;
  const pinnedToggle = document.getElementById("pinned-toggle") as HTMLButtonElement | null;
  const pagesToggle = document.getElementById("pages-toggle") as HTMLButtonElement | null;
  const trashToggle = document.getElementById("trash-toggle") as HTMLButtonElement | null;
  const connectAgentBtn = document.getElementById("connect-agent-btn") as HTMLButtonElement | null;
  const connectAgentDialogRoot = document.getElementById("connect-agent-dialog-root") as HTMLElement | null;
  const connectAgentDialogBackdrop = document.getElementById("connect-agent-dialog-backdrop") as HTMLElement | null;
  const connectAgentDialogCloseBtn = document.getElementById("connect-agent-dialog-close-btn") as HTMLButtonElement | null;
  const connectAgentPromptText = document.getElementById("connect-agent-prompt-text") as HTMLTextAreaElement | null;
  const connectAgentCopyBtn = document.getElementById("connect-agent-copy-btn") as HTMLButtonElement | null;
  const connectAgentDownloadSkillLink = document.getElementById("connect-agent-download-skill-link") as HTMLAnchorElement | null;
  const connectAgentBackendSkillLink = document.getElementById("connect-agent-backend-skill-link") as HTMLAnchorElement | null;
  const workspaceNicknamePromptRoot = document.getElementById("workspace-nickname-prompt-root") as HTMLElement | null;
  const workspaceNicknamePromptBackdrop = document.getElementById("workspace-nickname-prompt-backdrop") as HTMLElement | null;
  const workspaceNicknamePrompt = document.getElementById("workspace-nickname-prompt") as HTMLElement | null;
  const workspaceNicknamePromptInput = document.getElementById("workspace-nickname-prompt-input") as HTMLInputElement | null;
  const workspaceNicknamePromptSaveBtn = document.getElementById("workspace-nickname-prompt-save-btn") as HTMLButtonElement | null;
  const workspaceInfoIdEl = document.getElementById("workspace-info-id") as HTMLElement | null;
  const workspaceInfoCopyIdBtn = document.getElementById("workspace-info-copy-id-btn") as HTMLButtonElement | null;
  const workspaceInfoUserIdEl = document.getElementById("workspace-info-user-id") as HTMLElement | null;
  const workspaceInfoCopyUserIdBtn = document.getElementById("workspace-info-copy-user-id-btn") as HTMLButtonElement | null;
  const workspaceInfoNicknameInput = document.getElementById("workspace-info-nickname-input") as HTMLInputElement | null;
  const workspaceInfoSaveNicknameBtn = document.getElementById("workspace-info-save-nickname-btn") as HTMLButtonElement | null;
  const workspaceInfoProfileStatus = document.getElementById("workspace-info-profile-status") as HTMLElement | null;
  const workspaceInfoWorkspaceNameInput = document.getElementById("workspace-info-workspace-name-input") as HTMLInputElement | null;
  const workspaceInfoSaveWorkspaceNameBtn = document.getElementById("workspace-info-save-workspace-name-btn") as HTMLButtonElement | null;
  const workspaceInfoWorkspaceNameStatus = document.getElementById("workspace-info-workspace-name-status") as HTMLElement | null;
  const workspaceInfoPasswordSection = document.getElementById("workspace-info-password-section") as HTMLElement | null;
  const workspaceInfoNewPasswordInput = document.getElementById("workspace-info-new-password-input") as HTMLInputElement | null;
  const workspaceInfoConfirmPasswordInput = document.getElementById("workspace-info-confirm-password-input") as HTMLInputElement | null;
  const workspaceInfoChangePasswordBtn = document.getElementById("workspace-info-change-password-btn") as HTMLButtonElement | null;
  const workspaceInfoPasswordStatus = document.getElementById("workspace-info-password-status") as HTMLElement | null;
  const gateRecentSection = document.getElementById("gate-recent-section") as HTMLElement | null;
  const gateRecentBody = document.getElementById("gate-recent-body") as HTMLElement | null;
  const gateRecentList = document.getElementById("gate-recent-workspaces-list") as HTMLUListElement | null;
  const gateRecentEmpty = document.getElementById("gate-recent-empty") as HTMLElement | null;
  const gateRecentToggle = document.getElementById("gate-recent-toggle") as HTMLButtonElement | null;

  if (
    !editorRoot ||
    !titleInput ||
    !pinnedList ||
    !docTree ||
    !trashList ||
    !pageKindTag ||
    !newFileBtn ||
    !newTableBtn ||
    !newBoardBtn ||
    !newFolderBtn ||
    !pinBtn ||
    !shareBtn ||
    !deleteBtn ||
    !searchInput ||
    !saveStatusEl ||
    !topbarQuota ||
    !topbarQuotaFill ||
    !topbarQuotaText ||
    !languageSwitcher ||
    !languageSwitcherBtn ||
    !languageSwitcherLabel ||
    !languageSwitcherMenu ||
    !backendHealthStatus ||
    !shell ||
    !gate ||
    !setupPanel ||
    !unlockPanel ||
    !setupPasswordInput ||
    !unlockPasswordInput ||
    !setupWorkspaceBtn ||
    !loginWorkspaceBtn ||
    !unlockWorkspaceBtn ||
    !createWorkspaceBtn ||
    !lockWorkspaceBtn ||
    !gateError ||
    !workspacePlanFreeInput ||
    !workspacePlanPaidInput ||
    !workspacePlanPaidCard ||
    !workspacePlanPaidPrice ||
    !paidWorkspaceExtras ||
    !paidWorkspaceDatabaseUrl ||
    !paidWorkspaceDatabaseHint ||
    !workspaceInfoDrawerRoot ||
    !historyDrawerRoot ||
    !historyDrawerBackdrop ||
    !historyDrawerCloseBtn ||
    !historyDrawerOpenBtn ||
    !historyList ||
    !historyRefreshBtn ||
    !historyDetailDrawerRoot ||
    !historyDetailDrawerBackdrop ||
    !historyDetailDrawerCloseBtn ||
    !historyDetailTitle ||
    !historyDetailOperation ||
    !historyDetailTime ||
    !historyDetailActor ||
    !historyDetailTarget ||
    !historyDetailEventId ||
    !historyDetailMutationRow ||
    !historyDetailMutationId ||
    !historyDetailDiff ||
    !historyDetailBefore ||
    !historyDetailAfter ||
    !workspaceInfoDrawerBackdrop ||
    !workspaceInfoDrawerCloseBtn ||
    !workspaceInfoDrawerOpenBtn ||
    !workspaceMessageDrawerRoot ||
    !workspaceMessageDrawerBackdrop ||
    !workspaceMessageDrawer ||
    !workspaceMessageDrawerOpenBtn ||
    !workspaceMessageUnreadBadge ||
    !workspaceMessageDrawerCloseBtn ||
    !workspaceMessageDrawerCount ||
    !workspaceMessageMembers ||
    !workspaceMessageLog ||
    !workspacePeopleCount ||
    !workspacePeopleList ||
    !workspacePeopleToggle ||
    !pinnedToggle ||
    !pagesToggle ||
    !trashToggle ||
    !connectAgentBtn ||
    !connectAgentDialogRoot ||
    !connectAgentDialogBackdrop ||
    !connectAgentDialogCloseBtn ||
    !connectAgentPromptText ||
    !connectAgentCopyBtn ||
    !connectAgentDownloadSkillLink ||
    !connectAgentBackendSkillLink ||
    !workspaceNicknamePromptRoot ||
    !workspaceNicknamePromptBackdrop ||
    !workspaceNicknamePrompt ||
    !workspaceNicknamePromptInput ||
    !workspaceNicknamePromptSaveBtn ||
    !workspaceInfoIdEl ||
    !workspaceInfoCopyIdBtn ||
    !workspaceInfoUserIdEl ||
    !workspaceInfoCopyUserIdBtn ||
    !workspaceInfoNicknameInput ||
    !workspaceInfoSaveNicknameBtn ||
    !workspaceInfoProfileStatus ||
    !workspaceInfoWorkspaceNameInput ||
    !workspaceInfoSaveWorkspaceNameBtn ||
    !workspaceInfoWorkspaceNameStatus ||
    !workspaceInfoPasswordSection ||
    !workspaceInfoNewPasswordInput ||
    !workspaceInfoConfirmPasswordInput ||
    !workspaceInfoChangePasswordBtn ||
    !workspaceInfoPasswordStatus ||
    !gateRecentSection ||
    !gateRecentBody ||
    !gateRecentList ||
    !gateRecentEmpty ||
    !gateRecentToggle
  ) {
    console.error("workbench element missing");
    return;
  }

  let isLanguageSwitcherOpen = false;
  let handleLocaleChanged: ((nextLocale: Locale) => void) | undefined;
  const getLanguageSwitcherOptions = (): HTMLButtonElement[] =>
    Array.from(languageSwitcherMenu.querySelectorAll<HTMLButtonElement>(".language-switcher-option"));
  const focusLanguageOption = (index: number): void => {
    const options = getLanguageSwitcherOptions();
    if (options.length === 0) return;
    const nextIndex = ((index % options.length) + options.length) % options.length;
    options[nextIndex]?.focus();
  };
  const closeLanguageSwitcher = (restoreFocus = false): void => {
    isLanguageSwitcherOpen = false;
    renderLanguageSwitcher();
    if (restoreFocus) languageSwitcherBtn.focus();
  };
  const renderLanguageSwitcher = (): void => {
    languageSwitcherLabel.textContent = languageLabel(i18n.locale);
    languageSwitcherBtn.setAttribute("aria-expanded", isLanguageSwitcherOpen ? "true" : "false");
    languageSwitcherMenu.hidden = !isLanguageSwitcherOpen;
    languageSwitcherMenu.replaceChildren();
    for (const locale of SUPPORTED_LOCALES) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "language-switcher-option";
      option.dataset.locale = locale;
      option.setAttribute("role", "menuitemradio");
      option.setAttribute("aria-checked", i18n.locale === locale ? "true" : "false");
      option.classList.toggle("is-active", i18n.locale === locale);
      option.textContent = languageLabel(locale);
      option.addEventListener("click", () => {
        void applyLocale(locale);
      });
      languageSwitcherMenu.appendChild(option);
    }
  };
  renderLanguageSwitcher();
  const applyLocale = async (nextLocale: Locale): Promise<void> => {
    closeLanguageSwitcher();
    if (i18n.locale === nextLocale) return;
    await savePreferredLocale(nextLocale);
    handleLocaleChanged?.(nextLocale);
  };
  const selectedLocaleIndex = (): number =>
    Math.max(
      0,
      SUPPORTED_LOCALES.findIndex((locale) => locale === i18n.locale),
    );
  languageSwitcherBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    isLanguageSwitcherOpen = !isLanguageSwitcherOpen;
    renderLanguageSwitcher();
    if (isLanguageSwitcherOpen) {
      focusLanguageOption(selectedLocaleIndex());
    }
  });
  languageSwitcherBtn.addEventListener("keydown", (event) => {
    if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!isLanguageSwitcherOpen) {
      isLanguageSwitcherOpen = true;
      renderLanguageSwitcher();
    }
    focusLanguageOption(event.key === "ArrowUp" ? selectedLocaleIndex() - 1 : selectedLocaleIndex());
  });
  languageSwitcherMenu.addEventListener("click", (event) => {
    event.stopPropagation();
  });
  languageSwitcherMenu.addEventListener("keydown", (event) => {
    const options = getLanguageSwitcherOptions();
    const activeIndex = options.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      closeLanguageSwitcher(true);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      let nextIndex = activeIndex;
      if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = options.length - 1;
      else nextIndex = activeIndex + (event.key === "ArrowDown" ? 1 : -1);
      focusLanguageOption(nextIndex);
    }
  });
  document.addEventListener("click", (event) => {
    const target = event.target as Node | null;
    if (!target || !languageSwitcher.contains(target)) closeLanguageSwitcher();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isLanguageSwitcherOpen) closeLanguageSwitcher(true);
  });

  const runtimeStorage = createChromeRuntimeStorage();
  const rememberedMembers = createRememberedMemberStore(runtimeStorage);
  const useOtherMember = document.getElementById("gate-use-other-member") as HTMLInputElement;
  const deviceIdentity = await loadOrCreateLocalIdentity(runtimeStorage);
  setupIdentityRecovery(runtimeStorage, deviceIdentity, t);
  let identity = deviceIdentity;
  let memberSession: { token?: string; loginProof: string; nickname?: string; newIdentity?: boolean } | undefined;
  const getMemberSession = () => memberSession?.token;
  const clientFor = (signingIdentity: typeof identity) => createBackendClient({
    baseUrl: JUSTWORK_BACKEND_URL, signingIdentity, getMemberSession,
  });
  let backendClient = clientFor(identity);
  /** 本地仅保存密封身份包，存储索引不能直接作为登录证明。 */
  const memberBackupKey = async (workspaceId: string, proof: string) =>
    `justwork.member-sealed:${workspaceId}:${await sha256HexOfUtf8(proof)}`;

  /** 优先使用本机身份，服务端始终重新校验。只在凭据已撤销或失效时回到手动流程。 */
  async function signInWorkspaceMember<T extends { member: { userId: string } }>(
    workspaceId: string,
    seen: boolean,
    useOther: boolean,
    login: (code: string) => Promise<T>,
    register?: (nickname: string) => Promise<T & { code: string }>,
  ): Promise<(T & { code: string; issued?: boolean }) | undefined> {
    let fallbackError = "";
    const saved = useOther ? [] : await rememberedMembers.list(workspaceId).catch(() => []);
    if (saved.length > 0) {
      let selected: number | "other" | undefined = 0;
      if (saved.length > 1) {
        const nicknames = await loadWorkspaceNicknameMap();
        selected = await chooseRememberedMember(
          document.getElementById("member-chooser-dialog") as HTMLDialogElement,
          saved.map((entry) => nicknames[workspaceNicknameMapKey(workspaceId, entry.id)]?.trim()
            || entry.nickname || t("member.unnamed")),
        );
      }
      if (selected === undefined) return undefined;
      if (selected !== "other") {
        const entry = saved[selected]!;
        const code = await rememberedMembers.recall(workspaceId, entry).catch(() => undefined);
        if (code) {
          try {
            const result = await login(code);
            if (result.member.userId !== entry.id) throw new Error(t("member.loginFailed"));
            return { ...result, code };
          } catch (error) {
            if (!(error instanceof BackendApiError) || error.status !== 403 || error.message !== "invalid member code") throw error;
          }
        }
        // 只移除尝试过的本机凭据。其他成员身份不受影响，也不会自动切换。
        await rememberedMembers.forget(workspaceId, entry).catch(() => undefined);
        fallbackError = t("member.rememberedUnavailable");
      }
    }
    return promptWorkspaceMember(
      document.getElementById("member-login-dialog") as HTMLDialogElement, Boolean(register && !seen), t,
      async (input) => {
        if ("code" in input) return { ...await login(input.code), code: input.code };
        if (!register) throw new Error(t("member.offlineRegister"));
        return { ...await register(input.name), issued: true };
      },
      fallbackError,
    );
  }

  /** 工作区密码通过后，在独立表单恢复成员密钥或以当前密码创建新身份。 */
  const enterWorkspaceMember = async (
    workspaceId: string, password: string, created?: EncryptedRecordSession, useOther = false,
  ): Promise<"unsupported" | "cancelled" | "member"> => {
    const info = await backendClient.memberAuthInfo(workspaceId).catch((error: unknown) => {
      if (error instanceof BackendApiError && [404, 422].includes(error.status)) return undefined;
      if (error instanceof TypeError) return "offline" as const;
      throw error;
    });
    if (!info) return "unsupported";
    const seenKey = `justwork.member-enrolled:${workspaceId}`;
    const seen = (await localStorageArea.get(seenKey))[seenKey] === true;
    if (info === "offline") {
      if (!seen) return "unsupported"; // 兼容已经缓存但尚未启用成员身份的旧工作区。
      const cached = await signInWorkspaceMember(workspaceId, seen, useOther, async (code) => {
        const { loginProof, identitySecret } = await memberCodeKeys(workspaceId, code);
        const key = await memberBackupKey(workspaceId, loginProof);
        const box = (await localStorageArea.get(key))[key];
        if (typeof box !== "string") throw new Error(t("member.loginFailed"));
        const member = await unpackMemberIdentity(box, identitySecret);
        const records = await openEncryptedRecordSession(clientFor(member).encrypted, workspaceId, password, member.userId);
        return { member, loginProof, cipher: records.cipher };
      });
      if (!cached) return "cancelled";
      identity = cached.member;
      backendClient = clientFor(identity);
      memberSession = { loginProof: cached.loginProof };
      await rememberedMembers.remember(workspaceId, identity.userId, cached.member.registrationName ?? "", cached.code).catch(() => undefined);
      const offlineSession = memberSession;
      const resume = () => {
        if (memberSession !== offlineSession) {
          window.removeEventListener("online", resume);
          return;
        }
        void renewMemberAfterRotation(workspaceId, cached.cipher).then(() => {
          window.removeEventListener("online", resume);
        }).catch(notifyError);
      };
      window.addEventListener("online", resume);
      return "member";
    }
    let joinProof: string | undefined;
    if (info.version === 1) {
      await backendClient.checkMemberWorkspacePassword(workspaceId, password);
    } else if (info.envelope) {
      joinProof = await (await unlockWorkspaceCipher(workspaceId, password, info.envelope)).memberJoinProof();
    } else {
      if (info.owner_id !== deviceIdentity.userId) throw new Error(t("member.finishSetup"));
      const records = created ?? await openEncryptedRecordSession(backendClient.encrypted, workspaceId, password);
      joinProof = await records.cipher.memberJoinProof();
    }
    const proof = info.version === 1 ? { password } : { join_proof: joinProof };
    const enrolled = await signInWorkspaceMember(workspaceId, seen, useOther,
      async (code) => {
        const { loginProof, identitySecret } = await memberCodeKeys(workspaceId, code);
        const result = await backendClient.loginMember(workspaceId, { ...proof, login_proof: loginProof });
        const member = await unpackMemberIdentity(result.identity_box, identitySecret);
        if (member.userId !== result.member_id) throw new Error(t("member.loginFailed"));
        return { member, token: result.session, loginProof, nickname: member.registrationName, identityBox: result.identity_box };
      },
      async (nickname) => {
        // 首次登记沿用创建者身份，其他新身份使用独立密钥。
        const member = !info.active && !seen ? deviceIdentity : {
          ...await generateIdentity(), createdAt: new Date().toISOString(),
        };
        const code = newMemberCode();
        const { loginProof, identityBox } = await packMemberIdentity(workspaceId, member, code, nickname);
        const result = await clientFor(member).registerMember(workspaceId, {
          ...proof, login_proof: loginProof, identity_box: identityBox,
        });
        return { member, token: result.session, loginProof, identityBox, nickname, code };
      },
    );
    if (!enrolled) return "cancelled";
    identity = enrolled.member;
    backendClient = clientFor(identity);
    memberSession = { token: enrolled.token, loginProof: enrolled.loginProof, nickname: enrolled.nickname, newIdentity: enrolled.issued };
    if (enrolled.issued) await showIssuedMemberCode(document.getElementById("member-code-dialog") as HTMLDialogElement, enrolled.code);
    await localStorageArea.set({
      [seenKey]: true, [await memberBackupKey(workspaceId, enrolled.loginProof)]: enrolled.identityBox,
    });
    await rememberedMembers.remember(workspaceId, identity.userId, enrolled.nickname ?? "", enrolled.code).catch(() => undefined);
    return "member";
  };

  /** V2 换密后以相同成员码和新密钥证明续签，以便转存本设备的加密草稿。 */
  const renewMemberAfterRotation = async (workspaceId: string, cipher: WorkspaceCipher): Promise<void> => {
    const session = memberSession;
    if (!session) return;
    const memberId = identity.userId;
    const response = await backendClient.loginMember(workspaceId, {
      login_proof: session.loginProof, join_proof: await cipher.memberJoinProof(),
    });
    if (response.member_id !== memberId) throw new Error(t("member.loginFailed"));
    if (memberSession === session) session.token = response.session;
  };
  // 锁屏上只显示公开设备 ID，用于在输入工作区密码之前申请授权。
  const gateDeviceId = document.getElementById("gate-encrypted-device-id");
  if (gateDeviceId) gateDeviceId.textContent = identity.userId;
  document.getElementById("gate-copy-encrypted-device-id")?.addEventListener("click", () => {
    void navigator.clipboard.writeText(identity.userId).catch(() => undefined);
  });
  // 官网入口只预选付费创建。结账仍需用户填写资料并主动点击。
  const openPaidSetup = __JUSTWORK_WEB_APP__ && new URLSearchParams(window.location.search).get("plan") === "paid";
  type PendingWorkspaceCheckout = {
    sessionId: string;
    checkoutUrl: string;
    workspaceId: string;
    requiresDatabaseUrl: boolean;
  };
  const pendingCheckoutKey = `${STORAGE_KEYS.PENDING_WORKSPACE_CHECKOUT}:${JUSTWORK_BACKEND_URL}:${identity.userId}`;
  // 收据在进入 Stripe 前写入本机。只恢复 Stripe 的原链接，避免把凭据带到其它站点。
  const readPendingCheckout = async (): Promise<PendingWorkspaceCheckout | undefined> => {
    const value = (await localStorageArea.get(pendingCheckoutKey))[pendingCheckoutKey] as PendingWorkspaceCheckout | undefined;
    if (!value || !/^cs_(live|test)_[A-Za-z0-9_]+$/.test(value.sessionId)
      || !/^workspace_[a-f0-9]{32}$/.test(value.workspaceId)
      || typeof value.checkoutUrl !== "string"
      || !value.checkoutUrl.startsWith("https://checkout.stripe.com/")) return undefined;
    return value;
  };
  let pendingCheckout = await readPendingCheckout();
  /** 只清理本次处理的收据，防止一个标签页清掉另一个标签页的新订单。 */
  const forgetPendingCheckout = async (sessionId: string): Promise<void> => {
    await navigator.locks.request(pendingCheckoutKey, async () => {
      pendingCheckout = await readPendingCheckout();
      if (pendingCheckout?.sessionId === sessionId) {
        await localStorageArea.remove(pendingCheckoutKey);
        pendingCheckout = undefined;
      }
    });
  };
  let selectedWorkspacePlan: "free" | "paid" = openPaidSetup ? "paid" : "free";
  let paidWorkspaceConfig: Awaited<ReturnType<typeof backendClient.getPaidWorkspaceBillingConfig>> | undefined;
  const renderWorkspacePlan = (): void => {
    const paidEnabled = paidWorkspaceConfig?.enabled === true;
    workspacePlanFreeInput.checked = selectedWorkspacePlan === "free";
    workspacePlanPaidInput.checked = selectedWorkspacePlan === "paid";
    document.querySelectorAll<HTMLElement>("[data-plan-card]").forEach((card) => {
      card.classList.toggle("is-selected", card.dataset.planCard === selectedWorkspacePlan);
    });
    workspacePlanPaidInput.disabled = !paidEnabled;
    workspacePlanPaidCard.classList.toggle("is-disabled", !paidEnabled);
    workspacePlanPaidPrice.textContent = paidWorkspaceConfig?.price_label || "Stripe Checkout";
    paidWorkspaceExtras.hidden = selectedWorkspacePlan !== "paid";
    if (resumePaidWorkspaceBtn) resumePaidWorkspaceBtn.hidden = !pendingCheckout;
    if (pendingCheckoutLink) {
      pendingCheckoutLink.hidden = !pendingCheckout;
      if (pendingCheckout) pendingCheckoutLink.href = pendingCheckout.checkoutUrl;
      else pendingCheckoutLink.removeAttribute("href");
    }
    const customDatabaseEnabled = paidWorkspaceConfig?.custom_database_enabled === true;
    paidWorkspaceDatabaseUrl.disabled = selectedWorkspacePlan !== "paid" || !customDatabaseEnabled;
    paidWorkspaceDatabaseHint.textContent = !paidEnabled
      ? t("gate.plan.unavailable")
      : t("gate.plan.databaseHint");
    const setupLabel = setupWorkspaceBtn.querySelector<HTMLElement>(".gate-btn-label");
    const setupText = selectedWorkspacePlan === "paid"
      ? t(pendingCheckout ? "gate.plan.resume" : "gate.plan.checkoutButton")
      : t("gate.setup.button");
    if (setupLabel && !setupWorkspaceBtn.classList.contains("is-busy")) setupLabel.textContent = setupText;
    setupWorkspaceBtn.setAttribute("aria-label", setupText);
  };
  workspacePlanFreeInput.addEventListener("change", () => {
    if (!workspacePlanFreeInput.checked) return;
    selectedWorkspacePlan = "free";
    renderWorkspacePlan();
  });
  workspacePlanPaidInput.addEventListener("change", () => {
    if (!workspacePlanPaidInput.checked || !paidWorkspaceConfig?.enabled) return;
    selectedWorkspacePlan = "paid";
    renderWorkspacePlan();
  });
  const refreshPaidWorkspaceConfig = async (): Promise<void> => {
    try {
      paidWorkspaceConfig = await backendClient.getPaidWorkspaceBillingConfig();
    } catch {
      paidWorkspaceConfig = undefined;
    }
    renderWorkspacePlan();
  };
  renderWorkspacePlan();
  void refreshPaidWorkspaceConfig();
  const savedWsId = (await localStorageArea.get(STORAGE_KEYS.LAST_BACKEND_WORKSPACE_ID))[
    STORAGE_KEYS.LAST_BACKEND_WORKSPACE_ID
  ] as string | undefined;

  /** 恢复旧版本已记住的口令，仅填入当前工作区的输入框，解锁仍需用户点击。 */
  const restorePreviouslySavedPassword = async (workspaceId: string): Promise<void> => {
    if (!workspaceId) return;
    const saved = await loadRememberedWorkspacePasswordMap().catch(() => ({} as RememberedWorkspacePasswordMap));
    if (backendWorkspaceIdInput?.value.trim() !== workspaceId || unlockPasswordInput.value) return;
    if (Object.hasOwn(saved, workspaceId)) unlockPasswordInput.value = saved[workspaceId];
  };

  if (backendWorkspaceIdInput && savedWsId) {
    backendWorkspaceIdInput.value = savedWsId;
    void restorePreviouslySavedPassword(savedWsId);
  }

  let editor: DocEditor | undefined;
  let imageSync: WorkspaceImageSync | undefined;
  let documentLoadBlocked = false;
  let rerenderDocumentLoadGuard: (() => void) | undefined;
  let forceActiveDocumentEdit: (() => void) | undefined;
  const markdownHost = document.createElement("div");
  markdownHost.className = "doc-editor-surface doc-editor-surface--markdown";
  const setMarkdownBodyLoading = (bodyLoading: boolean): void => {
    markdownHost.classList.toggle("is-body-loading", bodyLoading);
    markdownHost.inert = bodyLoading || documentLoadBlocked;
    markdownHost.setAttribute("aria-busy", String(bodyLoading));
    markdownHost.dataset.loadingLabel = t("status.loading");
  };
  const structuredHost = document.createElement("div");
  structuredHost.className = "doc-editor-surface doc-editor-surface--structured";
  const documentLoadGuard = document.createElement("section");
  documentLoadGuard.className = "document-load-guard";
  documentLoadGuard.hidden = true;
  documentLoadGuard.setAttribute("role", "alertdialog");
  documentLoadGuard.setAttribute("aria-modal", "true");
  const documentLoadGuardPanel = document.createElement("div");
  documentLoadGuardPanel.className = "document-load-guard-panel";
  const documentLoadGuardKicker = document.createElement("span");
  documentLoadGuardKicker.className = "document-load-guard-kicker";
  const documentLoadGuardTitle = document.createElement("h2");
  documentLoadGuardTitle.className = "document-load-guard-title";
  const documentLoadGuardDescription = document.createElement("p");
  documentLoadGuardDescription.className = "document-load-guard-description";
  const documentLoadGuardActions = document.createElement("div");
  documentLoadGuardActions.className = "document-load-guard-actions";
  const documentLoadRefreshBtn = document.createElement("button");
  documentLoadRefreshBtn.type = "button";
  documentLoadRefreshBtn.className = "document-load-guard-btn document-load-guard-btn--primary";
  const documentLoadForceBtn = document.createElement("button");
  documentLoadForceBtn.type = "button";
  documentLoadForceBtn.className = "document-load-guard-btn document-load-guard-btn--danger";
  documentLoadGuardActions.append(documentLoadRefreshBtn, documentLoadForceBtn);
  documentLoadGuardPanel.append(
    documentLoadGuardKicker,
    documentLoadGuardTitle,
    documentLoadGuardDescription,
    documentLoadGuardActions,
  );
  documentLoadGuard.appendChild(documentLoadGuardPanel);
  documentLoadRefreshBtn.addEventListener("click", () => window.location.reload());
  documentLoadForceBtn.addEventListener("click", () => forceActiveDocumentEdit?.());
  const translateDocumentLoadGuard = (): void => {
    documentLoadGuardKicker.textContent = t("editor.loadGuard.kicker");
    documentLoadGuardTitle.textContent = t("editor.loadGuard.title");
    documentLoadGuardDescription.textContent = t("editor.loadGuard.description");
    documentLoadRefreshBtn.textContent = t("editor.loadGuard.refresh");
    documentLoadForceBtn.textContent = t("editor.loadGuard.forceEdit");
    documentLoadGuard.setAttribute("aria-label", t("editor.loadGuard.title"));
  };
  translateDocumentLoadGuard();
  editorRoot.replaceChildren(markdownHost, structuredHost, documentLoadGuard);
  let tableView: TableViewHandle | undefined;
  let boardView: BoardViewHandle | undefined;
  let structuredSurfaceDocId: string | null = null;
  let structuredSurfaceKind: WorkspaceDoc["kind"] | null = null;
  const boardTemplateCollapsedState = new Map<string, boolean>();
  let mounted = false;
  let flushOfflineMutations: () => Promise<void> = async () => {};
  let rerenderActiveWorkbench: (() => void) | undefined;
  let refreshActiveWorkspaceInfoPanel: (() => Promise<void>) | undefined;
  let refreshActiveHistoryPanel: (() => Promise<void>) | undefined;
  let refreshQuotaBar: (() => Promise<void>) | undefined;
  let communityState: WorkspaceCommunityState = { members: [] };
  let closeMessageDrawer: () => void = () => {};
  let closeConnectAgentDialog: () => void = () => {};
  let workspaceSyncTimer: number | undefined;

  const refreshHealth = async (): Promise<void> => {
    setHealthStatus(backendHealthStatus, "checking", t("status.connecting"));
    try {
      await backendClient.health();
      setHealthStatus(backendHealthStatus, "online", t("status.online"));
      await flushOfflineMutations();
    } catch {
      setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
    }
  };
  void refreshHealth();
  window.addEventListener("online", () => {
    void refreshHealth();
  });
  const healthTimer = window.setInterval(() => void refreshHealth(), 60_000);

  let activeHistoryDetailEvent: LocalHistoryEvent | null = null;
  let historyDetailTrigger: HTMLElement | null = null;
  const formatHistorySnapshot = (snapshot: LocalHistorySnapshot): string => {
    if (Object.keys(snapshot).length === 0) return t("drawer.history.detail.empty");
    return JSON.stringify(snapshot, null, 2);
  };
  const historyDiffValue = (value: unknown): string => {
    if (typeof value === "string") return value;
    return JSON.stringify(value, null, 2) ?? String(value ?? "");
  };
  const historyDiffTexts = (
    before: LocalHistorySnapshot,
    after: LocalHistorySnapshot,
  ): [string, string] => {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((key) => JSON.stringify(before[key as keyof LocalHistorySnapshot]) !== JSON.stringify(after[key as keyof LocalHistorySnapshot]));
    if (keys.length === 1) {
      const key = keys[0] as keyof LocalHistorySnapshot;
      return [historyDiffValue(before[key]), historyDiffValue(after[key])];
    }
    const beforeChanges = Object.fromEntries(keys.map((key) => [key, before[key as keyof LocalHistorySnapshot]]));
    const afterChanges = Object.fromEntries(keys.map((key) => [key, after[key as keyof LocalHistorySnapshot]]));
    return [historyDiffValue(beforeChanges), historyDiffValue(afterChanges)];
  };
  const renderHistoryDiff = (before: LocalHistorySnapshot, after: LocalHistorySnapshot): void => {
    historyDetailDiff.replaceChildren();
    const [beforeText, afterText] = historyDiffTexts(before, after);
    if (beforeText === afterText) {
      historyDetailDiff.textContent = t("drawer.history.detail.noChanges");
      return;
    }
    const differ = new DiffMatchPatch();
    differ.Diff_Timeout = 0.35;
    const diffs = differ.diff_main(beforeText, afterText);
    differ.diff_cleanupSemantic(diffs);
    for (const [operation, value] of diffs) {
      const span = document.createElement("span");
      // diff-match-patch uses -1 for deletion, 0 for equality, and 1 for insertion.
      if (operation === -1) span.className = "history-detail-diff-removed";
      if (operation === 1) span.className = "history-detail-diff-added";
      span.textContent = value;
      historyDetailDiff.append(span);
    }
  };
  const renderHistoryDetail = (event: LocalHistoryEvent): void => {
    const operation = historyEventTitle(event.op, t);
    historyDetailTitle.textContent = event.title
      ? `${event.title} · ${operation}`
      : operation;
    historyDetailOperation.textContent = operation;
    historyDetailTime.textContent = formatHistoryTime(event.timestamp, i18n.locale);
    historyDetailActor.textContent = event.actorUserId || t("drawer.history.detail.unknownActor");
    historyDetailTarget.textContent = event.title
      ? `${event.title} (${event.itemId})`
      : event.itemId;
    historyDetailEventId.textContent = event.id;
    historyDetailMutationRow.hidden = !event.mutationId;
    historyDetailMutationId.textContent = event.mutationId ?? "";
    renderHistoryDiff(event.before, event.after);
    historyDetailBefore.textContent = formatHistorySnapshot(event.before);
    historyDetailAfter.textContent = formatHistorySnapshot(event.after);
  };
  const closeHistoryDetailDrawer = (restoreFocus = true): void => {
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && historyDetailDrawerRoot.contains(activeEl)) activeEl.blur();
    historyDetailDrawerRoot.classList.remove("is-open");
    historyDetailDrawerRoot.setAttribute("aria-hidden", "true");
    activeHistoryDetailEvent = null;
    if (restoreFocus && historyDetailTrigger?.isConnected) historyDetailTrigger.focus();
    historyDetailTrigger = null;
  };
  const openHistoryDetailDrawer = (event: LocalHistoryEvent, trigger: HTMLElement): void => {
    activeHistoryDetailEvent = event;
    historyDetailTrigger = trigger;
    renderHistoryDetail(event);
    historyDetailDrawerRoot.classList.add("is-open");
    historyDetailDrawerRoot.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => historyDetailDrawerCloseBtn.focus());
  };

  handleLocaleChanged = (nextLocale: Locale): void => {
    if (i18n.locale === nextLocale) return;
    i18n = createTranslator(nextLocale);
    applyI18n(document, i18n);
    renderLanguageSwitcher();
    renderWorkspacePlan();
    translateDocumentLoadGuard();
    tableView?.destroy?.();
    boardView?.destroy?.();
    tableView = undefined;
    boardView = undefined;
    structuredSurfaceDocId = null;
    structuredSurfaceKind = null;
    structuredHost.replaceChildren();
    void refreshHealth();
    void renderGateRecents();
    rerenderActiveWorkbench?.();
    void refreshActiveWorkspaceInfoPanel?.();
    void refreshActiveHistoryPanel?.();
    void refreshQuotaBar?.();
    rerenderDocumentLoadGuard?.();
    if (activeHistoryDetailEvent) renderHistoryDetail(activeHistoryDetailEvent);
  };
  const disposeLocaleObserver = observePreferredLocaleChanges(handleLocaleChanged);

  const closeHistoryDrawer = (): void => {
    closeHistoryDetailDrawer(false);
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && historyDrawerRoot.contains(activeEl)) activeEl.blur();
    historyDrawerRoot.classList.remove("is-open");
    historyDrawerRoot.setAttribute("aria-hidden", "true");
    historyDrawerOpenBtn.setAttribute("aria-expanded", "false");
  };

  const openHistoryDrawer = (): void => {
    closeMessageDrawer();
    closeConnectAgentDialog();
    closeWorkspaceInfoDrawer();
    historyDrawerRoot.classList.add("is-open");
    historyDrawerRoot.setAttribute("aria-hidden", "false");
    historyDrawerOpenBtn.setAttribute("aria-expanded", "true");
  };

  const closeWorkspaceInfoDrawer = (): void => {
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && workspaceInfoDrawerRoot.contains(activeEl)) activeEl.blur();
    workspaceInfoDrawerRoot.classList.remove("is-open");
    workspaceInfoDrawerRoot.setAttribute("aria-hidden", "true");
    workspaceInfoDrawerOpenBtn.setAttribute("aria-expanded", "false");
  };

  const openWorkspaceInfoDrawer = (): void => {
    closeMessageDrawer();
    closeConnectAgentDialog();
    closeHistoryDrawer();
    workspaceInfoDrawerRoot.classList.add("is-open");
    workspaceInfoDrawerRoot.setAttribute("aria-hidden", "false");
    workspaceInfoDrawerOpenBtn.setAttribute("aria-expanded", "true");
  };

  workspaceInfoDrawerCloseBtn.addEventListener("click", closeWorkspaceInfoDrawer);
  workspaceInfoDrawerBackdrop.addEventListener("click", closeWorkspaceInfoDrawer);
  historyDrawerCloseBtn.addEventListener("click", closeHistoryDrawer);
  historyDrawerBackdrop.addEventListener("click", closeHistoryDrawer);
  historyDetailDrawerCloseBtn.addEventListener("click", () => closeHistoryDetailDrawer());
  historyDetailDrawerBackdrop.addEventListener("click", () => closeHistoryDetailDrawer());
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (historyDetailDrawerRoot.classList.contains("is-open")) {
      closeHistoryDetailDrawer();
      return;
    }
    if (historyDrawerRoot.classList.contains("is-open")) {
      closeHistoryDrawer();
      return;
    }
    if (workspaceInfoDrawerRoot.classList.contains("is-open")) {
      closeWorkspaceInfoDrawer();
      return;
    }
    if (workspaceMessageDrawerRoot.classList.contains("is-open")) {
      closeMessageDrawer();
      return;
    }
    if (connectAgentDialogRoot.classList.contains("is-open")) {
      closeConnectAgentDialog();
    }
  });

  const syncGateRecentOverflow = (): void => {
    gateRecentBody.classList.remove("gate-recent-body--expanded");
    gateRecentToggle.textContent = t("gate.recent.showMore");
    void gateRecentBody.offsetHeight;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (gateRecentList.children.length === 0) {
          gateRecentToggle.hidden = true;
          return;
        }
        const overflow = gateRecentBody.scrollHeight > gateRecentBody.clientHeight + 2;
        gateRecentToggle.hidden = !overflow;
      });
    });
  };

  const renderGateRecents = async (): Promise<void> => {
    const entries = await loadRecentWorkspaceEntries();
    gateRecentList.innerHTML = "";
    gateRecentEmpty.hidden = entries.length > 0;
    for (const e of entries) {
      const li = document.createElement("li");
      li.className = "gate-recent-li";
      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "gate-recent-select";
      selectBtn.dataset.workspaceId = e.workspaceId;
      const main = document.createElement("span");
      main.className = "gate-recent-item-main";
      const lab = document.createElement("span");
      lab.className = "gate-recent-item-label";
      lab.textContent = recentWorkspaceName(e.workspaceId, e.label) || t("gate.recent.unnamed");
      const idSpan = document.createElement("span");
      idSpan.className = "gate-recent-item-id";
      const idValue = document.createElement("span");
      idValue.className = "gate-recent-id-value";
      idValue.textContent = e.workspaceId;
      idSpan.append("(", idValue, ")");
      selectBtn.title = `${lab.textContent} (${e.workspaceId})`;
      selectBtn.setAttribute("aria-label", selectBtn.title);
      main.appendChild(lab);
      main.appendChild(idSpan);
      selectBtn.appendChild(main);
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "gate-recent-remove";
      rm.setAttribute("aria-label", t("gate.recent.remove"));
      rm.dataset.workspaceId = e.workspaceId;
      rm.textContent = "×";
      li.appendChild(selectBtn);
      li.appendChild(rm);
      gateRecentList.appendChild(li);
    }
    syncGateRecentOverflow();
  };

  gateRecentToggle.addEventListener("click", () => {
    const expanded = gateRecentBody.classList.toggle("gate-recent-body--expanded");
    gateRecentToggle.textContent = expanded ? t("gate.recent.collapse") : t("gate.recent.showMore");
    if (!expanded) {
      void gateRecentBody.offsetHeight;
      requestAnimationFrame(() => {
        if (gateRecentList.children.length === 0) {
          gateRecentToggle.hidden = true;
          return;
        }
        gateRecentToggle.hidden =
          gateRecentBody.scrollHeight <= gateRecentBody.clientHeight + 2;
      });
    }
  });

  const applyRecentWorkspaceId = (workspaceId: string): void => {
    if (backendWorkspaceIdInput) backendWorkspaceIdInput.value = workspaceId;
    unlockPasswordInput.value = "";
    showGate("unlock");
    void restorePreviouslySavedPassword(workspaceId);
  };

  gateRecentList.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    const rm = t.closest(".gate-recent-remove");
    if (rm) {
      ev.preventDefault();
      ev.stopPropagation();
      const id = (rm as HTMLButtonElement).dataset.workspaceId;
      if (id) void removeRecentWorkspaceEntry(id).then(() => renderGateRecents());
      return;
    }
    const sel = t.closest(".gate-recent-select") as HTMLButtonElement | null;
    const id = sel?.dataset.workspaceId;
    if (id) applyRecentWorkspaceId(id);
  });
  const backendWorkspaceIdInputEl = backendWorkspaceIdInput as HTMLInputElement;
  backendWorkspaceIdInputEl.addEventListener("change", () => {
    unlockPasswordInput.value = "";
    void restorePreviouslySavedPassword(backendWorkspaceIdInputEl.value.trim());
  });

  const showGate = (mode: "setup" | "unlock", message = "", variant: ToastVariant = "error"): void => {
    closeWorkspaceInfoDrawer();
    closeHistoryDrawer();
    closeMessageDrawer();
    closeConnectAgentDialog();
    shell.hidden = true;
    lockWorkspaceBtn.hidden = true;
    pinBtn.hidden = true;
    shareBtn.hidden = true;
    deleteBtn.hidden = true;
    workspaceInfoDrawerOpenBtn.hidden = true;
    historyDrawerOpenBtn.hidden = true;
    workspaceMessageDrawerOpenBtn.hidden = true;
    topbarQuota.hidden = true;
    gate.hidden = false;
    setupPanel.hidden = mode !== "setup";
    unlockPanel.hidden = mode !== "unlock";
    useOtherMember.closest("label")!.hidden = mode !== "unlock";
    gateError.textContent = "";
    const trimmed = message.trim();
    if (trimmed) {
      showToast({
        message: trimmed,
        variant,
        durationMs: trimmed.length > 36 ? 6200 : 5200,
      });
    }
    void renderGateRecents();
    gateRecentToggle.textContent = t("gate.recent.showMore");
    gateRecentEmpty.textContent = t("gate.recent.empty");
    (mode === "setup" ? setupPasswordInput : unlockPasswordInput).focus();
  };

  const showWorkbench = (): void => {
    // 买完并进入工作区后移除入口参数，避免下一次锁定或刷新时又打开购买表单。
    if (openPaidSetup) {
      const workbenchUrl = new URL(window.location.href);
      if (workbenchUrl.searchParams.has("plan")) {
        workbenchUrl.searchParams.delete("plan");
        window.history.replaceState(window.history.state, "", workbenchUrl);
      }
    }
    gate.hidden = true;
    shell.hidden = false;
    lockWorkspaceBtn.hidden = false;
    pinBtn.hidden = false;
    shareBtn.hidden = false;
    deleteBtn.hidden = false;
    workspaceInfoDrawerOpenBtn.hidden = false;
    historyDrawerOpenBtn.hidden = false;
    workspaceMessageDrawerOpenBtn.hidden = false;
    topbarQuota.hidden = false;
    gateError.textContent = "";
  };

  const setGateBusy = (busy: boolean, panel: "setup" | "unlock"): void => {
    const setupLabel = setupWorkspaceBtn.querySelector<HTMLElement>(".gate-btn-label");
    const unlockLabel = unlockWorkspaceBtn.querySelector<HTMLElement>(".gate-btn-label");
    const setupText = selectedWorkspacePlan === "paid"
      ? busy && panel === "setup" ? t("gate.plan.checkoutBusy") : t(pendingCheckout ? "gate.plan.resume" : "gate.plan.checkoutButton")
      : busy && panel === "setup" ? t("gate.setup.buttonBusy") : t("gate.setup.button");
    const unlockText = busy && panel === "unlock" ? t("gate.unlock.buttonBusy") : t("gate.unlock.button");
    if (setupLabel) setupLabel.textContent = setupText;
    if (unlockLabel) unlockLabel.textContent = unlockText;
    setupWorkspaceBtn.setAttribute("aria-label", setupText);
    unlockWorkspaceBtn.setAttribute("aria-label", unlockText);
    gateRecentSection.classList.toggle("is-disabled", busy);
    setupWorkspaceBtn.disabled = busy;
    loginWorkspaceBtn.disabled = busy;
    unlockWorkspaceBtn.disabled = busy;
    createWorkspaceBtn.disabled = busy;
    if (createPaidWorkspaceBtn) createPaidWorkspaceBtn.disabled = busy;
    if (resumePaidWorkspaceBtn) resumePaidWorkspaceBtn.disabled = busy;
    setupPasswordInput.disabled = busy;
    unlockPasswordInput.disabled = busy;
    workspacePlanFreeInput.disabled = busy;
    workspacePlanPaidInput.disabled = busy || paidWorkspaceConfig?.enabled !== true;
    paidWorkspaceDatabaseUrl.disabled = busy
      || selectedWorkspacePlan !== "paid"
      || paidWorkspaceConfig?.custom_database_enabled !== true;
    if (backendTitleSetup) backendTitleSetup.disabled = busy;
    if (backendWorkspaceIdInput) backendWorkspaceIdInput.disabled = busy;
    setupWorkspaceBtn.classList.toggle("is-busy", busy && panel === "setup");
    unlockWorkspaceBtn.classList.toggle("is-busy", busy && panel === "unlock");
    setupWorkspaceBtn.setAttribute("aria-busy", busy && panel === "setup" ? "true" : "false");
    unlockWorkspaceBtn.setAttribute("aria-busy", busy && panel === "unlock" ? "true" : "false");
    if (!busy) renderWorkspacePlan();
  };

  const platformStorage = localStorageArea;
  /**
   * 两种协议共用编辑和冲突处理。V1 复用原先的网络与草稿存储，
   * V2 接收已解封的密文会话并使用按工作区和密钥代数隔离的本地缓存。
   */
  const mountUnlockedWorkspace = async (
    opened: { records: EncryptedRecordSession } | { workspaceId: string; legacyPassword: string },
    recentLabelHint?: string,
  ): Promise<void> => {
    if (mounted) return;
    const openedRecords = "records" in opened ? opened.records : undefined;
    const workspaceId = "records" in opened ? opened.records.workspaceId : opened.workspaceId;
    const legacySession = "legacyPassword" in opened ? createBackendWorkspaceSession({
      baseUrl: JUSTWORK_BACKEND_URL, workspaceId, password: opened.legacyPassword, signingIdentity: identity, getMemberSession,
    }) : undefined;
    const encryptedSession = openedRecords && createEncryptedBackendWorkspaceSession(backendClient, openedRecords, identity.userId);
    const session = encryptedSession ?? legacySession!;
    const encryptedStorage = openedRecords && await createEncryptedWorkspaceStorage(
      `${workspaceId}:${openedRecords.info.key_generation}`, openedRecords.cipher,
    );
    let treeData = await session.loadTree();
    if (openedRecords && encryptedStorage) {
      await migrateLegacyLocalWorkspaceData(
        openedRecords, identity.userId, treeData.items.map((item) => item.id),
        platformStorage, getSessionStorageArea(), encryptedStorage,
      );
    }
    const localStorageArea = encryptedStorage ? encryptedStorage as chrome.storage.StorageArea : platformStorage;
    const backendDraftStore = createBackendDraftStore(
      localStorageArea, encryptedStorage ? undefined : getSessionStorageArea(),
    );
    const getBackendDocDraft = backendDraftStore.get;
    const upsertBackendDocDraft = backendDraftStore.upsert;
    const removeBackendDocDraft = backendDraftStore.remove;
    const sessionId = getOrCreateWorkspaceSessionId();
    let participantNickname = (await getWorkspaceNickname(workspaceId, identity.userId, localStorageArea)).trim();
    let participantRevision = 0;
    let resolveNicknamePrompt: ((nickname: string) => void) | undefined;

    const closeNicknamePrompt = (): void => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && workspaceNicknamePromptRoot.contains(focused)) {
        focused.blur();
      }
      workspaceNicknamePromptRoot.classList.remove("is-open");
      workspaceNicknamePromptRoot.setAttribute("aria-hidden", "true");
    };

    const openNicknamePrompt = (initialValue: string): void => {
      workspaceNicknamePromptInput.value = initialValue;
      workspaceNicknamePromptRoot.classList.add("is-open");
      workspaceNicknamePromptRoot.setAttribute("aria-hidden", "false");
      workspaceNicknamePromptInput.focus();
      workspaceNicknamePromptInput.select();
    };

    const persistNickname = async (nickname: string): Promise<void> => {
      const next = nickname.trim();
      let savedRevision: number | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const savedProfile = await session.updateProfile(next, participantRevision);
          savedRevision = savedProfile.revision;
          break;
        } catch (error) {
          lastError = error;
          if (!(error instanceof BackendApiError) || error.code !== "conflict") throw error;
          const members = await session.listMembers();
          const currentMember = members.find((member) => member.user_id === identity.userId);
          if (!currentMember) throw error;
          participantRevision = currentMember.revision;
          if (currentMember.nickname.trim() === next) {
            savedRevision = currentMember.revision;
            break;
          }
        }
      }
      if (savedRevision === undefined) throw lastError ?? new Error("nickname update conflict");
      participantNickname = next;
      participantRevision = savedRevision;
      await setWorkspaceNickname(workspaceId, identity.userId, next, localStorageArea);
      await upsertWorkspaceJoinedMembers(localStorageArea, workspaceId, [{
        displayName: next,
        userId: identity.userId,
        source: "local",
      }]);
    };

    const ensureNickname = async (): Promise<string> => {
      if (memberSession?.token) {
        const members = await session.listMembers();
        const self = members.find((member) => member.user_id === identity.userId);
        participantRevision = self?.revision ?? 0;
        if (memberSession.nickname && (memberSession.newIdentity || !self?.nickname.trim())) {
          await persistNickname(memberSession.nickname);
          memberSession.nickname = undefined;
          memberSession.newIdentity = false;
          return participantNickname;
        }
        if (self?.nickname.trim()) {
          participantNickname = self.nickname;
          await setWorkspaceNickname(workspaceId, identity.userId, self.nickname, localStorageArea);
          return participantNickname;
        }
      }
      if (participantNickname) return participantNickname;
      const serverMembers = await session.listMembers().catch(() => []);
      const currentMember = serverMembers.find((member) => member.user_id === identity.userId);
      participantRevision = currentMember?.revision ?? 0;
      const initial = currentMember?.nickname?.trim() ?? "";
      return await new Promise<string>((resolve) => {
        resolveNicknamePrompt = resolve;
        openNicknamePrompt(initial);
      });
    };

    workspaceNicknamePromptBackdrop.addEventListener("click", () => {
      workspaceNicknamePromptInput.focus();
    });
    workspaceNicknamePromptInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      workspaceNicknamePromptSaveBtn.click();
    });
    workspaceNicknamePromptSaveBtn.addEventListener("click", () => {
      void (async () => {
        const next = workspaceNicknamePromptInput.value.trim();
        if (!next) {
          workspaceNicknamePromptInput.focus();
          return;
        }
        try {
          await persistNickname(next);
          closeNicknamePrompt();
          resolveNicknamePrompt?.(next);
          resolveNicknamePrompt = undefined;
          workspaceMessageDrawerOpenBtn.focus();
        } catch (error) {
          notifyError(error);
        }
      })();
    });

    const renderQuotaBar = (usedBytes: number, limitBytes: number, unlimited = false): void => {
      if (unlimited) {
        topbarQuotaFill.style.width = "0%";
        topbarQuotaText.textContent = `${formatBytesCompact(usedBytes)} · ${t("quota.externalUnlimited")}`;
        topbarQuota.dataset.level = "ok";
        return;
      }
      const ratio = limitBytes <= 0 ? 1 : Math.max(0, Math.min(1, usedBytes / limitBytes));
      topbarQuotaFill.style.width = `${Math.round(ratio * 100)}%`;
      topbarQuotaText.textContent = `${formatBytesCompact(usedBytes)} / ${formatBytesCompact(limitBytes)}`;
      if (ratio >= 0.95) topbarQuota.dataset.level = "danger";
      else if (ratio >= 0.8) topbarQuota.dataset.level = "warn";
      else topbarQuota.dataset.level = "ok";
    };
    topbarQuotaFill.style.width = "0%";
    topbarQuotaText.textContent = t("status.loading");
    topbarQuota.dataset.level = "ok";

    let quotaLastPulledAt = 0;
    let quotaPullInFlight: Promise<void> | undefined;
    const pullQuota = async (force = false): Promise<void> => {
      if (!force && Date.now() - quotaLastPulledAt < 30_000) return;
      if (quotaPullInFlight) return quotaPullInFlight;
      quotaPullInFlight = (async () => {
        try {
          if (encryptedSession) {
            const info = await encryptedSession.readInfo();
            renderQuotaBar(info.used_bytes, info.limit_bytes, info.limit_bytes === 0);
          } else {
            const { quota } = await backendClient.getQuota(workspaceId);
            renderQuotaBar(quota.used_bytes, quota.limit_bytes, quota.unlimited === true);
          }
          quotaLastPulledAt = Date.now();
        } catch {
          // Keep previous quota display on transient failure.
        }
      })();
      try {
        await quotaPullInFlight;
      } finally {
        quotaPullInFlight = undefined;
      }
    };
    refreshQuotaBar = () => pullQuota(true);

    let workspaceRevision = treeData.workspace_revision;
    await platformStorage.set({ [STORAGE_KEYS.LAST_BACKEND_WORKSPACE_ID]: workspaceId });
    if (openedRecords) await removeRememberedWorkspacePassword(workspaceId);
    const recentListLabel = formatWorkspaceTitle(recentLabelHint || treeData.workspace_title, t("editor.untitled"));
    let workspace: WorkspaceDocsState = buildDocsStateFromTree(
      treeData.items,
      treeData.active_item_id,
      formatWorkspaceTitle(treeData.workspace_title, recentListLabel),
      t("doc.workspaceBackend"),
    );
    let localOperationSeq = 0;
    let localOperationJournal: WorkspaceOperation[] = [];
    let localOperationPersistQueue: Promise<void> = Promise.resolve();
    const persistLocalStructuralOperation = (operation: WorkspaceOperation): void => {
      localOperationPersistQueue = localOperationPersistQueue
        .then(() => enqueueStoredWorkspaceMutation(localStorageArea, {
          ...operation,
          status: "pending",
          clientSeq: operation.localSeq,
        }))
        .then(() => undefined)
        .catch(() => undefined);
    };
    const removePersistedLocalOperation = (operationId: string): void => {
      localOperationPersistQueue = localOperationPersistQueue
        .then(() => removeStoredWorkspaceMutation(localStorageArea, operationId))
        .then(() => undefined)
        .catch(() => undefined);
    };
    const recordLocalCreateOperation = (doc: WorkspaceDoc): string => {
      localOperationSeq += 1;
      const id = mutationId();
      const operation: WorkspaceOperation = {
        id,
        workspaceId,
        itemId: doc.id,
        kind: "create",
        doc: { ...doc },
        localSeq: localOperationSeq,
        createdAt: doc.updatedAt || new Date().toISOString(),
      };
      localOperationJournal = [
        ...localOperationJournal.filter((entry) => entry.itemId !== doc.id),
        operation,
      ];
      persistLocalStructuralOperation(operation);
      return id;
    };
    const updateLocalCreateOperationDoc = (doc: WorkspaceDoc): void => {
      localOperationJournal = localOperationJournal.map((entry) => (
        entry.itemId === doc.id && entry.kind === "create"
          ? {
              ...entry,
              doc: { ...doc },
            }
          : entry
      ));
    };
    const recordLocalDeleteOperation = (itemId: string, kind: OfflineDeleteMutationKind): string => {
      localOperationSeq += 1;
      const id = mutationId();
      localOperationJournal = [
        ...localOperationJournal.filter((entry) => entry.itemId !== itemId),
        {
          id,
          workspaceId,
          itemId,
          kind,
          localSeq: localOperationSeq,
          createdAt: new Date().toISOString(),
        },
      ];
      return id;
    };
    const recordLocalEditOperation = (itemId: string, baseRevision: number, patch: OfflineMutationPatch): string => {
      localOperationSeq += 1;
      const previous = localOperationJournal.find((entry) => entry.itemId === itemId && entry.kind === "edit");
      const id = previous?.id ?? mutationId();
      localOperationJournal = [
        ...localOperationJournal.filter((entry) => !(entry.itemId === itemId && entry.kind === "edit")),
        {
          id,
          workspaceId,
          itemId,
          kind: "edit",
          patch: {
            ...(previous?.patch ?? {}),
            ...patch,
          },
          baseRevision: previous?.baseRevision ?? baseRevision,
          localSeq: localOperationSeq,
          createdAt: new Date().toISOString(),
        },
      ];
      return id;
    };
    const recordLocalStructuralOperation = (
      itemId: string,
      kind: "move" | "pin",
      baseRevision: number,
      patch: WorkspaceOperationPatch,
      base: WorkspaceOperationPatch,
    ): string => {
      localOperationSeq += 1;
      const id = mutationId();
      const operation: WorkspaceOperation = {
        id,
        workspaceId,
        itemId,
        kind,
        patch,
        base,
        baseRevision,
        localSeq: localOperationSeq,
        createdAt: new Date().toISOString(),
      };
      localOperationJournal = [
        ...localOperationJournal.filter((entry) => !(entry.itemId === itemId && entry.kind === kind)),
        operation,
      ];
      persistLocalStructuralOperation(operation);
      return id;
    };
    const removeLocalOperation = (operationId: string): void => {
      localOperationJournal = localOperationJournal.filter((entry) => entry.id !== operationId);
      removePersistedLocalOperation(operationId);
    };
    const isCurrentStructuralOperation = (operationId: string): boolean => (
      localOperationJournal.some((entry) => (
        entry.id === operationId && (entry.kind === "move" || entry.kind === "pin")
      ))
    );
    const removeLocalEditOperations = (itemId: string): void => {
      localOperationJournal = localOperationJournal.filter((entry) => !(entry.itemId === itemId && entry.kind === "edit"));
    };
    const overlayDirtyDocs = (): void => {
      workspace = {
        ...workspace,
        docs: overlayDirtyCollaborativeDocs(
          workspace.docs,
          dirtyDocIds,
          localCollaborativeDocCache,
        ),
      };
    };
    const replayLocalOperationJournal = (): void => {
      const replayed = applyWorkspaceOperationJournal(workspace, localOperationJournal);
      workspace = replayed.state;
      localOperationJournal = replayed.operations;
      // A newer server revision may be the acknowledgement of this client's previous save.
      // Only the matching save result may clear dirty state; refresh replay must keep newer typing.
    };
    const replayStoredWorkspaceMutationLog = async (): Promise<void> => {
      const mutations = await loadWorkspaceMutationLog(localStorageArea, workspaceId);
      if (mutations.length === 0) return;
      const replayed = applyWorkspaceMutationLog(workspace, mutations);
      workspace = replayed.state;
      if (replayed.mutations.length !== mutations.length) {
        await replaceStoredWorkspaceMutationLogForWorkspace(localStorageArea, workspaceId, replayed.mutations);
      }
    };
    workspace = applyOfflineDeleteMutationsToDocs(
      workspace,
      (await loadOfflineDeleteMutations(localStorageArea)).filter((entry) => entry.workspaceId === workspaceId),
    );
    await replayStoredWorkspaceMutationLog();
    replayLocalOperationJournal();

    const recordLocalHistory = (
      op: LocalHistoryOp,
      itemId: string,
      before: LocalHistorySnapshot,
      after: LocalHistorySnapshot,
      title: string,
    ): void => {
      void appendLocalHistoryEvent(localStorageArea, {
        workspaceId,
        op,
        itemId,
        title,
        before,
        after,
        actorUserId: identity.userId,
      }).catch(() => undefined);
      void refreshHistoryPanel?.();
    };

    let refreshHistoryPanel: (() => Promise<void>) | undefined;

    let active = workspace.docs.find((d) => d.id === treeData.active_item_id && !d.inTrash)
      ?? workspace.docs.find((d) => !d.inTrash)
      ?? workspace.docs[0]!;
    if (active.kind === "welcome") {
      active = { ...active, markdown: buildLocalizedWelcomeMarkdown(workspace) };
      workspace = {
        ...workspace,
        docs: workspace.docs.map((d) => (d.id === active.id ? active : d)),
      };
    } else {
      active = { ...active, markdown: active.markdown || "" };
      workspace = {
        ...workspace,
        docs: workspace.docs.map((d) => (d.id === active.id ? active : d)),
        activeDocId: active.id,
      };
    }
    const collapsedFolderIds = new Set<string>();
    const collapsedSidebarSections = new Set<string>();

    const setSidebarSectionCollapsed = (section: "people" | "pinned" | "pages" | "trash", collapsed: boolean): void => {
      const toggle = section === "people"
        ? workspacePeopleToggle
        : section === "pinned"
          ? pinnedToggle
          : section === "pages"
            ? pagesToggle
            : trashToggle;
      const panel = section === "people"
        ? workspacePeopleList.parentElement
        : section === "pinned"
          ? pinnedList.parentElement
          : section === "pages"
            ? docTree.parentElement
            : trashList.parentElement;
      if (!toggle || !panel) return;
      if (collapsed) {
        collapsedSidebarSections.add(section);
      } else {
        collapsedSidebarSections.delete(section);
      }
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      panel.classList.toggle("is-collapsed", collapsed);
    };

    const toggleSidebarSection = (section: "people" | "pinned" | "pages" | "trash"): void => {
      setSidebarSectionCollapsed(section, !collapsedSidebarSections.has(section));
    };

    workspacePeopleToggle.addEventListener("click", () => toggleSidebarSection("people"));
    pinnedToggle.addEventListener("click", () => toggleSidebarSection("pinned"));
    pagesToggle.addEventListener("click", () => toggleSidebarSection("pages"));
    trashToggle.addEventListener("click", () => toggleSidebarSection("trash"));
    setSidebarSectionCollapsed("people", false);
    setSidebarSectionCollapsed("pinned", false);
    setSidebarSectionCollapsed("pages", false);
    setSidebarSectionCollapsed("trash", false);

    const dirtyDocIds = new Set<string>();
    const pendingUnboundPageEditsByDoc = new Map<string, { baseMarkdown: string; markdown: string }>();
    const recoveredBaseDocs = new Map<string, WorkspaceDoc>();
    const recoveryDrafts = new Map<string, BackendDocDraft>();
    let renderDraftRecovery = (): void => {};

    let initialDocumentLoadError: unknown;
    if (active.kind === "page" || active.kind === "table" || active.kind === "board") {
      try {
        const fullActive = await session.loadItem(active.id);
        active = await hydrateDocWithLocalDraft({
          ...active,
          ...fullActive,
        });
      } catch (error) {
        initialDocumentLoadError = error;
        active = await hydrateDocWithLocalDraft(active);
      }
    } else {
      active = await hydrateDocWithLocalDraft(active);
    }
    workspace = {
      ...workspace,
      docs: workspace.docs.map((d) => (d.id === active.id ? active : d)),
      activeDocId: active.id,
    };

    const recoveryNotice = document.createElement("div");
    recoveryNotice.className = "draft-recovery-notice";
    recoveryNotice.setAttribute("role", "status");
    const recoveryText = document.createElement("span");
    const recoveryDownload = document.createElement("button");
    recoveryDownload.type = "button";
    recoveryNotice.append(recoveryText, recoveryDownload);
    editorRoot.before(recoveryNotice);
    renderDraftRecovery = () => {
      recoveryNotice.hidden = !recoveryDrafts.has(active.id);
      recoveryText.textContent = t("editor.draftRecovery.description");
      recoveryDownload.textContent = t("editor.draftRecovery.download");
    };
    recoveryDownload.addEventListener("click", () => {
      const draft = recoveryDrafts.get(active.id);
      if (!draft) return;
      const blob = new Blob([JSON.stringify(draft, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `justwork-recovered-${active.id}.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    renderDraftRecovery();

    const localCollaborativeDocCache = new Map<string, WorkspaceDoc>();
    const optimisticCreatePatches = new Map<string, OfflineMutationPatch>();
    const creatingDocIds = new Set<string>();
    const isCreatePendingDocId = (docId: string): boolean => creatingDocIds.has(docId) || isOptimisticDocId(docId);
    const hydratedDocIds = new Set<string>();
    const documentLoadFailedDocIds = new Set<string>(initialDocumentLoadError ? [active.id] : []);
    const forceEditableDocIds = new Set<string>();
    const renderDocumentLoadGuard = (): void => {
      const guarded = documentLoadFailedDocIds.has(active.id) && !forceEditableDocIds.has(active.id);
      documentLoadBlocked = guarded;
      documentLoadGuard.hidden = !guarded;
      editorRoot.classList.toggle("has-document-load-error", guarded);
      markdownHost.inert = guarded || markdownHost.classList.contains("is-body-loading");
      structuredHost.inert = guarded;
      titleInput.readOnly = guarded || active.kind === "welcome" || active.id === ROOT_FOLDER_ID;
    };
    const clearDocumentLoadFailure = (docId: string): void => {
      documentLoadFailedDocIds.delete(docId);
      forceEditableDocIds.delete(docId);
      if (active.id === docId) renderDocumentLoadGuard();
    };
    const markDocumentLoadFailed = (docId: string): void => {
      documentLoadFailedDocIds.add(docId);
      forceEditableDocIds.delete(docId);
      if (active.id !== docId) return;
      setMarkdownBodyLoading(false);
      renderDocumentLoadGuard();
      documentLoadRefreshBtn.focus({ preventScroll: true });
    };
    forceActiveDocumentEdit = (): void => {
      if (!documentLoadFailedDocIds.has(active.id)) return;
      forceEditableDocIds.add(active.id);
      // The user explicitly chose the cached body after a failed authoritative
      // load. Treat it as usable so navigation guards do not immediately hide it
      // again, while normal revision checks still protect the eventual save.
      markDocHydrated(active.id);
      renderDocumentLoadGuard();
      syncEditorWithActive();
      renderAll();
      editor?.focus();
      saveStatus(saveStatusEl, t("editor.loadGuard.forcedStatus"));
    };
    rerenderDocumentLoadGuard = renderDocumentLoadGuard;
    for (const doc of workspace.docs) {
      localCollaborativeDocCache.set(doc.id, doc);
    }
    const markDocHydrated = (docId: string): void => {
      if (docId !== WELCOME_DOC_ID && docId !== ROOT_FOLDER_ID) {
        hydratedDocIds.add(docId);
      }
    };
    if (!initialDocumentLoadError && (active.kind === "page" || active.kind === "table" || active.kind === "board")) {
      // The initial active body was loaded above before the hydration registry
      // existed. Record that fact so navigation never treats it like a tree
      // summary and paints an empty body over the editor.
      markDocHydrated(active.id);
    }
    const collaborativeMarkdownDocs = new Map<string, ReturnType<typeof createMarkdownCollaborator>>();
    const collaborativeStructuredDocs = new Map<string, ReturnType<typeof createStructuredCollaborator>>();
    const collaborationReadyDocIds = new Set<string>();
    // V2 快照和代数按顺序写入加密 IndexedDB，V1 沿用原快照键以找回旧设备的本地状态。
    const secureSnapshots = new Map<string, { snapshot?: Uint8Array; epoch?: string }>();
    let secureSnapshotWrites = Promise.resolve();
    const snapshotStorageKey = (key: string) => `collaboration:${key}`;
    const persistSecureSnapshot = (key: string): void => {
      if (!encryptedStorage) return;
      const cached = secureSnapshots.get(key);
      const value = cached?.snapshot && cached?.epoch
        ? { payload: encodeWorkspaceCipherBytes(cached.snapshot), epoch: cached.epoch }
        : null;
      secureSnapshotWrites = secureSnapshotWrites.then(async () => {
        if (value) await encryptedStorage.set({ [snapshotStorageKey(key)]: value });
        else await encryptedStorage.remove(snapshotStorageKey(key));
      }).catch(() => undefined);
    };
    const warmSecureSnapshot = async (key: string): Promise<void> => {
      if (!encryptedStorage || secureSnapshots.has(key)) return;
      const entry = (await encryptedStorage.get(snapshotStorageKey(key)))[snapshotStorageKey(key)] as
        { payload?: string; epoch?: string } | undefined;
      if (entry?.payload && entry.epoch && !secureSnapshots.has(key)) {
        secureSnapshots.set(key, { snapshot: decodeWorkspaceCipherBytes(entry.payload), epoch: entry.epoch });
      }
    };
    const loadCollaborativeSnapshot = encryptedStorage
      ? (key: string) => secureSnapshots.get(key)?.snapshot ?? null
      : legacySnapshots.loadCollaborativeSnapshot;
    const loadCollaborativeSnapshotEpoch = encryptedStorage
      ? (key: string) => secureSnapshots.get(key)?.epoch ?? null
      : legacySnapshots.loadCollaborativeSnapshotEpoch;
    const saveCollaborativeSnapshot = encryptedStorage ? (key: string, snapshot: Uint8Array): void => {
      secureSnapshots.set(key, { ...secureSnapshots.get(key), snapshot });
      persistSecureSnapshot(key);
    } : legacySnapshots.saveCollaborativeSnapshot;
    const saveCollaborativeSnapshotEpoch = encryptedStorage ? (key: string, epoch: string): void => {
      secureSnapshots.set(key, { ...secureSnapshots.get(key), epoch });
      persistSecureSnapshot(key);
    } : legacySnapshots.saveCollaborativeSnapshotEpoch;
    const removeCollaborativeSnapshot = encryptedStorage ? (key: string): void => {
      secureSnapshots.delete(key);
      persistSecureSnapshot(key);
    } : legacySnapshots.removeCollaborativeSnapshot;
    const collaborationEpochByDoc = new Map<string, string>();
    const pendingCollaborativeUpdatesByDoc = new Map<string, Uint8Array[]>();
    const cachedCollaborationEpochByDoc = new Map<string, string>();
    const collectLocalCollaborativeUpdates = (
      docId: string,
      collaborator: ReturnType<typeof createMarkdownCollaborator> | ReturnType<typeof createStructuredCollaborator>,
    ): void => {
      collaborator.onUpdate((update, origin) => {
        if (origin !== "local") return;
        const pending = pendingCollaborativeUpdatesByDoc.get(docId) ?? [];
        pending.push(update.slice());
        pendingCollaborativeUpdatesByDoc.set(docId, pending);
      });
    };
    const getCollaboratorForDoc = (doc: WorkspaceDoc): ReturnType<typeof createMarkdownCollaborator> => {
      const existing = collaborativeMarkdownDocs.get(doc.id);
      if (existing) return existing;
      const collaborator = createMarkdownCollaborator();
      const storageKey = collaborativeMarkdownSnapshotKey(workspaceId, doc.id);
      const snapshot = loadCollaborativeSnapshot(storageKey);
      const cachedEpoch = loadCollaborativeSnapshotEpoch(storageKey);
      if (snapshot && cachedEpoch) {
        try {
          collaborator.applyRemoteUpdate(snapshot);
          cachedCollaborationEpochByDoc.set(doc.id, cachedEpoch);
        } catch {
          removeCollaborativeSnapshot(storageKey);
        }
      } else if (snapshot) {
        // A snapshot without an epoch cannot be proven to descend from the room.
        removeCollaborativeSnapshot(storageKey);
      }
      collectLocalCollaborativeUpdates(doc.id, collaborator);
      collaborativeMarkdownDocs.set(doc.id, collaborator);
      return collaborator;
    };
    const resetMarkdownCollaborator = (doc: WorkspaceDoc): ReturnType<typeof createMarkdownCollaborator> => {
      const existing = collaborativeMarkdownDocs.get(doc.id);
      existing?.destroy();
      // Updates are only meaningful within the Y.Doc/room lineage that
      // produced them. Never merge pending bytes from the destroyed document
      // into the replacement epoch; bootstrap will replay the visible local
      // edit and produce a fresh update for the new lineage.
      pendingCollaborativeUpdatesByDoc.delete(doc.id);
      const collaborator = createMarkdownCollaborator();
      collectLocalCollaborativeUpdates(doc.id, collaborator);
      collaborativeMarkdownDocs.set(doc.id, collaborator);
      collaborationReadyDocIds.delete(doc.id);
      collaborationEpochByDoc.delete(doc.id);
      cachedCollaborationEpochByDoc.delete(doc.id);
      return collaborator;
    };
    const getStructuredCollaboratorForDoc = (
      doc: WorkspaceDoc,
    ): ReturnType<typeof createStructuredCollaborator> => {
      const existing = collaborativeStructuredDocs.get(doc.id);
      if (existing) return existing;
      const collaborator = createStructuredCollaborator({
        kind: doc.kind === "table" ? "table" : "board",
      });
      const snapshot = loadCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
      const cachedEpoch = loadCollaborativeSnapshotEpoch(
        collaborativeMarkdownSnapshotKey(workspaceId, doc.id),
      );
      if (snapshot && cachedEpoch) {
        try {
          collaborator.applyRemoteUpdate(snapshot);
          cachedCollaborationEpochByDoc.set(doc.id, cachedEpoch);
        } catch {
          removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
        }
      } else if (snapshot) {
        removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
      }
      collectLocalCollaborativeUpdates(doc.id, collaborator);
      collaborativeStructuredDocs.set(doc.id, collaborator);
      return collaborator;
    };
    const resetStructuredCollaborator = (
      doc: WorkspaceDoc,
    ): ReturnType<typeof createStructuredCollaborator> => {
      collaborativeStructuredDocs.get(doc.id)?.destroy();
      pendingCollaborativeUpdatesByDoc.delete(doc.id);
      const collaborator = createStructuredCollaborator({
        kind: doc.kind === "table" ? "table" : "board",
      });
      collectLocalCollaborativeUpdates(doc.id, collaborator);
      collaborativeStructuredDocs.set(doc.id, collaborator);
      collaborationReadyDocIds.delete(doc.id);
      collaborationEpochByDoc.delete(doc.id);
      cachedCollaborationEpochByDoc.delete(doc.id);
      return collaborator;
    };
    let activeCollaborativeItemId: string | null = null;
    let activeCollaborativeJoinItemId: string | null = null;
    let activeCollaborativeTransport: CollaborativeTransport | undefined;
    let activeCollaborativeUnsubscribe: (() => void) | undefined;
    let collaborativeTransportGeneration = 0;
    const setCollaborationSurfacePending = (doc: WorkspaceDoc, pending: boolean): void => {
      if (active.id !== doc.id) return;
      if (doc.kind === "page") {
        // Realtime bootstrap is an enhancement, not an edit permission gate.
        // Keep the editor interactive while WebSocket/CRDT state reconnects;
        // ordinary revision-guarded REST saves continue to protect the text.
        markdownHost.inert = documentLoadBlocked || markdownHost.classList.contains("is-body-loading");
        markdownHost.setAttribute("aria-busy", String(pending));
      } else {
        structuredHost.inert = documentLoadBlocked;
        structuredHost.setAttribute("aria-busy", String(pending));
      }
    };
    const markCollaborationReady = (doc: WorkspaceDoc): void => {
      if (active.id === doc.id && doc.kind === "page") editor?.flushPendingInput();
      collaborationReadyDocIds.add(doc.id);
      const epoch = collaborationEpochByDoc.get(doc.id);
      if (epoch) {
        saveCollaborativeSnapshotEpoch(collaborativeMarkdownSnapshotKey(workspaceId, doc.id), epoch);
      }
      setCollaborationSurfacePending(doc, false);
      if (active.id !== doc.id || doc.kind !== "page" || !editor || !hydratedDocIds.has(doc.id)) return;
      const collaborator = getCollaboratorForDoc(doc);
      editor.bindCollaborator({
        collaborator,
        storageKey: collaborativeMarkdownSnapshotKey(workspaceId, doc.id),
        persistSnapshot: (snapshot) => saveCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id), snapshot),
      });
    };
    const stopActiveCollaborativeTransport = (): void => {
      collaborativeTransportGeneration += 1;
      activeCollaborativeUnsubscribe?.();
      activeCollaborativeUnsubscribe = undefined;
      activeCollaborativeTransport?.close();
      activeCollaborativeTransport = undefined;
      activeCollaborativeItemId = null;
      activeCollaborativeJoinItemId = null;
    };
    const invalidateStaleStructuredCollaborator = (
      doc: WorkspaceDoc,
      authoritativeContent: WorkspaceDocContent | null | undefined,
    ): boolean => {
      if (doc.kind !== "table" && doc.kind !== "board") return false;
      const collaborator = collaborativeStructuredDocs.get(doc.id);
      if (!collaborator || !collaborationReadyDocIds.has(doc.id)) return false;
      const normalizedAuthoritative = normalizeStructuredDocumentContent(
        doc.kind,
        authoritativeContent ?? {},
      );
      if (syncValuesEqual(collaborator.getContent(), normalizedAuthoritative)) return false;

      // A REST refresh can advance a structured document before this browser
      // observes the room reset/update. Never leave the freshly rendered body
      // attached to an older Y.Doc: the next cell/card edit would otherwise
      // submit the untouched fields from that stale lineage and overwrite the
      // remote author/Agent change.
      if (active.id === doc.id) stopActiveCollaborativeTransport();
      removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
      resetStructuredCollaborator(doc);
      return true;
    };
    const startCollaborativeTransport = async (doc: WorkspaceDoc): Promise<void> => {
      if (!(["page", "table", "board"] as const).includes(doc.kind as "page" | "table" | "board") || doc.id === WELCOME_DOC_ID) {
        stopActiveCollaborativeTransport();
        return;
      }
      if (
        activeCollaborativeItemId === doc.id &&
        activeCollaborativeTransport &&
        isTransportUsable(activeCollaborativeTransport.readyState)
      ) {
        setCollaborationSurfacePending(doc, !collaborationReadyDocIds.has(doc.id));
        return;
      }
      if (activeCollaborativeJoinItemId === doc.id) {
        setCollaborationSurfacePending(doc, true);
        return;
      }
      stopActiveCollaborativeTransport();
      const bootstrapBaseDoc = recoveredBaseDocs.get(doc.id) ?? doc;
      const bootstrapBaseMarkdown = doc.kind === "page" ? bootstrapBaseDoc.markdown : null;
      const bootstrapBaseStructuredContent = doc.kind === "table" || doc.kind === "board"
        ? normalizeStructuredDocumentContent(doc.kind, bootstrapBaseDoc.content ?? {})
        : null;
      setCollaborationSurfacePending(doc, true);
      const generation = collaborativeTransportGeneration;
      activeCollaborativeJoinItemId = doc.id;
      let join: Awaited<ReturnType<typeof session.joinCollaborativeMarkdown>>;
      try {
        await warmSecureSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
        join = await session.joinCollaborativeMarkdown(doc.id);
      } catch {
        if (generation !== collaborativeTransportGeneration || active.id !== doc.id) return;
        activeCollaborativeJoinItemId = null;
        window.setTimeout(() => {
          if (active.id === doc.id) void startCollaborativeTransport(doc);
        }, 1_000);
        return;
      }
      if (generation !== collaborativeTransportGeneration || active.id !== doc.id) return;
      activeCollaborativeJoinItemId = null;
      if (typeof join.room_epoch !== "string" || !join.room_epoch) {
        const error = new Error("Backend update required: collaborative room epoch is unavailable");
        saveStatus(saveStatusEl, error.message);
        throw error;
      }
      const remoteState = decodeCollaborativeUpdate(join.snapshot_base64);
      const resetLineage = shouldResetCollaborativeLineage(
        collaborationEpochByDoc.get(doc.id),
        cachedCollaborationEpochByDoc.get(doc.id),
        join.room_epoch,
      );
      let markdownCollaborator = doc.kind === "page" ? getCollaboratorForDoc(doc) : undefined;
      let structuredCollaborator = doc.kind === "table" || doc.kind === "board"
        ? getStructuredCollaboratorForDoc(doc)
        : undefined;
      if (resetLineage) {
        if (active.id === doc.id) editor?.bindCollaborator(undefined);
        removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
        if (doc.kind === "page") {
          markdownCollaborator = resetMarkdownCollaborator(doc);
        } else {
          structuredCollaborator = resetStructuredCollaborator(doc);
        }
      }
      collaborationEpochByDoc.set(doc.id, join.room_epoch);
      if (doc.kind === "page" && active.id === doc.id && editor) {
        const nativeInputBase = editor.getUncommittedNativeInputBaseMarkdown();
        const nativeInputMarkdown = editor.getMarkdown();
        if (!editor.isComposing() && nativeInputBase !== null && isMeaningfulPageEdit(nativeInputBase, nativeInputMarkdown)) {
          const pending = pendingUnboundPageEditsByDoc.get(doc.id);
          pendingUnboundPageEditsByDoc.set(doc.id, {
            baseMarkdown: pending?.baseMarkdown ?? nativeInputBase,
            markdown: nativeInputMarkdown,
          });
          if (!pending) commitLocalEdit(doc.id, { markdown: nativeInputMarkdown });
        }
      }
      const latestLocalDoc = localCollaborativeDocCache.get(doc.id)
        ?? workspace.docs.find((candidate) => candidate.id === doc.id)
        ?? doc;
      const pendingUnboundPageEdit = pendingUnboundPageEditsByDoc.get(doc.id);
      const bootstrapEditBaseMarkdown = pendingUnboundPageEdit?.baseMarkdown ?? bootstrapBaseMarkdown;
      const bootstrapLocalMarkdown = doc.kind === "page"
        ? pendingUnboundPageEdit?.markdown ?? (active.id === doc.id && editor
          ? editor.getMarkdown()
          : latestLocalDoc.markdown)
        : null;
      const bootstrapLocalStructuredContent = doc.kind === "table" || doc.kind === "board"
        ? normalizeStructuredDocumentContent(doc.kind, latestLocalDoc.content ?? {})
        : null;
      const hasUnboundBootstrapEdit = Boolean(
        markdownCollaborator
        && bootstrapEditBaseMarkdown !== null
        && bootstrapLocalMarkdown !== null
        && shouldReplayUnboundPageEdit(
          bootstrapEditBaseMarkdown,
          bootstrapLocalMarkdown,
          collaborationReadyDocIds.has(doc.id),
          Boolean(pendingUnboundPageEdit),
        ),
      );
      let replayedBootstrapEdit = false;
      let replayedBootstrapStructuredEdit = false;
      let bootstrapReplayBase = bootstrapEditBaseMarkdown ?? "";
      let bootstrapStructuredReplayBase = bootstrapBaseStructuredContent;
      const hasUnboundStructuredEdit = Boolean(
        structuredCollaborator
        && bootstrapBaseStructuredContent
        && bootstrapLocalStructuredContent
        && !syncValuesEqual(bootstrapLocalStructuredContent, bootstrapBaseStructuredContent)
        && !collaborationReadyDocIds.has(doc.id),
      );
      const applyRemoteState = (update: Uint8Array, deferStructuredRender = false): void => {
        if (markdownCollaborator) {
          const previousMarkdown = markdownCollaborator.getMarkdown();
          const changed = markdownCollaborator.applyRemoteUpdate(update);
          const nextMarkdown = markdownCollaborator.getMarkdown();
          if (changed && nextMarkdown !== previousMarkdown) {
            // 实时到达的正文可能先于目录刷新，直接从新正文发现缺失附件。
            void imageSync?.warmMarkdowns([nextMarkdown]).catch(() => undefined);
            syncMentionInboxFromMarkdown({
              previousMarkdown,
              nextMarkdown,
              docId: doc.id,
              docTitle: displayDocTitle(doc),
            });
            updateDocById(doc.id, (candidate) => ({
              ...candidate,
              markdown: nextMarkdown,
              updatedAt: new Date().toISOString(),
            }));
          }
        } else if (structuredCollaborator) {
          const previousContent = JSON.stringify(structuredCollaborator.getContent());
          structuredCollaborator.applyRemoteUpdate(update);
          const nextContent = structuredCollaborator.getContent();
          if (JSON.stringify(nextContent) !== previousContent) {
            updateDocById(doc.id, (candidate) => ({
              ...candidate,
              content: nextContent,
              updatedAt: new Date().toISOString(),
            }));
            if (active.id === doc.id && !deferStructuredRender) renderAll();
          }
        }
        const snapshot = markdownCollaborator?.encodeUpdate() ?? structuredCollaborator?.encodeUpdate();
        if (snapshot) {
          saveCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id), snapshot);
        }
      };
      const replayPendingBootstrapEdits = (): void => {
        if (markdownCollaborator && hasUnboundBootstrapEdit && bootstrapLocalMarkdown !== null && !replayedBootstrapEdit) {
          bootstrapReplayBase = markdownCollaborator.getMarkdown();
          const replayed = replayMarkdownEdit(
            bootstrapEditBaseMarkdown ?? "",
            bootstrapLocalMarkdown,
            bootstrapReplayBase,
          );
          // Never repaint an older canonical body over an edit that happened
          // while the room was joining. If fuzzy replay fails, retain the exact
          // local buffer and let the revision/history layer expose the conflict.
          if (!replayed.clean) {
            void getBackendDocDraft(workspaceId, doc.id).then((draft) => {
              if (draft) recoveryDrafts.set(doc.id, draft);
              renderDraftRecovery();
            });
            markDocumentLoadFailed(doc.id);
            throw new Error(t("editor.draftRecovery.description"));
          }
          const mergedMarkdown = replayed.markdown;
          markdownCollaborator.applyLocalMarkdown(mergedMarkdown);
          updateDocById(doc.id, (candidate) => ({
            ...candidate,
            markdown: mergedMarkdown,
            updatedAt: new Date().toISOString(),
          }));
          replayedBootstrapEdit = true;
        }
        if (
          structuredCollaborator
          && bootstrapBaseStructuredContent
          && bootstrapLocalStructuredContent
          && hasUnboundStructuredEdit
          && !replayedBootstrapStructuredEdit
        ) {
          const canonicalContent = structuredCollaborator.getContent();
          bootstrapStructuredReplayBase = canonicalContent;
          const replayed = mergeSyncValue(
            bootstrapBaseStructuredContent,
            bootstrapLocalStructuredContent,
            canonicalContent,
            "content",
          );
          if (replayed.conflicts.length > 0) {
            void getBackendDocDraft(workspaceId, doc.id).then((draft) => {
              if (draft) recoveryDrafts.set(doc.id, draft);
              renderDraftRecovery();
            });
            markDocumentLoadFailed(doc.id);
            throw new Error(t("editor.draftRecovery.description"));
          }
          const mergedContent = replayed.value;
          structuredCollaborator.applyLocalContent(mergedContent, canonicalContent);
          updateDocById(doc.id, (candidate) => ({
            ...candidate,
            content: structuredCollaborator!.getContent(),
            updatedAt: new Date().toISOString(),
          }));
          replayedBootstrapStructuredEdit = true;
          if (active.id === doc.id) renderAll();
        }
      };
      if (remoteState.length > 0) {
        applyRemoteState(remoteState, hasUnboundStructuredEdit);
        replayPendingBootstrapEdits();
        markCollaborationReady(doc);
      } else if (join.bootstrap_owner) {
        if (markdownCollaborator) {
          const seedMarkdown = (hasUnboundBootstrapEdit ? bootstrapLocalMarkdown : bootstrapBaseMarkdown) ?? doc.markdown;
          markdownCollaborator.applyLocalMarkdown(seedMarkdown);
          // After navigation, doc may already contain the unsaved local draft.
          // Equality with that cached body does not mean the edit was committed.
          // The recorded unbound edit is the evidence that a save is required.
          replayedBootstrapEdit = hasUnboundBootstrapEdit;
        } else if (structuredCollaborator && (doc.kind === "table" || doc.kind === "board")) {
          // An empty epoch can be the result of an authoritative history
          // rollback. The workbench which wins bootstrap may still have the
          // previous body cached, so always seed a new structured lineage from
          // the current REST item rather than from that cache.
          let seedContent = normalizeStructuredDocumentContent(doc.kind, doc.content ?? {});
          try {
            const authoritative = await session.loadItem(doc.id);
            if (authoritative.kind === doc.kind) {
              seedContent = normalizeStructuredDocumentContent(doc.kind, authoritative.content ?? {});
              if (!dirtyDocIds.has(doc.id)) {
                updateDocById(doc.id, (candidate) => ({
                  ...candidate,
                  title: authoritative.title,
                  revision: authoritative.revision,
                  updatedAt: authoritative.updatedAt,
                  content: seedContent,
                }));
              }
            }
          } catch {
            // The hydrated item remains a safe fallback for a genuinely new
            // room; normal revision checks still guard its subsequent save.
          }
          if (generation !== collaborativeTransportGeneration || active.id !== doc.id) return;
          structuredCollaborator.applyLocalContent(
            seedContent,
          );
          if (hasUnboundStructuredEdit && bootstrapLocalStructuredContent) {
            replayPendingBootstrapEdits();
          }
        }
        markCollaborationReady(doc);
      }
      // V1 使用短效房间票据连接原 WebSocket，V2 使用本地加密的记录同步。
      const transport = encryptedSession ? encryptedSession.encrypted.rooms.connect(doc.id, join.room_epoch) : (() => {
        const url = new URL(
          `/v1/workspaces/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(doc.id)}/collab`,
          JUSTWORK_BACKEND_URL,
        );
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        url.searchParams.set("ticket", join.ticket);
        url.searchParams.set("room_epoch", join.room_epoch);
        return createCollaborativeTransport(url.toString());
      })();
      activeCollaborativeItemId = doc.id;
      activeCollaborativeTransport = transport;
      const requestTransportRejoin = (): void => {
        if (active.id !== doc.id) return;
        void startCollaborativeTransport(active).catch(() => undefined);
      };
      const stopTransportStatus = transport.onStatus((readyState) => {
        if (isTransportUsable(readyState) || active.id !== doc.id) return;
        window.setTimeout(requestTransportRejoin, 250);
      });
      const activeCollaborator = markdownCollaborator ?? structuredCollaborator;
      if (!activeCollaborator) return;
      let replaySaveScheduled = false;
      const scheduleReplayedBootstrapSave = (): void => {
        if (replaySaveScheduled || (!replayedBootstrapEdit && !replayedBootstrapStructuredEdit)) return;
        replaySaveScheduled = true;
        const currentDoc = workspace.docs.find((candidate) => candidate.id === doc.id) ?? doc;
        if (markdownCollaborator && replayedBootstrapEdit) {
          const mergedMarkdown = markdownCollaborator.getMarkdown();
          pendingUnboundPageEditsByDoc.delete(doc.id);
          scheduleDocSave(
            doc.id,
            currentDoc.revision,
            { markdown: mergedMarkdown },
            currentDoc.title,
            bootstrapReplayBase,
            mergedMarkdown,
            0,
          );
          return;
        }
        if (structuredCollaborator && replayedBootstrapStructuredEdit) {
          scheduleDocSave(
            doc.id,
            currentDoc.revision,
            { content: structuredCollaborator.getContent() },
            currentDoc.title,
            "",
            "",
            0,
            { content: bootstrapStructuredReplayBase },
          );
        }
      };
      const stopCollaboratorUpdates = activeCollaborator.onUpdate((update, origin) => {
          if (origin !== "local" || !collaborationReadyDocIds.has(doc.id)) return;
          safeSendCollaborativeUpdate(
            transport.readyState,
            () => {
              transport.sendUpdate(update);
            },
            requestTransportRejoin,
          );
      });
      activeCollaborativeUnsubscribe = () => {
        stopCollaboratorUpdates();
        stopTransportStatus();
      };
      transport.onUpdate((update) => {
          applyRemoteState(update);
          replayPendingBootstrapEdits();
          markCollaborationReady(doc);
          if (replayedBootstrapEdit || replayedBootstrapStructuredEdit) {
            safeSendCollaborativeUpdate(
              transport.readyState,
              () => transport.sendUpdate(activeCollaborator.encodeUpdate()),
              requestTransportRejoin,
            );
            scheduleReplayedBootstrapSave();
          }
      });
      if (collaborationReadyDocIds.has(doc.id)) {
        markCollaborationReady(doc);
        if (structuredCollaborator && active.id === doc.id) {
          // The pending view deliberately renders the hydrated REST body. Swap
          // to the canonical structured snapshot only after the transport and
          // room lineage are ready, including when a cached snapshot made the
          // incoming update a byte-for-byte no-op.
          renderAll();
        }
        safeSendCollaborativeUpdate(
          transport.readyState,
          () => {
            transport.sendUpdate(activeCollaborator.encodeUpdate());
          },
          requestTransportRejoin,
        );
        scheduleReplayedBootstrapSave();
        const recoveryBase = recoveredBaseDocs.get(doc.id);
        const recovered = localCollaborativeDocCache.get(doc.id);
        if (recoveryBase && recovered && dirtyDocIds.has(doc.id) && !recoveryDrafts.has(doc.id)) {
          const patch: OfflineMutationPatch = {};
          if (recovered.title !== recoveryBase.title) patch.title = recovered.title;
          if (markdownCollaborator) patch.markdown = markdownCollaborator.getMarkdown();
          if (structuredCollaborator) patch.content = structuredCollaborator.getContent();
          const pending = pendingCollaborativeUpdatesByDoc.get(doc.id) ?? [];
          pending.push(activeCollaborator.encodeUpdate());
          pendingCollaborativeUpdatesByDoc.set(doc.id, pending);
          scheduleDocSave(doc.id, recoveryBase.revision, patch, recovered.title,
            recoveryBase.markdown, patch.markdown ?? recovered.markdown, 0,
            { title: recoveryBase.title, content: recoveryBase.content });
        }
      } else {
        window.setTimeout(() => {
          if (active.id !== doc.id || collaborationReadyDocIds.has(doc.id)) return;
          stopActiveCollaborativeTransport();
          void startCollaborativeTransport(doc).catch(() => undefined);
        }, 3_250);
      }
      return;
    };
    // Loading and cache updates must never rewrite user-authored Markdown.
    const normalizeLoadedDoc = (doc: WorkspaceDoc): WorkspaceDoc => normalizeLegacyWelcomeDoc(doc);
    if (active.kind !== "welcome") {
      const normalizedActive = normalizeLoadedDoc(active);
      markDocHydrated(normalizedActive.id);
      // The collaborator is deliberately unseeded until it receives the relay
      // bootstrap. Keep the authoritative item body visible in the meantime.
      active = normalizedActive;
      workspace = {
        ...workspace,
        docs: workspace.docs.map((d) => (d.id === active.id ? active : d)),
        activeDocId: active.id,
      };
    }

    participantNickname = await ensureNickname();
    if (!participantNickname) participantNickname = "Guest";
    await upsertWorkspaceJoinedMembers(localStorageArea, workspaceId, [{
      displayName: participantNickname,
      userId: identity.userId,
      source: "local",
    }]);

    let inboxState: LocalInboxState = { notifications: [] };
    const inboxStatePromise = loadLocalInboxState(localStorageArea, workspaceId, identity.userId);
    let joinedMembers: WorkspaceJoinedMember[] = await loadWorkspaceJoinedMembers(localStorageArea, workspaceId);
    let peopleEntries: WorkspacePeopleEntry[] = mergeWorkspacePeople(joinedMembers, communityState.members);
    const mentionPicker = createMentionPicker({
      document,
      labels: {
        empty: t("mention.empty"),
      },
      onSelect: (candidate) => {
        if (!editor || active.kind !== "page" || active.id === WELCOME_DOC_ID) return;
        const token = encodeMentionToken({
          mentionId: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          userId: candidate.userId,
          displayName: candidate.displayName,
        });
        if (editor.replaceActiveMention(token)) {
          editor.focus();
          mentionPicker.close();
        }
      },
    });

    const workspaceMentionCandidates = () => peopleEntries
      .filter((member) => typeof member.userId === "string" && member.userId.trim())
      .map((member) => ({
        userId: member.userId as string,
        displayName: member.displayName,
      }));

    const updateMentionPicker = (queryState: { query: string; left: number; top: number; lineHeight: number } | null): void => {
      if (!queryState || active.kind !== "page" || active.id === WELCOME_DOC_ID) {
        mentionPicker.close();
        return;
      }
      mentionPicker.open(queryState, workspaceMentionCandidates());
    };

    const syncMentionInboxFromMarkdown = (params: {
      previousMarkdown: string;
      nextMarkdown: string;
      docId: string;
      docTitle: string;
    }): void => {
      const notifications = extractMentionNotifications({
        previousMarkdown: params.previousMarkdown,
        nextMarkdown: params.nextMarkdown,
        workspaceId,
        docId: params.docId,
        docTitle: params.docTitle,
        recipientUserId: identity.userId,
      });
      if (notifications.length === 0) return;
      void appendMentionNotificationsWithCooldown(
        localStorageArea,
        workspaceId,
        identity.userId,
        notifications,
      ).then((result) => {
        if (result.added.length === 0) return;
        inboxState = result.state;
        renderInboxPanel();
      }).catch(() => undefined);
    };

    const rebuildPeopleEntries = (): void => {
      peopleEntries = mergeWorkspacePeople(joinedMembers, communityState.members);
    };

    const refreshJoinedMembers = async (): Promise<void> => {
      try {
        const activeMembers = memberSession ? new Set((await backendClient.listRegisteredMemberIds(workspaceId)).member_ids) : undefined;
        const apiMembers = (await session.listMembers()).filter((member) => !activeMembers || activeMembers.has(member.user_id)).map((member) => ({
          displayName: member.display_name, userId: member.user_id,
          source: "profile" as const, lastSeenAt: member.updated_at,
        }));
        if (activeMembers) {
          joinedMembers = joinedMembers.filter((member) => member.userId && activeMembers.has(member.userId));
          communityState = {
            ...communityState, members: communityState.members.filter((member) => member.userId && activeMembers.has(member.userId)),
          };
        }
        if (apiMembers && apiMembers.length > 0) {
          joinedMembers = await upsertWorkspaceJoinedMembers(
            localStorageArea,
            workspaceId,
            apiMembers.map((member) => ({
              displayName: member.displayName,
              userId: member.userId,
              source: member.source,
              seenAt: member.lastSeenAt,
            })),
          );
        }
      } catch {
        joinedMembers = await loadWorkspaceJoinedMembers(localStorageArea, workspaceId);
      }
      rebuildPeopleEntries();
    };

    await refreshJoinedMembers();

    const renderPeoplePanel = (): void => {
      rebuildPeopleEntries();
      workspacePeopleCount.textContent = String(peopleEntries.length);
      workspacePeopleList.innerHTML = "";
      if (peopleEntries.length === 0) {
        const empty = document.createElement("p");
        empty.className = "workspace-people-empty";
        empty.textContent = t("sidebar.peopleEmpty");
        workspacePeopleList.appendChild(empty);
        return;
      }
      for (const member of peopleEntries) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "workspace-people-chip";
        chip.title = `@${member.displayName}`;
        chip.addEventListener("click", () => {
          void navigator.clipboard.writeText(`@${member.displayName}`).catch(() => undefined);
          saveStatus(saveStatusEl, t("status.copied"));
        });

        const avatar = document.createElement("span");
        avatar.className = "workspace-people-avatar";
        avatar.textContent = member.displayName.trim().slice(0, 1).toUpperCase() || "?";

        const body = document.createElement("span");
        body.className = "workspace-people-body";
        const name = document.createElement("span");
        name.className = "workspace-people-name";
        name.textContent = member.displayName;
        const note = document.createElement("span");
        note.className = "workspace-people-note";
        note.textContent = member.isOnline
          ? `${t("status.online")} · ${t("sidebar.peopleMention")}`
          : t("sidebar.peopleMention");
        body.appendChild(name);
        body.appendChild(note);

        chip.appendChild(avatar);
        chip.appendChild(body);
        workspacePeopleList.appendChild(chip);
      }
    };

    const renderInboxPanel = (): void => {
      const unreadCount = inboxState.notifications.filter((notification) => !notification.isRead).length;
      workspaceMessageDrawerCount.textContent = t("drawer.message.unreadCount", { count: unreadCount });
      workspaceMessageUnreadBadge.hidden = unreadCount === 0;
      workspaceMessageUnreadBadge.textContent = String(unreadCount);
      renderPeoplePanel();

      workspaceMessageMembers.innerHTML = "";
      if (peopleEntries.length === 0) {
        const empty = document.createElement("p");
        empty.className = "workspace-message-empty";
        empty.textContent = t("drawer.message.membersEmpty");
        workspaceMessageMembers.appendChild(empty);
      } else {
        for (const member of peopleEntries) {
          const chip = document.createElement("div");
          chip.className = "workspace-message-member-chip";
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = member.isOnline ? `${member.displayName} · ${t("status.online")}` : member.displayName;
          button.addEventListener("click", () => {
            void navigator.clipboard.writeText(`@${member.displayName}`).catch(() => undefined);
          });
          chip.appendChild(button);
          workspaceMessageMembers.appendChild(chip);
        }
      }

      workspaceMessageLog.innerHTML = "";
      if (inboxState.notifications.length === 0) {
        const empty = document.createElement("p");
        empty.className = "workspace-message-empty";
        empty.textContent = t("drawer.message.empty");
        workspaceMessageLog.appendChild(empty);
      } else {
        for (const notification of inboxState.notifications) {
          const row = document.createElement("div");
          row.className = `workspace-message-row workspace-inbox-row${notification.isRead ? "" : " is-unread"}`;
          const openBtn = document.createElement("button");
          openBtn.type = "button";
          openBtn.className = "workspace-inbox-open-btn";
          openBtn.addEventListener("click", () => {
            void (async () => {
              if (!notification.isRead) {
                inboxState = await markLocalInboxNotificationRead(
                  localStorageArea,
                  workspaceId,
                  identity.userId,
                  notification.id,
                );
              }
              const targetDoc = workspace.docs.find((doc) => doc.id === notification.docId);
              if (targetDoc) {
                switchActiveDoc(targetDoc);
              }
              renderInboxPanel();
              closeMessageDrawer();
            })();
          });

          const avatar = document.createElement("div");
          avatar.className = "workspace-message-avatar";
          avatar.textContent = notification.docTitle.trim().slice(0, 1).toUpperCase() || "!";
          const card = document.createElement("div");
          card.className = "workspace-message-card";
          const meta = document.createElement("div");
          meta.className = "workspace-message-meta";
          const title = document.createElement("span");
          title.className = "workspace-message-author";
          title.textContent = notification.docTitle;
          const timeEl = document.createElement("span");
          timeEl.textContent = new Date(notification.createdAt).toLocaleTimeString(i18n.locale, {
            hour: "2-digit",
            minute: "2-digit",
          });
          meta.appendChild(title);
          meta.appendChild(timeEl);
          const text = document.createElement("p");
          text.className = "workspace-message-text";
          text.textContent = notification.mentionText;
          card.appendChild(meta);
          card.appendChild(text);
          openBtn.appendChild(avatar);
          openBtn.appendChild(card);
          row.appendChild(openBtn);
          if (notification.isRead) {
            const deleteBtn = document.createElement("button");
            deleteBtn.type = "button";
            deleteBtn.className = "workspace-message-delete-read-btn";
            deleteBtn.textContent = t("doc.deleteForever");
            deleteBtn.setAttribute("aria-label", t("doc.deleteForever"));
            deleteBtn.addEventListener("click", () => {
              void (async () => {
                inboxState = await dismissLocalInboxNotification(
                  localStorageArea,
                  workspaceId,
                  identity.userId,
                  notification.id,
                );
                renderInboxPanel();
              })();
            });
            row.appendChild(deleteBtn);
          }
          workspaceMessageLog.appendChild(row);
        }
      }
      workspaceMessageLog.scrollTop = workspaceMessageLog.scrollHeight;
    };
    void inboxStatePromise.then((state) => {
      inboxState = state;
      renderInboxPanel();
    });

    closeMessageDrawer = (): void => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && workspaceMessageDrawerRoot.contains(activeEl)) activeEl.blur();
      workspaceMessageDrawerRoot.classList.remove("is-open");
      workspaceMessageDrawerRoot.setAttribute("aria-hidden", "true");
      workspaceMessageDrawerOpenBtn.setAttribute("aria-expanded", "false");
    };

    const openMessageDrawer = (): void => {
      closeWorkspaceInfoDrawer();
      closeHistoryDrawer();
      closeConnectAgentDialog();
      workspaceMessageDrawerRoot.classList.add("is-open");
      workspaceMessageDrawerRoot.setAttribute("aria-hidden", "false");
      workspaceMessageDrawerOpenBtn.setAttribute("aria-expanded", "true");
      void refreshJoinedMembers().then(() => renderInboxPanel()).catch(() => renderInboxPanel());
    };

    workspaceMessageDrawerCloseBtn.addEventListener("click", closeMessageDrawer);
    workspaceMessageDrawerBackdrop.addEventListener("click", closeMessageDrawer);
    workspaceMessageMarkReadBtn?.addEventListener("click", () => {
      void (async () => {
        inboxState = await markAllLocalInboxNotificationsRead(localStorageArea, workspaceId, identity.userId);
        renderInboxPanel();
      })();
    });
    workspaceMessageDrawerOpenBtn.addEventListener("click", () => {
      openMessageDrawer();
    });

    imageSync = await createWorkspaceImageSync({
      workspaceId,
      baseUrl: JUSTWORK_BACKEND_URL,
      joinRelay: () => session.joinRelay(),
      encrypted: encryptedSession?.encrypted,
      sessionId,
      displayName: participantNickname,
      userId: identity.userId,
      onAssetChanged: () => {
        // 仅更新图片节点，补图时保留正在输入的正文和选区。
        imageSync?.refreshAssetUrls(markdownHost);
      },
      onWorkspaceInvalidated: () => {
        // Workspace metadata, structure, trash, and member changes share this
        // durable invalidation channel. The operation journal overlays local
        // optimistic state while the fresh tree is loaded.
        scheduleTreeRefresh(40);
      },
      onCommunityStateChange: (nextState) => {
        communityState = nextState;
        void upsertWorkspaceJoinedMembers(
          localStorageArea,
          workspaceId,
          nextState.members.map((member) => ({
            displayName: member.displayName,
            userId: member.userId ?? null,
            source: "presence",
            seenAt: member.joinedAt,
          })),
        ).then((nextJoinedMembers) => {
          joinedMembers = nextJoinedMembers;
          rebuildPeopleEntries();
          renderInboxPanel();
        }).catch(() => {
          renderInboxPanel();
        });
      },
    });
    console.debug("[mount] image sync ready", workspaceId);
    void imageSync.warmMarkdowns(workspace.docs.map((doc) => doc.markdown)).catch(() => undefined);
    console.debug("[mount] markdown warm complete", workspaceId);
    renderInboxPanel();

    const replaceDoc = (doc: WorkspaceDoc): void => {
      const normalized = normalizeLoadedDoc(doc);
      active = normalized;
      localCollaborativeDocCache.set(normalized.id, normalized);
      workspace = {
        ...workspace,
        docs: workspace.docs.some((d) => d.id === normalized.id)
          ? workspace.docs.map((d) => (d.id === normalized.id ? normalized : d))
          : [...workspace.docs, normalized],
        activeDocId: normalized.id,
      };
    };

    const isFolderCollapsed = (doc: WorkspaceDoc): boolean => (
      doc.kind === "folder" && collapsedFolderIds.has(doc.id)
    );

    const toggleFolderCollapsed = (doc: WorkspaceDoc): void => {
      if (doc.kind !== "folder") return;
      if (collapsedFolderIds.has(doc.id)) {
        collapsedFolderIds.delete(doc.id);
      } else {
        collapsedFolderIds.add(doc.id);
      }
      renderAll();
    };

    const updateDocById = (docId: string, update: (doc: WorkspaceDoc) => WorkspaceDoc): WorkspaceDoc | null => {
      const current = workspace.docs.find((doc) => doc.id === docId);
      if (!current) return null;
      const next = normalizeLoadedDoc(update(current));
      localCollaborativeDocCache.set(docId, next);
      markDocHydrated(docId);
      workspace = {
        ...workspace,
        docs: workspace.docs.map((doc) => (doc.id === docId ? next : doc)),
      };
      if (active.id === docId) {
        active = next;
      }
      return next;
    };

    const snapshotWorkspaceState = (): { workspace: WorkspaceDocsState; active: WorkspaceDoc } => ({
      workspace: {
        ...workspace,
        docs: workspace.docs.map((doc) => ({ ...doc })),
      },
      active: { ...active },
    });

    const restoreWorkspaceState = (snapshot: { workspace: WorkspaceDocsState; active: WorkspaceDoc }): void => {
      workspace = {
        ...snapshot.workspace,
        docs: snapshot.workspace.docs.map((doc) => normalizeLoadedDoc({ ...doc })),
      };
      active = workspace.docs.find((doc) => doc.id === snapshot.active.id) ?? normalizeLoadedDoc(snapshot.active);
    };

    const applyOptimisticTrash = (itemId: string): void => {
      const updatedAt = new Date().toISOString();
      workspace = applyOptimisticTrashState(workspace, itemId, updatedAt);
      for (const doc of workspace.docs) {
        localCollaborativeDocCache.set(doc.id, doc);
      }
      active = workspace.docs.find((doc) => doc.id === workspace.activeDocId) ?? active;
    };

    const isStructuredDoc = (doc: WorkspaceDoc): boolean => doc.kind === "table" || doc.kind === "board";

    const createLocalizedDefaultTableContent = (): TableDocumentContent => createDefaultTableContent({
      nameColumn: t("structured.table.defaultNameColumn"),
      notesColumn: t("structured.table.defaultNotesColumn"),
      untitledRow: t("structured.table.defaultUntitledRow"),
      sheetName: t("structured.table.defaultSheetName"),
      locale: i18n.locale,
    });

    const createLocalizedDefaultBoardContent = (): BoardDocumentContent => createDefaultBoardContent({
      templateTitle: t("structured.board.defaultTemplateTitle"),
      untitledCard: t("structured.board.untitledCard"),
      summaryField: t("structured.board.defaultSummaryField"),
      detailsField: t("structured.board.defaultDetailsField"),
      todoColumn: t("structured.board.defaultTodoColumn"),
      doingColumn: t("structured.board.defaultDoingColumn"),
      doneColumn: t("structured.board.defaultDoneColumn"),
    });

    const normalizedContentForDoc = (doc: WorkspaceDoc): WorkspaceDocContent | null => {
      if (doc.kind === "table") {
        const collaborator = collaborativeStructuredDocs.get(doc.id);
        return collaborator && collaborationReadyDocIds.has(doc.id)
          ? collaborator.getContent()
          : normalizeStructuredDocumentContent("table", doc.content ?? createLocalizedDefaultTableContent());
      }
      if (doc.kind === "board") {
        const collaborator = collaborativeStructuredDocs.get(doc.id);
        return collaborator && collaborationReadyDocIds.has(doc.id)
          ? collaborator.getContent()
          : normalizeStructuredDocumentContent("board", doc.content ?? createLocalizedDefaultBoardContent());
      }
      return null;
    };

    const folderChildren = (folderId: string): WorkspaceDoc[] => (
      workspace.docs
        .filter((doc) => doc.parentId === folderId && !doc.inTrash)
        .sort(compareDocumentOrder)
    );

    const renderFolderSurface = (doc: WorkspaceDoc): void => {
      structuredSurfaceDocId = doc.id;
      structuredSurfaceKind = doc.kind;
      structuredHost.replaceChildren();
      const surface = document.createElement("section");
      surface.className = "folder-surface";

      const children = folderChildren(doc.id);
      if (children.length === 0) {
        const empty = document.createElement("p");
        empty.className = "folder-surface-empty";
        empty.textContent = t("doc.folderEmpty");
        surface.appendChild(empty);
        structuredHost.appendChild(surface);
        return;
      }

      const list = document.createElement("div");
      list.className = "folder-surface-list";
      for (const child of children) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "folder-surface-item";
        row.addEventListener("click", () => {
          switchActiveDoc(child);
        });

        const icon = document.createElement("span");
        icon.className = "folder-surface-item-icon";
        icon.textContent = displayDocIcon(child) || "\u2192";
        icon.setAttribute("aria-hidden", "true");

        const body = document.createElement("span");
        body.className = "folder-surface-item-body";

        const title = document.createElement("span");
        title.className = "folder-surface-item-title";
        title.textContent = displayDocTitle(child);

        const meta = document.createElement("span");
        meta.className = "folder-surface-item-meta";
        meta.textContent = docKindLabel(child);

        body.append(title, meta);
        row.append(icon, body);
        list.appendChild(row);
      }

      surface.appendChild(list);
      structuredHost.appendChild(surface);
    };

    const renderStructuredLoadingSurface = (): void => {
      const surface = document.createElement("div");
      surface.className = "structured-surface structured-loading-surface";
      surface.textContent = t("status.loading");
      structuredHost.appendChild(surface);
    };

    const shouldRenderStructuredLoading = (doc: WorkspaceDoc): boolean => {
      if (!isStructuredDoc(doc)) return false;
      if (isCreatePendingDocId(doc.id)) return false;
      if (dirtyDocIds.has(doc.id)) return false;
      if (hydratedDocIds.has(doc.id)) return false;
      if (collaborationReadyDocIds.has(doc.id)) return false;
      return doc.content == null;
    };

    const renderStructuredSurface = (doc: WorkspaceDoc): void => {
      if (doc.kind === "folder") {
        tableView?.destroy?.();
        boardView?.destroy?.();
        tableView = undefined;
        boardView = undefined;
        renderFolderSurface(doc);
        return;
      }
      if (shouldRenderStructuredLoading(doc)) {
        tableView?.destroy?.();
        boardView?.destroy?.();
        tableView = undefined;
        boardView = undefined;
        structuredSurfaceDocId = null;
        structuredSurfaceKind = null;
        structuredHost.replaceChildren();
        renderStructuredLoadingSurface();
        return;
      }
      if (doc.kind === "table") {
        const content = normalizedContentForDoc(doc) as TableDocumentContent;
        if (tableView && structuredSurfaceDocId === doc.id && structuredSurfaceKind === doc.kind) {
          tableView.update(content);
          return;
        }
        tableView?.destroy?.();
        boardView?.destroy?.();
        tableView = undefined;
        boardView = undefined;
        structuredHost.replaceChildren();
        const view = createTableView({
          document,
          content,
          labels: {
            addColumn: t("structured.table.addColumn"),
            addRow: t("structured.table.addRow"),
            deleteColumn: t("structured.table.deleteColumn"),
            deleteRow: t("structured.table.deleteRow"),
            freezeHeader: t("structured.table.freezeHeader"),
            addSheet: t("structured.table.addSheet"),
            createSheet: t("structured.table.createSheet"),
            cancelSheet: t("structured.table.cancelSheet"),
            sheetNamePlaceholder: t("structured.table.sheetNamePlaceholder"),
          },
          locale: i18n.locale,
          onChange: (nextContent, viewBaseContent) => {
            if (active.id !== doc.id) return nextContent;
            if (isCreatePendingDocId(doc.id) || isCreatePendingDocId(active.id)) {
              stageOptimisticCreatePatch(optimisticCreatePatches, doc.id, { content: nextContent });
              commitLocalEdit(doc.id, { content: nextContent });
              return nextContent;
            }
            const previousContent = viewBaseContent;
            const expectedRevision = active.revision;
            if (!collaborationReadyDocIds.has(doc.id)) {
              // Until the canonical CRDT lineage arrives, the rendered REST
              // body is authoritative. Applying a delta to the newly-created
              // empty Y.Doc would erase every untouched cell.
              commitLocalEdit(doc.id, { content: nextContent });
              return nextContent;
            }
            const collaborator = getStructuredCollaboratorForDoc(doc);
            if (!syncValuesEqual(collaborator.getContent(), viewBaseContent)) {
              invalidateStaleStructuredCollaborator(doc, viewBaseContent);
              commitLocalEdit(doc.id, { content: nextContent });
              scheduleDocSave(doc.id, expectedRevision, { content: nextContent }, active.title, "", "", 180, {
                content: previousContent,
              });
              return nextContent;
            }
            collaborator.applyLocalContent(nextContent, viewBaseContent);
            const convergedContent = collaborator.getContent();
            saveCollaborativeSnapshot(
              collaborativeMarkdownSnapshotKey(workspaceId, doc.id),
              collaborator.encodeUpdate(),
            );
            commitLocalEdit(doc.id, { content: convergedContent });
            scheduleDocSave(doc.id, expectedRevision, { content: convergedContent }, active.title, "", "", 180, {
              content: previousContent,
            });
            return convergedContent as TableDocumentContent;
          },
        });
        tableView = view;
        structuredSurfaceDocId = doc.id;
        structuredSurfaceKind = doc.kind;
        structuredHost.appendChild(view.element);
        return;
      }
      if (doc.kind === "board") {
        const content = normalizedContentForDoc(doc) as BoardDocumentContent;
        if (boardView && structuredSurfaceDocId === doc.id && structuredSurfaceKind === doc.kind) {
          boardView.update(content);
          return;
        }
        tableView?.destroy?.();
        boardView?.destroy?.();
        tableView = undefined;
        boardView = undefined;
        structuredHost.replaceChildren();
        const view = createBoardView({
          document,
          content,
          initialTemplateCollapsed: boardTemplateCollapsedState.get(doc.id) ?? false,
          onTemplateCollapsedChange: (collapsed) => {
            boardTemplateCollapsedState.set(doc.id, collapsed);
          },
          labels: {
            addColumn: t("structured.board.addColumn"),
            addCard: t("structured.board.addCard"),
            deleteColumn: t("structured.board.deleteColumn"),
            deleteCard: t("structured.board.deleteCard"),
            addField: t("structured.board.addField"),
            removeField: t("structured.board.removeField"),
            template: t("structured.board.template"),
            expand: t("structured.board.expand"),
            collapse: t("structured.board.collapse"),
            columnTemplate: t("structured.board.columnTemplate"),
            card: t("structured.board.card"),
            close: t("structured.board.close"),
            untitledCard: t("structured.board.untitledCard"),
            noDetails: t("structured.board.noDetails"),
            columnColor: t("structured.board.columnColor"),
            newColumn: t("structured.board.newColumn"),
            newField: t("structured.board.newField"),
            statuses: {
              todo: t("structured.board.statusTodo"),
              doing: t("structured.board.statusDoing"),
              done: t("structured.board.statusDone"),
              paused: t("structured.board.statusPaused"),
            },
          },
          onChange: (nextContent, viewBaseContent) => {
            if (active.id !== doc.id) return nextContent;
            if (isCreatePendingDocId(doc.id) || isCreatePendingDocId(active.id)) {
              stageOptimisticCreatePatch(optimisticCreatePatches, doc.id, { content: nextContent });
              commitLocalEdit(doc.id, { content: nextContent });
              return nextContent;
            }
            const previousContent = viewBaseContent;
            const expectedRevision = active.revision;
            if (!collaborationReadyDocIds.has(doc.id)) {
              // Keep the hydrated board as the edit base while realtime state
              // is joining; an empty collaborator must never replace cards.
              commitLocalEdit(doc.id, { content: nextContent });
              return nextContent;
            }
            const collaborator = getStructuredCollaboratorForDoc(doc);
            if (!syncValuesEqual(collaborator.getContent(), viewBaseContent)) {
              invalidateStaleStructuredCollaborator(doc, viewBaseContent);
              commitLocalEdit(doc.id, { content: nextContent });
              scheduleDocSave(doc.id, expectedRevision, { content: nextContent }, active.title, "", "", 180, {
                content: previousContent,
              });
              return nextContent;
            }
            collaborator.applyLocalContent(nextContent, viewBaseContent);
            const convergedContent = collaborator.getContent();
            saveCollaborativeSnapshot(
              collaborativeMarkdownSnapshotKey(workspaceId, doc.id),
              collaborator.encodeUpdate(),
            );
            commitLocalEdit(doc.id, { content: convergedContent });
            scheduleDocSave(doc.id, expectedRevision, { content: convergedContent }, active.title, "", "", 180, {
              content: previousContent,
            });
            return convergedContent as BoardDocumentContent;
          },
        });
        boardView = view;
        structuredSurfaceDocId = doc.id;
        structuredSurfaceKind = doc.kind;
        structuredHost.appendChild(view.element);
      }
    };

    const removeDocById = (docId: string): void => {
      creatingDocIds.delete(docId);
      localCollaborativeDocCache.delete(docId);
      clearOptimisticCreatePatch(optimisticCreatePatches, docId);
      hydratedDocIds.delete(docId);
      boardTemplateCollapsedState.delete(docId);
      const nextDocs = workspace.docs.filter((doc) => doc.id !== docId);
      workspace = {
        ...workspace,
        docs: nextDocs,
        activeDocId: active.id === docId ? (nextDocs[0]?.id ?? WELCOME_DOC_ID) : workspace.activeDocId,
      };
      if (active.id === docId) {
        const fallback = nextDocs.find((doc) => doc.id === workspace.activeDocId) ?? nextDocs[0] ?? active;
        active = fallback;
        stopActiveCollaborativeTransport();
        bindEditorToActiveDoc();
      }
    };

    const bindEditorToActiveDoc = (): void => {
      if (!editor) return;
      if (isCreatePendingDocId(active.id)) {
        editor.bindCollaborator(undefined);
        stopActiveCollaborativeTransport();
        return;
      }
      if (active.kind === "table" || active.kind === "board") {
        editor.bindCollaborator(undefined);
        if (!hydratedDocIds.has(active.id) && active.content == null) {
          setCollaborationSurfacePending(active, true);
          stopActiveCollaborativeTransport();
          return;
        }
        getStructuredCollaboratorForDoc(active);
        setCollaborationSurfacePending(active, !collaborationReadyDocIds.has(active.id));
        void startCollaborativeTransport(active).catch(() => undefined);
        return;
      }
      if (active.kind !== "page" || active.id === WELCOME_DOC_ID) {
        editor.bindCollaborator(undefined);
        stopActiveCollaborativeTransport();
        return;
      }
      if (!hydratedDocIds.has(active.id)) {
        // Tree entries intentionally omit document bodies. Even a non-empty
        // summary/local value is not authoritative enough to seed or bind Yjs.
        editor.bindCollaborator(undefined);
        setMarkdownBodyLoading(true);
        stopActiveCollaborativeTransport();
        return;
      }
      const collaborator = getCollaboratorForDoc(active);
      if (!collaborationReadyDocIds.has(active.id)) {
        editor.bindCollaborator(undefined);
        setCollaborationSurfacePending(active, true);
        void startCollaborativeTransport(active).catch(() => undefined);
        return;
      }
      void startCollaborativeTransport(active).catch(() => undefined);
      editor.bindCollaborator({
        collaborator,
        storageKey: collaborativeMarkdownSnapshotKey(workspaceId, active.id),
      });
    };

    let treeRefreshTimer: number | undefined;
    const scheduleTreeRefresh = (delayMs = 4_000): void => {
      if (treeRefreshTimer !== undefined) {
        window.clearTimeout(treeRefreshTimer);
      }
      treeRefreshTimer = window.setTimeout(() => {
        treeRefreshTimer = undefined;
        void (async () => {
          try {
            await persistRefreshTree();
            renderAll();
          } catch {
            // Background refresh is best-effort; don't interrupt the active editor flow.
          }
        })();
      }, delayMs);
    };

    type PendingSaveRequest = {
      itemId: string;
      seq: number;
      mutationId: string;
      expectedRevision: number;
      patch: OfflineMutationPatch;
      previousMarkdown: string;
      nextMarkdown: string;
      nextTitle: string;
      previousTitle?: string;
      previousContent?: WorkspaceDocContent | null;
      doneText: string;
      usesDraftQueue: boolean;
      localGeneration: number;
    };

    type SavePatchResult =
      | { status: "saved"; doc: WorkspaceDoc }
      | { status: "skipped" };

    const docSaveQueues = new Map<string, Promise<void>>();
    const waitForDocSaveQueueToSettle = async (itemId: string): Promise<void> => {
      const queue = docSaveQueues.get(itemId);
      if (queue) await waitForPendingDocSavesToSettle(queue);
    };
    const waitForAllDocSaveQueuesToSettle = async (): Promise<void> => {
      // A completion callback can enqueue a follow-up request. Keep draining until
      // the map is empty instead of taking a single stale Promise snapshot.
      while (docSaveQueues.size > 0) {
        await Promise.all(
          [...docSaveQueues.values()].map((queue) => waitForPendingDocSavesToSettle(queue)),
        );
      }
    };
    const localEditGenerationByDoc = new Map<string, number>();

    const savePatchWithConflictRetry = async (
      itemId: string,
      patch: OfflineMutationPatch,
      expectedRevision: number,
      mutationId: string,
      base?: { title?: string; content?: WorkspaceDocContent | null },
    ): Promise<SavePatchResult> => {
      const markdownCollaborator = collaborativeMarkdownDocs.get(itemId);
      const structuredCollaborator = collaborativeStructuredDocs.get(itemId);
      let revision = expectedRevision;
      let nextPatch = patch;
      let lastConflict: BackendApiError | undefined;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const pendingCollaborativeUpdates = pendingCollaborativeUpdatesByDoc.get(itemId) ?? [];
        const pendingUpdateCount = pendingCollaborativeUpdates.length;
        if (
          nextPatch.markdown !== undefined
          && !shouldPersistCollaborativeMarkdown(
            Boolean(markdownCollaborator),
            collaborationReadyDocIds.has(itemId),
            pendingUpdateCount,
          )
        ) {
          const metadataOnlyPatch = { ...nextPatch };
          delete metadataOnlyPatch.markdown;
          if (Object.keys(metadataOnlyPatch).length === 0) {
            return { status: "saved", doc: await session.loadItem(itemId) };
          }
          nextPatch = metadataOnlyPatch;
        }
        const activeCollaborator = nextPatch.markdown !== undefined
          ? markdownCollaborator
          : nextPatch.content !== undefined
            ? structuredCollaborator
            : undefined;
        const collaborativeUpdate = activeCollaborator
          && collaborationReadyDocIds.has(itemId)
          && pendingUpdateCount > 0
          ? encodeCollaborativeUpdate(mergeUpdates(pendingCollaborativeUpdates.slice(0, pendingUpdateCount)))
          : undefined;
        const collaborativeEpoch = collaborativeUpdate ? collaborationEpochByDoc.get(itemId) : undefined;
        try {
          const savedDoc = await session.saveItem(itemId, {
              ...nextPatch,
              collaborativeUpdate,
              collaborativeEpoch,
              expectedRevision: revision,
              mutationId,
            });
          if (collaborativeUpdate && pendingUpdateCount > 0) {
            const currentPending = pendingCollaborativeUpdatesByDoc.get(itemId);
            if (currentPending === pendingCollaborativeUpdates) {
              currentPending.splice(0, Math.min(pendingUpdateCount, currentPending.length));
              if (currentPending.length === 0) pendingCollaborativeUpdatesByDoc.delete(itemId);
            }
          }
          return { status: "saved", doc: savedDoc };
        } catch (error) {
          if (!(error instanceof BackendApiError) || error.code !== "conflict") throw error;
          lastConflict = error;
        }
        const latest = await session.loadItem(itemId);
        if (shouldSkipDocSave(blockedDocSaveIds, itemId, latest)) {
          return { status: "skipped" };
        }
        const mergedPatch: OfflineMutationPatch = {};
        if (nextPatch.markdown !== undefined) {
          if (!markdownCollaborator || !collaborationReadyDocIds.has(itemId)) throw lastConflict;
          const canonicalState = await session.loadCollaborativeMarkdownState(itemId);
          const currentEpoch = collaborationEpochByDoc.get(itemId);
          if (!currentEpoch || canonicalState.room_epoch !== currentEpoch) {
            throw new Error("Collaborative room changed; refusing to merge an unrelated document history");
          }
          const canonicalUpdate = decodeCollaborativeUpdate(canonicalState.snapshot_base64);
          if (canonicalUpdate.length > 0) {
            markdownCollaborator.applyRemoteUpdate(canonicalUpdate);
            saveCollaborativeSnapshot(
              collaborativeMarkdownSnapshotKey(workspaceId, itemId),
              markdownCollaborator.encodeUpdate(),
            );
          }
          mergedPatch.markdown = markdownCollaborator.getMarkdown();
        }
        if (nextPatch.title !== undefined) {
          if (base?.title === undefined) throw lastConflict;
          const mergedTitle = mergeSyncValue(base.title, nextPatch.title, latest.title, "title");
          if (mergedTitle.conflicts.length > 0) throw lastConflict;
          if (!syncValuesEqual(mergedTitle.value, latest.title)) mergedPatch.title = mergedTitle.value;
        }
        if (nextPatch.content !== undefined) {
          if (!structuredCollaborator || !collaborationReadyDocIds.has(itemId)) throw lastConflict;
          const canonicalState = await session.loadCollaborativeMarkdownState(itemId);
          const currentEpoch = collaborationEpochByDoc.get(itemId);
          if (!currentEpoch || canonicalState.room_epoch !== currentEpoch) {
            throw new Error("Collaborative room changed; refusing to merge unrelated structured history");
          }
          const canonicalUpdate = decodeCollaborativeUpdate(canonicalState.snapshot_base64);
          if (canonicalUpdate.length > 0) {
            structuredCollaborator.applyRemoteUpdate(canonicalUpdate);
            saveCollaborativeSnapshot(
              collaborativeMarkdownSnapshotKey(workspaceId, itemId),
              structuredCollaborator.encodeUpdate(),
            );
          }
          const mergedContent = structuredCollaborator.getContent();
          if (!syncValuesEqual(mergedContent, latest.content ?? null)) mergedPatch.content = mergedContent;
        }
        if (Object.keys(mergedPatch).length === 0) {
          return { status: "saved", doc: latest };
        }
        nextPatch = mergedPatch;
        revision = latest.revision;
      }
      throw lastConflict ?? new Error("document conflict retry exhausted");
    };

    const commitLocalEdit = (itemId: string, patch: OfflineMutationPatch): void => {
      const currentDoc = workspace.docs.find((doc) => doc.id === itemId);
      const baseRevision = currentDoc?.revision ?? 0;
      dirtyDocIds.add(itemId);
      localEditGenerationByDoc.set(itemId, (localEditGenerationByDoc.get(itemId) ?? 0) + 1);
      if (!isCreatePendingDocId(itemId)) {
        recordLocalEditOperation(itemId, baseRevision, patch);
      }
      if (isCreatePendingDocId(itemId)) {
        stageOptimisticCreatePatch(optimisticCreatePatches, itemId, patch);
      }
      const nextDoc = updateDocById(itemId, (doc) => ({
        ...doc,
        title: patch.title ?? doc.title,
        markdown: patch.markdown ?? doc.markdown,
        content: patch.content ?? doc.content ?? null,
        updatedAt: new Date().toISOString(),
      }));
      if (nextDoc && isCreatePendingDocId(itemId)) {
        updateLocalCreateOperationDoc(nextDoc);
      }
      if (patch.title !== undefined) {
        void upsertBackendDocDraft(workspaceId, itemId, patch, baseRevision).catch(notifyError);
      } else if (patch.markdown !== undefined || patch.content !== undefined) {
        void upsertBackendDocDraft(workspaceId, itemId, patch, baseRevision).catch(notifyError);
      }
      if (active.id === itemId) {
        if (patch.title !== undefined) {
          titleInput.value = patch.title;
        }
      }
    };

    const queueSaveRequest = (request: PendingSaveRequest): void => {
      if (isCreatePendingDocId(request.itemId)) {
        return;
      }
      const previousQueue = docSaveQueues.get(request.itemId) ?? Promise.resolve();
      const nextQueue = previousQueue
        .then(async () => {
          const currentDoc = workspace.docs.find((doc) => doc.id === request.itemId);
          if (shouldSkipDocSave(blockedDocSaveIds, request.itemId, currentDoc)) {
            dirtyDocIds.delete(request.itemId);
            removeLocalEditOperations(request.itemId);
            return;
          }
          if (request.itemId === active.id) {
            saveStatus(saveStatusEl, t("status.saving"));
          }
          try {
            const submittedDraft = await getBackendDocDraft(workspaceId, request.itemId);
            const liveRevision = request.expectedRevision;
            const saveResult = await savePatchWithConflictRetry(
              request.itemId,
              request.patch,
              liveRevision,
              request.mutationId,
              { title: request.previousTitle, content: request.previousContent },
            );
            if (saveResult.status === "skipped") {
              dirtyDocIds.delete(request.itemId);
              removeLocalEditOperations(request.itemId);
              return;
            }
            const next = saveResult.doc;
            markDocHydrated(request.itemId);
            const draft = await getBackendDocDraft(workspaceId, request.itemId);
            const hasNewerDraft = draftIndicatesNewerLocalEdit(
              draft,
              submittedDraft?.seq ?? 0,
              request.patch,
              {
                title: request.nextTitle,
                markdown: request.nextMarkdown,
                content: request.patch.content ?? next.content,
              },
              syncValuesEqual,
            );
            const liveDoc = localCollaborativeDocCache.get(request.itemId);
            const collaborativeSaveRequest = {
              nextTitle: request.nextTitle,
              nextMarkdown: request.nextMarkdown,
              content: request.patch.content,
            };
            const hasNewerLocalEdit = hasNewerLocalEditGeneration(
              request.localGeneration,
              localEditGenerationByDoc.get(request.itemId) ?? 0,
            );
            const hasCollaborativeMarkdown = request.patch.markdown !== undefined
              && collaborativeMarkdownDocs.has(request.itemId);
            const hasCollaborativeStructuredContent = request.patch.content !== undefined
              && collaborativeStructuredDocs.has(request.itemId)
              && collaborationReadyDocIds.has(request.itemId);
            const isStale = hasNewerLocalEdit || hasUnexpectedCollaborativeSaveResult(
              next,
              collaborativeSaveRequest,
              {
                ignoreMarkdown: hasCollaborativeMarkdown,
                ignoreTitle: request.patch.title === undefined,
                ignoreContent: hasCollaborativeStructuredContent,
              },
            );
            const saveResolution = reconcileCollaborativeSave(liveDoc, isStale, hasNewerDraft);
            if (!saveResolution.shouldKeepDirty && draft) {
              void removeBackendDocDraft(workspaceId, request.itemId, draft.seq).catch(notifyError);
            }
            if (!saveResolution.shouldKeepDirty) {
              recoveredBaseDocs.delete(request.itemId);
              dirtyDocIds.delete(request.itemId);
              removeLocalEditOperations(request.itemId);
            }

            updateDocById(request.itemId, (doc) => {
              return {
                ...doc,
                title: saveResolution.retainedTitle ?? (saveResolution.shouldKeepDirty ? doc.title : next.title),
                markdown: saveResolution.retainedMarkdown ?? (saveResolution.shouldKeepDirty
                  ? doc.markdown
                  : hasCollaborativeMarkdown ? collaborativeMarkdownDocs.get(request.itemId)!.getMarkdown() : next.markdown),
                content: saveResolution.shouldKeepDirty
                  ? saveResolution.retainedContent
                  : (hasCollaborativeStructuredContent
                    ? collaborativeStructuredDocs.get(request.itemId)!.getContent()
                    : next.content ?? doc.content ?? null),
                revision: Math.max(doc.revision, next.revision),
                updatedAt: saveResolution.shouldKeepDirty ? doc.updatedAt : next.updatedAt,
              };
            });

            if (imageSync && request.patch.markdown !== undefined && saveResolution.shouldReseedSnapshot) {
              void imageSync.updateReferences(request.previousMarkdown, request.nextMarkdown).catch(() => undefined);
            }
            if (!saveResolution.shouldKeepDirty) {
              const before: LocalHistorySnapshot = {};
              const after: LocalHistorySnapshot = { title: next.title };
              if (request.patch.title !== undefined && request.previousTitle !== undefined) {
                before.title = request.previousTitle;
                after.title = next.title;
              }
              if (request.patch.markdown !== undefined) {
                before.markdown = request.previousMarkdown;
                after.markdown = next.markdown;
              }
              if (request.patch.content !== undefined) {
                before.content = request.previousContent ?? null;
                after.content = next.content ?? null;
              }
              recordLocalHistory("workspace.item.set", request.itemId, before, after, next.title);
            }
            scheduleTreeRefresh();
            if (request.itemId === active.id) {
              renderAll();
              if (saveResolution.shouldKeepDirty) {
                saveStatus(saveStatusEl, t("status.saving"));
              } else {
                saveStatus(saveStatusEl, request.doneText);
              }
            } else if (!docSaveQueues.has(active.id) && !dirtyDocIds.has(active.id)) {
              // The save indicator is workspace-global. If the user navigates
              // while the previous document's request is in flight, its
              // completion must still clear the old "Saving" label; otherwise
              // the newly opened Table/Sheet appears to be saving forever even
              // though it has issued no write at all.
              saveStatus(saveStatusEl, t("status.saved"));
            }
          } catch (e) {
            if (shouldQueueAsOfflinePending(e)) {
              await queueOfflinePatch(request.itemId, request.expectedRevision, request.patch, request.mutationId);
              return;
            }
            notifyError(e);
            if (request.itemId === active.id) {
              saveStatus(saveStatusEl, formatBackendOrUnknownError(e));
            }
          }
        })
        .catch(() => {
          // Keep queue alive after an error.
        });
      docSaveQueues.set(request.itemId, nextQueue);
      void nextQueue.then(() => {
        if (docSaveQueues.get(request.itemId) === nextQueue) {
          docSaveQueues.delete(request.itemId);
        }
      });
    };

    async function hydrateDocWithLocalDraft(doc: WorkspaceDoc): Promise<WorkspaceDoc> {
      if (doc.id === WELCOME_DOC_ID || doc.id === ROOT_FOLDER_ID) return doc;
      const recovery = await backendDraftStore.getRecovery(workspaceId, doc.id);
      if (recovery) recoveryDrafts.set(doc.id, recovery);
      const draft = await getBackendDocDraft(workspaceId, doc.id);
      if (!draft) return doc;
      const drafted = applyBackendDocDraft(doc, draft);
      if (drafted === doc) {
        const differs = (draft.markdown !== undefined && draft.markdown !== doc.markdown)
          || (draft.title !== undefined && draft.title !== doc.title)
          || (draft.content !== undefined && !syncValuesEqual(draft.content, doc.content));
        if (differs) {
          await backendDraftStore.preserveRecovery(draft);
          recoveryDrafts.set(doc.id, draft);
        }
        renderDraftRecovery();
        return doc;
      }
      if (!dirtyDocIds.has(doc.id)) {
        recoveredBaseDocs.set(doc.id, doc);
        if (doc.kind === "page" && draft.markdown !== undefined && draft.markdown !== doc.markdown) {
          pendingUnboundPageEditsByDoc.set(doc.id, { baseMarkdown: doc.markdown, markdown: draft.markdown });
        }
      }
      dirtyDocIds.add(doc.id);
      return drafted;
    }

    const refreshWorkspaceFromRemote = async (): Promise<void> => {
      editor?.flushPendingInput();
      const previousTreeRevisionByItem = new Map(
        treeData.items.map((item) => [item.id, item.revision] as const),
      );
      treeData = await session.loadTree();
      workspaceRevision = treeData.workspace_revision;
      const nextActiveId = treeData.items.some((item) => item.id === active.id && !item.in_trash)
        ? active.id
        : treeData.active_item_id;
      workspace = buildDocsStateFromTree(
        treeData.items,
        nextActiveId,
        formatWorkspaceTitle(treeData.workspace_title, workspace.workspaceTitle),
        workspace.workspaceDescription,
      );
      workspace = {
        ...workspace,
        docs: workspace.docs.map((doc) => normalizeLoadedDoc(doc)),
      };
      workspace = applyOfflineDeleteMutationsToDocs(
        workspace,
        (await loadOfflineDeleteMutations(localStorageArea)).filter((entry) => entry.workspaceId === workspaceId),
      );
      await replayStoredWorkspaceMutationLog();
      replayLocalOperationJournal();
      overlayDirtyDocs();
      const replayedActiveId = workspace.activeDocId;
      const summary = workspace.docs.find((d) => d.id === replayedActiveId && !d.inTrash)
        ?? workspace.docs.find((d) => !d.inTrash)
        ?? workspace.docs[0]!;
      let collaborator = summary.kind === "page" ? getCollaboratorForDoc(summary) : null;
      let local = localCollaborativeDocCache.get(summary.id) ?? null;
      const treeRevisionAdvanced = summary.revision > (previousTreeRevisionByItem.get(summary.id) ?? -1);
      const isComposingActivePage = summary.kind === "page" && summary.id === active.id && editor?.isComposing() === true;
      const shouldReloadPage = (
        summary.kind === "page" &&
        !isComposingActivePage &&
        !dirtyDocIds.has(summary.id) &&
        (treeRevisionAdvanced || !hydratedDocIds.has(summary.id) || (local?.revision ?? 0) < summary.revision)
      );
      const shouldReloadStructured = (
        (summary.kind === "table" || summary.kind === "board") &&
        !dirtyDocIds.has(summary.id) &&
        (treeRevisionAdvanced || !hydratedDocIds.has(summary.id) || (local?.revision ?? 0) < summary.revision)
      );
      const full = summary.kind === "welcome"
        ? { ...summary, markdown: buildLocalizedWelcomeMarkdown(workspace) }
        : (shouldReloadPage || shouldReloadStructured)
          ? await session.loadItem(summary.id)
          : hydratedDocIds.has(summary.id)
          ? (localCollaborativeDocCache.get(summary.id) ?? summary)
          : await session.loadItem(summary.id);
      if (shouldReloadStructured && !dirtyDocIds.has(summary.id) && (summary.kind === "table" || summary.kind === "board")) {
        invalidateStaleStructuredCollaborator(summary, full.content);
      }
      if (summary.kind === "page" && collaborator && shouldReloadPage) {
        const canonicalState = await session.loadCollaborativeMarkdownState(summary.id);
        const currentEpoch = collaborationEpochByDoc.get(summary.id);
        if (currentEpoch && canonicalState.room_epoch !== currentEpoch) {
          // Doc may become dirty while awaiting the room state. Skip only the
          // reset branch — never abort the whole refresh after the tree swap.
          if (!dirtyDocIds.has(summary.id)) {
            if (active.id === summary.id) editor?.bindCollaborator(undefined);
            stopActiveCollaborativeTransport();
            removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, summary.id));
            collaborator = resetMarkdownCollaborator(summary);
            void startCollaborativeTransport(summary).catch(() => undefined);
          }
        } else {
          const canonicalUpdate = decodeCollaborativeUpdate(canonicalState.snapshot_base64);
          if (canonicalUpdate.length > 0) {
            collaborator.applyRemoteUpdate(canonicalUpdate);
          }
          saveCollaborativeSnapshot(
            collaborativeMarkdownSnapshotKey(workspaceId, summary.id),
            collaborator.encodeUpdate(),
          );
          if (currentEpoch) markCollaborationReady(summary);
        }
      }
      if (summary.kind !== "welcome") {
        markDocHydrated(summary.id);
      }
      const hydrated = await hydrateDocWithLocalDraft(
        summary.kind === "welcome"
          ? full
          : full,
      );
      local = localCollaborativeDocCache.get(summary.id) ?? null;
      const shouldPreferLocal = Boolean(
        local && (
          isComposingActivePage ||
          dirtyDocIds.has(summary.id) ||
          (local.revision ?? 0) > (hydrated.revision ?? 0)
        ),
      );
      const canonicalMarkdown = summary.kind === "page" && collaborator && collaborationReadyDocIds.has(summary.id)
        ? collaborator.getMarkdown()
        : null;
      const refreshedDoc = shouldPreferLocal && local
        ? {
          ...hydrated,
          // Keep the local CAS base. Adopting max(remote revision) while
          // retaining local body lets a later save succeed against the remote
          // revision with stale content and clobber peer edits.
          revision: local.revision,
          title: local.title,
          markdown: local.kind === "page" ? (canonicalMarkdown ?? local.markdown) : hydrated.markdown,
          content: local.content ?? hydrated.content ?? null,
        }
        : canonicalMarkdown === null
          ? hydrated
          : { ...hydrated, markdown: canonicalMarkdown };
      // A refresh may have started for a document that the user has since left. Updating it
      // must never steal selection or editor focus back from the newer interaction.
      if (active.id === summary.id) {
        replaceDoc(refreshedDoc);
      } else {
        updateDocById(summary.id, () => refreshedDoc);
      }
      if (summary.kind === "page") {
        void imageSync?.warmMarkdowns([shouldPreferLocal && local ? local.markdown : hydrated.markdown]).catch(() => undefined);
      }
      syncEditorWithActive();
      void pullQuota();
    };

    let treeRefreshInFlight: Promise<void> | undefined;
    let treeRefreshQueued = false;
    const persistRefreshTree = async (): Promise<void> => {
      if (treeRefreshInFlight) {
        treeRefreshQueued = true;
        await treeRefreshInFlight;
        return;
      }
      do {
        treeRefreshQueued = false;
        treeRefreshInFlight = refreshWorkspaceFromRemote();
        try {
          await treeRefreshInFlight;
        } finally {
          treeRefreshInFlight = undefined;
        }
      } while (treeRefreshQueued);
    };

    const activeTitleInputValue = (): string => {
      if (active.kind === "welcome" || active.id === ROOT_FOLDER_ID) {
        return displayDocTitle(active);
      }
      return titleInputValue(
        active.title,
        defaultTitleForKind(active.kind),
        document.activeElement === titleInput && !titleInput.readOnly,
      );
    };

    const syncEditorWithActive = (): void => {
      renderDocumentLoadGuard();
      const isActivePageComposing = active.kind === "page" && editor?.isComposing() === true;
      editorRoot.classList.toggle(
        "doc-editor-host--wide",
        active.kind === "table" || active.kind === "board" || active.kind === "folder",
      );
      titleInput.value = activeTitleInputValue();
      titleInput.readOnly = documentLoadBlocked || active.kind === "welcome" || active.id === ROOT_FOLDER_ID;
      pageKindTag.textContent = docKindLabel(active);
      if (active.kind === "welcome") {
        mentionPicker.close();
        setMarkdownBodyLoading(false);
        markdownHost.hidden = false;
        structuredHost.hidden = true;
        editor?.bindCollaborator(undefined);
        editor?.setMarkdown(buildLocalizedWelcomeMarkdown(workspace), true);
        return;
      }
      if (active.kind === "table" || active.kind === "board") {
        mentionPicker.close();
        setMarkdownBodyLoading(false);
        markdownHost.hidden = true;
        structuredHost.hidden = false;
        editor?.bindCollaborator(undefined);
        renderStructuredSurface(active);
        bindEditorToActiveDoc();
        return;
      }
      if (active.kind === "folder") {
        mentionPicker.close();
        setMarkdownBodyLoading(false);
        markdownHost.hidden = true;
        structuredHost.hidden = false;
        editor?.bindCollaborator(undefined);
        renderStructuredSurface(active);
        return;
      }
      markdownHost.hidden = false;
      structuredHost.hidden = true;
      if (active.kind !== "page" || active.id === ROOT_FOLDER_ID) {
        mentionPicker.close();
        setMarkdownBodyLoading(false);
        editor?.bindCollaborator(undefined);
        editor?.setMarkdown("", true);
        return;
      }
      bindEditorToActiveDoc();
      if (!hydratedDocIds.has(active.id)) {
        // Keep the previously mounted Vditor invisible until this page's full
        // body arrives. Rendering its old body (or a tree-summary blank) is the
        // source of the wrong-content-then-correct-content flash.
        return;
      }
      setMarkdownBodyLoading(false);
      const currentMarkdown = editor?.getMarkdown() ?? "";
      const shouldPreserveFocusedEditorDrift = Boolean(
        !isActivePageComposing &&
        editor?.isFocused() &&
        currentMarkdown !== active.markdown,
      );
      if (shouldPreserveFocusedEditorDrift) {
        // The editor input binding is the sole writer for focused Markdown.
        // Background tree/member/quota renders may observe the DOM before a
        // deferred collaborative repaint. Re-applying that whole DOM snapshot
        // here creates a second write path that duplicates local text and can
        // delete remote text which the editor has not rendered yet.
        return;
      }
      const shouldResync = !isActivePageComposing && editor && shouldResyncEditorMarkdown(currentMarkdown, active.markdown);
      if (shouldResync && editor) {
        editor.setMarkdown(active.markdown, true);
      }
    };

    const applyAuthoritativeCollaborativeState = async (doc: WorkspaceDoc): Promise<WorkspaceDoc> => {
      if (doc.kind !== "page" || doc.id === WELCOME_DOC_ID) return doc;
      const state = await session.loadCollaborativeMarkdownState(doc.id);
      let collaborator = getCollaboratorForDoc(doc);
      if (shouldResetCollaborativeLineage(
        collaborationEpochByDoc.get(doc.id),
        cachedCollaborationEpochByDoc.get(doc.id),
        state.room_epoch,
      )) {
        if (active.id === doc.id) editor?.bindCollaborator(undefined);
        stopActiveCollaborativeTransport();
        removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
        collaborator = resetMarkdownCollaborator(doc);
      }
      collaborationEpochByDoc.set(doc.id, state.room_epoch);
      const canonicalUpdate = decodeCollaborativeUpdate(state.snapshot_base64);
      if (canonicalUpdate.length > 0) {
        collaborator.applyRemoteUpdate(canonicalUpdate);
      }
      saveCollaborativeSnapshot(
        collaborativeMarkdownSnapshotKey(workspaceId, doc.id),
        collaborator.encodeUpdate(),
      );
      saveCollaborativeSnapshotEpoch(
        collaborativeMarkdownSnapshotKey(workspaceId, doc.id),
        state.room_epoch,
      );
      markCollaborationReady(doc);
      return {
        ...doc,
        markdown: collaborator.getMarkdown(),
      };
    };

    refreshHistoryPanel = async (): Promise<void> => {
      try {
        const remoteEvents = await session.listRevisions();
        const operationMap: Record<string, LocalHistoryOp> = {
          create: "workspace.item.create",
          update: "workspace.item.set",
          patch: "doc.patch",
          move: "workspace.item.move",
          pin: "workspace.item.pin",
          trash: "workspace.item.trash",
          restore: "workspace.item.restore",
          "hard-delete": "workspace.item.hard_delete",
          "workspace-settings": "workspace.settings",
          "member-profile": "workspace.member.profile",
          "member-join": "workspace.member.join",
          "workspace-password-change": "workspace.security.password",
          "history-revert": "history.revert",
        };
        const snapshotFromRevision = (snapshot: Record<string, unknown>): LocalHistorySnapshot => ({
          ...(typeof snapshot.title === "string" ? { title: snapshot.title } : {}),
          ...(typeof snapshot.markdown === "string" ? { markdown: snapshot.markdown } : {}),
          ...(snapshot.content === null || typeof snapshot.content === "object"
            ? { content: (snapshot.content ?? null) as WorkspaceDocContent | null }
            : {}),
          ...(typeof snapshot.pinned === "boolean" ? { pinned: snapshot.pinned } : {}),
          ...(typeof snapshot.inTrash === "boolean" ? { inTrash: snapshot.inTrash } : {}),
          ...(snapshot.parentId === null || typeof snapshot.parentId === "string"
            ? { parentId: snapshot.parentId as string | null }
            : {}),
          ...(typeof snapshot.orderKey === "number" ? { orderKey: snapshot.orderKey } : {}),
          ...(typeof snapshot.orderRank === "string" ? { orderRank: snapshot.orderRank } : {}),
          ...(typeof snapshot.nickname === "string" ? { title: snapshot.nickname } : {}),
        });
        const events = remoteEvents.length > 0
          ? remoteEvents.map((event: WorkspaceRevisionEvent): LocalHistoryEvent => ({
            id: event.id,
            workspaceId,
            op: operationMap[event.operation] ?? "workspace.item.set",
            itemId: event.item_id,
            title: event.title,
            timestamp: event.timestamp,
            before: snapshotFromRevision(event.before),
            after: snapshotFromRevision(event.after),
            actorUserId: event.actor_user_id ?? undefined,
            mutationId: event.mutation_id || undefined,
          }))
          : await listLocalHistoryEvents(localStorageArea, workspaceId);
        historyList.innerHTML = "";
        for (const ev of events) {
          const li = document.createElement("li");
          li.className = "history-item";
          li.dataset.eventId = ev.id;

          const main = document.createElement("button");
          main.type = "button";
          main.className = "history-item-main";
          main.setAttribute("data-testid", "history-detail-open");
          main.setAttribute("aria-label", t("drawer.history.openDetail", {
            event: historyEventTitle(ev.op, t),
          }));
          main.addEventListener("click", () => openHistoryDetailDrawer(ev, main));

          const meta = document.createElement("div");
          meta.className = "history-item-meta";
          meta.textContent = `${formatHistoryTime(ev.timestamp, i18n.locale)} / ${historyEventTitle(ev.op, t)}`;

          const docLine = document.createElement("div");
          docLine.className = "history-item-doc";
          const actor = ev.actorUserId ? ` / ${ev.actorUserId.slice(-8)}` : "";
          docLine.textContent = `${t("drawer.history.itemLabel")}: ${ev.title || t("editor.untitled")}${actor}`;

          const evLine = document.createElement("div");
          evLine.className = "history-item-event";
          evLine.textContent = `${t("drawer.history.eventLabel")}: ${historyEventTitle(ev.op, t)}`;

          main.appendChild(meta);
          main.appendChild(docLine);
          main.appendChild(evLine);
          li.appendChild(main);

          if (isRevertableLocalHistoryEvent(ev) && (ev.op !== "workspace.member.profile" || ev.itemId === identity.userId)) {
            const revertBtn = document.createElement("button");
            revertBtn.type = "button";
            revertBtn.className = "history-revert-btn";
            revertBtn.textContent = t("doc.revert");
            revertBtn.setAttribute("data-testid", "history-revert");
            revertBtn.addEventListener("click", () => {
              void (async () => {
                revertBtn.disabled = true;
                revertBtn.setAttribute("aria-busy", "true");
                saveStatus(saveStatusEl, t("status.saving"));
                try {
                  if (ev.op === "workspace.settings") {
                    const revertedSettings = await session.updateWorkspaceTitle(ev.before.title ?? "", workspaceRevision);
                    workspaceRevision = revertedSettings.revision;
                    workspace = { ...workspace, workspaceTitle: revertedSettings.title };
                    workspaceInfoWorkspaceNameInput.value = revertedSettings.title;
                    await persistRefreshTree();
                    renderAll();
                    await refreshHistoryPanel?.();
                    saveStatus(saveStatusEl, t("status.reverted"));
                    return;
                  }
                  if (ev.op === "workspace.member.profile") {
                    const members = await session.listMembers();
                    const currentMember = members.find((member) => member.user_id === identity.userId);
                    const revertedProfile = await session.updateProfile(
                      ev.before.title ?? "",
                      currentMember?.revision ?? participantRevision,
                    );
                    participantNickname = revertedProfile.nickname;
                    participantRevision = revertedProfile.revision;
                    await setWorkspaceNickname(workspaceId, identity.userId, revertedProfile.nickname, localStorageArea);
                    workspaceInfoNicknameInput.value = revertedProfile.nickname;
                    await refreshHistoryPanel?.();
                    saveStatus(saveStatusEl, t("status.reverted"));
                    return;
                  }
                  // A delayed local save must never run after the authoritative
                  // history inverse and silently re-apply the newer content.
                  await flushPendingDocSave(ev.itemId);
                  await waitForDocSaveQueueToSettle(ev.itemId);
                  const current = await session.loadItem(ev.itemId);
                  const revertMutationId = mutationId();
                  let reverted = await runHistoryRevertWithRetry(
                    () => session.revertRevision(ev.id, current.revision, revertMutationId),
                    {
                      shouldRetry: shouldQueueAsOfflinePending,
                    },
                  );
                  let restartCollaborativeTransport = false;
                  if (reverted.kind === "page" && ev.before.markdown !== ev.after.markdown) {
                    // REST history restoration mutates the canonical Yjs room.
                    // Read that state back synchronously so an older in-memory
                    // collaborator cannot repaint the just-restored document.
                    try {
                      reverted = await runHistoryRevertWithRetry(
                        () => applyAuthoritativeCollaborativeState(reverted),
                        {
                          maxAttempts: 3,
                          shouldRetry: shouldQueueAsOfflinePending,
                        },
                      );
                    } catch {
                      // The inverse write already committed. A transient state
                      // read must not turn a successful rollback into an error or
                      // leave the old local Y.Doc able to repaint the page.
                      if (active.id === reverted.id) {
                        editor?.bindCollaborator(undefined);
                        stopActiveCollaborativeTransport();
                        restartCollaborativeTransport = true;
                      }
                      removeCollaborativeSnapshot(
                        collaborativeMarkdownSnapshotKey(workspaceId, reverted.id),
                      );
                      resetMarkdownCollaborator(reverted);
                    }
                  } else if (
                    (reverted.kind === "table" || reverted.kind === "board")
                    && !syncValuesEqual(ev.before.content, ev.after.content)
                  ) {
                    // The backend rotated the structured room together with the
                    // authoritative inverse. Drop every local copy of the old
                    // lineage before rendering or reconnecting, otherwise its
                    // next component command can restore the state just reverted.
                    if (active.id === reverted.id) {
                      stopActiveCollaborativeTransport();
                      restartCollaborativeTransport = true;
                    }
                    removeCollaborativeSnapshot(
                      collaborativeMarkdownSnapshotKey(workspaceId, reverted.id),
                    );
                    resetStructuredCollaborator(reverted);
                  }
                  dirtyDocIds.delete(ev.itemId);
                  removeLocalEditOperations(ev.itemId);
                  localCollaborativeDocCache.set(ev.itemId, reverted);
                  await removeBackendDocDraft(workspaceId, ev.itemId, Number.MAX_SAFE_INTEGER);
                  recordLocalHistory(
                    "history.revert",
                    ev.itemId,
                    docSnapshotFromDoc(current),
                    docSnapshotFromDoc(reverted),
                    reverted.title,
                  );
                  updateDocById(ev.itemId, () => reverted);
                  markDocHydrated(ev.itemId);
                  await persistRefreshTree();
                  syncEditorWithActive();
                  renderAll();
                  if (restartCollaborativeTransport && active.id === reverted.id) {
                    void startCollaborativeTransport(active).catch(() => undefined);
                  }
                  await refreshHistoryPanel?.();
                  saveStatus(saveStatusEl, t("status.reverted"));
                } catch (e) {
                  notifyError(e);
                  saveStatus(saveStatusEl, formatBackendOrUnknownError(e));
                } finally {
                  if (revertBtn.isConnected) {
                    revertBtn.disabled = false;
                    revertBtn.removeAttribute("aria-busy");
                  }
                }
              })();
            });
            li.appendChild(revertBtn);
          }

          historyList.appendChild(li);
        }
      } catch (e) {
        historyList.innerHTML = "";
        notifyError(e);
      }
    };

    const renderAll = (): void => {
      renderDraftRecovery();
      const focusedButton = (document.activeElement as HTMLElement | null)?.closest<HTMLButtonElement>(
        "button[data-doc-id]",
      );
      const focusedDocId = focusedButton?.dataset.docId;
      const focusedListId = focusedButton?.closest<HTMLElement>("ul[id]")?.id;
      const q = searchInput.value;
      const alive = workspace.docs.filter((d) => !d.inTrash);
      const pinned = alive.filter((d) => d.pinned);
      const treeSource = alive;
      const tree = flattenTree(treeSource, ROOT_FOLDER_ID, q.trim() ? new Set<string>() : collapsedFolderIds);
      const trash = workspace.docs.filter((d) => d.inTrash);

      renderDocRows(pinnedList, pinned, { search: q });
      renderDocRows(docTree, tree, { search: q });
      renderDocRows(trashList, trash, { showTrashActions: true, search: q });
      titleInput.value = activeTitleInputValue();
      titleInput.readOnly = documentLoadBlocked || active.kind === "welcome" || active.id === ROOT_FOLDER_ID;
      pageKindTag.textContent = docKindLabel(active);
      setSidebarActionLabel(pinBtn, active.pinned ? t("sidebar.unpin") : t("sidebar.pin"));
      pinBtn.disabled = active.kind === "welcome" || active.id === ROOT_FOLDER_ID || active.inTrash;
      pinBtn.title = pinBtn.disabled ? t("doc.protected") : t("sidebar.pin");
      shareBtn.disabled = active.kind === "welcome" || active.kind === "folder" || active.inTrash;
      shareBtn.title = shareBtn.disabled ? t("doc.protected") : t("sidebar.share");
      deleteBtn.disabled = active.kind === "welcome" || active.id === ROOT_FOLDER_ID || active.inTrash;
      deleteBtn.title = deleteBtn.disabled ? t("doc.protected") : t("doc.trash");
      if (focusedDocId) {
        const escapedDocId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(focusedDocId)
          : focusedDocId.replace(/["\\]/g, "\\$&");
        const focusScope = focusedListId ? document.getElementById(focusedListId) : document;
        focusScope?.querySelector<HTMLButtonElement>(`button[data-doc-id="${escapedDocId}"]`)?.focus({ preventScroll: true });
      }
    };

    const queueOfflinePatch = async (
      itemId: string,
      expectedRevision: number,
      patch: OfflineMutationPatch,
      mutationIdOverride?: string,
    ): Promise<void> => {
      const previousMarkdown = workspace.docs.find((doc) => doc.id === itemId)?.markdown ?? "";
      const nextMarkdown = patch.markdown ?? previousMarkdown;
      await enqueueOfflineMutation(localStorageArea, {
        id: mutationIdOverride ?? mutationId(),
        workspaceId,
        itemId,
        patch,
        expectedRevision,
        createdAt: new Date().toISOString(),
      });
      commitLocalEdit(itemId, patch);
      if (patch.title !== undefined) {
        renderAll();
      }
      if (patch.markdown !== undefined) {
        await imageSync?.updateReferences(previousMarkdown, nextMarkdown).catch(() => undefined);
      }
      setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
      saveStatus(saveStatusEl, t("status.offlinePending"));
    };

    const queueOfflineDeleteAction = async (
      itemId: string,
      kind: OfflineDeleteMutationKind,
      expectedRevision: number | undefined,
      mutationIdOverride?: string,
    ): Promise<void> => {
      await enqueueOfflineDeleteMutation(localStorageArea, {
        id: mutationIdOverride ?? mutationId(),
        workspaceId,
        itemId,
        kind,
        expectedRevision,
        createdAt: new Date().toISOString(),
      });
      setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
      saveStatus(saveStatusEl, t("status.offlinePending"));
    };

    const submitRevisionMutationWithConflictRetry = async (
      itemId: string,
      initialRevision: number | undefined,
      submit: (revision: number) => Promise<WorkspaceDoc>,
      canRetryAfterConflict?: (latest: WorkspaceDoc) => boolean,
      maxAttempts = 8,
    ): Promise<WorkspaceDoc> => {
      let revision = initialRevision ?? (await session.loadItem(itemId)).revision;
      let lastConflict: BackendApiError | undefined;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          return await submit(revision);
        } catch (error) {
          if (!(error instanceof BackendApiError) || error.code !== "conflict") throw error;
          lastConflict = error;
          const latest = await session.loadItem(itemId);
          if (!canRetryAfterConflict || !canRetryAfterConflict(latest)) throw error;
          revision = latest.revision;
        }
      }
      throw lastConflict ?? new Error("revision conflict retry exhausted");
    };

    const submitDeleteWithConflictRetry = async (
      itemId: string,
      kind: OfflineDeleteMutationKind,
      expectedRevision: number,
      clientMutationId: string,
    ): Promise<WorkspaceDoc> => {
      return (
        kind === "trash"
          ? session.trashItem(itemId, expectedRevision, clientMutationId)
          : kind === "restore"
            ? session.restoreItem(itemId, expectedRevision, clientMutationId)
            : session.hardDeleteItem(itemId, expectedRevision, clientMutationId)
      );
    };

    const submitCreateWithConflictRetry = async (
      submit: () => Promise<WorkspaceDoc>,
      maxAttempts = 8,
    ): Promise<WorkspaceDoc> => {
      let lastConflict: BackendApiError | undefined;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          return await submit();
        } catch (error) {
          if (!(error instanceof BackendApiError) || error.code !== "conflict") throw error;
          lastConflict = error;
        }
      }
      throw lastConflict ?? new Error("create conflict retry exhausted");
    };

    flushOfflineMutations = async (): Promise<void> => {
      const pendingCreateMutations = (await loadWorkspaceMutationLog(localStorageArea, workspaceId))
        .filter((mutation) => mutation.kind === "create" && mutation.doc);
      for (const mutation of pendingCreateMutations) {
        const pendingDoc = mutation.doc;
        if (!pendingDoc) continue;
        try {
          const submitCreate = (): Promise<WorkspaceDoc> => session.createItem(
            pendingDoc.kind as BackendWorkspaceItemKind,
            pendingDoc.title,
            pendingDoc.parentId,
            pendingDoc.id,
            mutation.id,
          );
          // A burst of creates can conflict more than once: after the first
          // winner commits, the remaining clients may collide again. Stable
          // item and mutation ids make bounded retries idempotent.
          const created = await submitCreateWithConflictRetry(submitCreate);
          const persistedDraft = await getBackendDocDraft(workspaceId, pendingDoc.id);
          const drafted = persistedDraft ? applyBackendDocDraft(created, persistedDraft) : created;
          const draftPatch: OfflineMutationPatch = {};
          if (drafted.title !== created.title) draftPatch.title = drafted.title;
          if (drafted.markdown !== created.markdown) draftPatch.markdown = drafted.markdown;
          if (JSON.stringify(drafted.content ?? null) !== JSON.stringify(created.content ?? null)) {
            draftPatch.content = drafted.content ?? null;
          }
          const promoted = promoteOptimisticCreateDoc(optimisticCreatePatches, pendingDoc.id, drafted);
          const promotedPatch: OfflineMutationPatch = {
            ...draftPatch,
            ...(promoted.patch ?? {}),
          };
          replaceOptimisticDoc(pendingDoc.id, promoted.doc);
          markDocHydrated(created.id);
          removeLocalOperation(mutation.id);
          if (Object.keys(promotedPatch).length > 0) {
            commitLocalEdit(created.id, promotedPatch);
            scheduleDocSave(
              created.id,
              created.revision,
              promotedPatch,
              promotedPatch.title ?? created.title,
              created.markdown,
              promotedPatch.markdown ?? created.markdown,
              180,
              { content: created.content ?? null, title: created.title },
            );
          }
          recordLocalHistory(
            "workspace.item.create",
            created.id,
            {},
            docSnapshotFromDoc(promoted.doc),
            promoted.doc.title,
          );
        } catch (e) {
          if (shouldQueueAsOfflinePending(e)) {
            setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
            saveStatus(saveStatusEl, t("status.offlinePending"));
            return;
          }
          notifyError(e);
          return;
        }
      }

      const pendingStructuralMutations = (await loadWorkspaceMutationLog(localStorageArea, workspaceId))
        .filter((mutation) => mutation.kind === "move" || mutation.kind === "pin");
      for (const mutation of pendingStructuralMutations) {
        try {
          const current = workspace.docs.find((doc) => doc.id === mutation.itemId);
          if (!current) {
            await removeStoredWorkspaceMutation(localStorageArea, mutation.id);
            removeLocalOperation(mutation.id);
            continue;
          }
          const submitStructuralMutation = async (expectedRevision: number): Promise<WorkspaceDoc> => (
            mutation.kind === "move"
              ? session.moveItem(
                mutation.itemId,
                mutation.patch?.parentId ?? current.parentId,
                mutation.patch?.orderRank ?? mutation.patch?.orderKey ?? current.orderRank ?? current.orderKey,
                expectedRevision,
                mutation.id,
              )
              : session.setPinned(
                mutation.itemId,
                mutation.patch?.pinned ?? current.pinned,
                expectedRevision,
                mutation.id,
              )
          );
          const saved = await submitRevisionMutationWithConflictRetry(
            mutation.itemId,
            mutation.baseRevision ?? current.revision,
            submitStructuralMutation,
            (latest) => (
              mutation.kind === "move"
                ? mutation.base?.parentId !== undefined && (
                    (latest.parentId === mutation.base.parentId && (
                      mutation.base.orderRank !== undefined
                        ? latest.orderRank === mutation.base.orderRank
                        : latest.orderKey === mutation.base.orderKey
                    )) ||
                    (latest.parentId === mutation.patch?.parentId && (
                      mutation.patch?.orderRank !== undefined
                        ? latest.orderRank === mutation.patch.orderRank
                        : latest.orderKey === mutation.patch?.orderKey
                    ))
                  )
                : mutation.base?.pinned !== undefined && (
                    latest.pinned === mutation.base.pinned ||
                    latest.pinned === mutation.patch?.pinned
                  )
            ),
          );
          updateDocById(mutation.itemId, () => saved);
          markDocHydrated(mutation.itemId);
          removeLocalOperation(mutation.id);
        } catch (e) {
          if (shouldQueueAsOfflinePending(e)) {
            setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
            saveStatus(saveStatusEl, t("status.offlinePending"));
            return;
          }
          notifyError(e);
          return;
        }
      }

      const pendingDeleteMutations = (await loadOfflineDeleteMutations(localStorageArea))
        .filter((entry) => entry.workspaceId === workspaceId);
      for (const mutation of pendingDeleteMutations) {
        try {
          if (mutation.kind !== "restore") {
            blockDocSavesForItem(mutation.itemId);
            await waitForAllDocSaveQueuesToSettle();
          }
          const submitDeleteMutation = async (expectedRevision: number): Promise<WorkspaceDoc> => {
            if (mutation.kind === "trash") {
              return session.trashItem(mutation.itemId, expectedRevision, mutation.id);
            }
            if (mutation.kind === "restore") {
              return session.restoreItem(mutation.itemId, expectedRevision, mutation.id);
            }
            return session.hardDeleteItem(mutation.itemId, expectedRevision, mutation.id);
          };
          if (mutation.expectedRevision === undefined) {
            throw new Error("offline destructive mutation is missing its base revision");
          }
          await submitDeleteMutation(mutation.expectedRevision);
          await removeOfflineDeleteMutation(localStorageArea, mutation.id);
        } catch (e) {
          if (e instanceof BackendApiError && e.code === "not_found") {
            await removeOfflineDeleteMutation(localStorageArea, mutation.id);
            continue;
          }
          if (shouldQueueAsOfflinePending(e)) {
            setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
            saveStatus(saveStatusEl, t("status.offlinePending"));
            return;
          }
          notifyError(e);
          return;
        }
      }

      const pending = (await loadOfflineMutations(localStorageArea)).filter((entry) => entry.workspaceId === workspaceId);
      if (pending.length === 0) {
        if (pendingDeleteMutations.length > 0) {
          scheduleTreeRefresh();
          renderAll();
          saveStatus(saveStatusEl, t("status.synced"));
        }
        return;
      }
      const revisionByItem = new Map<string, number>();
      for (const doc of workspace.docs) {
        revisionByItem.set(doc.id, doc.revision);
      }

      for (const mutation of pending) {
        try {
          const currentDoc = workspace.docs.find((doc) => doc.id === mutation.itemId);
          if (shouldSkipDocSave(blockedDocSaveIds, mutation.itemId, currentDoc)) {
            await removeOfflineMutation(localStorageArea, mutation.id);
            continue;
          }
          const expectedRevision = mutation.expectedRevision;
          const replayGeneration = localEditGenerationByDoc.get(mutation.itemId) ?? 0;
          const saveResult = await savePatchWithConflictRetry(
            mutation.itemId,
            mutation.patch,
            expectedRevision,
            mutation.id,
          );
          if (saveResult.status === "skipped") {
            await removeOfflineMutation(localStorageArea, mutation.id);
            continue;
          }
          const saved = saveResult.doc;
          revisionByItem.set(mutation.itemId, saved.revision);
          updateDocById(mutation.itemId, (doc) => ({
            ...doc,
            title: (localEditGenerationByDoc.get(mutation.itemId) ?? 0) > replayGeneration ? doc.title : saved.title,
            markdown: (localEditGenerationByDoc.get(mutation.itemId) ?? 0) > replayGeneration ? doc.markdown : saved.markdown,
            content: (localEditGenerationByDoc.get(mutation.itemId) ?? 0) > replayGeneration ? doc.content : saved.content ?? doc.content ?? null,
            revision: Math.max(doc.revision, saved.revision),
            updatedAt: saved.updatedAt,
          }));
          await removeOfflineMutation(localStorageArea, mutation.id);
        } catch (e) {
          if (isOfflineError(e)) {
            setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
            saveStatus(saveStatusEl, t("status.offlinePending"));
            return;
          }
          notifyError(e);
          return;
        }
      }

      scheduleTreeRefresh();
      renderAll();
      saveStatus(saveStatusEl, t("status.synced"));
    };

    const structuredHydrationInFlight = new Map<string, Promise<void>>();
    const markdownHydrationInFlight = new Map<string, Promise<WorkspaceDoc>>();

    const hydrateMarkdownDocInPlace = (doc: WorkspaceDoc, cached: WorkspaceDoc): Promise<WorkspaceDoc> => {
      const existingHydration = markdownHydrationInFlight.get(doc.id);
      if (existingHydration) return existingHydration;
      const hydration = (async () => {
        const hydrationGeneration = localEditGenerationByDoc.get(doc.id) ?? 0;
        const full = hydratedDocIds.has(doc.id)
          ? (localCollaborativeDocCache.get(doc.id) ?? cached)
          : await session.loadItem(doc.id);
        const hydrated = normalizeLoadedDoc(await hydrateDocWithLocalDraft(full));
        markDocHydrated(doc.id);
        clearDocumentLoadFailure(doc.id);
        if (!hasNewerLocalEditGeneration(hydrationGeneration, localEditGenerationByDoc.get(doc.id) ?? 0)) {
          updateDocById(doc.id, () => hydrated);
        }
        return hydrated;
      })().finally(() => {
        if (markdownHydrationInFlight.get(doc.id) === hydration) {
          markdownHydrationInFlight.delete(doc.id);
        }
      });
      markdownHydrationInFlight.set(doc.id, hydration);
      return hydration;
    };

    const hydrateStructuredDocInPlace = (doc: WorkspaceDoc, cached: WorkspaceDoc): Promise<void> => {
      const existingHydration = structuredHydrationInFlight.get(doc.id);
      if (existingHydration) return existingHydration;
      const hydration = (async () => {
        const hydrationGeneration = localEditGenerationByDoc.get(doc.id) ?? 0;
        const needsRemoteLoad = !dirtyDocIds.has(doc.id) && (
          !hydratedDocIds.has(doc.id) || (cached.revision ?? 0) < (doc.revision ?? 0) || cached.content == null
        );
        const full = needsRemoteLoad
          ? await session.loadItem(doc.id)
          : (localCollaborativeDocCache.get(doc.id) ?? cached);
        if (needsRemoteLoad && !dirtyDocIds.has(doc.id)) {
          invalidateStaleStructuredCollaborator(doc, full.content);
        }
        const hydrated = await hydrateDocWithLocalDraft(full);
        markDocHydrated(doc.id);
        clearDocumentLoadFailure(doc.id);
        const hasEditDuringHydration = hasNewerLocalEditGeneration(
          hydrationGeneration,
          localEditGenerationByDoc.get(doc.id) ?? 0,
        );
        if (hasEditDuringHydration) {
          if (active.id === doc.id) {
            syncEditorWithActive();
            renderAll();
          }
          return;
        }
        const normalizedContent = normalizedContentForDoc(hydrated);
        updateDocById(doc.id, (current) => ({
          ...current,
          title: hydrated.title,
          revision: hydrated.revision,
          updatedAt: hydrated.updatedAt,
          content: normalizedContent,
        }));
        if (active.id === doc.id) {
          active = {
            ...active,
            title: hydrated.title,
            revision: hydrated.revision,
            updatedAt: hydrated.updatedAt,
            content: normalizedContent,
          };
          syncEditorWithActive();
          renderAll();
        }
      })()
        .catch((error) => {
          markDocumentLoadFailed(doc.id);
          notifyError(error);
        })
        .finally(() => {
          if (structuredHydrationInFlight.get(doc.id) === hydration) {
            structuredHydrationInFlight.delete(doc.id);
          }
        });
      structuredHydrationInFlight.set(doc.id, hydration);
      return hydration;
    };

    const prefetchStructuredDoc = (doc: WorkspaceDoc): void => {
      if (!isStructuredDoc(doc) || doc.inTrash || dirtyDocIds.has(doc.id)) return;
      const cached = localCollaborativeDocCache.get(doc.id)
        ?? workspace.docs.find((item) => item.id === doc.id)
        ?? doc;
      if (hydratedDocIds.has(doc.id) && cached.content != null && cached.revision >= doc.revision) return;
      void hydrateStructuredDocInPlace(doc, cached);
    };

    const prefetchMarkdownDoc = (doc: WorkspaceDoc): void => {
      if (doc.kind !== "page" || doc.inTrash || dirtyDocIds.has(doc.id) || hydratedDocIds.has(doc.id)) return;
      const cached = localCollaborativeDocCache.get(doc.id)
        ?? workspace.docs.find((item) => item.id === doc.id)
        ?? doc;
      // Intent prefetch is deliberately silent. A failed hover must not show an
      // error toast; the click path retries and reports any real navigation error.
      void hydrateMarkdownDocInPlace(doc, cached).catch(() => undefined);
    };

    const switchActiveDoc = (doc: WorkspaceDoc): void => {
      if (active.id !== doc.id) {
        editor?.flushPendingInput(true);
        flushPendingDocSave(active.id);
      }
      if (doc.kind === "welcome") {
        setMarkdownBodyLoading(false);
        const next = { ...doc, markdown: buildLocalizedWelcomeMarkdown(workspace) };
        replaceDoc(next);
        syncEditorWithActive();
        renderAll();
        return;
      }

      if (isStructuredDoc(doc) || doc.kind === "folder") {
        setMarkdownBodyLoading(false);
        const cached = localCollaborativeDocCache.get(doc.id) ?? workspace.docs.find((item) => item.id === doc.id) ?? doc;
        replaceDoc(cached);
        stopActiveCollaborativeTransport();
        syncEditorWithActive();
        renderAll();
        if (doc.kind === "folder") return;
        hydrateStructuredDocInPlace(doc, cached);
        return;
      }

      const cached = localCollaborativeDocCache.get(doc.id) ?? workspace.docs.find((item) => item.id === doc.id) ?? doc;
      const needsMarkdownHydration = !hydratedDocIds.has(doc.id);
      const existingCollaborator = needsMarkdownHydration
        ? collaborativeMarkdownDocs.get(doc.id)
        : getCollaboratorForDoc(normalizeLoadedDoc(cached));
      const initialMarkdown = collaborationReadyDocIds.has(doc.id) && existingCollaborator
        ? existingCollaborator.getMarkdown()
        : cached.markdown;
      replaceDoc({
        ...cached,
        markdown: initialMarkdown,
      });
      setMarkdownBodyLoading(needsMarkdownHydration);
      syncEditorWithActive();
      renderAll();

      void (async () => {
        const hydrated = await hydrateMarkdownDocInPlace(doc, cached);
        const collaborator = getCollaboratorForDoc(doc);
        const hydratedMarkdown = hydrated.markdown;
        const isActiveDocComposing = active.id === doc.id && editor?.isComposing() === true;
        if (!dirtyDocIds.has(doc.id) && !isActiveDocComposing) {
          const nextMarkdown = collaborationReadyDocIds.has(doc.id)
            ? collaborator.getMarkdown()
            : hydratedMarkdown;
          updateDocById(doc.id, (current) => ({
            ...current,
            title: hydrated.title,
            revision: hydrated.revision,
            updatedAt: hydrated.updatedAt,
            markdown: nextMarkdown,
          }));
        }
        if (active.id === doc.id && !dirtyDocIds.has(doc.id) && !isActiveDocComposing) {
          const nextMarkdown = collaborationReadyDocIds.has(doc.id)
            ? collaborator.getMarkdown()
            : hydratedMarkdown;
          active = {
            ...active,
            title: hydrated.title,
            revision: hydrated.revision,
            updatedAt: hydrated.updatedAt,
            markdown: nextMarkdown,
          };
          if (editor && shouldResyncEditorMarkdown(editor.getMarkdown(), nextMarkdown)) {
            editor.setMarkdown(nextMarkdown, true);
          }
          syncEditorWithActive();
          setMarkdownBodyLoading(false);
          renderAll();
        }
        if (active.id === doc.id && dirtyDocIds.has(doc.id)) {
          setMarkdownBodyLoading(false);
          syncEditorWithActive();
          renderAll();
        }
        void imageSync?.warmMarkdowns([collaborator.getMarkdown()]).catch(() => undefined);
      })().catch((error) => {
        if (active.id === doc.id) {
          // Keep the cached surface read-only beneath a persistent warning.
          // The user must explicitly reload or accept the consistency risk.
          markDocumentLoadFailed(doc.id);
        }
        notifyError(error);
      });
    };

    const onDropToPosition = (targetParentId: string | null, beforeId: string | null, draggedId: string) => {
      void (async () => {
        const previous = workspace.docs.find((doc) => doc.id === draggedId);
        if (!previous) return;
        if (previous.id === targetParentId || previous.id === beforeId) return;
        let ancestor = targetParentId ? workspace.docs.find((doc) => doc.id === targetParentId) : undefined;
        while (ancestor) {
          if (ancestor.id === draggedId) return;
          ancestor = ancestor.parentId ? workspace.docs.find((doc) => doc.id === ancestor?.parentId) : undefined;
        }
        const nextOrderKey = orderKeyForInsertion(workspace.docs, targetParentId, beforeId, draggedId);
        const nextOrderRank = orderRankForInsertion(workspace.docs, targetParentId, beforeId, draggedId);
        const moveMutationId = recordLocalStructuralOperation(
          draggedId,
          "move",
          previous.revision,
          { parentId: targetParentId, orderKey: nextOrderKey, orderRank: nextOrderRank },
          { parentId: previous.parentId, orderKey: previous.orderKey, orderRank: previous.orderRank },
        );
        const optimisticUpdatedAt = new Date().toISOString();
        workspace = applyOptimisticMove(
          workspace, draggedId, targetParentId, nextOrderKey, optimisticUpdatedAt, nextOrderRank,
        );
        const optimistic = workspace.docs.find((doc) => doc.id === draggedId);
        if (!optimistic) return;
        localCollaborativeDocCache.set(draggedId, optimistic);
        if (active.id === draggedId) {
          active = optimistic;
        }
        renderAll();
        try {
          const moved = await submitRevisionMutationWithConflictRetry(
            draggedId,
            previous.revision,
            (revision) => session.moveItem(draggedId, targetParentId, nextOrderRank, revision, moveMutationId),
            (latest) => (
              (latest.parentId === previous.parentId && (
                previous.orderRank !== undefined
                  ? latest.orderRank === previous.orderRank
                  : latest.orderKey === previous.orderKey
              )) ||
              (latest.parentId === targetParentId && latest.orderRank === nextOrderRank)
            ),
          );
          if (!isCurrentStructuralOperation(moveMutationId)) {
            removeLocalOperation(moveMutationId);
            return;
          }
          updateDocById(draggedId, () => moved);
          markDocHydrated(draggedId);
          removeLocalOperation(moveMutationId);
          recordLocalHistory(
            "workspace.item.move",
            draggedId,
            { parentId: previous.parentId, orderKey: previous.orderKey, orderRank: previous.orderRank },
            { parentId: moved.parentId, orderKey: moved.orderKey, orderRank: moved.orderRank },
            moved.title,
          );
          renderAll();
          scheduleTreeRefresh();
          saveStatus(saveStatusEl, t("doc.moved"));
        } catch (e) {
          if (!isCurrentStructuralOperation(moveMutationId)) return;
          if (shouldQueueAsOfflinePending(e)) {
            setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
            saveStatus(saveStatusEl, t("status.offlinePending"));
            return;
          }
          removeLocalOperation(moveMutationId);
          updateDocById(draggedId, () => previous);
          renderAll();
          notifyError(e);
        }
      })();
    };

    const renderDocRows = (
      listEl: HTMLUListElement,
      docs: WorkspaceDoc[],
      opts: { showTrashActions?: boolean; search?: string },
    ): void => {
      listEl.innerHTML = "";
      const q = (opts.search || "").trim().toLowerCase();
      const filtered = q ? docs.filter((d) => d.title.toLowerCase().includes(q)) : docs;
      const depthMap = buildDepthMap(filtered);

      filtered.forEach((doc) => {
        const li = document.createElement("li");
        const row = document.createElement("div");
        row.className = "doc-row";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "doc-list-item";
        btn.dataset.docId = doc.id;
        const hasChildren = doc.kind === "folder" && workspace.docs.some((child) => (
          child.parentId === doc.id && !child.inTrash
        ));
        const collapsed = isFolderCollapsed(doc);
        if (doc.kind === "folder") {
          btn.classList.add(collapsed ? "is-collapsed" : "is-expanded");
          btn.setAttribute("aria-expanded", String(!collapsed));
        }
        const disclosure = document.createElement("span");
        disclosure.className = "doc-list-item-disclosure";
        disclosure.setAttribute("aria-hidden", "true");
        disclosure.textContent = "";
        disclosure.classList.add("is-empty");
        const icon = document.createElement("span");
        icon.className = "doc-list-item-icon";
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = displayDocIcon(doc);
        if (!icon.textContent) {
          icon.classList.add("is-empty");
        }
        const label = document.createElement("span");
        label.className = "doc-list-item-label";
        label.textContent = displayDocTitle(doc);
        btn.replaceChildren(disclosure, icon, label);
        btn.style.paddingLeft = `${8 + (depthMap.get(doc.id) ?? 0) * 14}px`;
        if (doc.id === ROOT_FOLDER_ID) {
          btn.classList.add("doc-root");
        }
        if (doc.id === active.id) btn.classList.add("active");
        btn.addEventListener("click", () => {
          if (!opts.showTrashActions && doc.kind === "folder") {
            toggleFolderCollapsed(doc);
          }
          switchActiveDoc(doc);
        });
        if (!opts.showTrashActions && isStructuredDoc(doc)) {
          // Start the body request as soon as the user shows intent. The click
          // path shares the same in-flight promise, so this never duplicates a
          // backend read and usually removes the network wait from navigation.
          btn.addEventListener("pointerenter", () => prefetchStructuredDoc(doc), { once: true });
          btn.addEventListener("focus", () => prefetchStructuredDoc(doc), { once: true });
        }
        if (!opts.showTrashActions && doc.kind === "page") {
          // Markdown uses the same shared in-flight hydration as navigation, so
          // ordinary pointer/focus intent usually has the body ready by click.
          btn.addEventListener("pointerenter", () => prefetchMarkdownDoc(doc), { once: true });
          btn.addEventListener("focus", () => prefetchMarkdownDoc(doc), { once: true });
        }

        if (!opts.showTrashActions && doc.kind !== "welcome" && doc.id !== ROOT_FOLDER_ID) {
          btn.draggable = true;
          btn.addEventListener("dragstart", (e) => {
            e.dataTransfer?.setData(DRAG_TYPE, doc.id);
            e.dataTransfer!.effectAllowed = "move";
          });
        }

        if (!opts.showTrashActions) {
          btn.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer!.dropEffect = "move";
          });
          btn.addEventListener("drop", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const draggedId = e.dataTransfer?.getData(DRAG_TYPE);
            if (!draggedId || draggedId === doc.id) return;
            const bounds = btn.getBoundingClientRect();
            const ratio = bounds.height > 0 ? (e.clientY - bounds.top) / bounds.height : 0.5;
            if (doc.kind === "folder" && ratio >= 0.25 && ratio <= 0.75) {
              onDropToPosition(doc.id, null, draggedId);
              return;
            }
            const targetParentId = doc.id === ROOT_FOLDER_ID ? ROOT_FOLDER_ID : doc.parentId;
            if (ratio < 0.5 && doc.id !== ROOT_FOLDER_ID) {
              onDropToPosition(targetParentId, doc.id, draggedId);
              return;
            }
            const siblings = workspace.docs
              .filter((candidate) => candidate.parentId === targetParentId && candidate.id !== draggedId && !candidate.inTrash)
              .sort(compareDocumentOrder);
            const targetIndex = siblings.findIndex((candidate) => candidate.id === doc.id);
            const beforeId = targetIndex >= 0 ? (siblings[targetIndex + 1]?.id ?? null) : null;
            onDropToPosition(targetParentId, beforeId, draggedId);
          });
        }

        row.appendChild(btn);

        if (opts.showTrashActions) {
          const restore = document.createElement("button");
          restore.type = "button";
          restore.className = "doc-mini-btn";
          restore.textContent = t("doc.restore");
          restore.addEventListener("click", (e) => {
            e.stopPropagation();
            void (async () => {
              const previous = workspace.docs.find((current) => current.id === doc.id) ?? doc;
              const optimistic = {
                ...previous,
                updatedAt: new Date().toISOString(),
              };
              workspace = applyOptimisticRestoreState(workspace, doc.id, optimistic.updatedAt);
              const restored = workspace.docs.find((current) => current.id === doc.id);
              if (!restored) return;
              localCollaborativeDocCache.set(doc.id, restored);
              if (active.id === doc.id) {
                active = restored;
              }
              const localOperationId = recordLocalDeleteOperation(doc.id, "restore");
              renderAll();
              try {
                releaseDocSaveBlocksForItem(doc.id);
                const restored = await submitDeleteWithConflictRetry(doc.id, "restore", previous.revision, localOperationId);
                updateDocById(doc.id, () => restored);
                markDocHydrated(doc.id);
                recordLocalHistory(
                  "workspace.item.restore",
                  doc.id,
                  { inTrash: true, title: previous.title },
                  { inTrash: false, title: restored.title },
                  restored.title,
                );
                renderAll();
                scheduleTreeRefresh();
                saveStatus(saveStatusEl, t("doc.restored"));
              } catch (err) {
                if (shouldQueueAsOfflinePending(err)) {
                  await queueOfflineDeleteAction(doc.id, "restore", previous.revision, localOperationId);
                  removeLocalOperation(localOperationId);
                  return;
                }
                removeLocalOperation(localOperationId);
                blockDocSavesForItem(doc.id);
                updateDocById(doc.id, () => previous);
                renderAll();
                notifyError(err);
              }
            })();
          });

          const hardDelete = document.createElement("button");
          hardDelete.type = "button";
          hardDelete.className = "doc-mini-btn";
          hardDelete.textContent = t("doc.deleteForever");
          hardDelete.addEventListener("click", (e) => {
            e.stopPropagation();
            void (async () => {
              const snapshot = snapshotWorkspaceState();
              const localOperationId = recordLocalDeleteOperation(doc.id, "hard-delete");
              const full = workspace.docs.find((current) => current.id === doc.id) ?? doc;
              try {
                blockDocSavesForItem(doc.id);
                removeDocById(doc.id);
                syncEditorWithActive();
                renderAll();
                await waitForAllDocSaveQueuesToSettle();
                await submitDeleteWithConflictRetry(doc.id, "hard-delete", full.revision, localOperationId);
                recordLocalHistory(
                  "workspace.item.hard_delete",
                  doc.id,
                  docSnapshotFromDoc(full),
                  {},
                  full.title,
                );
                if (imageSync) {
                  await imageSync.updateReferences(full.markdown ?? "", "").catch(() => undefined);
                }
                removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
                scheduleTreeRefresh();
                saveStatus(saveStatusEl, t("doc.hardDeleted"));
              } catch (err) {
                if (shouldQueueAsOfflinePending(err)) {
                  removeCollaborativeSnapshot(collaborativeMarkdownSnapshotKey(workspaceId, doc.id));
                  await queueOfflineDeleteAction(doc.id, "hard-delete", full.revision, localOperationId);
                  removeLocalOperation(localOperationId);
                  return;
                }
                removeLocalOperation(localOperationId);
                restoreWorkspaceState(snapshot);
                releaseDocSaveBlocksForItem(doc.id);
                syncEditorWithActive();
                renderAll();
                notifyError(err);
              }
            })();
          });
          row.appendChild(restore);
          row.appendChild(hardDelete);
        } else if (doc.kind !== "welcome" && doc.id !== ROOT_FOLDER_ID) {
          const del = document.createElement("button");
          del.type = "button";
          del.className = "doc-hover-delete";
          del.textContent = t("doc.deleteForever");
          del.title = t("doc.trash");
          del.addEventListener("click", (e) => {
            e.stopPropagation();
            void (async () => {
              const snapshot = snapshotWorkspaceState();
              const localOperationId = recordLocalDeleteOperation(doc.id, "trash");
              try {
                blockDocSavesForItem(doc.id);
                applyOptimisticTrash(doc.id);
                syncEditorWithActive();
                renderAll();
                await waitForAllDocSaveQueuesToSettle();
                const trashed = await submitDeleteWithConflictRetry(doc.id, "trash", doc.revision, localOperationId);
                updateDocById(doc.id, () => trashed);
                markDocHydrated(doc.id);
                recordLocalHistory(
                  "workspace.item.trash",
                  doc.id,
                  { inTrash: false, title: doc.title },
                  { inTrash: true, title: trashed.title },
                  trashed.title,
                );
                renderAll();
                scheduleTreeRefresh();
                saveStatus(saveStatusEl, t("doc.trashed"));
              } catch (err) {
                if (shouldQueueAsOfflinePending(err)) {
                  await queueOfflineDeleteAction(doc.id, "trash", doc.revision, localOperationId);
                  removeLocalOperation(localOperationId);
                  return;
                }
                removeLocalOperation(localOperationId);
                restoreWorkspaceState(snapshot);
                releaseDocSaveBlocksForItem(doc.id);
                syncEditorWithActive();
                renderAll();
                notifyError(err);
              }
            })();
          });
          row.appendChild(del);
        }

        li.appendChild(row);
        listEl.appendChild(li);
      });
    };

    type PendingDocSave = {
      timer: number | undefined;
      mutationId: string;
      expectedRevision: number;
      patch: OfflineMutationPatch;
      nextTitle: string;
      previousMarkdown: string;
      nextMarkdown: string;
      previousTitle?: string;
      previousContent?: WorkspaceDocContent | null;
      delayMs: number;
      localGeneration: number;
    };

    const pendingDocSaves = new Map<string, PendingDocSave>();
    const blockedDocSaveIds = new Set<string>();

    const collectAffectedDocIds = (itemId: string): string[] => {
      const affected = new Set<string>([itemId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const doc of workspace.docs) {
          if (!doc.parentId || affected.has(doc.id) || !affected.has(doc.parentId)) continue;
          affected.add(doc.id);
          changed = true;
        }
      }
      return [...affected];
    };

    const blockDocSavesForItem = (itemId: string): void => {
      for (const affectedId of collectAffectedDocIds(itemId)) {
        discardPendingDocSave(pendingDocSaves, blockedDocSaveIds, affectedId, (timer) => window.clearTimeout(timer));
        dirtyDocIds.delete(affectedId);
        removeLocalEditOperations(affectedId);
        localCollaborativeDocCache.delete(affectedId);
        void removeBackendDocDraft(workspaceId, affectedId, Number.MAX_SAFE_INTEGER).catch(() => undefined);
      }
    };

    const releaseDocSaveBlock = (itemId: string): void => {
      releasePendingDocSaveBlock(blockedDocSaveIds, itemId);
    };

    const releaseDocSaveBlocksForItem = (itemId: string): void => {
      for (const affectedId of collectAffectedDocIds(itemId)) {
        releaseDocSaveBlock(affectedId);
      }
    };

    const scheduleDocSave = (
      itemId: string,
      expectedRevision: number,
      patch: OfflineMutationPatch,
      nextTitle: string,
      previousMarkdown: string,
      nextMarkdown: string,
      delayMs: number,
      capturePrevious?: { title?: string; content?: WorkspaceDocContent | null },
    ): void => {
      if (isCreatePendingDocId(itemId)) {
        return;
      }
      const currentDoc = workspace.docs.find((doc) => doc.id === itemId);
      if (shouldSkipDocSave(blockedDocSaveIds, itemId, currentDoc)) {
        return;
      }
      const pending = pendingDocSaves.get(itemId);
      const mergedPatch: OfflineMutationPatch = {
        ...(pending?.patch ?? {}),
        ...patch,
      };
      const mergedNextTitle = patch.title !== undefined ? nextTitle : pending?.nextTitle ?? nextTitle;
      const mergedPreviousMarkdown = pending?.previousMarkdown ?? previousMarkdown;
      const mergedNextMarkdown = patch.markdown !== undefined ? nextMarkdown : pending?.nextMarkdown ?? nextMarkdown;
      const mergedPreviousTitle = patch.title !== undefined
        ? (pending?.previousTitle ?? capturePrevious?.title)
        : pending?.previousTitle;
      const mergedPreviousContent = patch.content !== undefined
        ? (pending?.previousContent ?? capturePrevious?.content ?? null)
        : pending?.previousContent;
      if (pending?.timer !== undefined) {
        window.clearTimeout(pending.timer);
      }
      const nextPending: PendingDocSave = {
        timer: undefined,
        mutationId: resolveSaveMutationId(pending?.mutationId, mutationId),
        expectedRevision,
        patch: mergedPatch,
        nextTitle: mergedNextTitle,
        previousMarkdown: mergedPreviousMarkdown,
        nextMarkdown: mergedNextMarkdown,
        previousTitle: mergedPreviousTitle,
        previousContent: mergedPreviousContent,
        delayMs,
        localGeneration: localEditGenerationByDoc.get(itemId) ?? 0,
      };
      pendingDocSaves.set(itemId, nextPending);
      nextPending.timer = window.setTimeout(() => {
        const current = pendingDocSaves.get(itemId);
        if (!current) return;
        pendingDocSaves.delete(itemId);
        void (async () => {
          const draftPatch = current.patch;
          if (draftPatch.content !== undefined) {
            queueSaveRequest({
              itemId,
              seq: 0,
              mutationId: current.mutationId,
              expectedRevision: current.expectedRevision,
              patch: draftPatch,
              nextTitle: current.nextTitle,
              previousMarkdown: current.previousMarkdown,
              nextMarkdown: current.nextMarkdown,
              previousTitle: current.previousTitle,
              previousContent: current.previousContent,
              doneText: t("status.saved"),
              usesDraftQueue: false,
              localGeneration: current.localGeneration,
            });
            return;
          }
          if (draftPatch.markdown !== undefined) {
            queueSaveRequest({
              itemId,
              seq: 0,
              mutationId: current.mutationId,
              expectedRevision: current.expectedRevision,
              patch: draftPatch,
              nextTitle: current.nextTitle,
              previousMarkdown: current.previousMarkdown,
              nextMarkdown: current.nextMarkdown,
              previousTitle: current.previousTitle,
              previousContent: current.previousContent,
              doneText: t("status.saved"),
              usesDraftQueue: false,
              localGeneration: current.localGeneration,
            });
            return;
          }
          const draft = await upsertBackendDocDraft(workspaceId, itemId, draftPatch, current.expectedRevision);
          queueSaveRequest({
            itemId,
            seq: draft.seq,
            mutationId: current.mutationId,
            expectedRevision: current.expectedRevision,
            patch: draftPatch,
            nextTitle: current.nextTitle,
            previousMarkdown: current.previousMarkdown,
            nextMarkdown: current.nextMarkdown,
            previousTitle: current.previousTitle,
            previousContent: current.previousContent,
            doneText: t("status.saved"),
            usesDraftQueue: true,
            localGeneration: current.localGeneration,
          });
        })();
      }, delayMs);
    };

    const flushPendingDocSave = (itemId: string): Promise<void> => {
      const current = pendingDocSaves.get(itemId);
      if (!current) return Promise.resolve();
      if (current.timer !== undefined) {
        window.clearTimeout(current.timer);
      }
      pendingDocSaves.delete(itemId);
      return (async () => {
        const draftPatch = current.patch;
        if (draftPatch.content !== undefined) {
          queueSaveRequest({
            itemId,
            seq: 0,
            mutationId: current.mutationId,
            expectedRevision: current.expectedRevision,
            patch: draftPatch,
            nextTitle: current.nextTitle,
            previousMarkdown: current.previousMarkdown,
            nextMarkdown: current.nextMarkdown,
            previousTitle: current.previousTitle,
            previousContent: current.previousContent,
            doneText: t("status.saved"),
            usesDraftQueue: false,
            localGeneration: current.localGeneration,
          });
          return;
        }
        if (draftPatch.markdown !== undefined) {
          queueSaveRequest({
            itemId,
            seq: 0,
            mutationId: current.mutationId,
            expectedRevision: current.expectedRevision,
            patch: draftPatch,
            nextTitle: current.nextTitle,
            previousMarkdown: current.previousMarkdown,
            nextMarkdown: current.nextMarkdown,
            previousTitle: current.previousTitle,
            previousContent: current.previousContent,
            doneText: t("status.saved"),
            usesDraftQueue: false,
            localGeneration: current.localGeneration,
          });
          return;
        }
        const draft = await upsertBackendDocDraft(workspaceId, itemId, draftPatch, current.expectedRevision);
        queueSaveRequest({
          itemId,
          seq: draft.seq,
          mutationId: current.mutationId,
          expectedRevision: current.expectedRevision,
          patch: draftPatch,
          nextTitle: current.nextTitle,
          previousMarkdown: current.previousMarkdown,
          nextMarkdown: current.nextMarkdown,
          doneText: t("status.saved"),
          usesDraftQueue: true,
          localGeneration: current.localGeneration,
        });
      })();
    };

    editor = createWysiwygEditor({
      container: markdownHost,
      initialMarkdown: active.kind === "welcome" ? buildLocalizedWelcomeMarkdown(workspace) : active.kind === "page" ? active.markdown : "",
      collaboratorBinding: undefined,
      onMentionQueryChange: updateMentionPicker,
      onChange: (markdown) => {
        if (active.kind !== "page" || active.id === WELCOME_DOC_ID) return;
        const itemId = active.id;
        if (!isCreatePendingDocId(itemId)) getCollaboratorForDoc(active);
        const hasCollaborator = collaborativeMarkdownDocs.has(itemId);
        const persistencePlan = planPageEditPersistence(
          hasCollaborator,
          !hasCollaborator || collaborationReadyDocIds.has(itemId),
        );
        const previousMarkdown = localCollaborativeDocCache.get(itemId)?.markdown
          ?? workspace.docs.find((doc) => doc.id === itemId)?.markdown
          ?? "";
        if (!isMeaningfulPageEdit(previousMarkdown, markdown)) return;
        syncMentionInboxFromMarkdown({
          previousMarkdown,
          nextMarkdown: markdown,
          docId: itemId,
          docTitle: displayDocTitle(active),
        });
        if (collaborativeMarkdownDocs.has(itemId)) {
          const nextMarkdown = markdown;
          const nextDoc = updateDocById(itemId, (doc) => ({
            ...doc,
            markdown: nextMarkdown,
            updatedAt: new Date().toISOString(),
          }));
          if (nextDoc) {
            localCollaborativeDocCache.set(itemId, nextDoc);
          }
          void imageSync?.updateReferences(previousMarkdown, nextMarkdown).catch(() => undefined);
        }
        const expectedRevision = active.revision;
        if (persistencePlan.commitLocalEdit) {
          if (hasCollaborator && !collaborationReadyDocIds.has(itemId)) {
            const pending = pendingUnboundPageEditsByDoc.get(itemId);
            pendingUnboundPageEditsByDoc.set(itemId, {
              baseMarkdown: pending?.baseMarkdown ?? previousMarkdown,
              markdown,
            });
          }
          commitLocalEdit(itemId, { markdown });
        }
        if (persistencePlan.scheduleSave) {
          scheduleDocSave(itemId, expectedRevision, { markdown }, active.title, previousMarkdown, markdown, 240);
        }
      },
      imageSync: imageSync.editorSync,
    });
    markdownHost.addEventListener("keydown", (event) => {
      if (mentionPicker.handleKeyDown(event)) {
        event.stopPropagation();
      }
    }, true);
    void imageSync.connect().catch(() => {
      // Relay is best-effort. Local image persistence still works if it is unavailable.
    });

    docTree.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer!.dropEffect = "move";
    });
    docTree.addEventListener("drop", (e) => {
      e.preventDefault();
      const draggedId = e.dataTransfer?.getData(DRAG_TYPE);
      if (draggedId) onDropToPosition(ROOT_FOLDER_ID, null, draggedId);
    });

    titleInput.addEventListener("input", () => {
      if (active.kind === "welcome" || active.id === ROOT_FOLDER_ID) return;
      const itemId = active.id;
      const expectedRevision = active.revision;
      const previousTitle = active.title;
      const title = normalizeDocTitleInput(titleInput.value, defaultTitleForKind(active.kind));
      const currentMarkdown = workspace.docs.find((doc) => doc.id === itemId)?.markdown ?? "";
      commitLocalEdit(itemId, { title });
      renderAll();
      scheduleDocSave(itemId, expectedRevision, { title }, title, currentMarkdown, currentMarkdown, 400, {
        title: previousTitle,
      });
    });
    searchInput.addEventListener("input", () => renderAll());

    let workspaceOtherMemberCount = 0;
    const passwordWarning = workspaceInfoPasswordSection.querySelector<HTMLElement>(".workspace-info-warning");
    if (memberSession && passwordWarning) {
      const message = openedRecords ? "member.passwordWarningEncrypted" : "member.passwordWarning";
      passwordWarning.dataset.i18n = message;
      passwordWarning.textContent = t(message);
    }
    const membersSection = document.getElementById("workspace-info-members-section")!;
    const membersList = document.getElementById("workspace-info-members-list")!;
    const membersStatus = document.getElementById("workspace-info-members-status")!;
    const refreshWorkspaceInfoPanel = async (): Promise<void> => {
      workspaceInfoIdEl.textContent = workspaceId;
      workspaceInfoUserIdEl.textContent = identity.userId;
      workspaceInfoUserIdEl.title = identity.userId;
      workspaceInfoProfileStatus.textContent = "";
      workspaceInfoWorkspaceNameStatus.textContent = "";
      workspaceInfoWorkspaceNameInput.disabled = false;
      workspaceInfoSaveWorkspaceNameBtn.disabled = false;
      workspaceInfoWorkspaceNameInput.value = workspace.workspaceTitle.trim();
      workspaceInfoPasswordSection.hidden = true;
      workspaceInfoPasswordStatus.textContent = "";
      membersStatus.textContent = "";
      try {
        await refreshJoinedMembers();
        const serverMembers = await session.listMembers().catch(() => []);
        const currentMember = serverMembers.find((member) => member.user_id === identity.userId);
        workspaceOtherMemberCount = Math.max(0, serverMembers.length - 1);
        const owner = openedRecords?.info.owner ?? currentMember?.is_owner;
        workspaceInfoPasswordSection.hidden = !owner;
        membersSection.hidden = !(memberSession && owner);
        if (!membersSection.hidden) {
          const registered = await backendClient.listRegisteredMemberIds(workspaceId).catch((error: unknown) => {
            membersStatus.textContent = formatBackendOrUnknownError(error);
          });
          // 成员标签与操作分列。长昵称只在显示时截断，删除确认仍使用完整名称。
          const rows = (registered?.member_ids ?? []).filter((id) => id !== identity.userId).map((id) => {
            const name = serverMembers.find((member) => member.user_id === id)?.display_name ?? id;
            const row = document.createElement("li");
            row.className = "workspace-info-row workspace-member-row";
            const label = document.createElement("span");
            label.className = "workspace-member-name";
            label.textContent = label.title = name;
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "ghost-btn workspace-info-inline-btn";
            remove.textContent = t("member.remove");
            remove.addEventListener("click", () => {
              if (!window.confirm(t("member.removeConfirm", { name }))) return;
              remove.disabled = true;
              void backendClient.deleteRegisteredMember(workspaceId, id).then(async () => {
                await refreshWorkspaceInfoPanel();
                if (!membersStatus.textContent) membersStatus.textContent = t("member.removed");
              }).catch((error) => {
                membersStatus.textContent = formatBackendOrUnknownError(error);
                remove.disabled = false;
              });
            });
            row.append(label, remove);
            return row;
          });
          membersList.replaceChildren(...rows);
          if (registered && rows.length === 0) membersStatus.textContent = t("member.empty");
        }
        participantRevision = currentMember?.revision ?? participantRevision;
        workspaceInfoNicknameInput.value = participantNickname || currentMember?.nickname || "";
        workspaceInfoProfileStatus.textContent = t("drawer.profile.currentNickname", {
          nickname: workspaceInfoNicknameInput.value.trim() || currentMember?.nickname || "",
        });
      } catch {
        workspaceInfoProfileStatus.textContent = t("drawer.profile.loadingNicknameFailed");
      }
    };

    rerenderActiveWorkbench = renderAll;
    refreshActiveWorkspaceInfoPanel = refreshWorkspaceInfoPanel;
    refreshActiveHistoryPanel = refreshHistoryPanel;

    historyRefreshBtn.addEventListener("click", () => void refreshHistoryPanel?.());
    historyDrawerOpenBtn.addEventListener("click", () => {
      openHistoryDrawer();
      void refreshHistoryPanel?.();
    });

    const copyViaClipboard = async (text: string): Promise<void> => {
      try {
        await navigator.clipboard.writeText(text);
        saveStatus(saveStatusEl, t("status.copied"));
      } catch {
        showToast({
          message: t("status.copyFailed"),
          variant: "error",
        });
      }
    };

    closeConnectAgentDialog = (): void => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && connectAgentDialogRoot.contains(activeEl)) activeEl.blur();
      connectAgentDialogRoot.classList.remove("is-open");
      connectAgentDialogRoot.setAttribute("aria-hidden", "true");
      connectAgentBtn.setAttribute("aria-expanded", "false");
    };

    /** 发出接入信息前先提交本设备的编辑；离线草稿不能被误当成 Agent 已能读取的内容。 */
    const openConnectAgentDialog = async (): Promise<void> => {
      if (connectAgentBtn.disabled) return;
      connectAgentBtn.disabled = true;
      try {
        editor?.flushPendingInput(true);
        await Promise.all([...pendingDocSaves.keys()].map((id) => flushPendingDocSave(id)));
        await waitForAllDocSaveQueuesToSettle();
        if (dirtyDocIds.size > 0) {
          showToast({ message: t("sidebar.connectAgentPendingSync"), variant: "warning" });
          return;
        }
      } finally {
        connectAgentBtn.disabled = false;
      }
      closeWorkspaceInfoDrawer();
      closeHistoryDrawer();
      closeMessageDrawer();
      const browserSkillUrl = getRuntimeUrl("agent/SKILL.md");
      const backendSkillUrl = new URL("/agent/SKILL.md", JUSTWORK_BACKEND_URL).toString();
      connectAgentPromptText.value = openedRecords
        ? buildConnectAgentPrompt(workspaceId)
        : buildLegacyConnectAgentPrompt(workspaceId);
      connectAgentDownloadSkillLink.href = browserSkillUrl;
      connectAgentBackendSkillLink.href = backendSkillUrl;
      connectAgentDialogRoot.classList.add("is-open");
      connectAgentDialogRoot.setAttribute("aria-hidden", "false");
      connectAgentBtn.setAttribute("aria-expanded", "true");
      connectAgentPromptText.focus();
      connectAgentPromptText.select();
    };

    const openWarmedBackendLink = (url: string): void => {
      const target = window.open("about:blank", "_blank");
      void (async () => {
        try {
          await warmBackendLink(url);
          if (target && !target.closed) {
            target.opener = null;
            target.location.href = url;
            return;
          }
          window.open(url, "_blank", "noopener,noreferrer");
        } catch (e) {
          if (target && !target.closed) {
            target.close();
          }
          notifyError(e);
        }
      })();
    };

    connectAgentDialogCloseBtn.addEventListener("click", closeConnectAgentDialog);
    connectAgentDialogBackdrop.addEventListener("click", closeConnectAgentDialog);
    connectAgentBtn.addEventListener("click", () => void openConnectAgentDialog().catch(notifyError));
    connectAgentCopyBtn.addEventListener("click", () => void copyViaClipboard(connectAgentPromptText.value));
    connectAgentBackendSkillLink.addEventListener("click", (event) => {
      event.preventDefault();
      openWarmedBackendLink(connectAgentBackendSkillLink.href);
    });

    workspaceInfoDrawerOpenBtn.addEventListener("click", () => {
      openWorkspaceInfoDrawer();
      void refreshWorkspaceInfoPanel();
    });

    workspaceInfoCopyIdBtn.addEventListener("click", () => void copyViaClipboard(workspaceId));
    workspaceInfoCopyUserIdBtn.addEventListener("click", () => void copyViaClipboard(identity.userId));

    const accessSection = document.getElementById("workspace-info-access-section");
    // 旧协议仍会向服务器提交解锁口令，工作区信息中标明这一差异。
    const legacyEncryptionNotice = document.getElementById("workspace-info-legacy-encryption");
    if (legacyEncryptionNotice) legacyEncryptionNotice.hidden = Boolean(openedRecords);
    const accessDevice = document.getElementById("workspace-info-access-device-id") as HTMLInputElement | null;
    const accessStatus = document.getElementById("workspace-info-access-status");
    if (accessSection && accessDevice && accessStatus && encryptedSession && openedRecords?.info.owner && !memberSession) {
      accessSection.hidden = false;
      const updateDeviceAccess = async (allow: boolean): Promise<void> => {
        const deviceId = accessDevice.value.trim();
        if (!/^user_[A-Za-z0-9_-]{43}$/.test(deviceId)) {
          accessStatus.textContent = t("encryption.invalidDevice");
          return;
        }
        try {
          await encryptedSession.setAccess(deviceId, allow);
          accessStatus.textContent = t("encryption.accessChanged");
          void refreshWorkspaceInfoPanel();
        } catch (error) {
          accessStatus.textContent = formatBackendOrUnknownError(error);
        }
      };
      document.getElementById("workspace-info-grant-device")?.addEventListener("click", () => void updateDeviceAccess(true));
      document.getElementById("workspace-info-revoke-device")?.addEventListener("click", () => void updateDeviceAccess(false));
    }

    workspaceInfoChangePasswordBtn.addEventListener("click", () => {
      void (async () => {
        const nextPassword = workspaceInfoNewPasswordInput.value;
        const confirmedPassword = workspaceInfoConfirmPasswordInput.value;
        if (!nextPassword) {
          workspaceInfoPasswordStatus.textContent = t("drawer.profile.passwordRequired");
          workspaceInfoNewPasswordInput.focus();
          return;
        }
        if (nextPassword !== confirmedPassword) {
          workspaceInfoPasswordStatus.textContent = t("drawer.profile.passwordMismatch");
          workspaceInfoConfirmPasswordInput.focus();
          workspaceInfoConfirmPasswordInput.select();
          return;
        }
        const unchanged = "legacyPassword" in opened ? opened.legacyPassword === nextPassword
          : await unlockWorkspaceCipher(workspaceId, nextPassword, opened.records.info.envelope)
            .then(() => true, () => false);
        if (unchanged) {
          workspaceInfoPasswordStatus.textContent = t("drawer.profile.passwordUnchanged");
          workspaceInfoNewPasswordInput.focus();
          workspaceInfoNewPasswordInput.select();
          return;
        }
        const confirmed = window.confirm(t(memberSession ? "member.passwordConfirm" : "drawer.profile.passwordConfirm", {
          count: workspaceOtherMemberCount,
        }));
        if (!confirmed) return;

        workspaceInfoChangePasswordBtn.disabled = true;
        workspaceInfoNewPasswordInput.disabled = true;
        workspaceInfoConfirmPasswordInput.disabled = true;
        workspaceInfoChangePasswordBtn.setAttribute("aria-busy", "true");
        workspaceInfoPasswordStatus.textContent = t("drawer.profile.passwordChanging");
        try {
          const pendingIds = [...pendingDocSaves.keys()];
          await Promise.all(pendingIds.map((itemId) => flushPendingDocSave(itemId)));
          await waitForAllDocSaveQueuesToSettle();
          if (dirtyDocIds.size > 0) throw new Error(t("member.passwordPendingEdits"));
          if (openedRecords && !(await imageSync?.flushUploads())) throw new Error(t("member.passwordPendingImages"));
          stopActiveCollaborativeTransport();
          imageSync?.disconnect();

          let removedMemberCount: number;
          if (encryptedSession && encryptedStorage && openedRecords) {
            // 换密钥后保留本设备的离线草稿，并在新的加密数据库中重新封装。
            const cached = await encryptedStorage.get(null);
            const info = await encryptedSession.readInfo();
            const rotated = await rotateEncryptedWorkspace(
              backendClient.encrypted, openedRecords, nextPassword,
              memberSession ? (cipher) => renewMemberAfterRotation(workspaceId, cipher) : undefined,
            );
            const freshStorage = await createEncryptedWorkspaceStorage(
              `${workspaceId}:${rotated.info.key_generation}`, rotated.cipher,
            );
            await freshStorage.set(cached);
            await rotated.enableOfflineCache(identity.userId);
            removedMemberCount = memberSession ? 0 : Math.max(0, info.member_ids.length - 1);
          } else {
            const changed = await legacySession!.changePassword(nextPassword, workspaceRevision);
            await removeRememberedWorkspacePassword(workspaceId).catch(() => undefined);
            removedMemberCount = changed.removedMemberCount;
          }
          workspaceInfoNewPasswordInput.value = "";
          workspaceInfoConfirmPasswordInput.value = "";
          const successMessage = t(memberSession ? "member.passwordChanged" : "drawer.profile.passwordChanged", {
            count: removedMemberCount,
          });
          workspaceInfoPasswordStatus.textContent = successMessage;
          window.alert(successMessage);
          window.location.reload();
        } catch (error) {
          if (error instanceof BackendApiError && error.code === "conflict") {
            const latestTree = await session.loadTree().catch(() => null);
            if (latestTree) {
              treeData = latestTree;
              workspaceRevision = latestTree.workspace_revision;
            }
          }
          void imageSync?.connect().catch(() => undefined);
          void startCollaborativeTransport(active).catch(() => undefined);
          workspaceInfoPasswordStatus.textContent = "";
          notifyError(error);
        } finally {
          workspaceInfoChangePasswordBtn.disabled = false;
          workspaceInfoNewPasswordInput.disabled = false;
          workspaceInfoConfirmPasswordInput.disabled = false;
          workspaceInfoChangePasswordBtn.removeAttribute("aria-busy");
        }
      })();
    });

    workspaceInfoSaveNicknameBtn.addEventListener("click", () => {
      void (async () => {
        workspaceInfoProfileStatus.textContent = t("drawer.profile.saveInProgress");
        try {
          const nextNickname = workspaceInfoNicknameInput.value.trim();
          if (!nextNickname) {
            workspaceInfoProfileStatus.textContent = "";
            workspaceInfoNicknameInput.focus();
            return;
          }
          await persistNickname(nextNickname);
          imageSync?.announcePresence(nextNickname);
          communityState = {
            ...communityState,
            members: [
              ...communityState.members.filter((member) => member.sessionId !== sessionId),
              {
                sessionId,
                displayName: nextNickname,
                userId: identity.userId,
                joinedAt:
                  communityState.members.find((member) => member.sessionId === sessionId)?.joinedAt ??
                  new Date().toISOString(),
              },
            ],
          };
          joinedMembers = await upsertWorkspaceJoinedMembers(localStorageArea, workspaceId, [{
            displayName: nextNickname,
            userId: identity.userId,
            source: "profile",
          }]);
          rebuildPeopleEntries();
          renderInboxPanel();
          workspaceInfoProfileStatus.textContent = t("drawer.profile.savedNickname");
          saveStatus(saveStatusEl, t("drawer.profile.savedNickname"));
        } catch (e) {
          if (e instanceof BackendApiError && e.code === "conflict") {
            const members = await session.listMembers().catch(() => []);
            const current = members.find((member) => member.user_id === identity.userId);
            if (current) {
              participantRevision = current.revision;
              participantNickname = current.nickname;
              workspaceInfoNicknameInput.value = current.nickname;
            }
          }
          workspaceInfoProfileStatus.textContent = "";
          notifyError(e);
        }
      })();
    });

    workspaceInfoSaveWorkspaceNameBtn.addEventListener("click", () => {
      void (async () => {
        const nextTitle = workspaceInfoWorkspaceNameInput.value.trim();
        workspaceInfoWorkspaceNameStatus.textContent = t("drawer.profile.saveInProgress");
        try {
          const saved = await session.updateWorkspaceTitle(nextTitle, workspaceRevision);
          workspaceRevision = saved.revision;
          workspace = {
            ...workspace,
            workspaceTitle: saved.title,
          };
          scheduleTreeRefresh();
          renderAll();
          const nextLabel = saved.title;
          await touchRecentWorkspaceEntry(workspaceId, nextLabel);
          void renderGateRecents();
          workspaceInfoWorkspaceNameInput.value = nextLabel;
          workspaceInfoWorkspaceNameStatus.textContent = t("drawer.profile.workspaceNameSaved", {
            workspaceName: nextLabel,
          });
          saveStatus(saveStatusEl, t("doc.workspaceNameSaved"));
        } catch (e) {
          if (e instanceof BackendApiError && e.code === "conflict") {
            const latestTree = await session.loadTree().catch(() => null);
            if (latestTree) {
              treeData = latestTree;
              workspaceRevision = latestTree.workspace_revision;
              workspace = { ...workspace, workspaceTitle: latestTree.workspace_title };
              workspaceInfoWorkspaceNameInput.value = latestTree.workspace_title;
              renderAll();
            }
          }
          workspaceInfoWorkspaceNameStatus.textContent = "";
          notifyError(e);
        }
      })();
    });

    const currentParentId = (): string => {
      if (active.kind === "folder" && active.id !== ROOT_FOLDER_ID) return active.id;
      return active.parentId ?? ROOT_FOLDER_ID;
    };

    const createOptimisticDoc = (kind: BackendWorkspaceItemKind, title: string, parentId: string | null): WorkspaceDoc => {
      const now = new Date().toISOString();
      const content = kind === "table"
        ? normalizeStructuredDocumentContent("table", createLocalizedDefaultTableContent())
        : kind === "board"
          ? normalizeStructuredDocumentContent("board", createLocalizedDefaultBoardContent())
          : null;
      return {
        id: createClientDocId(),
        kind,
        title,
        markdown: "",
        content,
        revision: 0,
        updatedAt: now,
        lastVisitedAt: now,
        parentId,
        orderKey: orderKeyForInsertion(workspace.docs, parentId, null),
        orderRank: orderRankForInsertion(workspace.docs, parentId, null),
        pinned: false,
        inTrash: false,
      };
    };

    const insertOptimisticDoc = (doc: WorkspaceDoc): void => {
      creatingDocIds.add(doc.id);
      active = doc;
      localCollaborativeDocCache.set(doc.id, doc);
      workspace = {
        ...workspace,
        docs: [...workspace.docs, doc],
        activeDocId: doc.id,
      };
    };

    const replaceOptimisticDoc = (optimisticId: string, created: WorkspaceDoc): void => {
      creatingDocIds.delete(optimisticId);
      dirtyDocIds.delete(optimisticId);
      localCollaborativeDocCache.delete(optimisticId);
      hydratedDocIds.delete(optimisticId);
      localCollaborativeDocCache.set(created.id, created);
      const hasOptimisticDoc = workspace.docs.some((doc) => doc.id === optimisticId);
      workspace = {
        ...workspace,
        docs: hasOptimisticDoc
          ? workspace.docs.map((doc) => (doc.id === optimisticId ? created : doc))
          : [...workspace.docs, created],
        activeDocId: workspace.activeDocId === optimisticId ? created.id : workspace.activeDocId,
      };
      if (active.id === optimisticId) {
        active = created;
      }
    };

    const rollbackOptimisticDoc = (optimisticId: string, previousActive: WorkspaceDoc): void => {
      const wasActive = active.id === optimisticId || workspace.activeDocId === optimisticId;
      creatingDocIds.delete(optimisticId);
      dirtyDocIds.delete(optimisticId);
      clearOptimisticCreatePatch(optimisticCreatePatches, optimisticId);
      localCollaborativeDocCache.delete(optimisticId);
      hydratedDocIds.delete(optimisticId);
      workspace = {
        ...workspace,
        docs: workspace.docs.filter((doc) => doc.id !== optimisticId),
        activeDocId: wasActive ? previousActive.id : workspace.activeDocId,
      };
      if (wasActive) {
        active = workspace.docs.find((doc) => doc.id === previousActive.id) ?? previousActive;
      }
    };

    const createAndOpen = async (kind: BackendWorkspaceItemKind, title: string): Promise<void> => {
      const parentId = currentParentId();
      const previousActive = active;
      const optimistic = createOptimisticDoc(kind, title, parentId);
      const localCreateOperationId = recordLocalCreateOperation(optimistic);
      insertOptimisticDoc(optimistic);
      syncEditorWithActive();
      renderAll();
      saveStatus(saveStatusEl, t("status.creating"));
      try {
        const submitCreate = (): Promise<WorkspaceDoc> => session.createItem(
          kind,
          title,
          parentId,
          optimistic.id,
          localCreateOperationId,
        );
        const created = await submitCreateWithConflictRetry(submitCreate);
        markDocHydrated(created.id);
        if (created.kind === "page") {
          const promoted = promoteOptimisticCreateDoc(optimisticCreatePatches, optimistic.id, created);
          replaceOptimisticDoc(optimistic.id, promoted.doc);
          updateLocalCreateOperationDoc(promoted.doc);
          if (promoted.patch) {
            if (promoted.patch.markdown !== undefined) {
              const collaborator = getCollaboratorForDoc(promoted.doc);
              if (collaborator.getMarkdown() !== promoted.patch.markdown) {
                collaborator.applyLocalMarkdown(promoted.patch.markdown);
              }
              saveCollaborativeSnapshot(
                collaborativeMarkdownSnapshotKey(workspaceId, promoted.doc.id),
                collaborator.encodeUpdate(),
              );
            }
            commitLocalEdit(promoted.doc.id, promoted.patch);
            const nextTitle = promoted.patch.title ?? promoted.doc.title;
            const nextMarkdown = promoted.patch.markdown ?? promoted.doc.markdown;
            scheduleDocSave(
              promoted.doc.id,
              promoted.doc.revision,
              promoted.patch,
              nextTitle,
              created.markdown,
              nextMarkdown,
              180,
            );
          }
        } else {
          const promoted = promoteOptimisticCreateDoc(optimisticCreatePatches, optimistic.id, {
            ...created,
            content: normalizedContentForDoc(created),
          });
          replaceOptimisticDoc(optimistic.id, promoted.doc);
          updateLocalCreateOperationDoc(promoted.doc);
          if (promoted.patch) {
            const collaborator = getStructuredCollaboratorForDoc(promoted.doc);
            if (promoted.patch.content) {
              const stagedContent = normalizeStructuredDocumentContent(
                promoted.doc.kind === "table" ? "table" : "board",
                promoted.patch.content,
              );
              collaborator.applyLocalContent(stagedContent);
              saveCollaborativeSnapshot(
                collaborativeMarkdownSnapshotKey(workspaceId, promoted.doc.id),
                collaborator.encodeUpdate(),
              );
            }
            const syncedContent = promoted.patch.content ? collaborator.getContent() : undefined;
            const savePatch: OfflineMutationPatch = {
              ...promoted.patch,
              content: syncedContent ?? promoted.patch.content,
            };
            commitLocalEdit(promoted.doc.id, savePatch);
            scheduleDocSave(
              promoted.doc.id,
              promoted.doc.revision,
              savePatch,
              savePatch.title ?? promoted.doc.title,
              "",
              "",
              180,
            );
          }
        }
        syncEditorWithActive();
        renderAll();
        const createdDoc = workspace.docs.find((doc) => doc.id === created.id) ?? created;
        recordLocalHistory(
          "workspace.item.create",
          createdDoc.id,
          {},
          docSnapshotFromDoc(createdDoc),
          createdDoc.title,
        );
        scheduleTreeRefresh();
        saveStatus(
          saveStatusEl,
          kind === "folder"
            ? t("doc.createdFolder")
            : kind === "table"
              ? t("doc.createdTable")
              : kind === "board"
                ? t("doc.createdBoard")
                : t("doc.createdFile"),
        );
      } catch (e) {
        if (shouldQueueAsOfflinePending(e)) {
          setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
          saveStatus(saveStatusEl, t("status.offlinePending"));
          return;
        }
        removeLocalOperation(localCreateOperationId);
        rollbackOptimisticDoc(optimistic.id, previousActive);
        syncEditorWithActive();
        renderAll();
        notifyError(e);
      }
    };

    newFileBtn.addEventListener("click", () => void createAndOpen("page", defaultTitleForKind("page")));
    newTableBtn.addEventListener("click", () => void createAndOpen("table", defaultTitleForKind("table")));
    newBoardBtn.addEventListener("click", () => void createAndOpen("board", defaultTitleForKind("board")));
    newFolderBtn.addEventListener("click", () => void createAndOpen("folder", t("editor.untitledFolder")));

    pinBtn.addEventListener("click", () => {
      void (async () => {
        if (pinBtn.disabled) return;
        const itemId = active.id;
        const previousDoc = workspace.docs.find((doc) => doc.id === itemId);
        if (!previousDoc) return;
        const nextPinned = !previousDoc.pinned;
        const pinMutationId = recordLocalStructuralOperation(
          itemId,
          "pin",
          previousDoc.revision,
          { pinned: nextPinned },
          { pinned: previousDoc.pinned },
        );
        const optimisticUpdatedAt = new Date().toISOString();
        workspace = applyOptimisticPinned(workspace, itemId, nextPinned, optimisticUpdatedAt);
        const optimistic = workspace.docs.find((doc) => doc.id === itemId);
        if (!optimistic) return;
        localCollaborativeDocCache.set(itemId, optimistic);
        if (active.id === itemId) {
          active = optimistic;
        }
        renderAll();
        saveStatus(saveStatusEl, nextPinned ? t("doc.pinned") : t("doc.unpinned"));
        try {
          const saved = await submitRevisionMutationWithConflictRetry(
            itemId,
            previousDoc.revision,
            (revision) => session.setPinned(itemId, nextPinned, revision, pinMutationId),
            (latest) => latest.pinned === previousDoc.pinned || latest.pinned === nextPinned,
          );
          if (!isCurrentStructuralOperation(pinMutationId)) {
            removeLocalOperation(pinMutationId);
            return;
          }
          markDocHydrated(itemId);
          updateDocById(itemId, (doc) => ({
            ...doc,
            pinned: saved.pinned,
            revision: saved.revision,
            updatedAt: saved.updatedAt,
          }));
          removeLocalOperation(pinMutationId);
          recordLocalHistory(
            "workspace.item.pin",
            itemId,
            { pinned: previousDoc.pinned, title: previousDoc.title },
            { pinned: saved.pinned, title: saved.title },
            saved.title,
          );
          scheduleTreeRefresh();
        } catch (e) {
          if (!isCurrentStructuralOperation(pinMutationId)) return;
          if (shouldQueueAsOfflinePending(e)) {
            setHealthStatus(backendHealthStatus, "offline", t("status.offline"));
            saveStatus(saveStatusEl, t("status.offlinePending"));
            return;
          }
          removeLocalOperation(pinMutationId);
          updateDocById(itemId, () => previousDoc);
          renderAll();
          notifyError(e);
        }
      })();
    });

    shareBtn.addEventListener("click", () => {
      void (async () => {
        if (shareBtn.disabled) return;
        if (active.kind === "welcome" || active.kind === "folder" || active.inTrash) return;
        const prevDisabled = shareBtn.disabled;
        shareBtn.disabled = true;
        shareBtn.classList.add("is-busy");
        shareBtn.setAttribute("aria-busy", "true");
        saveStatus(saveStatusEl, t("status.creatingShare"));
        try {
          await flushPendingDocSave(active.id);
          await waitForDocSaveQueueToSettle(active.id);
          if (openedRecords) {
            const doc = await session.loadItem(active.id);
            const share = await createEncryptedDocumentShare(backendClient, openedRecords, doc);
            await navigator.clipboard.writeText(`${share.url}\n${t("encryption.sharePassword")} ${share.password}`);
          } else {
            const share = await backendClient.createShareLink(workspaceId, active.id);
            await navigator.clipboard.writeText(share.share_url);
          }
          saveStatus(saveStatusEl, t("toast.copied"));
          showToast({ message: t("toast.shareCreated"), variant: "success", durationMs: 4200 });
        } catch (e) {
          notifyError(e);
        } finally {
          shareBtn.classList.remove("is-busy");
          shareBtn.setAttribute("aria-busy", "false");
          shareBtn.disabled = prevDisabled;
        }
      })();
    });

    deleteBtn.addEventListener("click", () => {
      void (async () => {
        if (deleteBtn.disabled) return;
        const itemId = active.id;
        const previous = workspace.docs.find((doc) => doc.id === itemId);
        if (!previous) return;
        const snapshot = snapshotWorkspaceState();
        const localOperationId = recordLocalDeleteOperation(itemId, "trash");
        blockDocSavesForItem(itemId);
        applyOptimisticTrash(itemId);
        syncEditorWithActive();
        renderAll();
        try {
          await waitForAllDocSaveQueuesToSettle();
          const trashed = await submitDeleteWithConflictRetry(itemId, "trash", previous.revision, localOperationId);
          updateDocById(trashed.id, () => trashed);
          recordLocalHistory(
            "workspace.item.trash",
            itemId,
            { inTrash: false, title: previous.title },
            { inTrash: true, title: trashed.title },
            trashed.title,
          );
          renderAll();
          scheduleTreeRefresh();
          saveStatus(saveStatusEl, t("doc.trashed"));
        } catch (e) {
          if (shouldQueueAsOfflinePending(e)) {
            await queueOfflineDeleteAction(itemId, "trash", previous.revision, localOperationId);
            removeLocalOperation(localOperationId);
            return;
          }
          removeLocalOperation(localOperationId);
          restoreWorkspaceState(snapshot);
          releaseDocSaveBlocksForItem(itemId);
          syncEditorWithActive();
          renderAll();
          notifyError(e);
        }
      })();
    });

    syncEditorWithActive();
    renderAll();
    void flushOfflineMutations();

    saveStatus(saveStatusEl, t("status.saved"));

    mounted = true;
    showWorkbench();
    if (active.kind === "table" || active.kind === "board") {
      const cached = localCollaborativeDocCache.get(active.id) ?? active;
      hydrateStructuredDocInPlace(active, cached);
    }
    // Tree responses intentionally contain summaries only. Warm the single
    // most recently visited table immediately after unlock so the common first
    // table navigation does not wait on a 1-3 second production round trip.
    // Other structured documents remain event-driven via pointer/focus intent.
    const recentTable = workspace.docs
      .filter((doc) => doc.kind === "table" && !doc.inTrash && doc.id !== active.id)
      .sort((left, right) => (
        Number(right.pinned) - Number(left.pinned)
        || Date.parse(right.lastVisitedAt || "") - Date.parse(left.lastVisitedAt || "")
      ))[0];
    if (recentTable) prefetchStructuredDoc(recentTable);
    void pullQuota();
    if (workspaceSyncTimer !== undefined) {
      window.clearInterval(workspaceSyncTimer);
    }
    workspaceSyncTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void persistRefreshTree().then(() => renderAll()).catch(() => undefined);
      }
    }, REMOTE_WORKSPACE_POLL_MS);
    let resumeRefreshTimer: number | undefined;
    const scheduleResumeRefresh = (): void => {
      if (resumeRefreshTimer !== undefined) window.clearTimeout(resumeRefreshTimer);
      resumeRefreshTimer = window.setTimeout(() => {
        resumeRefreshTimer = undefined;
        if (!mounted || document.visibilityState !== "visible") return;
        void persistRefreshTree().then(() => renderAll()).catch(() => undefined);
      }, 80);
    };
    window.addEventListener("focus", () => {
      if (mounted) {
        scheduleResumeRefresh();
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (mounted && document.visibilityState === "visible") {
        scheduleResumeRefresh();
      }
    });

    void touchRecentWorkspaceEntry(workspaceId, treeData.workspace_title || recentLabelHint).catch(() => undefined);
  };

  setupWorkspaceBtn.addEventListener("click", () => {
    void (async () => {
      const password = setupPasswordInput.value;
      const title = backendTitleSetup?.value.trim() || "";
      if (password.length < 1) {
        showGate("setup", t("toast.invalidPassword"), "warning");
        return;
      }
      const paidPlan = selectedWorkspacePlan === "paid";
      if (paidPlan && !pendingCheckout && !paidWorkspaceConfig?.enabled) {
        showGate("setup", t("gate.plan.unavailable"), "warning");
        return;
      }
      const opensNewCheckout = paidPlan && !pendingCheckout;
      const checkoutWindow = opensNewCheckout ? window.open("about:blank", "_blank") : null;
      if (opensNewCheckout && !checkoutWindow) {
        showGate("setup", t("gate.plan.popupBlocked"), "warning");
        return;
      }
      let checkoutNavigated = false;
      setGateBusy(true, "setup");
      try {
        await refreshHealth();
        let purchase: { checkoutSessionId: string; customDatabaseUrl?: string } | undefined;
        let workspaceId = `workspace_${crypto.randomUUID().replaceAll("-", "")}`;
        let records: EncryptedRecordSession | undefined;
        if (paidPlan) {
          const databaseUrl = paidWorkspaceConfig?.custom_database_enabled ? paidWorkspaceDatabaseUrl.value.trim() : "";
          // 同一个浏览器的标签页共用收据，创建订单前在锁内重新读取。
          const { receipt, created } = await navigator.locks.request(pendingCheckoutKey, async () => {
            const current = await readPendingCheckout();
            if (current) return { receipt: current, created: false };
            if (!checkoutWindow || checkoutWindow.closed) throw new Error(t("gate.plan.popupBlocked"));
            const checkout = await backendClient.createPaidWorkspaceCheckout(identity.userId);
            if (!checkout.checkout_url.startsWith("https://checkout.stripe.com/")) throw new Error(t("status.backendError"));
            const receipt: PendingWorkspaceCheckout = {
              sessionId: checkout.checkout_session_id,
              checkoutUrl: checkout.checkout_url,
              workspaceId,
              requiresDatabaseUrl: Boolean(databaseUrl),
            };
            await localStorageArea.set({ [pendingCheckoutKey]: receipt });
            return { receipt, created: true };
          });
          pendingCheckout = receipt;
          if (receipt.requiresDatabaseUrl && !databaseUrl) {
            showGate("setup", t("gate.plan.reenterDatabase"), "warning");
            return;
          }
          if (created && checkoutWindow && !checkoutWindow.closed) {
            checkoutWindow.opener = null;
            checkoutWindow.location.href = receipt.checkoutUrl;
            checkoutNavigated = true;
          }
          let paid = false;
          // 恢复只查询一次。支付页面关闭或断开 opener 时仍保留原订单。
          for (let attempt = 0; attempt < (checkoutNavigated ? 150 : 1); attempt += 1) {
            if (checkoutNavigated) await new Promise<void>((resolve) => window.setTimeout(resolve, 2_000));
            const checkoutStatus = await backendClient.getPaidWorkspaceCheckoutStatus(receipt.sessionId);
            if (checkoutStatus.paid) {
              paid = true;
              break;
            }
            if (checkoutStatus.status === "expired" || checkoutStatus.status === "failed") {
              await forgetPendingCheckout(receipt.sessionId);
              throw new Error(t("gate.plan.checkoutStatusError", { status: checkoutStatus.status }));
            }
          }
          if (!paid) {
            showGate("setup", t(checkoutNavigated ? "gate.plan.checkoutTimeout" : "gate.plan.waitingForPayment"), "warning");
            return;
          }
          if (checkoutWindow && !checkoutWindow.closed) checkoutWindow.close();
          workspaceId = receipt.workspaceId;
          purchase = {
            checkoutSessionId: receipt.sessionId,
            customDatabaseUrl: databaseUrl || undefined,
          };
          if (!created) {
            // 上一轮可能已创建成功、只丢失了响应。先解锁原工作区，再决定是否重试提交。
            try {
              records = await openEncryptedRecordSession(backendClient.encrypted, workspaceId, password, identity.userId);
            } catch (error) {
              if (!(error instanceof BackendApiError) || error.status !== 404) throw error;
            }
          }
        }
        records ??= await createEncryptedRecordSession(
          backendClient.encrypted, workspaceId, password, initialEncryptedDocumentRecords(title), purchase, identity.userId,
        );
        setupPasswordInput.value = "";
        // 关闭成员登记后，用当前 ID 即可继续登录刚创建的工作区。
        await localStorageArea.set({ [STORAGE_KEYS.LAST_BACKEND_WORKSPACE_ID]: workspaceId });
        if (purchase) {
          await forgetPendingCheckout(purchase.checkoutSessionId);
        }
        if (await enterWorkspaceMember(workspaceId, password, records) === "cancelled") {
          await touchRecentWorkspaceEntry(workspaceId, title).catch(() => undefined);
          if (backendWorkspaceIdInput) backendWorkspaceIdInput.value = workspaceId;
          showGate("unlock");
          return;
        }
        await mountUnlockedWorkspace({ records }, title);
      } catch (e) {
        setHealthStatus(backendHealthStatus, "error", t("status.backendError"));
        showGate("setup", formatBackendOrUnknownError(e));
      } finally {
        if (checkoutWindow && !checkoutWindow.closed && !checkoutNavigated) checkoutWindow.close();
        setGateBusy(false, "setup");
      }
    })();
  });

  /** 迁移为所有者可跳过的操作。升级使用新口令，关闭对话框直接按原协议打开。 */
  const confirmLegacyMigration = (oldPassword: string): Promise<string | undefined> => {
    const dialog = document.getElementById("legacy-encryption-dialog") as HTMLDialogElement;
    const passwordInput = document.getElementById("legacy-encryption-password") as HTMLInputElement;
    const confirmInput = document.getElementById("legacy-encryption-confirm") as HTMLInputElement;
    const error = document.getElementById("legacy-encryption-error")!;
    const cancel = document.getElementById("legacy-encryption-cancel")!;
    const form = dialog.querySelector("form")!;
    passwordInput.value = "";
    confirmInput.value = "";
    error.textContent = "";
    dialog.returnValue = "";
    return new Promise((resolve) => {
      const cancelMigration = () => dialog.close();
      const validate = (event: SubmitEvent) => {
        if (passwordInput.value !== oldPassword && passwordInput.value === confirmInput.value) return;
        event.preventDefault();
        error.textContent = t(passwordInput.value === oldPassword ? "drawer.profile.passwordUnchanged" : "drawer.profile.passwordMismatch");
      };
      cancel.addEventListener("click", cancelMigration);
      form.addEventListener("submit", validate);
      dialog.addEventListener("close", () => {
        cancel.removeEventListener("click", cancelMigration);
        form.removeEventListener("submit", validate);
        const selected = dialog.returnValue === "migrate" ? passwordInput.value : undefined;
        passwordInput.value = "";
        confirmInput.value = "";
        resolve(selected);
      }, { once: true });
      dialog.showModal();
    });
  };

  unlockWorkspaceBtn.addEventListener("click", () => {
    void (async () => {
      const password = unlockPasswordInput.value;
      const wsId = backendWorkspaceIdInput?.value.trim() ?? savedWsId ?? "";
      if (!password) {
        showGate("unlock", t("toast.noPassword"), "warning");
        return;
      }
      if (!wsId) {
        showGate("unlock", t("toast.noWorkspaceId"), "warning");
        return;
      }
      setGateBusy(true, "unlock");
      try {
        void refreshHealth();
        identity = deviceIdentity;
        memberSession = undefined;
        backendClient = clientFor(identity);
        if (await enterWorkspaceMember(wsId, password, undefined, useOtherMember.checked) === "cancelled") return;
        let records: EncryptedRecordSession | undefined;
        try {
          records = await openEncryptedRecordSession(backendClient.encrypted, wsId, password, identity.userId);
        } catch (error) {
          if (!(error instanceof BackendApiError)) throw error;
          if (error.status === 426 && error.message === "legacy workspace migration available") {
            const nextPassword = await confirmLegacyMigration(password);
            if (nextPassword) {
              const source = await readLegacyMigrationSource(backendClient.encrypted, wsId, password);
              records = await migrateLegacyWorkspace(
                backendClient.encrypted, wsId, identity.userId, password, nextPassword, source,
                memberSession ? (cipher) => renewMemberAfterRotation(wsId, cipher) : undefined,
              );
              // 迁移后的首个会话同样建立离线密文缓存。
              await records.enableOfflineCache(identity.userId);
            }
          } else if (error.status === 404 || (error.status === 422 && !/^workspace_[A-Za-z0-9_-]{8,80}$/.test(wsId))) {
            // 回滚后的旧服务可能也能读出 V2 的元数据。先确认真正的 V1 密文格式，再发送旧口令。
            const legacy = await backendClient.getWorkspace(wsId).then(({ workspace }) => {
              if (workspace?.workspace_id !== wsId) return false;
              const payload = JSON.parse(workspace.encrypted_payload) as { version?: number; workspaceId?: string };
              return payload.version === 1 && payload.workspaceId === wsId;
            }).catch(() => false);
            if (!legacy) throw error;
          } else if (error.status !== 426 || error.message !== "legacy workspace migration required") {
            throw error;
          }
        }
        await mountUnlockedWorkspace(records ? { records } : { workspaceId: wsId, legacyPassword: password });
        useOtherMember.checked = false;
        unlockPasswordInput.value = "";
      } catch (e) {
        setHealthStatus(backendHealthStatus, "error", t("status.backendError"));
        showGate("unlock", formatBackendOrUnknownError(e));
      } finally {
        setGateBusy(false, "unlock");
      }
    })();
  });

  createWorkspaceBtn.addEventListener("click", () => {
    selectedWorkspacePlan = "free";
    renderWorkspacePlan();
    showGate("setup");
  });

  createPaidWorkspaceBtn?.addEventListener("click", () => {
    selectedWorkspacePlan = "paid";
    renderWorkspacePlan();
    showGate("setup");
  });

  resumePaidWorkspaceBtn?.addEventListener("click", () => {
    selectedWorkspacePlan = "paid";
    renderWorkspacePlan();
    showGate("setup");
  });

  loginWorkspaceBtn.addEventListener("click", () => {
    showGate("unlock");
  });

  lockWorkspaceBtn.addEventListener("click", () => {
    tableView?.destroy?.();
    boardView?.destroy?.();
    editor?.destroy();
    imageSync?.disconnect();
    imageSync = undefined;
    window.location.reload();
  });

  window.addEventListener("beforeunload", () => {
    window.clearInterval(healthTimer);
    if (workspaceSyncTimer !== undefined) {
      window.clearInterval(workspaceSyncTimer);
    }
    tableView?.destroy?.();
    boardView?.destroy?.();
    editor?.destroy();
    imageSync?.disconnect();
  });

  // 首次打开插件也先显示入口，只有打开创建表单后才展示付费方案。
  showGate(openPaidSetup ? "setup" : "unlock");
}
