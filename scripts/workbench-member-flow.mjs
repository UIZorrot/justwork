/** 在隔离工作区通过真实网页、插件验证成员注册、改密、删除及离线恢复。 */
import assert from "node:assert/strict";

/** 提交昵称，确认一次性显示的登录码，再等到工作区可用。 */
export async function registerMember(page, name) {
  const nickname = page.locator("#member-login-name");
  await page.locator("#member-login-dialog").waitFor({ state: "visible", timeout: 20_000 });
  if (!await nickname.isVisible()) await page.click("#member-login-toggle");
  await nickname.fill(name);
  await page.click("#member-login-submit");
  const result = page.locator("#member-issued-code");
  await result.waitFor({ state: "visible", timeout: 20_000 });
  const code = await result.inputValue();
  assert.match(code, /^[A-Za-z0-9_-]{32}$/);
  await page.locator('#member-code-dialog button[type="submit"]').click();
  await page.locator(".workspace-shell").waitFor({ state: "visible", timeout: 25_000 });
  assert.equal(await result.inputValue(), "");
  return code;
}

/** 模拟正常解锁，或从原登录界面的备用选项选择手动使用另一个身份。 */
async function submitWorkspacePassword(page, id, password, useOther = false) {
  const field = page.locator("#unlock-password-input");
  await page.locator("#unlock-password-input, #login-workspace-btn").filter({ visible: true }).first().waitFor();
  if (!(await field.isVisible())) await page.click("#login-workspace-btn");
  await page.fill("#backend-workspace-id-input", id);
  await field.fill(password);
  if (useOther) {
    await page.locator("#gate-sign-in-options > summary").click();
    await page.locator("#gate-use-other-member").check();
  }
  await page.click("#unlock-workspace-btn");
}

/** 自动登录完成后检查没有出现成员码或选择弹窗。 */
async function expectAutomaticSignIn(page) {
  await page.locator(".workspace-shell").waitFor({ state: "visible", timeout: 25_000 });
  assert.equal(await page.locator("#member-login-dialog").isVisible(), false);
  assert.equal(await page.locator("#member-chooser-dialog").isVisible(), false);
}

async function pickMember(page, nickname, names) {
  const chooser = page.locator("#member-chooser-dialog");
  await chooser.waitFor({ state: "visible" });
  assert.deepEqual((await chooser.locator("#member-chooser-options button").allTextContents()).sort(), [...names].sort());
  await chooser.getByRole("button", { name: nickname, exact: true }).click();
}

async function signInMember(page, code, shouldSucceed = true) {
  await page.locator("#member-login-dialog").waitFor({ state: "visible", timeout: 20_000 });
  const input = page.locator("#member-login-code");
  if (!await input.isVisible()) await page.click("#member-login-toggle");
  await input.fill(code);
  await page.click("#member-login-submit");
  if (shouldSucceed) {
    await page.locator(".workspace-shell").waitFor({ state: "visible", timeout: 25_000 });
  } else {
    await page.waitForFunction(() => Boolean(document.querySelector("#member-login-status")?.textContent));
  }
}

async function closeWorkspace(page) {
  await page.click("#lock-workspace-btn");
  await page.locator("#unlock-password-input").waitFor({ state: "visible", timeout: 15_000 });
}

/** 验证新人可用共享密码注册，换密保留成员身份，撤销旧码后仍可注册新身份。 */
export async function verifyMemberFlow({
  owner, guest, extensionContext, workspaceId, password, ownerCode, rotatedPassword, addText, seeText, api,
}) {
  await submitWorkspacePassword(guest, workspaceId, password);
  const guestCode = await registerMember(guest, "Synthetic registered member");
  assert.notEqual(ownerCode, guestCode);
  await guest.click("#workspace-info-drawer-open-btn");
  await guest.waitForFunction(() => document.querySelector("#workspace-info-nickname-input")?.value === "Synthetic registered member");
  assert.equal(await guest.locator("#workspace-info-password-section").isVisible(), false);
  await guest.keyboard.press("Escape");
  // 模拟升级前已经有成员登记记录，但本机还没有新版本的密封身份索引。
  await closeWorkspace(owner);
  await owner.evaluate((id) => localStorage.removeItem(`justwork.member-identities:${id}`), workspaceId);
  await submitWorkspacePassword(owner, workspaceId, password);
  await signInMember(owner, ownerCode);
  assert.ok(await owner.evaluate(({ id, code }) => {
    const raw = localStorage.getItem(`justwork.member-identities:${id}`);
    return raw && !raw.includes(code) && JSON.parse(raw).length === 1;
  }, { id: workspaceId, code: ownerCode }));
  await closeWorkspace(guest);
  await submitWorkspacePassword(guest, workspaceId, password);
  await expectAutomaticSignIn(guest);

  const note = "Synthetic committed member note";
  await addText(owner, note);
  await seeText(guest, note);
  // 换密前写入一个附件和分享，验证重新封装与撤销两条路径。
  const pixel = await owner.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    return canvas.toDataURL().split(",")[1];
  });
  await owner.locator('#editor-root input[type="file"]').first().setInputFiles({
    name: "member-rotation-test.png", mimeType: "image/png", buffer: Buffer.from(pixel, "base64"),
  });
  const verifyImage = (page) => page.waitForFunction(() => [...document.querySelectorAll("#editor-root img")].some((img) =>
    img.src.startsWith("blob:") && img.complete && img.naturalWidth === 1), undefined, { timeout: 20_000 });
  await verifyImage(owner);
  await verifyImage(guest);
  await owner.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(owner.url()).origin });
  const createShare = owner.waitForResponse((response) => response.url().endsWith("/share") && response.ok());
  await owner.click("#share-btn");
  const shareToken = (await createShare).request().postDataJSON().share_token;
  const sharePath = `${api}/v2/shares/${workspaceId}/${shareToken}`;
  assert.equal((await fetch(sharePath)).status, 200);
  await extensionContext.setOffline(true);
  try {
    await closeWorkspace(guest);
    await submitWorkspacePassword(guest, workspaceId, password);
    await expectAutomaticSignIn(guest);
    await seeText(guest, note);
  } finally {
    await extensionContext.setOffline(false);
  }

  const originalName = "Synthetic registered member";
  const alternateName = "Synthetic alternate member";
  const knownNames = [originalName, alternateName];
  await closeWorkspace(guest);
  await submitWorkspacePassword(guest, workspaceId, password, true);
  const alternateCode = await registerMember(guest, alternateName);
  assert.notEqual(alternateCode, guestCode);
  assert.ok(await guest.evaluate(async ({ id, codes }) => {
    const key = `justwork.member-identities:${id}`;
    const stored = (await chrome.storage.local.get(key))[key];
    return stored?.length === 2 && codes.every((code) => !JSON.stringify(stored).includes(code));
  }, { id: workspaceId, codes: [alternateCode, guestCode] }));
  await closeWorkspace(guest);
  await submitWorkspacePassword(guest, workspaceId, password);
  await pickMember(guest, originalName, knownNames);
  await expectAutomaticSignIn(guest);

  owner.on("dialog", (dialog) => { void dialog.accept(); });
  await owner.click("#workspace-info-drawer-open-btn");
  await owner.locator("#workspace-info-password-section").waitFor({ state: "visible" });
  await owner.fill("#workspace-info-new-password-input", rotatedPassword);
  await owner.fill("#workspace-info-confirm-password-input", rotatedPassword);
  await owner.click("#workspace-info-change-password-btn");
  await owner.locator("#unlock-password-input").waitFor({ state: "visible", timeout: 35_000 });
  await submitWorkspacePassword(owner, workspaceId, password);
  await owner.locator('#unlock-workspace-btn:not([disabled])').waitFor({ state: "visible" });
  assert.equal(await owner.locator("#member-login-dialog").isVisible(), false);
  await submitWorkspacePassword(owner, workspaceId, rotatedPassword);
  await expectAutomaticSignIn(owner);
  await seeText(owner, note);
  await verifyImage(owner);
  assert.equal((await fetch(sharePath)).status, 404);

  await closeWorkspace(guest);
  await submitWorkspacePassword(guest, workspaceId, rotatedPassword);
  await pickMember(guest, originalName, knownNames);
  await expectAutomaticSignIn(guest);
  await seeText(guest, note);
  await verifyImage(guest);
  await owner.click("#workspace-info-drawer-open-btn");
  const member = owner.locator("#workspace-info-members-list li").filter({ hasText: "Synthetic registered member" });
  await member.locator("button").click();
  await member.waitFor({ state: "detached", timeout: 15_000 });
  await closeWorkspace(guest);
  await submitWorkspacePassword(guest, workspaceId, rotatedPassword);
  await pickMember(guest, originalName, knownNames);
  await signInMember(guest, guestCode, false);
  const replacementCode = await registerMember(guest, "Synthetic replacement member");
  assert.notEqual(replacementCode, guestCode);
  await seeText(guest, note);
  await closeWorkspace(guest);
  await submitWorkspacePassword(guest, workspaceId, rotatedPassword);
  await pickMember(guest, "Synthetic replacement member", [alternateName, "Synthetic replacement member"]);
  await expectAutomaticSignIn(guest);
  return { guestCode, alternateCode, replacementCode, note };
}
