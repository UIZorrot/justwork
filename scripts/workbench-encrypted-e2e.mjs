/** 使用真实扩展与网页工作台验证 V2，所有请求连接隔离的本地后端。 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { chromium } from "playwright";
import { registerMember, verifyMemberFlow } from "./workbench-member-flow.mjs";
import { buildWriteSigningMessage, computeWriteBodyHash, signUtf8Message } from "../packages/security/dist/index.js";

// 保留随机回环端口直到后端启动，避免误连另一轮测试遗留的实例。
const reservation = http.createServer();
await new Promise((resolve, reject) => reservation.once("error", reject).listen(0, "127.0.0.1", resolve));
const { port } = reservation.address();
const api = `http://127.0.0.1:${port}`;
const buildRoot = path.resolve(process.env.JUSTWORK_E2EE_E2E_DIST ?? ".jw-e2ee-verification");
const password = "test-only-unique-workspace-password";
const title = "E2EE Synthetic Private Catalog";
const nickname = "E2EE-Synthetic-Owner";
const note = "E2EE-synthetic-document-private-text";
const earlyNote = "E2EE-synthetic-edit-before-room-load";
const offlineNote = "E2EE-synthetic-offline-edit";
const legacyPassword = "e2ee-synthetic-v1-password";
const upgradedPassword = "e2ee-synthetic-upgrade-password";
const rotatedPassword = "e2ee-synthetic-rotated-password";
const legacyNote = "E2EE-private-legacy-original";
const legacyWebEdit = "E2EE-private-legacy-web-edit";
const legacyExtensionEdit = "E2EE-private-legacy-extension-edit";
const agentNewestEdit = "E2EE-private-agent-live-markdown";
const attachmentName = "E2EE-private-attachment-name.png";
const privateMarkers = [title, nickname, password, note, earlyNote, offlineNote, "E2EE-Synthetic-Guest",
  legacyPassword, upgradedPassword, rotatedPassword, legacyNote, legacyWebEdit, legacyExtensionEdit,
  agentNewestEdit, attachmentName];

// 测试入口直接构建隔离发行版，避免改动已有的本地包和发布 ZIP。
if (!process.argv.includes("--skip-build")) {
  for (const [name, config] of [["web", "vite.web.config.ts"], ["extension", "vite.config.ts"]]) {
    const build = spawnSync(process.execPath, [
      "node_modules/vite/bin/vite.js", "build", "--config", config, "--outDir", path.join(buildRoot, name),
    ], { env: { ...process.env, VITE_JUSTWORK_BACKEND_URL: api }, encoding: "utf8", windowsHide: true });
    if (build.status !== 0) throw new Error(`E2EE ${name} build failed\n${(build.stderr ?? "").slice(-3000)}`);
  }
}

// uv 只解析虚拟环境。直接启动 Python，退出时才能准确关闭实际监听进程。
const runtime = spawnSync("uv", ["run", "--project", "backend", "python", "-c", "import sys; print(sys.executable)"], {
  encoding: "utf8", windowsHide: true,
});
if (runtime.status !== 0) throw new Error("isolated backend Python runtime is unavailable");
const temp = await mkdtemp(path.join(os.tmpdir(), "justwork-encrypted-e2e-"));
const database = path.join(temp, "workspaces.json");
const logs = [];
await new Promise((resolve) => reservation.close(resolve));
const backend = spawn(runtime.stdout.trim(), [
  "-m", "uvicorn", "backend.app.main:app",
  "--host", "127.0.0.1", "--port", String(port), "--no-access-log",
], {
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    JUSTWORK_DATABASE_URL: "",
    JUSTWORK_BACKEND_TOKEN: "",
    // 隔离实例开放可选迁移，API 单元测试另外验证生产默认关闭。
    JUSTWORK_ALLOW_LEGACY_MIGRATION: "1",
    JUSTWORK_BACKEND_DATA_FILE: database,
    JUSTWORK_BACKEND_COLLAB_DIR: path.join(temp, "collab"),
    JUSTWORK_BACKEND_ASSET_DIR: path.join(temp, "images"),
  },
  windowsHide: true,
});
const backendClosed = new Promise((resolve) => backend.once("close", resolve));
for (const channel of [backend.stdout, backend.stderr]) {
  channel.on("data", (data) => {
    logs.push(String(data));
    if (logs.length > 24) logs.shift();
  });
}

const webRoot = path.join(buildRoot, "web");
const contentTypes = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
const server = http.createServer(async (request, response) => {
  try {
    const name = new URL(request.url, "http://localhost").pathname;
    const file = path.resolve(webRoot, name === "/" ? "index.html" : name.slice(1));
    if (!file.startsWith(webRoot + path.sep)) throw new Error("invalid test asset path");
    const bytes = await readFile(file);
    response.writeHead(200, { "content-type": contentTypes[path.extname(file)] ?? "application/octet-stream" });
    response.end(bytes);
  } catch {
    response.writeHead(404).end();
  }
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForBackend() {
  // Windows 打开虚拟环境和 PostgreSQL 回归并行时可能超过原来的 10 秒。
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (backend.exitCode !== null) break;
    if (await fetch(`${api}/v1/health`, { signal: AbortSignal.timeout(750) }).then((r) => r.ok).catch(() => false)) return;
    await delay(100);
  }
  throw new Error("isolated backend did not start");
}

function observe(page, requests, frames) {
  page.on("pageerror", (error) => {
    logs.push(String(error).slice(0, 400));
    if (logs.length > 24) logs.shift();
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === api && request.postData()) requests.push([url.pathname, request.postData()]);
  });
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => frames.push(String(payload)));
    socket.on("framereceived", ({ payload }) => frames.push(String(payload)));
  });
}

async function enterNickname(page, name) {
  const input = page.locator("#workspace-nickname-prompt-input");
  if (!await input.isVisible()) {
    await Promise.race([
      input.waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined),
      page.locator(".workspace-shell").waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined),
    ]);
  }
  if (await input.isVisible()) {
    await input.fill(name);
    await page.click("#workspace-nickname-prompt-save-btn");
  }
  await page.locator(".workspace-shell").waitFor({ state: "visible", timeout: 20_000 });
}

async function addText(page, text) {
  const editable = page.locator('#editor-root .doc-editor-surface--markdown [contenteditable="true"]').first();
  await editable.waitFor({ state: "visible", timeout: 20_000 });
  await editable.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    element.focus();
  });
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText(text);
}

async function seeText(page, text) {
  await page.waitForFunction((marker) => document.querySelector("#editor-root")?.textContent?.includes(marker), text, {
    timeout: 25_000,
  });
}

/** 验证用户按 Enter 添加的真实空段落，切换文档会重建 Vditor DOM。 */
async function addBlankLinesAndSwitch(page, itemId, anchor) {
  const waitForBlanks = () => page.waitForFunction((text) => {
    const root = document.querySelector('#editor-root .doc-editor-surface--markdown [contenteditable="true"]');
    const blocks = Array.from(root?.children ?? []);
    const blank = (block) => block?.tagName === "P" && !block.textContent.trim();
    const at = blocks.findIndex((block) => block.textContent === text);
    return at >= 2 && blank(blocks[at - 1]) && blank(blocks[at - 2])
      && blank(blocks.at(-1)) && blank(blocks.at(-2));
  }, anchor, { timeout: 12_000 });
  await addText(page, anchor + "-before");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText(anchor);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await waitForBlanks();
  const original = page.locator(`#doc-tree .doc-list-item[data-doc-id="${itemId}"]`);
  await page.click("#new-file-btn");
  await page.waitForFunction((text) => !document.querySelector("#editor-root")?.textContent?.includes(text), anchor);
  const created = await page.locator("#doc-tree .doc-list-item.active").getAttribute("data-doc-id");
  assert.ok(created && created !== itemId);
  const emptyEditor = page.locator('#editor-root .doc-editor-surface--markdown [contenteditable="true"]').first();
  await emptyEditor.click();
  await page.keyboard.press("Enter");
  const waitForBlankOnly = () => page.waitForFunction(() => {
    const root = document.querySelector('#editor-root .doc-editor-surface--markdown [contenteditable="true"]');
    return root && !root.textContent.trim() && root.querySelectorAll(":scope > p").length === 2;
  }, undefined, { timeout: 10_000 });
  await waitForBlankOnly();
  await original.click();
  await seeText(page, anchor);
  await waitForBlanks();
  await page.locator(`#doc-tree .doc-list-item[data-doc-id="${created}"]`).click();
  await waitForBlankOnly();
  await original.click();
  await seeText(page, anchor);
}

const requests = [];
const frames = [];
const membersOnly = process.argv.includes("--members");
let browser;
let extensionContext;
try {
  await waitForBackend();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const web = `http://127.0.0.1:${server.address().port}/?backendUrl=${encodeURIComponent(api)}`;
  browser = await chromium.launch({ headless: true });
  const ownerContext = await browser.newContext();
  // 原场景继续模拟部署较早的服务；成员身份由独立场景验收。
  if (!membersOnly) await ownerContext.route("**/v1/member-auth/**", (route) => route.fulfill({ status: 404 }));
  const owner = await ownerContext.newPage();
  observe(owner, requests, frames);
  const webResponse = await owner.goto(web);
  assert.equal(webResponse?.status(), 200, "web workbench build was not served");
  const setup = owner.locator("#backend-title-setup-input");
  if (!(await setup.isVisible())) await owner.click("#create-workspace-btn");
  await setup.fill(title);
  await owner.fill("#setup-password-input", password);
  await owner.click("#setup-workspace-btn");
  const ownerCode = membersOnly ? await registerMember(owner, nickname) : undefined;
  if (!membersOnly) await enterNickname(owner, nickname);
  const workspaceId = await owner.evaluate(() => JSON.parse(localStorage.getItem("justwork.backend.lastWorkspaceId")));
  assert.match(workspaceId, /^workspace_/);
  // 最近列表在解锁前可见，V2 标题应在本机解密后保存，与 ID 一起显示。
  await owner.waitForFunction(([id, name]) => {
    const recents = JSON.parse(localStorage.getItem("justwork.backend.workspaceRecents.v1") ?? "[]");
    return recents.some((entry) => entry.workspaceId === id && entry.label === name);
  }, [workspaceId, title]);
  console.log("网页创建并本地解锁成功");

  const extension = path.join(buildRoot, "extension");
  extensionContext = await chromium.launchPersistentContext(path.join(temp, "extension-profile"), {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = extensionContext.serviceWorkers()[0] ?? await extensionContext.waitForEvent("serviceworker", { timeout: 20_000 });
  if (!membersOnly) await extensionContext.route("**/v1/member-auth/**", (route) => route.fulfill({ status: 404 }));
  const extensionId = new URL(worker.url()).host;
  const guest = await extensionContext.newPage();
  observe(guest, requests, frames);
  await guest.goto(`chrome-extension://${extensionId}/src/pages/workbench/index.html?backendUrl=${encodeURIComponent(api)}`);
  if (membersOnly) {
    const result = await verifyMemberFlow({
      owner, guest, extensionContext, workspaceId, password, ownerCode, rotatedPassword, addText, seeText, api,
    });
    // Agent 使用独立的命令进程，以新密码和原来的成员码读取旋转后的正文。
    const codePath = path.join(temp, "member-code.fixture");
    const passwordPath = path.join(temp, "member-password.fixture");
    await writeFile(codePath, ownerCode, { mode: 0o600 });
    await writeFile(passwordPath, rotatedPassword, { mode: 0o600 });
    const activeItem = await owner.locator("#doc-tree .doc-list-item.active").getAttribute("data-doc-id");
    const agent = spawnSync(process.execPath, [
      "packages/cli/dist/index.js", "remote", "--backend", api, "--password-file", passwordPath,
      "--member-code-file", codePath, "get", workspaceId, activeItem,
    ], { encoding: "utf8", timeout: 20_000, windowsHide: true });
    assert.equal(agent.status, 0, (agent.stderr ?? "").slice(0, 800));
    assert.ok(JSON.parse(agent.stdout).markdown.includes(result.note));
    const onWire = JSON.stringify({ requests, frames });
    const persisted = await readFile(database, "utf8");
    for (const value of [ownerCode, result.guestCode, result.alternateCode, result.replacementCode, result.note, password, rotatedPassword]) {
      assert.ok(!onWire.includes(value) && !persisted.includes(value), "member credential or content became visible to the server");
    }
    console.log("网页与插件注册及离线恢复通过；换密后保留文档和附件，撤销旧会话及旧分享，CLI 可用原成员码读取");
  } else {
  const device = guest.locator("#gate-encrypted-device-id");
  await device.waitFor({ state: "attached", timeout: 15_000 });
  await guest.waitForFunction(() => /^user_/.test(document.querySelector("#gate-encrypted-device-id")?.textContent ?? ""));
  const deviceId = (await device.textContent()).trim();
  if (!(await guest.locator("#backend-workspace-id-input").isVisible())) await guest.click("#login-workspace-btn");
  await guest.fill("#backend-workspace-id-input", workspaceId);
  await guest.fill("#unlock-password-input", password);
  const denied = guest.waitForResponse((response) => response.url().endsWith("/open") && response.status() === 403);
  await guest.click("#unlock-workspace-btn");
  await denied;
  await owner.click("#workspace-info-drawer-open-btn");
  await owner.fill("#workspace-info-access-device-id", deviceId);
  const granted = owner.waitForResponse((response) => response.url().endsWith("/member") && response.ok());
  await owner.click("#workspace-info-grant-device");
  await granted;
  await owner.keyboard.press("Escape");

  // 先取到旧协作快照但延迟交付，覆盖打开页面后马上输入、旧响应随后到达的竞态。
  let releaseRoomResponse;
  const roomResponseGate = new Promise((resolve) => { releaseRoomResponse = resolve; });
  let observeRoomResponse;
  const roomResponseFetched = new Promise((resolve) => { observeRoomResponse = resolve; });
  let holdFirstRoom = true;
  const delayInitialRoom = async (route) => {
    const id = route.request().postDataJSON()?.record_id;
    if (!holdFirstRoom || typeof id !== "string" || !id.startsWith("room_")) return route.continue();
    holdFirstRoom = false;
    const staleSnapshot = await route.fetch();
    observeRoomResponse();
    await roomResponseGate;
    await route.fulfill({ response: staleSnapshot });
  };
  await guest.route("**/record", delayInitialRoom);
  await guest.fill("#backend-workspace-id-input", workspaceId);
  await guest.fill("#unlock-password-input", password);
  await guest.click("#unlock-workspace-btn");
  let synchronizedMs;
  try {
    await enterNickname(guest, "E2EE-Synthetic-Guest");
    console.log("Chrome 扩展设备经网页端授权后本地解锁成功");
    await Promise.race([
      roomResponseFetched,
      delay(10_000).then(() => { throw new Error("未能截获首次协作快照"); }),
    ]);
    await addText(guest, earlyNote);
    await seeText(guest, earlyNote);
    const start = performance.now();
    const ownerCommit = owner.waitForResponse((response) => response.url().endsWith("/commit") && response.ok() &&
      response.request().postDataJSON().records.some(({ record_id: id }) => id.startsWith("u_") || id.startsWith("doc_")));
    await addText(owner, note);
    await ownerCommit;
    releaseRoomResponse();
    await seeText(guest, note);
    synchronizedMs = Math.round(performance.now() - start);
  } finally {
    releaseRoomResponse();
    await guest.unroute("**/record", delayInitialRoom);
  }
  await seeText(owner, earlyNote);
  await seeText(guest, earlyNote);
  for (const page of [owner, guest]) {
    const body = await page.locator('#editor-root .doc-editor-surface--markdown [contenteditable="true"]').first().textContent();
    assert.equal(body.split(earlyNote).length - 1, 1);
    assert.equal(body.split(note).length - 1, 1);
  }
  console.log("打开后立即输入，迟到的协作快照与另一端编辑均未覆盖本地输入");
  await extensionContext.setOffline(true);
  await addText(guest, offlineNote);
  await seeText(guest, offlineNote);
  await delay(700);
  await extensionContext.setOffline(false);
  await seeText(owner, offlineNote);
  console.log(`跨发行版实时更新 ${synchronizedMs} ms，扩展离线重连同步成功`);

  await extensionContext.setOffline(true);
  await guest.click("#lock-workspace-btn");
  await guest.locator("#unlock-password-input").waitFor({ state: "visible", timeout: 15_000 });
  await guest.fill("#unlock-password-input", password);
  await guest.click("#unlock-workspace-btn");
  await guest.locator(".workspace-shell").waitFor({ state: "visible", timeout: 25_000 });
  await seeText(guest, note);
  await seeText(guest, earlyNote);
  await extensionContext.setOffline(false);
  console.log("Chrome 扩展断网重开后可用本地密文解锁");

  // 追加 PNG 容许的尾部字节，使附件跨分片边界，同时仍可由浏览器显示。
  const pixel = await owner.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    return canvas.toDataURL().split(",")[1];
  });
  const imageFixture = Buffer.concat([
    Buffer.from(pixel, "base64"),
    Buffer.alloc(300 * 1024, 0x31),
  ]);
  // 制造正文先到、附件暂时写不进去的情况，接收端必须从占位自动恢复。
  const attachmentCommitPath = `**/v2/workspaces/${workspaceId}/commit`;
  let imageAttempts = 0;
  let allowImageCommit;
  const imageGate = new Promise((resolve) => { allowImageCommit = resolve; });
  const delayImageCommit = async (route) => {
    if (!route.request().postDataJSON().records.some((item) => item.record_id.startsWith("asset_"))) {
      await route.continue();
      return;
    }
    imageAttempts += 1;
    if (imageAttempts === 1) {
      await route.fulfill({ status: 503, json: { error: { code: "database_unavailable", message: "temporary fixture failure" } } });
      return;
    }
    await imageGate;
    await route.continue();
  };
  await owner.route(attachmentCommitPath, delayImageCommit);
  const imageCommitted = owner.waitForResponse((response) => {
    if (!response.url().endsWith("/commit") || !response.ok()) return false;
    return response.request().postDataJSON().records.some((item) => item.record_id.startsWith("asset_"));
  }, { timeout: 20_000 });
  await owner.locator('#editor-root input[type="file"]').first().setInputFiles({
    name: attachmentName, mimeType: "image/png", buffer: imageFixture,
  });
  try {
    await guest.waitForFunction(() => [...document.querySelectorAll("#editor-root img")].some((img) =>
      img.complete && img.naturalWidth === 720), undefined, { timeout: 15_000 });
  } finally {
    allowImageCommit();
  }
  const encryptedImageUpload = await imageCommitted;
  const encryptedImageRecords = encryptedImageUpload.request().postDataJSON().records;
  // 测试图片的填充高度可压缩。原本需要两段，现在只保留清单和一个密文分片。
  assert.equal(encryptedImageRecords.length, 2);
  assert.ok(encryptedImageUpload.request().postData().length < imageFixture.length / 4);
  assert.ok(imageAttempts >= 2);
  await owner.unroute(attachmentCommitPath, delayImageCommit);
  await owner.waitForFunction(() => [...document.querySelectorAll("#editor-root img")].some((img) =>
    img.src.startsWith("blob:") && img.complete && img.naturalWidth === 1), undefined, { timeout: 15_000 });
  try {
    await guest.waitForFunction(() => [...document.querySelectorAll("#editor-root img")].some((img) =>
      img.src.startsWith("blob:") && img.complete && img.naturalWidth === 1), undefined, { timeout: 25_000 });
  } catch (error) {
    const editorImages = await guest.locator("#editor-root img").evaluateAll((items) =>
      items.map((item) => ({ scheme: item.src.split(":")[0], width: item.naturalWidth })));
    const assetReads = requests.filter(([route, body]) =>
      (route.endsWith("/record") || route.endsWith("/records")) && body.includes('"asset_')).length;
    console.error({ editorImages, assetReads });
    throw error;
  }
  console.log("超过 300 KiB 的可压缩图片先在本机压缩再加密，重试后另一端还原原图");

  await ownerContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(web).origin });
  const shareSaved = owner.waitForResponse((response) => response.url().endsWith("/share") && response.ok());
  await owner.click("#share-btn");
  await shareSaved;
  const clipboard = await owner.waitForFunction(async () => {
    const text = await navigator.clipboard.readText();
    return text.includes("?shared=") ? text : false;
  });
  const [shareUrl, hint] = (await clipboard.jsonValue()).split("\n");
  const sharePassword = hint.trim().split(" ").at(-1);
  assert.ok(sharePassword?.length >= 30);
  privateMarkers.push(sharePassword);
  const viewer = await browser.newPage();
  observe(viewer, requests, frames);
  // 分享链接不携带测试配置。复用旧构建时显式使用本轮隔离实例的端口。
  const testShareUrl = new URL(shareUrl);
  testShareUrl.searchParams.set("backendUrl", api);
  await viewer.goto(testShareUrl.toString());
  // 分享解锁与常规登录使用同一单列布局，解锁后切换到文档宽度。
  await viewer.locator("main.workspace-gate .workspace-gate-panel").waitFor({ state: "visible" });
  await viewer.locator('input[type="password"]').fill(sharePassword);
  await viewer.locator("form button").click();
  await viewer.waitForFunction((marker) => document.querySelector("main pre")?.textContent.includes(marker), note);
  assert.equal(await viewer.locator("main.workspace-gate").count(), 0);
  await viewer.close();
  console.log("只读分享使用独立口令在查看器本地解锁");

  // V1 数据由隔离测试后端生成。浏览器迁移只取得旧密文，提交新密文。
  const ownerId = (await owner.locator("#gate-encrypted-device-id").textContent()).trim();
  const old = await fetch(`${api}/v1/workspaces`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner_user_id: ownerId, nickname, password: legacyPassword, title }),
  });
  assert.equal(old.status, 200);
  const legacy = await old.json();
  const legacyId = legacy.workspace.workspace_id;
  const oldRevision = legacy.items.find(({ id }) => id === legacy.active_item_id).revision;
  const edited = await fetch(`${api}/v1/workspaces/${legacyId}/items/${legacy.active_item_id}`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: legacyPassword, markdown: legacyNote, expected_revision: oldRevision }),
  });
  assert.equal(edited.status, 200);
  // 迁移前，已经安装的旧客户端仍按 V1 读取；切换由所有者显式触发。
  const legacyRead = await fetch(`${api}/v1/workspaces/${legacyId}/items/${legacy.active_item_id}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: legacyPassword }),
  });
  assert.equal(legacyRead.status, 200);
  assert.equal((await legacyRead.json()).item.markdown, legacyNote);

  // V1 尚未启用成员模式时，CLI 应使用旧协议直接读取，签名编辑时保留预期修订。
  const cliIdentity = path.join(temp, "cli-device.json");
  const cliPassword = path.join(temp, "cli-password.fixture");
  await writeFile(cliPassword, legacyPassword, { encoding: "utf-8", mode: 0o600 });
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [
      "packages/cli/dist/index.js", "remote", "--backend", api, "--identity", cliIdentity, "--password-file", cliPassword, ...args,
    ], { encoding: "utf-8", timeout: 15_000, windowsHide: true });
    assert.equal(result.status, 0, (result.stderr || String(result.error || "CLI failed")).slice(0, 1000));
    return result.stdout.trim();
  };
  assert.equal(JSON.parse(cli("tree", legacyId)).workspace_id, legacyId);
  assert.equal(JSON.parse(cli("get", legacyId, legacy.active_item_id)).markdown, legacyNote);
  const cliLegacyFile = path.join(temp, "cli-legacy.md");
  await writeFile(cliLegacyFile, agentNewestEdit, "utf-8");
  cli("set-markdown", legacyId, legacy.active_item_id, "--file", cliLegacyFile);
  assert.equal(JSON.parse(cli("get", legacyId, legacy.active_item_id)).markdown, agentNewestEdit);
  await writeFile(cliLegacyFile, legacyNote, "utf-8");
  cli("set-markdown", legacyId, legacy.active_item_id, "--file", cliLegacyFile);
  console.log("CLI 使用旧工作区密码读取并按修订签名编辑，未要求成员码");

  // 同一设备先登记为 V1 普通成员，再用迁移后的新口令读取，以验证成员继承。
  await writeFile(cliPassword, upgradedPassword, "utf-8");
  const cliDevice = cli("device");
  assert.match(cliDevice, /^user_[A-Za-z0-9_-]{43}$/);
  const identity = JSON.parse(await readFile(cliIdentity, "utf-8"));
  const memberPath = `/v1/workspaces/${legacyId}/profile`;
  const member = { password: legacyPassword, nickname: "E2EE synthetic V1 member", expected_revision: 0 };
  privateMarkers.push(member.nickname);
  const bodyHash = await computeWriteBodyHash(member);
  const nonce = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const signature = await signUtf8Message(identity.privateKeyJwk, buildWriteSigningMessage({
    method: "PUT", path: memberPath, workspaceId: legacyId, targetId: "profile", bodyHash, nonce, timestamp,
  }));
  const registered = await fetch(`${api}${memberPath}`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...member, actor_user_id: cliDevice, public_key: identity.publicKeyJwk,
      body_hash: bodyHash, nonce, timestamp, signature,
    }),
  });
  assert.equal(registered.status, 200);

  // 使用独立标签页记录兼容模式流量，后面的 V2 密文断言继续覆盖所有 V2 标签页。
  const legacyRequests = [];
  const legacyFrames = [];
  const legacyWeb = await ownerContext.newPage();
  const legacyExtension = await extensionContext.newPage();
  let v1ImageRelay;
  await legacyExtension.routeWebSocket(/\/v1\/workspaces\/[^/]+\/relay\?/, (socket) => {
    socket.connectToServer();
    v1ImageRelay = socket;
  });
  observe(legacyWeb, legacyRequests, legacyFrames);
  observe(legacyExtension, legacyRequests, legacyFrames);
  const fillUnlock = async (page, url, id, secret) => {
    await page.goto(url);
    await page.waitForFunction(() => ["backend-workspace-id-input", "login-workspace-btn"]
      .some((id) => document.getElementById(id)?.getClientRects().length));
    if (!await page.locator("#backend-workspace-id-input").isVisible()) await page.click("#login-workspace-btn");
    await page.fill("#backend-workspace-id-input", id);
    if (secret !== undefined) await page.fill("#unlock-password-input", secret);
  };

  // 旧版本在本机记住的口令还可使用，只有用户点击才会启动解锁。
  await legacyWeb.goto(web);
  await legacyWeb.evaluate(({ id, secret }) => {
    localStorage.setItem("justwork.backend.workspacePasswords.v1", JSON.stringify({ [id]: secret }));
  }, { id: legacyId, secret: legacyPassword });
  await fillUnlock(legacyWeb, web, legacyId);
  await legacyWeb.locator("#backend-workspace-id-input").press("Tab");
  await legacyWeb.waitForFunction((saved) => document.querySelector("#unlock-password-input")?.value === saved, legacyPassword);
  assert.ok(!legacyRequests.some(([url]) => url.includes(`/${legacyId}/`)));
  await legacyWeb.click("#unlock-workspace-btn");
  await legacyWeb.locator("#legacy-encryption-dialog").waitFor({ state: "visible", timeout: 20_000 });
  await legacyWeb.click("#legacy-encryption-cancel");
  await enterNickname(legacyWeb, nickname);
  await seeText(legacyWeb, legacyNote);

  // 模拟仍只提供 V1 的生产后端。扩展必须先无口令确认旧密文格式，再按 V1 打开。
  const missingV2 = `**/v2/workspaces/${legacyId}/open`;
  await legacyExtension.route(missingV2, (route) => route.fulfill({ status: 404, json: { detail: "Not Found" } }));
  // V1 使用不同的协作入口，单独覆盖首次快照在两端输入后才返回的竞态。
  const legacyJoin = `**/v1/workspaces/${legacyId}/items/${legacy.active_item_id}/collab/join`;
  let releaseLegacyJoin;
  const legacyJoinGate = new Promise((resolve) => { releaseLegacyJoin = resolve; });
  let signalLegacyJoin;
  const legacyJoinFetched = new Promise((resolve) => { signalLegacyJoin = resolve; });
  await legacyExtension.route(legacyJoin, async (route) => {
    const snapshot = await route.fetch();
    signalLegacyJoin();
    await legacyJoinGate;
    await route.fulfill({ response: snapshot });
  }, { times: 1 });
  const extensionUrl = `chrome-extension://${extensionId}/src/pages/workbench/index.html?backendUrl=${encodeURIComponent(api)}`;
  try {
    await fillUnlock(legacyExtension, extensionUrl, legacyId, legacyPassword);
    await legacyExtension.click("#unlock-workspace-btn");
    await enterNickname(legacyExtension, "E2EE legacy extension member");
    await seeText(legacyExtension, legacyNote);
    await Promise.race([
      legacyJoinFetched,
      delay(10_000).then(() => { throw new Error("未能截获旧项目首次协作快照"); }),
    ]);
    await addText(legacyExtension, legacyExtensionEdit);
    await seeText(legacyExtension, legacyExtensionEdit);
    const item = `${api}/v1/workspaces/${legacyId}/items/${legacy.active_item_id}`;
    const savedWeb = legacyWeb.waitForResponse((response) => response.url() === item
      && response.request().method() === "PUT" && response.ok());
    await addText(legacyWeb, legacyWebEdit);
    await savedWeb;
  } finally {
    releaseLegacyJoin();
  }
  await seeText(legacyExtension, legacyWebEdit);
  await seeText(legacyExtension, legacyExtensionEdit);
  await seeText(legacyWeb, legacyExtensionEdit);

  await legacyExtension.unroute(missingV2);
  await fillUnlock(legacyExtension, extensionUrl, legacyId, legacyPassword);
  await legacyExtension.click("#unlock-workspace-btn");
  await enterNickname(legacyExtension, "E2EE legacy extension member");
  await seeText(legacyExtension, legacyWebEdit);
  await seeText(legacyExtension, legacyExtensionEdit);
  assert.equal(await legacyExtension.locator("#legacy-encryption-dialog").isVisible(), false);
  const persistedLegacy = await fetch(`${api}/v1/workspaces/${legacyId}/items/${legacy.active_item_id}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: legacyPassword }),
  });
  assert.equal(persistedLegacy.status, 200);
  const legacyMarkdown = (await persistedLegacy.json()).item.markdown;
  for (const marker of [legacyNote, legacyWebEdit, legacyExtensionEdit]) {
    assert.equal(legacyMarkdown.split(marker).length - 1, 1, "旧项目的原文和两端编辑都应只持久化一次");
  }
  assert.ok(legacyRequests.some(([url]) => url === `/v1/workspaces/${legacyId}/tree`));
  assert.ok(!legacyRequests.some(([url]) => /\/transfer-|\/legacy-export/.test(url)));
  // 接收端已进入旧工作区。断开图片连接后，模拟历史归档里的图片引用由正文迟到。
  assert.ok(v1ImageRelay);
  const reopenedRelay = legacyExtension.waitForResponse((response) =>
    response.url().endsWith("/relay/join") && response.ok(), { timeout: 12_000 });
  await v1ImageRelay.close({ code: 1011, reason: "fixture reconnect" });
  await reopenedRelay;
  const v1Image = Buffer.from(pixel, "base64");
  const oldImageId = createHash("sha256").update(v1Image).digest("hex");
  const legacyArchive = path.join(temp, "images", legacyId);
  await mkdir(legacyArchive, { recursive: true });
  await writeFile(path.join(legacyArchive, `${oldImageId}.bin`), v1Image);
  await writeFile(path.join(legacyArchive, `${oldImageId}.json`), JSON.stringify({ meta: {
    workspaceId: legacyId, assetId: oldImageId, sha256: oldImageId, sizeBytes: v1Image.length, mimeType: "image/png",
  } }));
  const v1DocUrl = `${api}/v1/workspaces/${legacyId}/items/${legacy.active_item_id}`;
  const currentV1 = (await (await fetch(v1DocUrl, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: legacyPassword }),
  })).json()).item;
  const imageReference = `![Archived image](jwasset://${legacyId}/${oldImageId})`;
  const saveImageReference = await fetch(v1DocUrl, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      password: legacyPassword, expected_revision: currentV1.revision, markdown: `${currentV1.markdown}\n\n${imageReference}\n`,
    }),
  });
  assert.equal(saveImageReference.status, 200);
  await legacyExtension.waitForFunction(() => [...document.querySelectorAll("#editor-root img")].some((img) =>
    img.complete && img.naturalWidth === 1), undefined, { timeout: 15_000 });
  console.log("旧版图片连接自动重连，收到迟到的正文引用后可从服务器取回已有归档");

  // 原文件最初只在来源设备。离线期间应能使用本地原图，联网后再补传归档。
  const offlineImage = Buffer.concat([v1Image, Buffer.alloc(128 * 1024, 0x75)]);
  const offlineImageId = createHash("sha256").update(offlineImage).digest("hex");
  const offlineImagePath = path.join(legacyArchive, `${offlineImageId}.gz`);
  const offlineImageName = "legacy-local-image.png";
  await legacyWeb.context().setOffline(true);
  try {
    await legacyWeb.locator('#editor-root input[type="file"]').first().setInputFiles({
      name: offlineImageName, mimeType: "image/png", buffer: offlineImage,
    });
    await legacyWeb.waitForFunction((name) => [...document.querySelectorAll("#editor-root img")].some((img) =>
      img.alt === name && img.complete && img.naturalWidth === 1), offlineImageName, { timeout: 12_000 });
    await assert.rejects(readFile(offlineImagePath), { code: "ENOENT" });
  } finally {
    const archiveUpload = legacyWeb.waitForResponse((response) => response.url().endsWith(`/v1/image-archive/${legacyId}/${offlineImageId}`)
      && response.request().method() === "PUT" && response.ok(), { timeout: 15_000 });
    await legacyWeb.context().setOffline(false);
    const request = (await archiveUpload).request();
    assert.equal(request.headers()["x-justwork-image-encoding"], "gzip");
    assert.ok(request.postDataBuffer().length < offlineImage.length / 4);
  }
  await legacyExtension.waitForFunction((name) => [...document.querySelectorAll("#editor-root img")].some((img) =>
    img.alt === name && img.complete && img.naturalWidth === 1), offlineImageName, { timeout: 18_000 });
  const archivedImage = await readFile(offlineImagePath);
  assert.ok(archivedImage.length < offlineImage.length);
  assert.deepEqual(gunzipSync(archivedImage), offlineImage);
  console.log("旧版离线图片联网后压缩上传并持久化，另一端从服务器取回的原图字节一致");

  const legacyBlankAnchor = "E2EE-private-legacy-blank-lines";
  privateMarkers.push(legacyBlankAnchor);
  await addBlankLinesAndSwitch(legacyExtension, legacy.active_item_id, legacyBlankAnchor);
  await legacyWeb.close();
  await legacyExtension.close();
  console.log("旧项目两端并发编辑未被迟到快照覆盖，刷新后仍可读取，并保持 V1 格式");

  // 服务端回滚时旧读取接口可能返回 V2 记录。只有真正的 V1 加密格式才能触发旧协议。
  const rollbackProbe = await ownerContext.newPage();
  observe(rollbackProbe, requests, frames);
  await rollbackProbe.route(`**/v2/workspaces/${workspaceId}/open`, (route) => route.fulfill({ status: 404 }));
  await rollbackProbe.route(`**/v1/workspaces/${workspaceId}`, (route) => route.fulfill({
    json: { ok: true, workspace: { workspace_id: workspaceId, encrypted_payload: "JW2:{}" } },
  }));
  await fillUnlock(rollbackProbe, web, workspaceId, password);
  const checkedFormat = rollbackProbe.waitForResponse((response) => response.url() === `${api}/v1/workspaces/${workspaceId}`);
  await rollbackProbe.click("#unlock-workspace-btn");
  await checkedFormat;
  await rollbackProbe.locator("#unlock-workspace-btn:not([disabled])").waitFor({ state: "visible" });
  assert.equal(await rollbackProbe.locator(".workspace-shell").isVisible(), false);
  await rollbackProbe.close();

  await owner.click("#lock-workspace-btn");
  await owner.locator("#unlock-password-input").waitFor({ state: "visible", timeout: 15_000 });
  await owner.fill("#backend-workspace-id-input", legacyId);
  await owner.fill("#unlock-password-input", legacyPassword);
  await owner.click("#unlock-workspace-btn");
  const migration = owner.locator("#legacy-encryption-dialog");
  await migration.waitFor({ state: "visible", timeout: 20_000 });
  await owner.fill("#legacy-encryption-password", upgradedPassword);
  await owner.fill("#legacy-encryption-confirm", upgradedPassword);
  await migration.locator('button[type="submit"]').click();
  await enterNickname(owner, nickname);
  await owner.locator(`#doc-tree .doc-list-item[data-doc-id="${legacy.active_item_id}"]`).click();
  await seeText(owner, legacyNote);
  assert.equal(await owner.evaluate((id) => {
    return JSON.parse(localStorage.getItem("justwork.backend.workspacePasswords.v1") ?? "{}")[id];
  }, legacyId), undefined);
  assert.equal((await fetch(`${api}/v1/workspaces/${legacyId}/profile`)).status, 426);
  assert.match(JSON.parse(cli("get", legacyId, legacy.active_item_id)).markdown, new RegExp(legacyNote));
  console.log("网页本地迁移 V1 工作区成功，原成员设备用新口令可读，旧版入口已关闭");

  owner.on("dialog", (dialog) => { void dialog.accept(); });
  await owner.click("#workspace-info-drawer-open-btn");
  await owner.fill("#workspace-info-new-password-input", rotatedPassword);
  await owner.fill("#workspace-info-confirm-password-input", rotatedPassword);
  // 刚恢复的图片和正文可能仍在收尾。换密拒绝并发修改时，等界面恢复后用同一口令重试。
  let rotationFeedback;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await owner.locator("#justwork-toast-host .justwork-toast--error").first().waitFor({ state: "hidden", timeout: 7_000 });
    const outcome = owner.waitForFunction(() => {
      const error = document.querySelector("#justwork-toast-host .justwork-toast--error")?.textContent;
      const unlock = document.getElementById("unlock-password-input");
      return error || Boolean(unlock?.getClientRects().length);
    }, undefined, { timeout: 30_000 });
    await owner.click("#workspace-info-change-password-btn");
    rotationFeedback = await (await outcome).jsonValue();
    if (typeof rotationFeedback !== "string" || !/冲突|conflict/i.test(rotationFeedback)) break;
  }
  assert.equal(rotationFeedback, true);
  await owner.fill("#unlock-password-input", upgradedPassword);
  await owner.click("#unlock-workspace-btn");
  await owner.waitForFunction(() => !document.querySelector("#unlock-workspace-btn").disabled);
  assert.ok(!(await owner.locator(".workspace-shell").isVisible()), "previous password must not unlock a rotated workspace");
  await owner.fill("#unlock-password-input", rotatedPassword);
  await owner.click("#unlock-workspace-btn");
  await enterNickname(owner, nickname);
  await owner.locator(`#doc-tree .doc-list-item[data-doc-id="${legacy.active_item_id}"]`).click();
  await seeText(owner, legacyNote);
  console.log("换密码后旧口令失效，新口令可解锁同一文档");

  await writeFile(cliPassword, rotatedPassword, { encoding: "utf-8", mode: 0o600 });
  await owner.click("#workspace-info-drawer-open-btn");
  await owner.fill("#workspace-info-access-device-id", cliDevice);
  const cliAuthorized = owner.waitForResponse((response) => response.url().endsWith("/member") && response.ok());
  await owner.click("#workspace-info-grant-device");
  await cliAuthorized;
  const cliDoc = JSON.parse(cli("get", legacyId, legacy.active_item_id));
  assert.match(cliDoc.markdown, new RegExp(legacyNote));
  console.log("获授权的 CLI 设备可用本地口令读取迁移后的文档");

  // 阻塞正文快照请求，允许协作增量单独确认。Agent 此时也应能读到新正文。
  await owner.keyboard.press("Escape");
  const commitPath = `**/v2/workspaces/${legacyId}/commit`;
  let releaseBody;
  const bodyGate = new Promise((resolve) => { releaseBody = resolve; });
  let signalBodyHeld;
  const bodyHeld = new Promise((resolve) => { signalBodyHeld = resolve; });
  const delayBody = async (route) => {
    const records = route.request().postDataJSON().records ?? [];
    if (records.some(({ record_id }) => record_id === legacy.active_item_id)) {
      signalBodyHeld();
      await bodyGate;
    }
    await route.continue();
  };
  await owner.route(commitPath, delayBody);
  try {
    const roomCommit = owner.waitForResponse((response) => {
      if (!response.ok() || !response.url().endsWith("/commit")) return false;
      const ids = (response.request().postDataJSON().records ?? []).map(({ record_id }) => record_id);
      return ids.some((id) => id.startsWith(`u_${legacy.active_item_id}_`)) && !ids.includes(legacy.active_item_id);
    });
    await addText(owner, agentNewestEdit);
    await roomCommit;
    // 附件和首屏初始化也可能留下增量。正文仍被阻塞时，等待包含本次输入的准确版本。
    const readDeadline = Date.now() + 8_000;
    let latest = JSON.parse(cli("get", legacyId, legacy.active_item_id));
    while (!latest.markdown.includes(agentNewestEdit) && Date.now() < readDeadline) {
      await delay(180);
      latest = JSON.parse(cli("get", legacyId, legacy.active_item_id));
    }
    assert.match(latest.markdown, new RegExp(agentNewestEdit));
    assert.ok(latest.cursor > cliDoc.cursor);
    await owner.click("#connect-agent-btn");
    await Promise.race([bodyHeld, delay(8_000).then(() => { throw new Error("正文保存未进入延迟窗口"); })]);
    assert.equal(await owner.locator("#connect-agent-dialog-root").getAttribute("aria-hidden"), "true");
  } finally {
    releaseBody();
  }
  await owner.locator('#connect-agent-dialog-root[aria-hidden="false"]').waitFor({ state: "visible", timeout: 15_000 });
  await owner.unroute(commitPath, delayBody);
  await owner.click("#connect-agent-dialog-close-btn");
  const v2BlankAnchor = "E2EE-private-v2-blank-lines";
  privateMarkers.push(v2BlankAnchor);
  await addBlankLinesAndSwitch(owner, legacy.active_item_id, v2BlankAnchor);
  const latestWithBlanks = JSON.parse(cli("get", legacyId, legacy.active_item_id));
  assert.ok(latestWithBlanks.markdown.includes(v2BlankAnchor + "\n\n\n"));
  console.log("旧版插件和 V2 网页切换后保留空行，Agent 从已确认的增量读取最新正文");

  assert.ok(requests.some(([url]) => url === "/v2/workspaces"));
  assert.ok(requests.some(([url]) => url.endsWith("/commit")));
  assert.ok(frames.length > 0, "expected encrypted realtime frames");
  const onWire = JSON.stringify({ requests, frames });
  const disk = await readFile(database, "utf-8");
  const serverOutput = logs.join("");
  for (const marker of privateMarkers) {
    assert.ok(!onWire.includes(marker), "private marker appeared in HTTP or WebSocket traffic");
    assert.ok(!disk.includes(marker), "private marker appeared in workspace database");
    assert.ok(!serverOutput.includes(marker), "private marker appeared in server logs");
  }
  assert.ok(!requests.some(([url]) => url.startsWith(`/v1/workspaces/${workspaceId}`)));
  console.log("HTTP、WebSocket、后端存储和日志未出现测试密码、昵称、标题或正文");
  }
} catch (error) {
  console.error(logs.join("").replace(/([?&]ticket=)[^&\s"]+/g, "$1[redacted]").slice(-2600));
  throw error;
} finally {
  await extensionContext?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  if (backend.exitCode === null) backend.kill();
  // Windows 上先等待子进程释放隔离数据文件，再清理本次测试目录。
  await Promise.race([backendClosed, delay(1_200)]);
  await rm(temp, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
}
