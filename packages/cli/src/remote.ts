/** 远程命令按发现的协议读取工作区。V2 在本机解锁，V1 沿用后端口令协议。 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { Command } from "commander";
import * as Y from "yjs";
import {
  buildWriteSigningMessage, computeWriteBodyHash, decodeWorkspaceCipherBytes, encodeWorkspaceCipherBytes, generateIdentity, memberCodeKeys, signUtf8Message,
  unlockWorkspaceCipher, type IdentityKeyPair, type WorkspaceCiphertext, type WorkspaceKeyEnvelope,
} from "@justwork/security";
import { readIdentityBackup } from "@justwork/workspace-runtime";

const DEFAULT_BACKEND = "https://justworkapi.txzy.net";

type Options = { backend?: string; identity?: string; passwordFile?: string; memberCodeFile?: string };
type RecordBox = { record_id: string; revision: number; box: WorkspaceCiphertext | null };
type DocumentSummary = { id: string; kind: string; title: string; inTrash: boolean };
type DocumentBody = { markdown: string; content?: unknown; updatedAt: string };
type Catalog = { title: string; activeId: string; items: DocumentSummary[] };
type Room = { epoch: string; snapshot: string };
type RoomDelta = { payload: string };
type Change = { record_id: string; revision: number; deleted: boolean };

/** 解开 Yjs 按稳定 ID 存储的行、列及卡片，恢复普通 JSON 数组及其顺序。 */
function decodeStructuredRoom(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeStructuredRoom);
  if (value === null || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  if (object.__type === "justwork-keyed-array-v1") {
    const items = (object.items ?? {}) as Record<string, unknown>;
    const ranks = (object.ranks ?? {}) as Record<string, number>;
    return Object.keys(items).sort((left, right) => (ranks[left] ?? 0) - (ranks[right] ?? 0) || left.localeCompare(right))
      .map((id) => decodeStructuredRoom(items[id]));
  }
  return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, decodeStructuredRoom(child)]));
}

/** 并发首次启动采用独占创建，任何失败的创建都读取已经存在的同一设备身份。 */
async function localIdentity(file: string | undefined): Promise<IdentityKeyPair> {
  const target = path.resolve(file || path.join(homedir(), ".justwork", "remote-device.json"));
  const read = async () => JSON.parse(await readFile(target, "utf8")) as IdentityKeyPair;
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const identity = await generateIdentity();
  try {
    await writeFile(target, JSON.stringify(identity), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return identity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return await read();
  }
}

/** 密码不出现在命令行和标准输出。非交互执行从本地权限保护的口令文件读取。 */
async function readPassword(file: string | undefined, message = "工作区密码", option = "--password-file"): Promise<string> {
  if (file) return (await readFile(file, "utf8")).replace(/\r?\n$/, "");
  if (!process.stdin.isTTY) throw new Error(`use ${option} for non-interactive local sign-in`);
  const hidden = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createInterface({ input: process.stdin, output: hidden, terminal: true });
  process.stderr.write(message + " ");
  try {
    return await prompt.question("");
  } finally {
    prompt.close();
    process.stderr.write("\n");
  }
}

/** 根据公开的协议和成员状态选择登录方式，只向确定的协议发送对应凭据。 */
async function unlock(options: Options, workspaceId: string) {
  if (!/^workspace_[A-Za-z0-9_-]{8,80}$/.test(workspaceId)) throw new Error("invalid workspace ID");
  let identity: IdentityKeyPair | undefined;
  let memberSession: string | undefined;
  let memberCipher: Awaited<ReturnType<typeof unlockWorkspaceCipher>> | undefined;
  const backend = new URL(options.backend || process.env.JUSTWORK_REMOTE_URL || DEFAULT_BACKEND);
  const local = backend.hostname === "127.0.0.1" || backend.hostname === "localhost";
  if (backend.protocol !== "https:" && !(local && backend.protocol === "http:")) {
    throw new Error("remote workspace backend requires HTTPS");
  }
  const prefix = `/v2/workspaces/${workspaceId}`;
  const authPrefix = `/v1/member-auth/${workspaceId}`;
  const backendToken = process.env.JUSTWORK_REMOTE_TOKEN;
  const headers = {
    "Content-Type": "application/json",
    ...(backendToken ? { Authorization: `Bearer ${backendToken}` } : {}),
  };
  const memberInfo = await fetch(new URL(authPrefix, backend), { cache: "no-store", redirect: "error", headers });
  if (memberInfo.ok) {
    const member = await memberInfo.json() as { version: number; active: boolean; envelope?: WorkspaceKeyEnvelope };
    if (member.version === 1) {
      // V1 工作区没有成员模式时只需要工作区密码，有成员模式时还必须取得成员会话。
      const password = await readPassword(options.passwordFile);
      let account: IdentityKeyPair | undefined;
      let session: string | undefined;
      if (member.active) {
        const code = await readPassword(options.memberCodeFile, "成员登录码", "--member-code-file");
        const { loginProof, identitySecret } = await memberCodeKeys(workspaceId, code);
        const response = await fetch(new URL(authPrefix + "/login", backend), {
          method: "POST", cache: "no-store", redirect: "error", headers,
          body: JSON.stringify({ login_proof: loginProof, password }),
        });
        if (!response.ok) throw new Error(`member login failed (HTTP ${response.status})`);
        const login = await response.json() as { member_id: string; identity_box: string; session: string };
        account = await readIdentityBackup(login.identity_box, identitySecret);
        if (account.userId !== login.member_id) throw new Error("member identity does not match session");
        session = login.session;
      }
      const request = async <T>(route: string, write?: { itemId: string; markdown: string; revision: number }): Promise<T> => {
        const requestPath = `/v1/workspaces/${workspaceId}/${route}`;
        let body: Record<string, unknown> = { password };
        if (write) {
          // 成员会话绑定成员的签名身份。仅用密码的旧工作区则沿用 CLI 自己的设备身份。
          const signer = account ?? await localIdentity(options.identity);
          // V1 后端用解析后的模型验签，布尔默认值也参与请求体摘要。
          body = { ...body, markdown: write.markdown, expected_revision: write.revision, reset_collaborative_state: false };
          const bodyHash = await computeWriteBodyHash(body);
          const nonce = crypto.randomUUID();
          const timestamp = new Date().toISOString();
          const signature = await signUtf8Message(signer.privateKeyJwk, buildWriteSigningMessage({
            method: "PUT", path: requestPath, workspaceId, targetId: write.itemId, bodyHash, nonce, timestamp,
          }));
          body = { ...body, actor_user_id: signer.userId, public_key: signer.publicKeyJwk, body_hash: bodyHash, signature, nonce, timestamp };
        }
        const result = await fetch(new URL(requestPath, backend), {
          method: write ? "PUT" : "POST", cache: "no-store", redirect: "error", body: JSON.stringify(body),
          headers: { ...headers, ...(session ? { "X-JustWork-Member-Session": session } : {}) },
        });
        if (!result.ok) throw new Error(`legacy workspace request failed (HTTP ${result.status})`);
        return await result.json() as T;
      };
      return { version: 1 as const, request };
    }
    if (member.version === 2 && member.active && member.envelope) {
      memberCipher = await unlockWorkspaceCipher(workspaceId, await readPassword(options.passwordFile), member.envelope);
      const code = await readPassword(options.memberCodeFile, "成员登录码", "--member-code-file");
      const { loginProof, identitySecret } = await memberCodeKeys(workspaceId, code);
      const response = await fetch(new URL(authPrefix + "/login", backend), {
        method: "POST", cache: "no-store", redirect: "error", headers,
        body: JSON.stringify({ login_proof: loginProof, join_proof: await memberCipher.memberJoinProof() }),
      });
      if (!response.ok) throw new Error(`member login failed (HTTP ${response.status})`);
      const login = await response.json() as { member_id: string; identity_box: string; session: string };
      identity = await readIdentityBackup(login.identity_box, identitySecret);
      if (identity.userId !== login.member_id) throw new Error("member identity does not match session");
      memberSession = login.session;
    }
  } else if (![404, 422].includes(memberInfo.status)) {
    throw new Error(`member discovery failed (HTTP ${memberInfo.status})`);
  }
  const signingIdentity = identity ?? await localIdentity(options.identity);
  const post = async <T>(route: string, body: Record<string, unknown>): Promise<T> => {
    const requestPath = `${prefix}/${route}`;
    const bodyHash = await computeWriteBodyHash(body);
    const nonce = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    const signature = await signUtf8Message(signingIdentity.privateKeyJwk, buildWriteSigningMessage({
      method: "POST", path: requestPath, workspaceId, targetId: "", bodyHash, nonce, timestamp,
    }));
    const response = await fetch(new URL(requestPath, backend), {
      method: "POST", cache: "no-store", redirect: "error",
      headers: { ...headers, ...(memberSession ? { "X-JustWork-Member-Session": memberSession } : {}) },
      body: JSON.stringify({
        ...body, actor_user_id: signingIdentity.userId, public_key: signingIdentity.publicKeyJwk,
        body_hash: bodyHash, signature, nonce, timestamp,
      }),
    });
    if (!response.ok) throw new Error(`encrypted workspace request failed (HTTP ${response.status})`);
    return await response.json() as T;
  };
  const info = await post<{ envelope: WorkspaceKeyEnvelope; key_generation: number; cursor: number }>("open", {});
  const cipher = memberCipher ?? await unlockWorkspaceCipher(workspaceId, await readPassword(options.passwordFile), info.envelope);
  const decrypt = async <T>(id: string, record: RecordBox | null) => {
    if (!record) return { revision: 0, content: undefined };
    if (record.record_id !== id) throw new Error("encrypted workspace record ID mismatch");
    const content = record.box
      ? await cipher.decryptJson<T>({ purpose: "record", objectId: id, revision: record.revision }, record.box)
      : undefined;
    return { revision: record.revision, content };
  };
  const read = async <T>(id: string) => {
    const { record } = await post<{ record: RecordBox | null }>("record", { record_id: id });
    return decrypt<T>(id, record);
  };
  const readDeltas = async (room: Room, id: string) => {
    const recordPrefix = `u_${id}_${room.epoch}_`;
    let cursor = 0;
    let changes: Change[] = [];
    while (true) {
      const page = await post<{ cursor: number; records: Change[]; has_more: boolean }>("changes", { after: cursor, record_prefix: recordPrefix });
      changes = changes.concat(page.records.filter((entry) => !entry.deleted && entry.record_id.startsWith(recordPrefix)));
      cursor = page.cursor;
      if (!page.has_more) break;
    }
    const updates: Uint8Array[] = [];
    // 批量读取有响应体大小上限。单个房间的长增量分批解密，并校验读取时的修订。
    for (let offset = 0; offset < changes.length; offset += 16) {
      const entries = changes.slice(offset, offset + 16);
      const ids = entries.map((entry) => entry.record_id);
      let boxes: RecordBox[];
      try {
        boxes = (await post<{ records: RecordBox[] }>("records", { record_ids: ids })).records;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.endsWith("(HTTP 413)")) throw error;
        boxes = (await Promise.all(ids.map(async (record_id) =>
          (await post<{ record: RecordBox | null }>("record", { record_id })).record))).filter((record) => record !== null);
      }
      const byId = new Map(boxes.map((box) => [box.record_id, box]));
      for (const entry of entries) {
        const record = byId.get(entry.record_id);
        if (!record?.box || record.revision !== entry.revision) return null;
        const delta = await decrypt<RoomDelta>(entry.record_id, record);
        if (!delta.content) return null;
        updates.push(decodeWorkspaceCipherBytes(delta.content.payload));
      }
    }
    return { cursor, updates };
  };
  const commit = async (records: { id: string; revision: number; content: unknown }[], expectedCursor: number) => {
    const encrypted = await Promise.all(records.map(async ({ id, revision, content }) => ({
      record_id: id, expected_revision: revision,
      box: await cipher.encryptJson({ purpose: "record", objectId: id, revision: revision + 1 }, content),
    })));
    await post("commit", {
      transaction_id: crypto.randomUUID(), key_generation: info.key_generation,
      expected_cursor: expectedCursor, records: encrypted,
    });
  };
  return { version: 2 as const, read, readDeltas, commit, identity: signingIdentity, openCursor: info.cursor };
}

/** 正文快照和协作增量是两条持久化路径。Agent 在本机合并已确认的文档内容。 */
async function document(session: Extract<Awaited<ReturnType<typeof unlock>>, { version: 2 }>, id: string) {
  const catalog = (await session.read<Catalog>("catalog")).content;
  const meta = catalog?.items.find((item) => item.id === id && !item.inTrash);
  if (!meta) throw new Error("document not found");
  const roomId = `room_${id}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const body = await session.read<DocumentBody>(id);
    if (!body.content) throw new Error("document not found");
    if (!["page", "table", "board"].includes(meta.kind)) {
      return { ...body, content: body.content, meta, cursor: session.openCursor, roomRevision: 0 };
    }
    const room = await session.read<Room>(roomId);
    if (!room.content) return { ...body, content: body.content, meta, cursor: session.openCursor, roomRevision: room.revision };
    const deltas = await session.readDeltas(room.content, id);
    if (!deltas) continue; // 读到一半发生压实，重新取得新快照。
    const confirmed = await session.read<Room>(roomId);
    if (confirmed.revision !== room.revision) continue;
    const editor = new Y.Doc();
    try {
      Y.applyUpdate(editor, decodeWorkspaceCipherBytes(room.content.snapshot));
      for (const update of deltas.updates) Y.applyUpdate(editor, update);
      const liveBody = meta.kind === "page"
        ? { markdown: editor.getText("markdown").toString() }
        : { content: decodeStructuredRoom(editor.getMap("content").toJSON()) };
      return {
        ...body, content: { ...body.content, ...liveBody }, meta,
        cursor: deltas.cursor, roomRevision: room.revision,
      };
    } finally {
      editor.destroy();
    }
  }
  throw new Error("collaboration changed during read; retry from the latest document");
}

function emit(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

/** 注册远程目录、文档和编辑命令。设备授权、成员会话或旧版口令由工作区协议决定。 */
export function registerEncryptedRemoteCommands(program: Command): void {
  const remote = program.command("remote").description("本地解锁并操作远程加密工作区")
    .option("--backend <url>", "JustWork API HTTPS 地址")
    .option("--identity <path>", "本机设备身份文件")
    .option("--password-file <path>", "从本地文件读取密码，交互模式可省略")
    .option("--member-code-file <path>", "从本地文件读取成员登录码，交互模式可省略");
  remote.command("device").description("显示此 CLI 的公开设备 ID").action(async () => {
    const identity = await localIdentity((remote.opts() as Options).identity);
    process.stdout.write(identity.userId + "\n");
  });
  remote.command("tree <workspaceId>").description("解密并显示目录").action(async (workspaceId: string) => {
    const session = await unlock(remote.opts(), workspaceId);
    emit(session.version === 1 ? await session.request("tree") : (await session.read<Catalog>("catalog")).content);
  });
  remote.command("get <workspaceId> <documentId>").description("解密并显示单个文档").action(async (workspaceId: string, documentId: string) => {
    const session = await unlock(remote.opts(), workspaceId);
    if (session.version === 1) {
      emit((await session.request<{ item: unknown }>(`items/${encodeURIComponent(documentId)}`)).item);
      return;
    }
    const { meta, content, revision, cursor } = await document(session, documentId);
    emit({ ...meta, ...content, revision, cursor });
  });
  remote.command("set-markdown <workspaceId> <documentId>").description("用本地文件更新 Markdown 文档")
    .requiredOption("--file <path>", "Markdown 文件")
    .action(async (workspaceId: string, documentId: string, command: { file: string }) => {
      const session = await unlock(remote.opts(), workspaceId);
      const markdown = await readFile(command.file, "utf8");
      if (session.version === 1) {
        const route = `items/${encodeURIComponent(documentId)}`;
        const { item } = await session.request<{ item: { kind: string; markdown: string; revision: number } }>(route);
        if (item.kind !== "page") throw new Error("only Markdown documents accept this command");
        if (markdown !== item.markdown) await session.request(route, { itemId: documentId, markdown, revision: item.revision });
        return;
      }
      const task = await document(session, documentId);
      if (task.meta.kind !== "page") throw new Error("only Markdown documents accept this command");
      if (markdown === task.content.markdown) return;
      const updatedAt = new Date().toISOString();
      const roomId = `room_${documentId}`;
      const historyId = `history_${crypto.randomUUID()}`;
      const editor = new Y.Doc();
      try {
        editor.getText("markdown").insert(0, markdown);
        await session.commit([
          { id: documentId, revision: task.revision, content: { ...task.content, markdown, updatedAt } },
          {
            id: roomId, revision: task.roomRevision,
            content: { epoch: crypto.randomUUID().replaceAll("-", ""), snapshot: encodeWorkspaceCipherBytes(Y.encodeStateAsUpdate(editor)) },
          },
          {
            id: historyId, revision: 0,
            content: {
              id: historyId, operation: "update", item_id: documentId, title: task.meta.title, timestamp: updatedAt,
              actor_user_id: session.identity.userId, before: { markdown: task.content.markdown }, after: { markdown },
            },
          },
        ], task.cursor);
      } finally {
        editor.destroy();
      }
    });
}
