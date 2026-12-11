import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const html = fs.readFileSync("src/pages/workbench/index.html", "utf8");
const workbench = fs.readFileSync("src/pages/workbench/backend-workbench.ts", "utf8");
const client = fs.readFileSync("src/features/backend/client.ts", "utf8");
const encryptedClient = fs.readFileSync("src/features/backend/encrypted-client.ts", "utf8");
const encryptedRuntime = fs.readFileSync("src/features/workspace/encrypted-record-session.ts", "utf8");
const i18n = fs.readFileSync("src/shared/i18n.ts", "utf8");

test("home workspace creation exposes free and paid plans with optional database routing", () => {
  assert.match(html, /id="workspace-plan-free"/);
  assert.match(html, /id="workspace-plan-paid"/);
  assert.match(html, /4× storage/);
  // 文案可为历史记录数添加千位分隔符，额度依旧是 1000 条。
  assert.match(html, /1,?000 history records/);
  assert.match(html, /id="paid-workspace-database-url"/);
  assert.match(html, /id="create-paid-workspace-btn"/);
});

test("paid workspace waits for verified Checkout status before completion", () => {
  assert.match(workbench, /createPaidWorkspaceCheckout\(identity\.userId\)/);
  assert.match(workbench, /getPaidWorkspaceCheckoutStatus\(receipt\.sessionId\)/);
  assert.match(workbench, /if \(checkoutStatus\.paid\)/);
  assert.match(workbench, /if \(checkoutStatus\.paid\)[\s\S]*purchase = \{[\s\S]*createEncryptedRecordSession\(/);
  assert.match(encryptedRuntime, /transport\.createPaid\(workspaceId, envelope, ciphertext, purchase\)/);
});

test("checkout resume persists only the receipt before opening Stripe", () => {
  // 回归保护：即使页面刷新，也有原订单与固定工作区 ID 可继续履行。
  const prepare = workbench.slice(workbench.indexOf("const receipt: PendingWorkspaceCheckout"), workbench.indexOf("checkoutNavigated = true"));
  assert.match(prepare, /workspaceId/);
  assert.match(prepare, /await localStorageArea\.set\(\{ \[pendingCheckoutKey\]: receipt \}\)/);
  assert.doesNotMatch(prepare, /password:|customDatabaseUrl:/);
  assert.match(html, /id="resume-paid-workspace-btn"/);
});

test("backend client keeps paid creation separate from free workspace creation", () => {
  assert.match(client, /\/v1\/billing\/paid-workspace\/checkout/);
  assert.match(encryptedClient, /\/v2\/workspaces\/paid\/complete/);
  assert.match(encryptedClient, /custom_database_url: purchase\.customDatabaseUrl/);
});

test("customer PostgreSQL workspaces display unlimited JustWork quota", () => {
  assert.match(client, /unlimited\?: boolean/);
  assert.match(workbench, /renderQuotaBar\(info\.used_bytes, info\.limit_bytes, info\.limit_bytes === 0\)/);
  assert.match(workbench, /quota\.externalUnlimited/);
  assert.match(i18n, /自有数据库 · 不限额/);
});
