import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("workspace password change is owner-only in the UI and uses a signed API write", async () => {
  const [client, transport, runtime, workbench, html] = await Promise.all([
    read("../backend/client.ts"),
    read("../backend/encrypted-client.ts"),
    read("./encrypted-transfer.ts"),
    read("../../pages/workbench/backend-workbench.ts"),
    read("../../pages/workbench/index.html"),
  ]);

  assert.match(client, /createEncryptedEndpoints\(\(workspaceId, path, body\) => request\("POST", path, body, workspaceId\)\)/);
  assert.match(transport, /startTransfer\([\s\S]*envelope, members/);
  assert.match(runtime, /createWorkspaceCipher\(store\.workspaceId, newPassword\)/);
  assert.match(runtime, /transfer\.start\(\x60e2ee_\$\{info\.cursor\}_\$\{info\.key_generation\}\x60, renew \? info\.member_ids\.filter/);
  assert.match(runtime, /return await transfer\.publish\(renew\)/);
  assert.match(html, /id="workspace-info-password-section"[^>]*hidden/);
  assert.match(html, /drawer\.profile\.passwordWarning/);
  // V2 由密文会话确定所有者，V1 沿用服务端会员角色。
  assert.match(workbench, /const owner = openedRecords\?\.info\.owner \?\? currentMember\?\.is_owner/);
  assert.match(workbench, /workspaceInfoPasswordSection\.hidden = !owner/);
  assert.match(workbench, /window\.confirm\(t\(memberSession \? "member.passwordConfirm" : "drawer.profile.passwordConfirm"/);
  assert.match(workbench, /waitForAllDocSaveQueuesToSettle\(\)/);
  assert.match(workbench, /rotateEncryptedWorkspace\(\s*backendClient\.encrypted, openedRecords, nextPassword,\s*memberSession \?/);
});
