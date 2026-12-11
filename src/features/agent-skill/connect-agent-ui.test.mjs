import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const workbenchHtmlPath = path.resolve("src/pages/workbench/index.html");
const workbenchTsPath = path.resolve("src/pages/workbench/backend-workbench.ts");

test("workspace sidebar includes a Connect Agent modal with copy and download controls", async () => {
  const html = await readFile(workbenchHtmlPath, "utf8");

  for (const required of [
    'id="gate-encrypted-device-id"',
    'id="workspace-info-grant-device"',
    'id="connect-agent-btn"',
    'id="connect-agent-dialog-root"',
    'id="connect-agent-dialog"',
    'id="connect-agent-prompt-text"',
    'id="connect-agent-copy-btn"',
    'id="connect-agent-download-skill-link"',
  ]) {
    assert.match(html, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("Connect Agent appears before New document in the sidebar create section", async () => {
  const html = await readFile(workbenchHtmlPath, "utf8");
  const connectIndex = html.indexOf('id="connect-agent-btn"');
  const newFileIndex = html.indexOf('id="new-file-btn"');
  assert.notEqual(connectIndex, -1);
  assert.notEqual(newFileIndex, -1);
  assert.ok(connectIndex < newFileIndex);
});

test("Connect Agent prompt includes the workspace ID and local CLI commands without a password", async () => {
  const workbench = await readFile(workbenchTsPath, "utf8");

  const prompt = workbench.slice(workbench.indexOf("function buildConnectAgentPrompt("), workbench.indexOf("function displayDocIcon("));
  assert.match(prompt, /function buildConnectAgentPrompt\(workspaceId: string\)/);
  assert.match(prompt, /Workspace ID: \$\{workspaceId\}/);
  assert.match(prompt, /justwork remote device/);
  assert.match(prompt, /local CLI prompt/);
  assert.doesNotMatch(prompt, /\$\{\w*password\w*\}|\/v1\/workspaces|passwordValue/i);
  assert.match(workbench, /new URL\("\/agent\/SKILL\.md", JUSTWORK_BACKEND_URL\)/);
  assert.match(workbench, /getRuntimeUrl\("agent\/SKILL\.md"\)/);
  assert.match(workbench, /connectAgentCopyBtn\.addEventListener\("click",/);
});

test("Connect Agent points to a local read-only command and preserves challenge diagnostics", async () => {
  const workbench = await readFile(workbenchTsPath, "utf8");

  assert.match(workbench, /justwork remote --backend \$\{backendUrl\} tree \$\{workspaceId\}/);
  assert.match(workbench, /cf-mitigated: challenge/);
  assert.match(workbench, /CF-Ray/);
});

test("the workbench keeps V2 passwords local and removes previously saved passwords for V2", async () => {
  const storageKeys = await readFile(path.resolve("src/shared/storage-keys.ts"), "utf8");
  const workbench = await readFile(workbenchTsPath, "utf8");

  assert.match(storageKeys, /BACKEND_WORKSPACE_PASSWORDS/);
  assert.doesNotMatch(workbench, /getRememberedWorkspacePassword|setRememberedWorkspacePassword|unlockRememberPasswordInput/);
  assert.match(workbench, /if \(openedRecords\) await removeRememberedWorkspacePassword\(workspaceId\)/);
  assert.match(workbench, /openEncryptedRecordSession\(backendClient\.encrypted, wsId, password/);
  // 只在确认是旧协议后才传入旧口令，V2 工作台收到的只有已解锁记录。
  assert.match(workbench, /mountUnlockedWorkspace\(records \? \{ records \} : \{ workspaceId: wsId, legacyPassword: password \}\)/);
  assert.match(workbench, /buildConnectAgentPrompt\(workspaceId\)/);
});

test("backend Skill URL link is warmed before opening to avoid first-click connection errors", async () => {
  const workbench = await readFile(workbenchTsPath, "utf8");

  assert.match(workbench, /warmBackendLink/);
  assert.match(workbench, /connectAgentBackendSkillLink\.addEventListener\("click"/);
  assert.match(workbench, /event\.preventDefault\(\)/);
});
